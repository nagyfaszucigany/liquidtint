import { Emitter } from "../util/emitter";
import { nowSeconds, zeroize, fromBase64, type Bytes } from "../util/bytes";
import { decodePayload, decryptEnvelope, encodePayload, encryptEnvelope, openLocal, sealLocal, verifyEnvelopeSignature } from "../crypto/e2ee";
import { OPK_BATCH, OPK_LOW_WATER, generateOneTimePrekeys, type LoadedIdentity } from "../crypto/identity";
import { idbCount, idbDelete, idbGet, idbGetAll, idbPut } from "../storage/store";
import { ApiError, type ApiClient } from "./api-client";
import type { ServerFrame, WsClient } from "./ws-client";
import { contactFromServerBundle, getContact, listContacts, saveContact } from "./contacts";
import type { Contact, InboxRecord, OneTimePrekey, OutgoingRecord, PendingAck, WireEnvelope } from "../types";

export const UNOPENED_TTL_SECS = 3600;
const ENVELOPE_FRESH_SECS = 90;
const OUTBOX_RETRY_MS = 10000;
const SWEEP_MS = 5000;
const WS_RELAY_TIMEOUT_MS = 6000;
const TOMBSTONE_MS = 4000;

export interface MessageEvents {
  changed: void;
  contacts: void;
  error: string;
  presence: { id: string; online: boolean };
  typing: string;
}

export interface SendOptions {
  burnOnRead: boolean;
  ttlSecs: number | null;
}

export interface ViewHandle {
  text: string;
  sentAt: number;
  burnOnRead: boolean;
  expiresAt: number;
  commit(): Promise<void>;
  abort(): void;
}

export interface Tombstone {
  id: string;
  contactId: string;
  until: number;
}

export class MessageService extends Emitter<MessageEvents> {
  private readonly tombstones = new Map<string, Tombstone>();
  private readonly wsPending = new Map<string, number>();
  private readonly ackInFlight = new Set<string>();
  private readonly presence = new Map<string, boolean>();
  private readonly viewing = new Set<string>();
  private sweepTimer = 0;
  private outboxTimer = 0;
  private offFrame: (() => void) | null = null;
  private offState: (() => void) | null = null;
  private pulling = false;
  private watchIds: string[] = [];
  private lastTypingSent = 0;
  private started = false;

  constructor(
    private readonly identity: LoadedIdentity,
    private readonly api: ApiClient,
    private readonly ws: WsClient,
  ) {
    super();
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.offFrame = this.ws.on("frame", (frame) => {
      void this.onFrame(frame);
    });
    this.offState = this.ws.on("state", (state) => {
      if (state === "online") {
        void this.onOnline();
      }
    });
    this.sweepTimer = window.setInterval(() => {
      void this.sweep();
    }, SWEEP_MS);
    this.outboxTimer = window.setInterval(() => {
      void this.flushOutbox();
      void this.flushAcks();
    }, OUTBOX_RETRY_MS);
    document.addEventListener("visibilitychange", this.onVisible);
    await this.sweep();
    void this.onOnline();
  }

  stop(): void {
    this.started = false;
    window.clearInterval(this.sweepTimer);
    window.clearInterval(this.outboxTimer);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.offFrame?.();
    this.offState?.();
    for (const timer of this.wsPending.values()) {
      window.clearTimeout(timer);
    }
    this.wsPending.clear();
  }

  private readonly onVisible = (): void => {
    if (document.visibilityState === "visible") {
      void this.onOnline();
    }
  };

  private async onOnline(): Promise<void> {
    await this.ensurePrekeys();
    await this.pull();
    await this.flushOutbox();
    await this.flushAcks();
    this.sendWatch();
  }

  isPresent(contactId: string): boolean {
    return this.presence.get(contactId) === true;
  }

  watch(ids: string[]): void {
    this.watchIds = ids;
    this.sendWatch();
  }

  private sendWatch(): void {
    if (this.watchIds.length > 0) {
      this.ws.send({ type: "presence", watch: this.watchIds });
    }
  }

  sendTyping(contactId: string): void {
    const now = Date.now();
    if (now - this.lastTypingSent < 3000) {
      return;
    }
    this.lastTypingSent = now;
    this.ws.send({ type: "typing", to: contactId });
  }

  listTombstones(): Tombstone[] {
    const now = Date.now();
    for (const [id, stone] of this.tombstones) {
      if (stone.until <= now) {
        this.tombstones.delete(id);
      }
    }
    return [...this.tombstones.values()];
  }

  private addTombstone(id: string, contactId: string): void {
    this.tombstones.set(id, { id, contactId, until: Date.now() + TOMBSTONE_MS });
    window.setTimeout(() => this.emit("changed", undefined), TOMBSTONE_MS + 50);
  }

  async listInbox(): Promise<InboxRecord[]> {
    const all = await idbGetAll<InboxRecord>("inbox");
    return all.sort((a, b) => a.envelope.created_at - b.envelope.created_at);
  }

  async listOutgoing(): Promise<OutgoingRecord[]> {
    const all = await idbGetAll<OutgoingRecord>("outgoing");
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  async contacts(): Promise<Contact[]> {
    return listContacts();
  }

  private async ensurePrekeys(): Promise<void> {
    try {
      const count = await idbCount("opks");
      if (count >= OPK_LOW_WATER) {
        return;
      }
      const next = (await idbGet<number>("meta", "opkNext")) ?? 1;
      const batch = await generateOneTimePrekeys(OPK_BATCH, next);
      for (const key of batch.stored) {
        await idbPut("opks", key.id, key);
      }
      await idbPut("meta", "opkNext", next + OPK_BATCH);
      try {
        await this.api.uploadPrekeys(batch.wire);
      } catch (error) {
        if (!(error instanceof ApiError) || !error.retryable) {
          throw error;
        }
      }
    } catch (error) {
      this.emit("error", "prekey replenishment failed: " + describe(error));
    }
  }

  async pull(): Promise<void> {
    if (this.pulling) {
      return;
    }
    this.pulling = true;
    try {
      let cursor = (await idbGet<number>("meta", "cursor")) ?? 0;
      for (let round = 0; round < 20; round++) {
        const result = await this.api.pullEnvelopes(cursor);
        for (const envelope of result.envelopes) {
          await this.ingest(envelope);
        }
        for (const id of result.burnt) {
          await this.handleBurnt(id);
        }
        cursor = result.cursor;
        await idbPut("meta", "cursor", cursor);
        if (!result.more) {
          break;
        }
      }
    } catch (error) {
      if (!(error instanceof ApiError) || !error.retryable) {
        this.emit("error", "pull failed: " + describe(error));
      }
    } finally {
      this.pulling = false;
    }
  }

  private async ingest(envelope: WireEnvelope): Promise<void> {
    if (envelope.recipient_id !== this.identity.profile.id) {
      return;
    }
    if (this.tombstones.has(envelope.id)) {
      return;
    }
    const existing = await idbGet<InboxRecord>("inbox", envelope.id);
    if (existing) {
      return;
    }
    const expiresAt = envelope.created_at + (envelope.ttl_secs ?? UNOPENED_TTL_SECS);
    if (expiresAt <= nowSeconds()) {
      return;
    }
    const contact = await getContact(envelope.sender_id);
    if (contact) {
      const ok = await verifyEnvelopeSignature(envelope, fromBase64(contact.sigPubKey));
      if (!ok) {
        this.emit("error", "dropped an envelope with an invalid signature");
        return;
      }
    }
    const record: InboxRecord = {
      id: envelope.id,
      senderId: envelope.sender_id,
      envelope,
      receivedAt: nowSeconds(),
      expiresAt,
      keptPlain: null,
      viewedAt: null,
    };
    await idbPut("inbox", record.id, record);
    this.emit("changed", undefined);
  }

  async beginView(id: string): Promise<ViewHandle> {
    if (this.viewing.has(id)) {
      throw new Error("message is already open");
    }
    const record = await idbGet<InboxRecord>("inbox", id);
    if (!record) {
      throw new Error("message no longer exists");
    }
    const contact = await getContact(record.senderId);
    if (!contact) {
      throw new Error("add this sender as a contact to read the message");
    }
    this.viewing.add(id);
    let plain: Bytes;
    try {
      if (record.keptPlain) {
        plain = await openLocal(this.identity.vault, record.keptPlain, "in:" + id);
      } else {
        const opk = record.envelope.opk_id !== null ? await idbGet<OneTimePrekey>("opks", record.envelope.opk_id) : undefined;
        plain = await decryptEnvelope({
          envelope: record.envelope,
          recipientPrivate: this.identity.x25519.private,
          recipientPub: new Uint8Array(this.identity.x25519.publicRaw),
          opkPrivate: opk ? opk.private : null,
          opkPublic: opk ? new Uint8Array(opk.publicRaw) : null,
          senderSigPub: fromBase64(contact.sigPubKey),
        });
      }
    } catch (error) {
      this.viewing.delete(id);
      await this.discardInbox(record, true);
      throw new Error("message could not be decrypted: " + describe(error));
    }
    let payload;
    try {
      payload = decodePayload(plain);
    } catch (error) {
      zeroize(plain);
      this.viewing.delete(id);
      await this.discardInbox(record, true);
      throw new Error("message payload is malformed: " + describe(error));
    }
    let finished = false;
    const finish = (): void => {
      finished = true;
      this.viewing.delete(id);
    };
    return {
      text: payload.body,
      sentAt: payload.sentAt,
      burnOnRead: record.envelope.burn_on_read,
      expiresAt: record.expiresAt,
      commit: async () => {
        if (finished) {
          return;
        }
        finish();
        try {
          if (record.envelope.burn_on_read) {
            await this.discardInbox(record, false);
            await this.queueAck(record);
          } else {
            const firstView = record.viewedAt === null;
            if (!record.keptPlain) {
              const sealed = await sealLocal(this.identity.vault, plain, "in:" + id);
              await idbPut("inbox", id, { ...record, keptPlain: sealed, viewedAt: nowSeconds() });
              if (record.envelope.opk_id !== null) {
                await idbDelete("opks", record.envelope.opk_id);
              }
            }
            if (firstView) {
              await this.queueAck(record);
            }
          }
        } finally {
          zeroize(plain);
          this.emit("changed", undefined);
        }
      },
      abort: () => {
        if (finished) {
          return;
        }
        finish();
        zeroize(plain);
      },
    };
  }

  private async discardInbox(record: InboxRecord, ackServer: boolean): Promise<void> {
    await idbDelete("inbox", record.id);
    if (record.envelope.opk_id !== null) {
      await idbDelete("opks", record.envelope.opk_id);
    }
    if (record.keptPlain) {
      zeroize(record.keptPlain);
    }
    if (ackServer) {
      await this.queueAck(record);
    }
    this.emit("changed", undefined);
  }

  private async queueAck(record: InboxRecord): Promise<void> {
    const pending: PendingAck = { id: record.id, senderId: record.senderId, queuedAt: nowSeconds() };
    await idbPut("acks", pending.id, pending);
    void this.flushAcks();
  }

  private async flushAcks(): Promise<void> {
    const pending = await idbGetAll<PendingAck>("acks");
    for (const ack of pending) {
      if (this.ackInFlight.has(ack.id)) {
        continue;
      }
      this.ackInFlight.add(ack.id);
      if (this.ws.send({ type: "ack", id: ack.id })) {
        window.setTimeout(() => this.ackInFlight.delete(ack.id), 4000);
        continue;
      }
      try {
        await this.api.ackEnvelope(ack.id);
        await idbDelete("acks", ack.id);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          await idbDelete("acks", ack.id);
        }
      } finally {
        this.ackInFlight.delete(ack.id);
      }
    }
  }

  async openOwn(id: string): Promise<string> {
    const record = await idbGet<OutgoingRecord>("outgoing", id);
    if (!record) {
      throw new Error("message no longer exists");
    }
    const plain = await openLocal(this.identity.vault, record.sealed, "out:" + id);
    try {
      return decodePayload(plain).body;
    } finally {
      zeroize(plain);
    }
  }

  async send(contactId: string, text: string, options: SendOptions): Promise<string> {
    const contact = await getContact(contactId);
    if (!contact) {
      throw new Error("unknown contact");
    }
    const record = await this.build(contact, encodePayload(text), options, null);
    await idbPut("outgoing", record.id, record);
    this.emit("changed", undefined);
    void this.transmit(record);
    return record.id;
  }

  private async fetchOpk(contact: Contact): Promise<{ id: number; key: Uint8Array } | null> {
    try {
      const bundle = await this.api.fetchBundle(contact.handle);
      const fresh = await contactFromServerBundle(bundle);
      if (fresh.id !== contact.id || fresh.pubKey !== contact.pubKey || fresh.sigPubKey !== contact.sigPubKey) {
        throw new Error("the keys published for " + contact.handle + " changed; remove and re-pair the contact");
      }
      if (!bundle.opk) {
        return null;
      }
      const key = fromBase64(bundle.opk.key);
      if (key.length !== 32) {
        return null;
      }
      return { id: bundle.opk.id, key };
    } catch (error) {
      if (error instanceof ApiError) {
        return null;
      }
      throw error;
    }
  }

  private async build(contact: Contact, plaintext: Bytes, options: SendOptions, previous: OutgoingRecord | null): Promise<OutgoingRecord> {
    const opk = await this.fetchOpk(contact);
    const now = nowSeconds();
    const envelope = await encryptEnvelope({
      senderId: this.identity.profile.id,
      signKey: this.identity.ed25519.private,
      recipientId: contact.id,
      recipientPub: fromBase64(contact.pubKey),
      opk,
      plaintext,
      burnOnRead: options.burnOnRead,
      ttlSecs: options.burnOnRead ? null : options.ttlSecs,
      now,
    });
    const sealed = await sealLocal(this.identity.vault, plaintext, "out:" + envelope.id);
    zeroize(plaintext);
    return {
      id: envelope.id,
      contactId: contact.id,
      sealed,
      envelope,
      status: "queued",
      burnOnRead: options.burnOnRead,
      ttlSecs: options.burnOnRead ? null : options.ttlSecs,
      createdAt: previous ? previous.createdAt : now,
      expiresAt: now + (options.burnOnRead ? UNOPENED_TTL_SECS : (options.ttlSecs ?? UNOPENED_TTL_SECS)),
    };
  }

  private async rebuild(record: OutgoingRecord): Promise<OutgoingRecord | null> {
    const contact = await getContact(record.contactId);
    if (!contact) {
      await idbDelete("outgoing", record.id);
      return null;
    }
    const plain = await openLocal(this.identity.vault, record.sealed, "out:" + record.id);
    const next = await this.build(contact, plain, { burnOnRead: record.burnOnRead, ttlSecs: record.ttlSecs }, record);
    await idbDelete("outgoing", record.id);
    await idbPut("outgoing", next.id, next);
    this.emit("changed", undefined);
    return next;
  }

  private async setStatus(id: string, status: OutgoingRecord["status"]): Promise<void> {
    const record = await idbGet<OutgoingRecord>("outgoing", id);
    if (!record || record.status === "burnt") {
      return;
    }
    if (record.status === "delivered" && status === "sent") {
      return;
    }
    await idbPut("outgoing", id, { ...record, status });
    this.emit("changed", undefined);
  }

  private async transmit(initial: OutgoingRecord): Promise<void> {
    let record: OutgoingRecord | null = initial;
    if (record.envelope && nowSeconds() - record.envelope.created_at > ENVELOPE_FRESH_SECS) {
      try {
        record = await this.rebuild(record);
      } catch (error) {
        this.emit("error", "re-encryption failed: " + describe(error));
        return;
      }
    }
    if (!record || !record.envelope || record.status !== "queued") {
      return;
    }
    const envelope = record.envelope;
    const id = record.id;
    if (this.ws.send({ type: "msg", envelope })) {
      window.clearTimeout(this.wsPending.get(id));
      this.wsPending.set(
        id,
        window.setTimeout(() => {
          this.wsPending.delete(id);
          void this.viaRest(id, envelope);
        }, WS_RELAY_TIMEOUT_MS),
      );
      return;
    }
    await this.viaRest(id, envelope);
  }

  private async viaRest(id: string, envelope: WireEnvelope): Promise<void> {
    const current = await idbGet<OutgoingRecord>("outgoing", id);
    if (!current || current.status !== "queued") {
      return;
    }
    try {
      const result = await this.api.postEnvelope(envelope);
      await this.setStatus(id, result.delivered_live ? "delivered" : "sent");
    } catch (error) {
      if (error instanceof ApiError && error.code === "duplicate") {
        await this.setStatus(id, "sent");
        return;
      }
      if (error instanceof ApiError && !error.retryable) {
        await this.failOutgoing(id, error.code);
      }
    }
  }

  private async failOutgoing(id: string, code: string): Promise<void> {
    const record = await idbGet<OutgoingRecord>("outgoing", id);
    await idbDelete("outgoing", id);
    if (record) {
      this.addTombstone(id, record.contactId);
    }
    this.emit("error", "message rejected by server: " + code);
    this.emit("changed", undefined);
  }

  private async flushOutbox(): Promise<void> {
    const records = await this.listOutgoing();
    for (const record of records) {
      if (record.status === "queued") {
        await this.transmit(record);
      }
    }
  }

  async retract(id: string): Promise<void> {
    const record = await idbGet<OutgoingRecord>("outgoing", id);
    if (!record) {
      return;
    }
    try {
      await this.api.retractEnvelope(id);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) {
        throw error;
      }
    }
    await idbDelete("outgoing", id);
    this.addTombstone(id, record.contactId);
    this.emit("changed", undefined);
  }

  private async handleBurnt(id: string): Promise<void> {
    const outgoing = await idbGet<OutgoingRecord>("outgoing", id);
    if (outgoing) {
      if (outgoing.burnOnRead) {
        await idbDelete("outgoing", id);
        this.addTombstone(id, outgoing.contactId);
      } else {
        await idbPut("outgoing", id, { ...outgoing, status: "delivered" });
      }
      this.emit("changed", undefined);
    } else {
      const inbound = await idbGet<InboxRecord>("inbox", id);
      if (inbound) {
        await idbDelete("inbox", id);
        this.addTombstone(id, inbound.senderId);
        this.emit("changed", undefined);
      }
    }
    if (!this.ws.send({ type: "burnt_ack", id })) {
      try {
        await this.api.clearBurnt(id);
      } catch {
        return;
      }
    }
  }

  private async onFrame(frame: ServerFrame): Promise<void> {
    switch (frame.type) {
      case "auth_ok":
        return;
      case "msg": {
        const envelope = frame["envelope"] as WireEnvelope | undefined;
        if (envelope && typeof envelope.id === "string") {
          await this.ingest(envelope);
        }
        return;
      }
      case "msg_ok": {
        const id = frame["id"];
        if (typeof id === "string") {
          window.clearTimeout(this.wsPending.get(id));
          this.wsPending.delete(id);
          await this.setStatus(id, frame["delivered_live"] === true ? "delivered" : "sent");
        }
        return;
      }
      case "ack_ok": {
        const id = frame["id"];
        if (typeof id === "string") {
          this.ackInFlight.delete(id);
          await idbDelete("acks", id);
        }
        return;
      }
      case "burnt": {
        const id = frame["id"];
        if (typeof id === "string") {
          await this.handleBurnt(id);
        }
        return;
      }
      case "presence": {
        const id = frame["user_id"];
        if (typeof id === "string") {
          const online = frame["online"] === true;
          this.presence.set(id, online);
          this.emit("presence", { id, online });
        }
        return;
      }
      case "typing": {
        const from = frame["from"];
        if (typeof from === "string") {
          this.emit("typing", from);
        }
        return;
      }
      case "error": {
        const code = typeof frame["code"] === "string" ? frame["code"] : "unknown";
        const id = frame["id"];
        if (typeof id === "string") {
          window.clearTimeout(this.wsPending.get(id));
          this.wsPending.delete(id);
          if (code === "duplicate") {
            await this.setStatus(id, "sent");
          } else if (code === "unknown_recipient" || code === "invalid_envelope" || code === "bad_envelope_signature" || code === "too_large") {
            await this.failOutgoing(id, code);
          }
        } else if (code !== "rate_limited") {
          this.emit("error", "server: " + code);
        }
        return;
      }
      default:
        return;
    }
  }

  private async sweep(): Promise<void> {
    const now = nowSeconds();
    let changed = false;
    for (const record of await this.listOutgoing()) {
      if (record.expiresAt <= now) {
        await idbDelete("outgoing", record.id);
        zeroize(record.sealed);
        this.addTombstone(record.id, record.contactId);
        changed = true;
      }
    }
    for (const record of await this.listInbox()) {
      if (record.expiresAt <= now && !this.viewing.has(record.id)) {
        await this.discardInbox(record, false);
        this.addTombstone(record.id, record.senderId);
        changed = true;
      }
    }
    if (changed) {
      this.emit("changed", undefined);
    }
  }

  async learnContactFromServer(handle: string): Promise<Contact> {
    const bundle = await this.api.fetchBundle(handle);
    const contact = await contactFromServerBundle(bundle);
    if (contact.id === this.identity.profile.id) {
      throw new Error("that is your own handle");
    }
    await saveContact(contact);
    this.emit("contacts", undefined);
    return contact;
  }

  async addContact(contact: Contact): Promise<void> {
    if (contact.id === this.identity.profile.id) {
      throw new Error("that is your own contact bundle");
    }
    await saveContact(contact);
    this.emit("contacts", undefined);
    this.emit("changed", undefined);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
