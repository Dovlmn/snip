// רגע אחד — offline shell. Caches only the app's own files — never audio.
const V = 'snip-v18';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'cutter.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable.png', 'version.json', 'rubik-hebrew-400.woff2', 'rubik-hebrew-500.woff2', 'rubik-hebrew-600.woff2', 'rubik-hebrew-700.woff2', 'rubik-latin-400.woff2', 'rubik-latin-500.woff2', 'rubik-latin-600.woff2', 'rubik-latin-700.woff2'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && /^(snip|gzir)-/.test(k)).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  // "Share → סניפ" from another app: keep the file on this device for a moment, then open the app with it
  if (e.request.method === 'POST' && u.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const fd = await e.request.formData(); const f = fd.get('audio');
      if (f && f.size) {
        const c = await caches.open('snipshare');
        await c.put('shared-file', new Response(f, { headers: { 'content-type': f.type || 'audio/mp4', 'x-name': encodeURIComponent(f.name || 'הקלטה.m4a') } }));
      }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  // network-first so updates arrive; cache when offline
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
