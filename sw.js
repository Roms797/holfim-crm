/* HOLFIM CRM : garde l'application disponible même avec un réseau faible.
   Les données passent toujours par Supabase, jamais par ce cache. */
const CACHE = "holfim-crm-v1";
const SHELL = ["./", "index.html", "config.js", "app-shim.js", "vendor/supabase.js", "vendor/pdf.min.js", "vendor/pdf.worker.min.js",
  "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;     // Supabase, polices… : pas de cache
  const isPage = e.request.mode === "navigate" || /\/(index\.html|config\.js|app-shim\.js)?$/.test(u.pathname) || u.pathname.endsWith("config.js") || u.pathname.endsWith("app-shim.js");
  if (isPage) {   // d'abord le réseau (pour recevoir les mises à jour), sinon la copie
    e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match("index.html"))));
  } else {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(r2 => { const c = r2.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r2; })));
  }
});
