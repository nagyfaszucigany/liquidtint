import { nowSeconds, sha256Hex, toBase64, utf8 } from "../util/bytes";
import { signBytes } from "../crypto/identity";
import type { MetaResponse, ServerBundle, WireEnvelope } from "../types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code + " (" + status + ")");
    this.name = "ApiError";
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export interface Signer {
  id: string;
  signKey: CryptoKey;
}

export interface PullResult {
  envelopes: WireEnvelope[];
  cursor: number;
  burnt: string[];
  more: boolean;
}

export interface PostResult {
  id: string;
  delivered_live: boolean;
  expires_at: number;
}

export class ApiClient {
  private skew = 0;
  private synced = false;

  constructor(
    private signer: Signer | null = null,
    private readonly baseUrl: string = "",
  ) {}

  setSigner(signer: Signer | null): void {
    this.signer = signer;
  }

  get clockSkew(): number {
    return this.skew;
  }

  private now(): number {
    return nowSeconds() + this.skew;
  }

  async meta(): Promise<MetaResponse> {
    const response = await this.request("GET", "/api/v1/meta", null, null);
    const meta = (await response.json()) as MetaResponse;
    if (typeof meta.server_time === "number") {
      this.skew = meta.server_time - nowSeconds();
      this.synced = true;
    }
    return meta;
  }

  private async request(method: string, path: string, body: string | null, signer: Signer | null): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
    }
    if (signer) {
      const timestamp = String(this.now());
      const digest = await sha256Hex(utf8(body ?? ""));
      const message = utf8([method, path, timestamp, digest, signer.id].join("|"));
      const signature = await signBytes(signer.signKey, message);
      headers["X-Veil-Id"] = signer.id;
      headers["X-Veil-Timestamp"] = timestamp;
      headers["X-Veil-Signature"] = toBase64(signature);
    }
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, { method, headers, body, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    } catch {
      throw new ApiError(0, "network_error");
    }
    if (!response.ok) {
      let code = "http_" + response.status;
      try {
        const parsed = (await response.json()) as { error?: string };
        if (parsed.error) {
          code = parsed.error;
        }
      } catch {
        code = "http_" + response.status;
      }
      throw new ApiError(response.status, code);
    }
    return response;
  }

  private async signed<T>(method: string, path: string, payload?: unknown): Promise<T> {
    const signer = this.signer;
    if (!signer) {
      throw new ApiError(401, "no_identity");
    }
    if (!this.synced) {
      try {
        await this.meta();
      } catch {
        this.synced = true;
      }
    }
    const body = payload === undefined ? null : JSON.stringify(payload);
    try {
      const response = await this.request(method, path, body, signer);
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof ApiError && error.code === "clock_skew") {
        await this.meta();
        const response = await this.request(method, path, body, signer);
        return (await response.json()) as T;
      }
      throw error;
    }
  }

  async register(signer: Signer, input: { pubKey: string; sigPubKey: string; handle: string; prekeys: Array<{ id: number; key: string }> }): Promise<{ id: string; handle: string }> {
    if (!this.synced) {
      try {
        await this.meta();
      } catch {
        this.synced = true;
      }
    }
    const body = JSON.stringify({ pub_key: input.pubKey, sig_pub_key: input.sigPubKey, handle: input.handle, prekeys: input.prekeys });
    try {
      const response = await this.request("POST", "/api/v1/register", body, signer);
      return (await response.json()) as { id: string; handle: string };
    } catch (error) {
      if (error instanceof ApiError && error.code === "clock_skew") {
        await this.meta();
        const response = await this.request("POST", "/api/v1/register", body, signer);
        return (await response.json()) as { id: string; handle: string };
      }
      throw error;
    }
  }

  fetchBundle(handle: string): Promise<ServerBundle> {
    return this.signed<ServerBundle>("GET", "/api/v1/users/" + encodeURIComponent(handle) + "/bundle");
  }

  uploadPrekeys(prekeys: Array<{ id: number; key: string }>): Promise<{ inserted: number }> {
    return this.signed<{ inserted: number }>("POST", "/api/v1/prekeys", { prekeys });
  }

  postEnvelope(envelope: WireEnvelope): Promise<PostResult> {
    return this.signed<PostResult>("POST", "/api/v1/envelopes", envelope);
  }

  pullEnvelopes(since: number): Promise<PullResult> {
    return this.signed<PullResult>("GET", "/api/v1/envelopes?since=" + since);
  }

  ackEnvelope(id: string): Promise<{ burnt: boolean }> {
    return this.signed<{ burnt: boolean }>("POST", "/api/v1/envelopes/" + id + "/ack", {});
  }

  retractEnvelope(id: string): Promise<{ purged: boolean }> {
    return this.signed<{ purged: boolean }>("DELETE", "/api/v1/envelopes/" + id);
  }

  clearBurnt(id: string): Promise<{ cleared: boolean }> {
    return this.signed<{ cleared: boolean }>("DELETE", "/api/v1/burnt/" + id);
  }
}
