import "./styles.css";
import { h, toast } from "./util/dom";
import { loadIdentity, type LoadedIdentity } from "./crypto/identity";
import { wipeEverything } from "./storage/store";
import { ApiClient } from "./services/api-client";
import { WsClient } from "./services/ws-client";
import { MessageService } from "./services/message-service";
import { contactFromBundle, parseBundleInput } from "./services/contacts";
import { CaptureGuard } from "./privacy/capture-guard";
import { burnAllBubbles, coverAllBubbles } from "./render/bubble";
import { loadTintSettings } from "./render/tint-settings";
import { registerServiceWorker, unregisterServiceWorkers } from "./pwa";
import { renderSetup, renderPairing } from "./views/setup";
import { renderChat } from "./views/chat";
import { renderDiagnostics } from "./views/diagnostics";
import type { AppContext, View, ViewName } from "./context";

const root = document.getElementById("app");
if (!root) {
  throw new Error("missing #app root");
}
const appRoot: HTMLElement = root;

const api = new ApiClient();
let current: View | null = null;

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

const guard = new CaptureGuard({
  onShield: (active) => {
    if (active) {
      coverAllBubbles();
    }
  },
  onPanic: () => {
    burnAllBubbles();
  },
  allowSelection: isEditable,
  scrambleOnDevtools: true,
});

function mount(view: View): void {
  current?.destroy();
  current = view;
}

async function consumeAddLink(ctx: AppContext): Promise<void> {
  const hash = location.hash;
  if (!hash.startsWith("#add=")) {
    return;
  }
  history.replaceState(null, "", location.pathname + location.search);
  try {
    const contact = await contactFromBundle(parseBundleInput(hash), true);
    if (window.confirm("Add " + contact.handle + " as a verified contact?")) {
      await ctx.messages.addContact(contact);
      toast("Added " + contact.handle);
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

function boot(identity: LoadedIdentity): void {
  api.setSigner({ id: identity.profile.id, signKey: identity.ed25519.private });
  const ws = new WsClient({
    id: identity.profile.id,
    pubKey: identity.profile.pubKey,
    sigPubKey: identity.profile.sigPubKey,
    signKey: identity.ed25519.private,
  });
  const messages = new MessageService(identity, api, ws);

  const ctx: AppContext = {
    identity,
    api,
    ws,
    messages,
    guard,
    navigate: (view: ViewName) => {
      burnAllBubbles();
      if (view === "chat") {
        mount(renderChat(appRoot, ctx));
      } else if (view === "pairing") {
        mount(
          renderPairing(appRoot, {
            profile: identity.profile,
            onAddContact: (contact) => messages.addContact(contact),
            onAddHandle: (handle) => messages.learnContactFromServer(handle),
            onClose: () => ctx.navigate("chat"),
          }),
        );
      } else {
        mount(renderDiagnostics(appRoot, ctx));
      }
    },
    wipe: async () => {
      burnAllBubbles();
      messages.stop();
      ws.stop();
      current?.destroy();
      current = null;
      await wipeEverything();
      await unregisterServiceWorkers();
      location.reload();
    },
  };

  ctx.navigate("chat");
  ws.start();
  void messages.start().then(() => consumeAddLink(ctx));
  window.addEventListener("hashchange", () => {
    void consumeAddLink(ctx);
  });
}

async function main(): Promise<void> {
  guard.install();
  void registerServiceWorker();
  if (!window.isSecureContext) {
    appRoot.append(h("p", { class: "warn" }, "Veil needs a secure context (https or localhost) for Web Crypto."));
    return;
  }
  try {
    await loadTintSettings();
    const identity = await loadIdentity();
    if (!identity) {
      mount(renderSetup(appRoot, { api, onDone: (created) => boot(created) }));
      return;
    }
    boot(identity);
  } catch (error) {
    appRoot.append(h("p", { class: "warn" }, "Startup failed: " + (error instanceof Error ? error.message : String(error))));
  }
}

void main();
