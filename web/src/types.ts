export interface Profile {
  id: string;
  handle: string;
  pubKey: string;
  sigPubKey: string;
  createdAt: number;
}

export interface Contact {
  id: string;
  handle: string;
  pubKey: string;
  sigPubKey: string;
  verified: boolean;
  addedAt: number;
}

export interface WireEnvelope {
  id: string;
  sender_id: string;
  recipient_id: string;
  ciphertext: string;
  ephem_pub: string;
  signature: string;
  burn_on_read: boolean;
  ttl_secs: number | null;
  created_at: number;
  opk_id: number | null;
}

export interface InboxRecord {
  id: string;
  senderId: string;
  envelope: WireEnvelope;
  receivedAt: number;
  expiresAt: number;
  keptPlain: ArrayBuffer | null;
  viewedAt: number | null;
}

export type OutgoingStatus = "queued" | "sent" | "delivered" | "burnt";

export interface OutgoingRecord {
  id: string;
  contactId: string;
  sealed: ArrayBuffer;
  envelope: WireEnvelope | null;
  status: OutgoingStatus;
  burnOnRead: boolean;
  ttlSecs: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface PendingAck {
  id: string;
  senderId: string;
  queuedAt: number;
}

export interface OneTimePrekey {
  id: number;
  private: CryptoKey;
  publicRaw: ArrayBuffer;
}

export interface StoredKeyPair {
  private: CryptoKey;
  publicRaw: ArrayBuffer;
}

export interface PayloadV1 {
  v: 1;
  body: string;
  sentAt: number;
}

export interface ContactBundle {
  v: 1;
  handle: string;
  pub_key: string;
  sig_pub_key: string;
}

export interface ServerBundle {
  id: string;
  handle: string;
  pub_key: string;
  sig_pub_key: string;
  opk: { id: number; key: string } | null;
}

export interface MetaResponse {
  name: string;
  version: string;
  protocol: number;
  server_time: number;
  capabilities: string[];
}
