import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../src/services/api-client";
import { decodePayload, decryptEnvelope, encodePayload, encryptEnvelope } from "../src/crypto/e2ee";
import { generateOneTimePrekeys, prepareIdentity, signBytes, type IdentityDraft } from "../src/crypto/identity";
import { fromBase64, toBase64, utf8 } from "../src/util/bytes";
import type { OneTimePrekey, WireEnvelope } from "../src/types";

const base = process.env["VEIL_SERVER_URL"] ?? "";

interface Account {
  draft: IdentityDraft;
  handle: string;
  api: ApiClient;
  opks: OneTimePrekey[];
}

async function createAccount(handle: string): Promise<Account> {
  const draft = await prepareIdentity(false);
  const api = new ApiClient({ id: draft.id, signKey: draft.ed25519.private }, base);
  const batch = await generateOneTimePrekeys(3, 1);
  const result = await api.register({ id: draft.id, signKey: draft.ed25519.private }, {
    pubKey: toBase64(new Uint8Array(draft.x25519.publicRaw)),
    sigPubKey: toBase64(new Uint8Array(draft.ed25519.publicRaw)),
    handle,
    prekeys: batch.wire,
  });
  expect(result.id).toBe(draft.id);
  return { draft, handle, api, opks: batch.stored };
}

interface Frame {
  type: string;
  [key: string]: unknown;
}

class TestSocket {
  private readonly socket: WebSocket;
  private readonly queue: Frame[] = [];
  private waiters: Array<(frame: Frame) => void> = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(frame);
      } else {
        this.queue.push(frame);
      }
    };
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.onopen = () => resolve();
      this.socket.onerror = () => reject(new Error("websocket error"));
    });
  }

  next(type: string, timeoutMs = 5000): Promise<Frame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for " + type)), timeoutMs);
      const consume = (frame: Frame): void => {
        if (frame.type === type) {
          clearTimeout(timer);
          resolve(frame);
        } else {
          this.waiters.push(consume);
        }
      };
      const queued = this.queue.findIndex((f) => f.type === type);
      if (queued >= 0) {
        clearTimeout(timer);
        resolve(this.queue.splice(queued, 1)[0] as Frame);
        return;
      }
      this.waiters.push(consume);
    });
  }

  send(frame: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }
}

async function connect(account: Account): Promise<TestSocket> {
  const url = base.replace(/^http/, "ws") + "/ws";
  const socket = new TestSocket(url);
  await socket.opened();
  const challenge = await socket.next("challenge");
  const nonce = String(challenge["nonce"]);
  const signature = await signBytes(account.draft.ed25519.private, utf8("VEIL-WS-AUTH|" + nonce + "|" + account.draft.id));
  socket.send({
    type: "auth",
    user_id: account.draft.id,
    pub_key: toBase64(new Uint8Array(account.draft.x25519.publicRaw)),
    sig_pub_key: toBase64(new Uint8Array(account.draft.ed25519.publicRaw)),
    signature: toBase64(signature),
  });
  await socket.next("auth_ok");
  return socket;
}

async function openEnvelope(recipient: Account, envelope: WireEnvelope, sender: Account): Promise<string> {
  const opk = envelope.opk_id === null ? null : recipient.opks.find((k) => k.id === envelope.opk_id) ?? null;
  const plain = await decryptEnvelope({
    envelope,
    recipientPrivate: recipient.draft.x25519.private,
    recipientPub: new Uint8Array(recipient.draft.x25519.publicRaw),
    opkPrivate: opk ? opk.private : null,
    opkPublic: opk ? new Uint8Array(opk.publicRaw) : null,
    senderSigPub: new Uint8Array(sender.draft.ed25519.publicRaw),
  });
  return decodePayload(plain).body;
}

async function seal(sender: Account, recipient: Account, text: string, burn: boolean, ttl: number | null): Promise<WireEnvelope> {
  const bundle = await sender.api.fetchBundle(recipient.handle);
  expect(bundle.id).toBe(recipient.draft.id);
  return encryptEnvelope({
    senderId: sender.draft.id,
    signKey: sender.draft.ed25519.private,
    recipientId: recipient.draft.id,
    recipientPub: fromBase64(bundle.pub_key),
    opk: bundle.opk ? { id: bundle.opk.id, key: fromBase64(bundle.opk.key) } : null,
    plaintext: encodePayload(text),
    burnOnRead: burn,
    ttlSecs: ttl,
  });
}

describe.skipIf(base === "")("live veilserver", () => {
  const suffix = Math.random().toString(36).slice(2, 8);

  it("serves meta and health", async () => {
    const api = new ApiClient(null, base);
    const meta = await api.meta();
    expect(meta.name).toBe("veilserver");
    expect(meta.protocol).toBe(1);
    const health = await fetch(base + "/healthz");
    expect(health.status).toBe(200);
    expect(health.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(health.headers.get("permissions-policy")).toContain("display-capture=()");
    expect(health.headers.get("strict-transport-security")).toContain("max-age=");
  });

  it("registers, rejects duplicates, relays over REST and burns on ack", async () => {
    const alice = await createAccount("alice-" + suffix);
    const bob = await createAccount("bob-" + suffix);

    await expect(createAccount("alice-" + suffix)).rejects.toMatchObject({ code: "handle_taken" });

    const envelope = await seal(alice, bob, "first burn message", true, null);
    const posted = await alice.api.postEnvelope(envelope);
    expect(posted.delivered_live).toBe(false);
    await expect(alice.api.postEnvelope(envelope)).rejects.toMatchObject({ code: "duplicate" });

    const pulled = await bob.api.pullEnvelopes(0);
    expect(pulled.envelopes.length).toBe(1);
    const received = pulled.envelopes[0] as WireEnvelope;
    expect(received.ciphertext).toBe(envelope.ciphertext);
    expect(await openEnvelope(bob, received, alice)).toBe("first burn message");

    const again = await bob.api.pullEnvelopes(pulled.cursor);
    expect(again.envelopes.length).toBe(0);

    await bob.api.ackEnvelope(received.id);
    await expect(bob.api.ackEnvelope(received.id)).rejects.toMatchObject({ status: 404 });
    const afterAck = await bob.api.pullEnvelopes(0);
    expect(afterAck.envelopes.length).toBe(0);

    const senderView = await alice.api.pullEnvelopes(0);
    expect(senderView.burnt).toContain(received.id);
    await alice.api.clearBurnt(received.id);
    const cleared = await alice.api.pullEnvelopes(0);
    expect(cleared.burnt).not.toContain(received.id);
  });

  it("rejects forged, stale and unauthenticated requests", async () => {
    const alice = await createAccount("carol-" + suffix);
    const bob = await createAccount("dave-" + suffix);
    const envelope = await seal(alice, bob, "tamper me", true, null);
    const forged: WireEnvelope = { ...envelope, ciphertext: toBase64(new Uint8Array(64).fill(7)) };
    await expect(alice.api.postEnvelope(forged)).rejects.toMatchObject({ code: "bad_envelope_signature" });

    const anonymous = new ApiClient(null, base);
    await expect(anonymous.pullEnvelopes(0)).rejects.toBeInstanceOf(ApiError);

    const response = await fetch(base + "/api/v1/envelopes?since=0");
    expect(response.status).toBe(401);

    const impostor = new ApiClient({ id: alice.draft.id, signKey: bob.draft.ed25519.private }, base);
    await expect(impostor.pullEnvelopes(0)).rejects.toMatchObject({ code: "bad_signature" });
  });

  it("supports sender retraction", async () => {
    const alice = await createAccount("erin-" + suffix);
    const bob = await createAccount("frank-" + suffix);
    const envelope = await seal(alice, bob, "take it back", false, 60);
    await alice.api.postEnvelope(envelope);
    await expect(bob.api.retractEnvelope(envelope.id)).rejects.toMatchObject({ status: 404 });
    await alice.api.retractEnvelope(envelope.id);
    const pulled = await bob.api.pullEnvelopes(0);
    expect(pulled.envelopes.length).toBe(0);
  });

  it("relays live over websocket and propagates the burn", async () => {
    const alice = await createAccount("gina-" + suffix);
    const bob = await createAccount("hank-" + suffix);
    const aliceSocket = await connect(alice);
    const bobSocket = await connect(bob);

    bobSocket.send({ type: "ping" });
    await bobSocket.next("pong");

    aliceSocket.send({ type: "presence", watch: [bob.draft.id] });
    const presence = await aliceSocket.next("presence");
    expect(presence["online"]).toBe(true);

    const envelope = await seal(alice, bob, "live and burning", true, null);
    aliceSocket.send({ type: "msg", envelope });
    const ok = await aliceSocket.next("msg_ok");
    expect(ok["delivered_live"]).toBe(true);

    const live = await bobSocket.next("msg");
    const relayed = live["envelope"] as WireEnvelope;
    expect(await openEnvelope(bob, relayed, alice)).toBe("live and burning");

    bobSocket.send({ type: "ack", id: relayed.id });
    await bobSocket.next("ack_ok");
    const burnt = await aliceSocket.next("burnt");
    expect(burnt["id"]).toBe(relayed.id);
    aliceSocket.send({ type: "burnt_ack", id: relayed.id });

    const gone = await bob.api.pullEnvelopes(0);
    expect(gone.envelopes.length).toBe(0);

    bobSocket.close();
    aliceSocket.close();
  });

  it("refuses websocket authentication with a wrong signature", async () => {
    const alice = await createAccount("ivy-" + suffix);
    const url = base.replace(/^http/, "ws") + "/ws";
    const socket = new TestSocket(url);
    await socket.opened();
    await socket.next("challenge");
    const signature = await signBytes(alice.draft.ed25519.private, utf8("VEIL-WS-AUTH|bogus|" + alice.draft.id));
    socket.send({
      type: "auth",
      user_id: alice.draft.id,
      pub_key: toBase64(new Uint8Array(alice.draft.x25519.publicRaw)),
      sig_pub_key: toBase64(new Uint8Array(alice.draft.ed25519.publicRaw)),
      signature: toBase64(signature),
    });
    const failure = await socket.next("error");
    expect(failure["code"]).toBe("auth_failed");
    socket.close();
  });
});
