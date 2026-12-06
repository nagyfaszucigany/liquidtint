import { fromBase64, fromBase64Url, fromUtf8, nowSeconds, toBase64Url, utf8 } from "../util/bytes";
import { deriveUserId, validHandle } from "../crypto/identity";
import { idbDelete, idbGet, idbGetAll, idbPut } from "../storage/store";
import type { Contact, ContactBundle, Profile, ServerBundle } from "../types";

export function encodeBundle(profile: Profile): string {
  const bundle: ContactBundle = { v: 1, handle: profile.handle, pub_key: profile.pubKey, sig_pub_key: profile.sigPubKey };
  return toBase64Url(utf8(JSON.stringify(bundle)));
}

export function bundleLink(profile: Profile): string {
  return location.origin + "/#add=" + encodeBundle(profile);
}

export function bundleQrText(profile: Profile): string {
  return "veil://add/" + encodeBundle(profile);
}

export function parseBundleInput(input: string): ContactBundle {
  const text = input.trim();
  let encoded = text;
  const hashAt = text.indexOf("#add=");
  if (hashAt >= 0) {
    encoded = text.slice(hashAt + 5);
  } else if (text.startsWith("veil://add/")) {
    encoded = text.slice("veil://add/".length);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(fromBase64Url(encoded)));
  } catch {
    throw new Error("not a valid Veil contact link");
  }
  const bundle = parsed as Partial<ContactBundle>;
  if (bundle.v !== 1 || typeof bundle.handle !== "string" || typeof bundle.pub_key !== "string" || typeof bundle.sig_pub_key !== "string") {
    throw new Error("unsupported contact bundle");
  }
  return { v: 1, handle: bundle.handle, pub_key: bundle.pub_key, sig_pub_key: bundle.sig_pub_key };
}

export async function contactFromBundle(bundle: ContactBundle, verified: boolean): Promise<Contact> {
  if (!validHandle(bundle.handle)) {
    throw new Error("contact handle is invalid");
  }
  const pub = fromBase64(bundle.pub_key);
  const sigPub = fromBase64(bundle.sig_pub_key);
  if (pub.length !== 32 || sigPub.length !== 32) {
    throw new Error("contact keys have the wrong length");
  }
  return {
    id: await deriveUserId(pub, sigPub),
    handle: bundle.handle,
    pubKey: bundle.pub_key,
    sigPubKey: bundle.sig_pub_key,
    verified,
    addedAt: nowSeconds(),
  };
}

export async function contactFromServerBundle(bundle: ServerBundle): Promise<Contact> {
  const contact = await contactFromBundle({ v: 1, handle: bundle.handle, pub_key: bundle.pub_key, sig_pub_key: bundle.sig_pub_key }, false);
  if (contact.id !== bundle.id) {
    throw new Error("server bundle id does not match its keys");
  }
  return contact;
}

export async function saveContact(contact: Contact): Promise<void> {
  const existing = await idbGet<Contact>("contacts", contact.id);
  if (existing) {
    await idbPut("contacts", contact.id, { ...existing, handle: contact.handle, verified: existing.verified || contact.verified });
    return;
  }
  await idbPut("contacts", contact.id, contact);
}

export async function listContacts(): Promise<Contact[]> {
  const all = await idbGetAll<Contact>("contacts");
  return all.sort((a, b) => a.handle.localeCompare(b.handle));
}

export function getContact(id: string): Promise<Contact | undefined> {
  return idbGet<Contact>("contacts", id);
}

export function removeContact(id: string): Promise<void> {
  return idbDelete("contacts", id);
}
