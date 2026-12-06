import type { ApiClient } from "./services/api-client";
import type { MessageService } from "./services/message-service";
import type { WsClient } from "./services/ws-client";
import type { CaptureGuard } from "./privacy/capture-guard";
import type { LoadedIdentity } from "./crypto/identity";

export type ViewName = "chat" | "pairing" | "diagnostics";

export interface AppContext {
  identity: LoadedIdentity;
  api: ApiClient;
  ws: WsClient;
  messages: MessageService;
  guard: CaptureGuard;
  navigate(view: ViewName): void;
  wipe(): Promise<void>;
}

export interface View {
  destroy(): void;
}
