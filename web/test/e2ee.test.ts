import { describe, expect, it } from "vitest";
import { PAYLOAD_BUCKETS, decodePayload, decryptEnvelope, encodePayload, encryptEnvelope, openLocal, sealLocal, verifyEnvelopeSignature } from "../src/crypto/e2ee";
import { base32Lower, createBackupVault, deriveUserId, discardDraft, openBackupVault, prepareIdentity, suggestHandle, validHandle } from "../src/crypto/identity";
import { fromBase64, toBase64, utf8, fromUtf8 } from "../src/util/bytes";

async function keyPair(name: "X25519" | "Ed25519") {
  const usages: KeyUsage[] = name === "X25519" ? ["deriveBits"] : ["sign", "verify"];
  const pair = (await crypto.subtle.generateKey({ name }, false, usages)) as CryptoKeyPair;
  return { private: pair.privateKey, publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

async function setup() {
  const aliceX = await keyPair("X25519");
  const aliceEd = await keyPair("Ed25519");
  const bobX = await keyPair("X25519");
  const bobEd = await keyPair("Ed25519");
  const opk = await keyPair("X25519");
  const aliceId = await deriveUserId(aliceX.publicRaw, aliceEd.publicRaw);
  const bobId = await deriveUserId(bobX.publicRaw, bobEd.publicRaw);
  return { aliceX, aliceEd, bobX, bobEd, opk, aliceId, bobId };
}

describe("payload framing", () => {
  it("pads to the next bucket and round-trips unicode", () => {
    const small = encodePayload("hi \u{1F525}", 1700000000);
    expect(small.length).toBe(PAYLOAD_BUCKETS[0]);
    expect(decodePayload(small)).toEqual({ v: 1, body: "hi \u{1F525}", sentAt: 1700000000 });
    const medium = encodePayload("x".repeat(600), 1);
    expect(medium.length).toBe(PAYLOAD_BUCKETS[1]);
  });

  it("rejects empty and oversized bodies", () => {
    expect(() => encodePayload("")).toThrow();
    expect(() => encodePayload("x".repeat(4001))).toThrow();
  });

  it("rejects corrupt frames", () => {
    expect(() => decodePayload(new Uint8Array([0, 0]))).toThrow();
    const bad = new Uint8Array(16);
    new DataView(bad.buffer).setUint32(0, 9999, false);
    expect(() => decodePayload(bad)).toThrow();
  });
});

describe("envelope encryption", () => {
  it("round-trips with a one-time prekey and verifies the signature", async () => {
    const s = await setup();
    const plaintext = encodePayload("meet at the old bridge", 1700000000);
    const envelope = await encryptEnvelope({
      senderId: s.aliceId,
      signKey: s.aliceEd.private,
      recipientId: s.bobId,
      recipientPub: s.bobX.publicRaw,
      opk: { id: 7, key: s.opk.publicRaw },
      plaintext,
      burnOnRead: true,
      ttlSecs: null,
    });
    expect(envelope.opk_id).toBe(7);
    expect(await verifyEnvelopeSignature(envelope, s.aliceEd.publicRaw)).toBe(true);
    expect(await verifyEnvelopeSignature(envelope, s.bobEd.publicRaw)).toBe(false);
    expect(fromBase64(envelope.ciphertext).length).toBe(12 + plaintext.length + 16);
    expect(Buffer.from(fromBase64(envelope.ciphertext)).toString("latin1")).not.toContain("old bridge");

    const decrypted = await decryptEnvelope({
      envelope,
      recipientPrivate: s.bobX.private,
      recipientPub: s.bobX.publicRaw,
      opkPrivate: s.opk.private,
      opkPublic: s.opk.publicRaw,
      senderSigPub: s.aliceEd.publicRaw,
    });
    expect(decodePayload(decrypted).body).toBe("meet at the old bridge");
  });

  it("round-trips without a one-time prekey", async () => {
    const s = await setup();
    const envelope = await encryptEnvelope({
      senderId: s.aliceId,
      signKey: s.aliceEd.private,
      recipientId: s.bobId,
      recipientPub: s.bobX.publicRaw,
      opk: null,
      plaintext: encodePayload("no prekey"),
      burnOnRead: false,
      ttlSecs: 300,
    });
    expect(envelope.opk_id).toBeNull();
    expect(envelope.ttl_secs).toBe(300);
    const decrypted = await decryptEnvelope({
      envelope,
      recipientPrivate: s.bobX.private,
      recipientPub: s.bobX.publicRaw,
      opkPrivate: null,
      opkPublic: null,
      senderSigPub: s.aliceEd.publicRaw,
    });
    expect(decodePayload(decrypted).body).toBe("no prekey");
  });

  it("fails on tampering, wrong keys and metadata changes", async () => {
    const s = await setup();
    const envelope = await encryptEnvelope({
      senderId: s.aliceId,
      signKey: s.aliceEd.private,
      recipientId: s.bobId,
      recipientPub: s.bobX.publicRaw,
      opk: { id: 1, key: s.opk.publicRaw },
      plaintext: encodePayload("secret"),
      burnOnRead: true,
      ttlSecs: null,
    });
    const params = {
      recipientPrivate: s.bobX.private,
      recipientPub: s.bobX.publicRaw,
      opkPrivate: s.opk.private,
      opkPublic: s.opk.publicRaw,
      senderSigPub: s.aliceEd.publicRaw,
    };

    const flipped = fromBase64(envelope.ciphertext);
    flipped[20] = (flipped[20] ?? 0) ^ 1;
    await expect(decryptEnvelope({ ...params, envelope: { ...envelope, ciphertext: toBase64(flipped) } })).rejects.toThrow();

    await expect(decryptEnvelope({ ...params, envelope: { ...envelope, burn_on_read: false } })).rejects.toThrow();
    await expect(decryptEnvelope({ ...params, envelope: { ...envelope, created_at: envelope.created_at + 1 } })).rejects.toThrow();

    const other = await keyPair("X25519");
    await expect(decryptEnvelope({ ...params, envelope, opkPrivate: other.private, opkPublic: other.publicRaw })).rejects.toThrow();
    await expect(decryptEnvelope({ ...params, envelope, opkPrivate: null, opkPublic: null })).rejects.toThrow();
    await expect(decryptEnvelope({ ...params, envelope, senderSigPub: s.bobEd.publicRaw })).rejects.toThrow();
  });

  it("uses a fresh ephemeral key and iv for every message", async () => {
    const s = await setup();
    const make = () =>
      encryptEnvelope({
        senderId: s.aliceId,
        signKey: s.aliceEd.private,
        recipientId: s.bobId,
        recipientPub: s.bobX.publicRaw,
        opk: null,
        plaintext: encodePayload("same text"),
        burnOnRead: true,
        ttlSecs: null,
      });
    const a = await make();
    const b = await make();
    expect(a.ephem_pub).not.toBe(b.ephem_pub);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.id).not.toBe(b.id);
  });
});

describe("local sealing", () => {
  it("round-trips and binds the associated data", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const sealed = await sealLocal(key, utf8("local copy"), "out:abc");
    expect(fromUtf8(await openLocal(key, sealed, "out:abc"))).toBe("local copy");
    await expect(openLocal(key, sealed, "out:other")).rejects.toThrow();
  });
});

describe("identity", () => {
  it("derives stable ids and valid handles", async () => {
    const x = new Uint8Array(32).fill(1);
    const ed = new Uint8Array(32).fill(2);
    const id = await deriveUserId(x, ed);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await deriveUserId(x, ed)).toBe(id);
    const handle = await suggestHandle(x, ed);
    expect(validHandle(handle)).toBe(true);
    expect(handle.startsWith("veil-")).toBe(true);
    expect(base32Lower(new Uint8Array([0xff, 0x00]))).toBe("74aa");
    expect(validHandle("ab")).toBe(false);
    expect(validHandle("Has Space")).toBe(false);
  });

  it("creates non-extractable keys and restores from an encrypted vault", async () => {
    const draft = await prepareIdentity(true);
    expect(draft.x25519.private.extractable).toBe(false);
    expect(draft.ed25519.private.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", draft.ed25519.private)).rejects.toThrow();
    const vault = await createBackupVault("correct horse battery staple", draft, "veil-test");
    expect(vault.iter).toBe(600000);
    const restored = await openBackupVault("correct horse battery staple", vault);
    expect(restored.id).toBe(draft.id);
    expect(restored.handle).toBe("veil-test");
    expect(restored.x25519.private.extractable).toBe(false);
    await expect(openBackupVault("wrong password entirely", vault)).rejects.toThrow();

    const message = utf8("signed by restored key");
    const signature = await crypto.subtle.sign("Ed25519", restored.ed25519.private, message);
    const verifyKey = await crypto.subtle.importKey("raw", restored.ed25519.publicRaw, { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify("Ed25519", verifyKey, signature, message)).toBe(true);
    discardDraft(draft);
    expect(draft.backupMaterial).toBeNull();
  }, 60000);

  it("refuses short backup passwords", async () => {
    const draft = await prepareIdentity(true);
    await expect(createBackupVault("short", draft, "veil-test")).rejects.toThrow();
    discardDraft(draft);
  });
});
