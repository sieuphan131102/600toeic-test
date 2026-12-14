// Service worker: cho phép cài app và mở lại khi mất mạng
const CACHE = "lexio-v4";
const SHELL = ["/", "/index.html", "/styles.css", "/app.js", "/ai.js", "/config.js", "/reader.js", "/store.js", "/ui.js",
  "/manifest.webmanifest", "/icon-192.png"];
const CDN = ["cdn.jsdelivr.net", "www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
async function fromNetwork(request) {
  const res = await fetch(request);
  if (res.ok || res.type === "opaque") {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
  }
  return res;
}
self.addEventListener("fetch", (e) => {
  const { request } = e;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin === location.origin) {
    if (url.pathname.startsWith("/__/")) return;
    // file của app: ưu tiên mạng để luôn nhận bản mới
    e.respondWith(fromNetwork(request).catch(async () =>
      (await caches.match(request, { ignoreSearch: true })) || (await caches.match("/index.html"))));
  } else if (CDN.includes(url.hostname)) {
    // thư viện có số phiên bản cố định: ưu tiên cache
    e.respondWith(caches.match(request).then((hit) => hit || fromNetwork(request)));
  }
});
