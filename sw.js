// Offline Service Worker for PDF Viewer PWA (iPadOS / Desktop)
// Network-first for app shell (HTML/JS/CSS) so iPad picks up updates immediately when online,
// Cache-first for heavy static vendor binaries (PDF.js, cmaps, qpdf-wasm, icons) for instant offline speed.

const CACHE_NAME = "ipad-pdf-viewer-v1.4.1";

const CORE_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./styles/app.css",
  "./src/app.js",
  "./src/db.js",
  "./src/icons.js",
  "./src/reader.js",
  "./src/qpdf-client.js",
  "./src/qpdf.worker.js",
  "./src/security-modal.js",
  "./src/bulk-edit-modal.js",
  "./src/sample-pdf.js",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./vendor/pdfjs/pdf.min.mjs",
  "./vendor/pdfjs/pdf.worker.min.mjs",
  "./vendor/qpdf/qpdf.js",
  "./vendor/qpdf/qpdf.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(
          CORE_ASSETS.map((url) => new Request(url, { cache: "reload" }))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isVendorOrIcon =
    url.pathname.includes("/vendor/") || url.pathname.includes("/icons/");

  // Heavy immutable vendor files & icons: Cache-First (fast & offline-ready)
  if (isVendorOrIcon) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((resp) => {
          if (resp && resp.status === 200) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return resp;
        });
      })
    );
    return;
  }

  // App shell (HTML / JS / CSS / manifest): Network-First with offline Cache fallback
  event.respondWith(
    fetch(req, { cache: "no-cache" })
      .then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return resp;
      })
      .catch(() => caches.match(req))
  );
});
