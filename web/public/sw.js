"use strict";

const CACHE_VERSION = "__VEIL_CACHE_VERSION__";
const CACHE_NAME = "veil-shell-" + CACHE_VERSION;
const PRECACHE = "__VEIL_PRECACHE__";
const SHELL_ENTRY = "/index.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = Array.isArray(PRECACHE) ? PRECACHE : [];
      await cache.addAll(urls.map((url) => new Request(url, { cache: "reload" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter((name) => name.startsWith("veil-shell-") && name !== CACHE_NAME).map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

function isHashedAsset(url) {
  return url.pathname.startsWith("/assets/");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws" || url.pathname === "/healthz") {
    event.respondWith(fetch(request));
    return;
  }
  if (isHashedAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(request);
        if (hit) {
          return hit;
        }
        const response = await fetch(request);
        if (response.ok) {
          await cache.put(request, response.clone());
        }
        return response;
      })(),
    );
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(SHELL_ENTRY, response.clone());
          }
          return response;
        } catch (error) {
          const cache = await caches.open(CACHE_NAME);
          const shell = await cache.match(SHELL_ENTRY);
          if (shell) {
            return shell;
          }
          throw error;
        }
      })(),
    );
    return;
  }
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(request);
      if (hit) {
        return hit;
      }
      return fetch(request);
    })(),
  );
});

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("New message \u2014 open Veil", {
      body: "",
      tag: "veil-new-message",
      renotify: false,
      silent: false,
      data: { url: "/" },
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if ("focus" in client) {
          await client.focus();
          return;
        }
      }
      await self.clients.openWindow("/");
    })(),
  );
});

async function clearNotifications() {
  const open = await self.registration.getNotifications({ tag: "veil-new-message" });
  for (const notification of open) {
    notification.close();
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data && data.type === "foreground") {
    event.waitUntil(clearNotifications());
  }
  if (data && data.type === "skip-waiting") {
    self.skipWaiting();
  }
});
