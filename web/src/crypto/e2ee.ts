import { concat, fromBase64, fromUtf8, nowSeconds, randomBytes, randomUuid, sha256, toBase64, utf8, zeroize, type Bytes } from "../util/bytes";
import type { PayloadV1, WireEnvelope } from "../types";

export const PAYLOAD_BUCKETS = [256, 1024, 4096, 16384, 65536];
export const MAX_BODY_CHARS = 4000;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export interface OneTimeKeyRef {
  id: number;
  key: Uint8Array;
}

export interface EncryptParams {
  senderId: string;
  signKey: CryptoKey;
  recipientId: string;
  recipientPub: Uint8Array;
  opk: OneTimeKeyRef | null;
  plaintext: Uint8Array;
  burnOnRead: boolean;
  ttlSecs: number | null;
  now?: number;
  id?: string;
}

export interface DecryptParams {
  envelope: WireEnvelope;
  recipientPrivate: CryptoKey;
  recipientPub: Uint8Array;
  opkPrivate: CryptoKey | null;
  opkPublic: Uint8Array | null;
  senderSigPub: Uint8Array;
}

export function signingMessage(envelope: WireEnvelope): Bytes {
  const text = [
    "VEIL-ENV-1",
    envelope.id,
    envelope.sender_id,
    envelope.recipient_id,
    envelope.ciphertext,
    envelope.ephem_pub,
    envelope.burn_on_read ? "1" : "0",
    String(envelope.ttl_secs ?? 0),
    String(envelope.created_at),
  ].join("|");
  return utf8(text);
}

function aadFor(envelope: WireEnvelope): Bytes {
  const text = [
    "VEIL-AAD-1",
    envelope.id,
    envelope.sender_id,
    envelope.recipient_id,
    envelope.ephem_pub,
    envelope.burn_on_read ? "1" : "0",
    String(envelope.ttl_secs ?? 0),
    String(envelope.created_at),
  ].join("|");
  return utf8(text);
}

export function encodePayload(body: string, sentAt: number = nowSeconds()): Bytes {
  if (body.length === 0 || body.length > MAX_BODY_CHARS) {
    throw new RangeError("message body length out of range");
  }
  const payload: PayloadV1 = { v: 1, body, sentAt };
  const json = utf8(JSON.stringify(payload));
  const needed = json.length + 4;
  const bucket = PAYLOAD_BUCKETS.find((size) => size >= needed);
  if (bucket === undefined) {
    throw new RangeError("message too large");
  }
  const out = new Uint8Array(bucket);
  new DataView(out.buffer).setUint32(0, json.length, false);
  out.set(json, 4);
  zeroize(json);
  return out;
}

export function decodePayload(framed: Uint8Array): PayloadV1 {
  if (framed.length < 4) {
    throw new RangeError("payload truncated");
  }
  const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(0, false);
  if (length > framed.length - 4) {
    throw new RangeError("payload length invalid");
  }
  const parsed = JSON.parse(fromUtf8(framed.subarray(4, 4 + length))) as Partial<PayloadV1>;
  if (parsed.v !== 1 || typeof parsed.body !== "string" || typeof parsed.sentAt !== "number") {
    throw new TypeError("payload schema invalid");
  }
  return { v: 1, body: parsed.body, sentAt: parsed.sentAt };
}

async function importX25519Public(raw: Uint8Array): Promise<CryptoKey> {
  const copy = new Uint8Array(raw.length);
  copy.set(raw);
  return crypto.subtle.importKey("raw", copy, { name: "X25519" }, false, []);
}

async function deriveMessageKey(
  dhShared: Uint8Array[],
  ephemPub: Uint8Array,
  recipientPub: Uint8Array,
  opkPub: Uint8Array | null,
  senderId: string,
  recipientId: string,
): Promise<CryptoKey> {
  const ikm = concat(...dhShared);
  const salt = await sha256(concat(utf8("VEIL-E2EE-1"), ephemPub, recipientPub, opkPub ?? new Uint8Array(0)));
  const info = utf8("VEIL-MSG-KEY|" + senderId + "|" + recipientId);
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  zeroize(ikm, salt);
  for (const part of dhShared) {
    zeroize(part);
  }
  return key;
}

export async function encryptEnvelope(params: EncryptParams): Promise<WireEnvelope> {
  const ephemeral = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  if (!("privateKey" in ephemeral)) {
    throw new Error("ephemeral key generation failed");
  }
  const ephemPub = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const recipientKey = await importX25519Public(params.recipientPub);
  const shared: Uint8Array[] = [new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: recipientKey }, ephemeral.privateKey, 256))];
  let opkPub: Uint8Array | null = null;
  if (params.opk) {
    const opkKey = await importX25519Public(params.opk.key);
    shared.push(new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: opkKey }, ephemeral.privateKey, 256)));
    opkPub = params.opk.key;
  }
  const aesKey = await deriveMessageKey(shared, ephemPub, params.recipientPub, opkPub, params.senderId, params.recipientId);

  const base: WireEnvelope = {
    id: params.id ?? randomUuid(),
    sender_id: params.senderId,
    recipient_id: params.recipientId,
    ciphertext: "",
    ephem_pub: toBase64(ephemPub),
    signature: "",
    burn_on_read: params.burnOnRead,
    ttl_secs: params.ttlSecs,
    created_at: params.now ?? nowSeconds(),
    opk_id: params.opk ? params.opk.id : null,
  };
  const iv = randomBytes(GCM_IV_BYTES);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadFor(base), tagLength: GCM_TAG_BYTES * 8 }, aesKey, copyBytes(params.plaintext)),
  );
  base.ciphertext = toBase64(concat(iv, sealed));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", params.signKey, signingMessage(base)));
  base.signature = toBase64(signature);
  zeroize(sealed);
  return base;
}

function copyBytes(source: Uint8Array): Bytes {
  const out = new Uint8Array(source.length);
  out.set(source);
  return out;
}

export async function verifyEnvelopeSignature(envelope: WireEnvelope, senderSigPub: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", copyBytes(senderSigPub), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, fromBase64(envelope.signature), signingMessage(envelope));
  } catch {
    return false;
  }
}

export async function decryptEnvelope(params: DecryptParams): Promise<Bytes> {
  const { envelope } = params;
  if (!(await verifyEnvelopeSignature(envelope, params.senderSigPub))) {
    throw new Error("envelope signature invalid");
  }
  const ephemPub = fromBase64(envelope.ephem_pub);
  if (ephemPub.length !== 32) {
    throw new Error("ephemeral key length invalid");
  }
  const ephemKey = await importX25519Public(ephemPub);
  const shared: Uint8Array[] = [new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: ephemKey }, params.recipientPrivate, 256))];
  let opkPub: Uint8Array | null = null;
  if (envelope.opk_id !== null) {
    if (!params.opkPrivate || !params.opkPublic) {
      throw new Error("one-time prekey unavailable");
    }
    shared.push(new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: ephemKey }, params.opkPrivate, 256)));
    opkPub = params.opkPublic;
  }
  const aesKey = await deriveMessageKey(shared, ephemPub, params.recipientPub, opkPub, envelope.sender_id, envelope.recipient_id);
  const blob = fromBase64(envelope.ciphertext);
  if (blob.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error("ciphertext too short");
  }
  const iv = blob.slice(0, GCM_IV_BYTES);
  const body = blob.slice(GCM_IV_BYTES);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadFor(envelope), tagLength: GCM_TAG_BYTES * 8 }, aesKey, body);
  return new Uint8Array(plain);
}

export async function sealLocal(vault: CryptoKey, plaintext: Uint8Array, aad: string): Promise<ArrayBuffer> {
  const iv = randomBytes(GCM_IV_BYTES);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, vault, copyBytes(plaintext)));
  return concat(iv, sealed).buffer;
}

export async function openLocal(vault: CryptoKey, sealed: ArrayBuffer, aad: string): Promise<Bytes> {
  const blob = new Uint8Array(sealed);
  const iv = blob.slice(0, GCM_IV_BYTES);
  const body = blob.slice(GCM_IV_BYTES);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, vault, body));
}
