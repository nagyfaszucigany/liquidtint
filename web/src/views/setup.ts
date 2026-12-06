import { h, clear, toast } from "../util/dom";
import { ApiError, type ApiClient } from "../services/api-client";
import {
  OPK_BATCH,
  createBackupVault,
  discardDraft,
  generateOneTimePrekeys,
  openBackupVault,
  persistIdentity,
  prepareIdentity,
  validHandle,
  type IdentityDraft,
  type LoadedIdentity,
  type VaultFile,
} from "../crypto/identity";
import { idbPut } from "../storage/store";
import { toBase64 } from "../util/bytes";
import { bundleLink, bundleQrText, contactFromBundle, parseBundleInput } from "../services/contacts";
import { renderQr, startQrScan, type QrScanner } from "../qr";
import type { Contact, Profile } from "../types";
import type { View } from "../context";

export interface SetupDeps {
  api: ApiClient;
  onDone: (identity: LoadedIdentity) => void;
}

function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url });
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function register(api: ApiClient, draft: IdentityDraft, handle: string): Promise<LoadedIdentity> {
  const batch = await generateOneTimePrekeys(OPK_BATCH, 1);
  const signer = { id: draft.id, signKey: draft.ed25519.private };
  try {
    await api.register(signer, {
      pubKey: toBase64(new Uint8Array(draft.x25519.publicRaw)),
      sigPubKey: toBase64(new Uint8Array(draft.ed25519.publicRaw)),
      handle,
      prekeys: batch.wire,
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "already_registered") {
      throw error;
    }
  }
  const identity = await persistIdentity(draft, handle);
  for (const key of batch.stored) {
    await idbPut("opks", key.id, key);
  }
  await idbPut("meta", "opkNext", 1 + OPK_BATCH);
  return identity;
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    const known: Record<string, string> = {
      handle_taken: "That handle is already taken.",
      invalid_handle: "Handles are 3-32 characters: lowercase letters, digits and dashes.",
      network_error: "Cannot reach the server.",
      clock_skew: "Your device clock differs too much from the server.",
    };
    return known[error.code] ?? "Server refused the request (" + error.code + ").";
  }
  return error instanceof Error ? error.message : String(error);
}

export function renderSetup(root: HTMLElement, deps: SetupDeps): View {
  clear(root);
  let draft: IdentityDraft | null = null;

  const status = h("p", { class: "form-status", role: "status" });
  const backupToggle = h("input", { type: "checkbox", id: "backup-toggle" });
  const backupPassword = h("input", { type: "password", id: "backup-password", placeholder: "Backup password (10+ characters)", autocomplete: "new-password", hidden: true });
  const handleInput = h("input", { type: "text", id: "handle-input", placeholder: "handle", maxLength: 32, autocomplete: "off", spellcheck: false });
  const claim = h("button", { class: "btn btn-primary", type: "button" }, "Claim handle");
  const create = h("button", { class: "btn btn-primary", type: "button" }, "Create identity");
  const claimBox = h(
    "div",
    { class: "setup-step", hidden: true },
    h("h2", {}, "Choose your veil_id handle"),
    h("p", { class: "muted" }, "Your handle is derived from your public key. No phone number, email or name is involved."),
    handleInput,
    claim,
  );
  const restoreFile = h("input", { type: "file", id: "restore-file" });
  restoreFile.accept = "application/json,.json";
  const restorePassword = h("input", { type: "password", id: "restore-password", placeholder: "Backup password", autocomplete: "current-password" });
  const restoreButton = h("button", { class: "btn", type: "button" }, "Restore from backup");

  backupToggle.addEventListener("change", () => {
    backupPassword.hidden = !backupToggle.checked;
  });

  create.addEventListener("click", () => {
    void (async () => {
      if (backupToggle.checked && backupPassword.value.length < 10) {
        status.textContent = "Backup password must be at least 10 characters.";
        return;
      }
      create.disabled = true;
      status.textContent = "Generating non-extractable keys on this device...";
      try {
        draft = await prepareIdentity(backupToggle.checked);
        handleInput.value = draft.suggestedHandle;
        claimBox.hidden = false;
        create.hidden = true;
        status.textContent = "Keys created. Claim a handle to finish.";
      } catch (error) {
        create.disabled = false;
        status.textContent = describeError(error);
      }
    })();
  });

  claim.addEventListener("click", () => {
    void (async () => {
      if (!draft) {
        return;
      }
      const handle = handleInput.value.trim().toLowerCase();
      if (!validHandle(handle)) {
        status.textContent = "Handles are 3-32 characters: lowercase letters, digits and dashes.";
        return;
      }
      claim.disabled = true;
      status.textContent = "Registering...";
      try {
        const identity = await register(deps.api, draft, handle);
        if (backupToggle.checked) {
          const vault = await createBackupVault(backupPassword.value, draft, handle);
          downloadJson("veil-backup-" + handle + ".json", vault);
          toast("Encrypted backup downloaded. Store it somewhere safe.");
        }
        discardDraft(draft);
        draft = null;
        backupPassword.value = "";
        deps.onDone(identity);
      } catch (error) {
        claim.disabled = false;
        status.textContent = describeError(error);
      }
    })();
  });

  restoreButton.addEventListener("click", () => {
    void (async () => {
      const file = restoreFile.files?.[0];
      if (!file || restorePassword.value.length === 0) {
        status.textContent = "Choose a backup file and enter its password.";
        return;
      }
      restoreButton.disabled = true;
      status.textContent = "Deriving key (600,000 PBKDF2 iterations)...";
      try {
        const vault = JSON.parse(await file.text()) as VaultFile;
        const restored = await openBackupVault(restorePassword.value, vault);
        const identity = await register(deps.api, restored, restored.handle);
        restorePassword.value = "";
        deps.onDone(identity);
      } catch (error) {
        restoreButton.disabled = false;
        status.textContent = describeError(error);
      }
    })();
  });

  root.append(
    h(
      "main",
      { class: "setup glass" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark" }), h("h1", {}, "Veil")),
      h("p", { class: "lead" }, "End-to-end encrypted messages that burn after one read. Keys never leave this device."),
      h(
        "div",
        { class: "setup-step" },
        h("h2", {}, "Create your identity"),
        h("label", { class: "check" }, backupToggle, h("span", {}, "Also download an encrypted backup (private keys are non-extractable, so a backup can only be made now)")),
        backupPassword,
        create,
      ),
      claimBox,
      h("details", { class: "setup-restore" }, h("summary", {}, "Restore an existing identity"), restoreFile, restorePassword, restoreButton),
      status,
    ),
  );
  return {
    destroy: () => {
      if (draft) {
        discardDraft(draft);
      }
      clear(root);
    },
  };
}

export interface PairingDeps {
  profile: Profile;
  onAddContact: (contact: Contact) => Promise<void>;
  onAddHandle: (handle: string) => Promise<Contact>;
  onClose: () => void;
}

export function renderPairing(root: HTMLElement, deps: PairingDeps): View {
  clear(root);
  let scanner: QrScanner | null = null;
  const qrCanvas = h("canvas", { class: "qr-canvas" });
  const video = h("video", { class: "scan-video", hidden: true });
  const linkInput = h("input", { type: "text", placeholder: "Paste a veil:// or https:// contact link", autocomplete: "off", spellcheck: false });
  const handleInput = h("input", { type: "text", placeholder: "Add by handle (not QR-verified)", autocomplete: "off", spellcheck: false, maxLength: 32 });
  const scanButton = h("button", { class: "btn", type: "button" }, "Scan QR");

  void renderQr(qrCanvas, bundleQrText(deps.profile));

  const addFromText = async (text: string): Promise<void> => {
    try {
      const contact = await contactFromBundle(parseBundleInput(text), true);
      await deps.onAddContact(contact);
      toast("Added " + contact.handle + " (verified by QR/link)");
      deps.onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const stopScan = (): void => {
    scanner?.stop();
    scanner = null;
    video.hidden = true;
    scanButton.textContent = "Scan QR";
  };

  scanButton.addEventListener("click", () => {
    void (async () => {
      if (scanner) {
        stopScan();
        return;
      }
      try {
        video.hidden = false;
        scanButton.textContent = "Stop scanning";
        scanner = await startQrScan(
          video,
          (text) => {
            stopScan();
            void addFromText(text);
          },
          (message) => toast(message, "error"),
        );
      } catch (error) {
        stopScan();
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    })();
  });

  const copyLink = h("button", { class: "btn", type: "button" }, "Copy my link");
  copyLink.addEventListener("click", () => {
    void navigator.clipboard
      .writeText(bundleLink(deps.profile))
      .then(() => toast("Link copied"))
      .catch(() => toast("Clipboard unavailable", "error"));
  });

  root.append(
    h(
      "main",
      { class: "pairing glass" },
      h("header", { class: "bar" }, h("button", { class: "btn btn-ghost", type: "button", on: { click: () => deps.onClose() } }, "Back"), h("h2", {}, "Pair a contact")),
      h("p", { class: "muted" }, "Your handle: " + deps.profile.handle),
      h("div", { class: "qr-wrap" }, qrCanvas),
      h("div", { class: "row" }, copyLink, scanButton),
      video,
      h("label", { class: "field" }, h("span", {}, "Contact link"), linkInput),
      h("button", { class: "btn btn-primary", type: "button", on: { click: () => void addFromText(linkInput.value) } }, "Add from link"),
      h("label", { class: "field" }, h("span", {}, "Handle lookup"), handleInput),
      h(
        "button",
        {
          class: "btn",
          type: "button",
          on: {
            click: () => {
              void (async () => {
                try {
                  const contact = await deps.onAddHandle(handleInput.value.trim().toLowerCase());
                  toast("Added " + contact.handle + " (unverified: confirm in person)");
                  deps.onClose();
                } catch (error) {
                  toast(error instanceof Error ? error.message : String(error), "error");
                }
              })();
            },
          },
        },
        "Add by handle",
      ),
    ),
  );
  return {
    destroy: () => {
      stopScan();
      clear(root);
    },
  };
}
