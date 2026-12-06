import { Emitter } from "../util/emitter";
import { fromBase64, nowSeconds, toBase64, utf8 } from "../util/bytes";
import { signBytes } from "../crypto/identity";

export type WsState = "idle" | "connecting" | "authenticating" | "online" | "suspended" | "closed";

export interface ServerFrame {
  type: string;
  [key: string]: unknown;
}

export interface WsIdentity {
  id: string;
  pubKey: string;
  sigPubKey: string;
  signKey: CryptoKey;
}

export interface WsEvents {
  state: WsState;
  frame: ServerFrame;
}

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const CLIENT_PING_MS = 25000;
const SILENCE_LIMIT_MS = 70000;

export class WsClient extends Emitter<WsEvents> {
  private socket: WebSocket | null = null;
  private current: WsState = "idle";
  private attempts = 0;
  private retryTimer = 0;
  private pingTimer = 0;
  private lastFrameAt = 0;
  private wanted = false;
  private readonly onVisibility = (): void => {
    if (!this.wanted) {
      return;
    }
    if (document.visibilityState === "hidden") {
      this.suspend();
    } else {
      this.resume();
    }
  };

  constructor(private readonly identity: WsIdentity) {
    super();
  }

  get state(): WsState {
    return this.current;
  }

  get reconnectAttempts(): number {
    return this.attempts;
  }

  private setState(next: WsState): void {
    if (this.current === next) {
      return;
    }
    this.current = next;
    this.emit("state", next);
  }

  start(): void {
    if (this.wanted) {
      return;
    }
    this.wanted = true;
    document.addEventListener("visibilitychange", this.onVisibility);
    if (document.visibilityState === "hidden") {
      this.setState("suspended");
      return;
    }
    this.connect();
  }

  stop(): void {
    this.wanted = false;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.teardown(1000);
    this.setState("closed");
  }

  private suspend(): void {
    this.teardown(1000);
    this.setState("suspended");
  }

  private resume(): void {
    if (this.current === "online" || this.current === "connecting" || this.current === "authenticating") {
      return;
    }
    this.attempts = 0;
    this.connect();
  }

  private teardown(code: number): void {
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.pingTimer);
    this.retryTimer = 0;
    this.pingTimer = 0;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(code);
      } catch {
        return;
      }
    }
  }

  send(frame: Record<string, unknown>): boolean {
    if (this.current !== "online" || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  private connect(): void {
    this.teardown(1000);
    this.setState("connecting");
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(scheme + "://" + location.host + "/ws");
    this.socket = socket;
    this.lastFrameAt = Date.now();
    socket.onmessage = (event) => {
      void this.onMessage(event);
    };
    socket.onclose = () => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      window.clearInterval(this.pingTimer);
      this.pingTimer = 0;
      if (this.wanted && document.visibilityState !== "hidden") {
        this.scheduleReconnect();
      } else if (this.wanted) {
        this.setState("suspended");
      }
    };
    socket.onerror = () => {
      return;
    };
    this.pingTimer = window.setInterval(() => {
      if (Date.now() - this.lastFrameAt > SILENCE_LIMIT_MS) {
        this.connect();
        return;
      }
      if (this.current === "online" && this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.socket.send('{"type":"ping"}');
      }
    }, CLIENT_PING_MS);
  }

  private scheduleReconnect(): void {
    this.setState("connecting");
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.attempts);
    const delay = base / 2 + Math.random() * (base / 2);
    this.attempts++;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => {
      if (this.wanted && document.visibilityState !== "hidden") {
        this.connect();
      }
    }, delay);
  }

  private async onMessage(event: MessageEvent): Promise<void> {
    this.lastFrameAt = Date.now();
    if (typeof event.data !== "string") {
      return;
    }
    let frame: ServerFrame;
    try {
      frame = JSON.parse(event.data) as ServerFrame;
    } catch {
      return;
    }
    if (typeof frame.type !== "string") {
      return;
    }
    switch (frame.type) {
      case "challenge":
        await this.answerChallenge(frame);
        return;
      case "auth_ok":
        this.attempts = 0;
        this.setState("online");
        this.emit("frame", frame);
        return;
      case "ping":
        this.send({ type: "pong" });
        return;
      case "pong":
        return;
      case "error":
        this.emit("frame", frame);
        return;
      default:
        this.emit("frame", frame);
    }
  }

  private async answerChallenge(frame: ServerFrame): Promise<void> {
    const nonce = frame["nonce"];
    const socket = this.socket;
    if (typeof nonce !== "string" || !socket) {
      return;
    }
    try {
      fromBase64(nonce);
      this.setState("authenticating");
      const message = utf8("VEIL-WS-AUTH|" + nonce + "|" + this.identity.id);
      const signature = await signBytes(this.identity.signKey, message);
      socket.send(
        JSON.stringify({
          type: "auth",
          user_id: this.identity.id,
          pub_key: this.identity.pubKey,
          sig_pub_key: this.identity.sigPubKey,
          signature: toBase64(signature),
          ts: nowSeconds(),
        }),
      );
    } catch {
      socket.close(1008);
    }
  }
}
