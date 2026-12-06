export interface InstallStatus {
  standalone: boolean;
  serviceWorker: "unsupported" | "registering" | "active" | "failed";
  installPromptAvailable: boolean;
  reducedMotion: boolean;
  secureContext: boolean;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let workerState: InstallStatus["serviceWorker"] = "unsupported";

export function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return window.matchMedia("(display-mode: standalone)").matches || nav.standalone === true;
}

export function installStatus(): InstallStatus {
  return {
    standalone: isStandalone(),
    serviceWorker: workerState,
    installPromptAvailable: deferredPrompt !== null,
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    secureContext: window.isSecureContext,
  };
}

export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferredPrompt) {
    return "unavailable";
  }
  const event = deferredPrompt;
  deferredPrompt = null;
  await event.prompt();
  const choice = await event.userChoice;
  return choice.outcome;
}

export async function registerServiceWorker(): Promise<void> {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
  });
  if (!("serviceWorker" in navigator)) {
    workerState = "unsupported";
    return;
  }
  workerState = "registering";
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
    await navigator.serviceWorker.ready;
    workerState = "active";
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        registration.active?.postMessage({ type: "foreground" });
        void registration.update().catch(() => undefined);
      }
    });
  } catch {
    workerState = "failed";
  }
}

export async function unregisterServiceWorkers(): Promise<void> {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((registration) => registration.unregister()));
}
