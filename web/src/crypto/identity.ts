import { concat, fromBase64, randomBytes, sha256, toBase64, toHex, utf8, zeroize, fromUtf8, nowSeconds, type Bytes } from "../util/bytes";
import { idbGet, idbPut } from "../storage/store";
import type { OneTimePrekey, Profile, StoredKeyPair } from "../types";

export const PBKDF2_ITERATIONS = 600_000;
export const VAULT_AAD = "VEIL-VAULT-1";
export const OPK_LOW_WATER = 40;
export const OPK_BATCH = 60;

export interface LoadedIdentity {
  profile: Profile;
  x25519: StoredKeyPair;
  ed25519: StoredKeyPair;
  vault: CryptoKey;
}

export interface IdentityDraft {
  id: string;
  suggestedHandle: string;
  x25519: StoredKeyPair;
  ed25519: StoredKeyPair;
  backupMaterial: { x25519Pkcs8: Bytes; ed25519Pkcs8: Bytes } | null;
}

export interface VaultFile {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iter: number;
  salt: string;
  iv: string;
  ct: string;
}

interface VaultPlain {
  v: 1;
  handle: string;
  x25519_pkcs8: string;
  ed25519_pkcs8: string;
  x25519_pub: string;
  ed25519_pub: string;
  created_at: number;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32[(value << (5 - bits)) & 31];
  }
  return out;
}

export async function deriveUserId(xPub: Uint8Array, edPub: Uint8Array): Promise<string> {
  const digest = await sha256(concat(xPub, edPub));
  return toHex(digest.subarray(0, 16));
}

export async function suggestHandle(xPub: Uint8Array, edPub: Uint8Array): Promise<string> {
  const digest = await sha256(concat(utf8("VEIL-HANDLE-1"), xPub, edPub));
  return "veil-" + base32Lower(digest.subarray(0, 5));
}

export function validHandle(handle: string): boolean {
  return /^[a-z0-9-]{3,32}$/.test(handle);
}

async function toNonExtractable(pkcs8: Bytes, algorithm: "X25519" | "Ed25519"): Promise<CryptoKey> {
  const usages: KeyUsage[] = algorithm === "X25519" ? ["deriveBits"] : ["sign"];
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: algorithm }, false, usages);
}

async function generatePair(algorithm: "X25519" | "Ed25519"): Promise<{ stored: StoredKeyPair; pkcs8: Bytes }> {
  const usages: KeyUsage[] = algorithm === "X25519" ? ["deriveBits"] : ["sign", "verify"];
  const pair = await crypto.subtle.generateKey({ name: algorithm }, true, usages);
  if (!("privateKey" in pair)) {
    throw new Error("key pair generation failed");
  }
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const hardened = await toNonExtractable(pkcs8, algorithm);
  return { stored: { private: hardened, publicRaw }, pkcs8 };
}

export async function prepareIdentity(keepBackupMaterial: boolean): Promise<IdentityDraft> {
  const x = await generatePair("X25519");
  const ed = await generatePair("Ed25519");
  const xPub = new Uint8Array(x.stored.publicRaw);
  const edPub = new Uint8Array(ed.stored.publicRaw);
  const draft: IdentityDraft = {
    id: await deriveUserId(xPub, edPub),
    suggestedHandle: await suggestHandle(xPub, edPub),
    x25519: x.stored,
    ed25519: ed.stored,
    backupMaterial: keepBackupMaterial ? { x25519Pkcs8: x.pkcs8, ed25519Pkcs8: ed.pkcs8 } : null,
  };
  if (!keepBackupMaterial) {
    zeroize(x.pkcs8, ed.pkcs8);
  }
  return draft;
}

export function discardDraft(draft: IdentityDraft): void {
  if (draft.backupMaterial) {
    zeroize(draft.backupMaterial.x25519Pkcs8, draft.backupMaterial.ed25519Pkcs8);
    draft.backupMaterial = null;
  }
}

async function deriveVaultKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  const saltCopy = new Uint8Array(salt.length);
  saltCopy.set(salt);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt: saltCopy, iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function createBackupVault(password: string, draft: IdentityDraft, handle: string): Promise<VaultFile> {
  if (!draft.backupMaterial) {
    throw new Error("backup material was not retained for this identity");
  }
  if (password.length < 10) {
    throw new RangeError("backup password must be at least 10 characters");
  }
  const plain: VaultPlain = {
    v: 1,
    handle,
    x25519_pkcs8: toBase64(draft.backupMaterial.x25519Pkcs8),
    ed25519_pkcs8: toBase64(draft.backupMaterial.ed25519Pkcs8),
    x25519_pub: toBase64(new Uint8Array(draft.x25519.publicRaw)),
    ed25519_pub: toBase64(new Uint8Array(draft.ed25519.publicRaw)),
    created_at: nowSeconds(),
  };
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveVaultKey(password, salt, PBKDF2_ITERATIONS);
  const plainBytes = utf8(JSON.stringify(plain));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(VAULT_AAD) }, key, plainBytes));
  zeroize(plainBytes);
  return { v: 1, kdf: "PBKDF2-SHA256", iter: PBKDF2_ITERATIONS, salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(sealed) };
}

export async function openBackupVault(password: string, vault: VaultFile): Promise<IdentityDraft & { handle: string }> {
  if (vault.v !== 1 || vault.kdf !== "PBKDF2-SHA256" || vault.iter < 100_000) {
    throw new Error("unsupported vault format");
  }
  const key = await deriveVaultKey(password, fromBase64(vault.salt), vault.iter);
  let plainBytes: Bytes;
  try {
    plainBytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(vault.iv), additionalData: utf8(VAULT_AAD) }, key, fromBase64(vault.ct)));
  } catch {
    throw new Error("wrong password or corrupted vault");
  }
  const plain = JSON.parse(fromUtf8(plainBytes)) as VaultPlain;
  zeroize(plainBytes);
  const xPkcs8 = fromBase64(plain.x25519_pkcs8);
  const edPkcs8 = fromBase64(plain.ed25519_pkcs8);
  const xPub = fromBase64(plain.x25519_pub);
  const edPub = fromBase64(plain.ed25519_pub);
  const id = await deriveUserId(xPub, edPub);
  const draft = {
    id,
    handle: plain.handle,
    suggestedHandle: plain.handle,
    x25519: { private: await toNonExtractable(xPkcs8, "X25519"), publicRaw: xPub.buffer },
    ed25519: { private: await toNonExtractable(edPkcs8, "Ed25519"), publicRaw: edPub.buffer },
    backupMaterial: null,
  };
  zeroize(xPkcs8, edPkcs8);
  return draft;
}

export async function persistIdentity(draft: IdentityDraft, handle: string): Promise<LoadedIdentity> {
  const vault = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const profile: Profile = {
    id: draft.id,
    handle,
    pubKey: toBase64(new Uint8Array(draft.x25519.publicRaw)),
    sigPubKey: toBase64(new Uint8Array(draft.ed25519.publicRaw)),
    createdAt: nowSeconds(),
  };
  await idbPut("keys", "x25519", draft.x25519);
  await idbPut("keys", "ed25519", draft.ed25519);
  await idbPut("keys", "vault", vault);
  await idbPut("meta", "profile", profile);
  return { profile, x25519: draft.x25519, ed25519: draft.ed25519, vault };
}

export async function loadIdentity(): Promise<LoadedIdentity | null> {
  const profile = await idbGet<Profile>("meta", "profile");
  const x25519 = await idbGet<StoredKeyPair>("keys", "x25519");
  const ed25519 = await idbGet<StoredKeyPair>("keys", "ed25519");
  const vault = await idbGet<CryptoKey>("keys", "vault");
  if (!profile || !x25519 || !ed25519 || !vault) {
    return null;
  }
  return { profile, x25519, ed25519, vault };
}

export async function generateOneTimePrekeys(count: number, startId: number): Promise<{ stored: OneTimePrekey[]; wire: Array<{ id: number; key: string }> }> {
  const stored: OneTimePrekey[] = [];
  const wire: Array<{ id: number; key: string }> = [];
  for (let i = 0; i < count; i++) {
    const pair = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
    if (!("privateKey" in pair)) {
      throw new Error("prekey generation failed");
    }
    const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const id = startId + i;
    stored.push({ id, private: pair.privateKey, publicRaw });
    wire.push({ id, key: toBase64(new Uint8Array(publicRaw)) });
  }
  return { stored, wire };
}

export async function signBytes(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return new Uint8Array(await crypto.subtle.sign("Ed25519", key, copy));
}
