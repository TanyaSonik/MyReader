const FILES = ['./', 'index.html', 'style.css?v=9', 'app.js?v=9', 'jszip.min.js?v=9', 'manifest.json', 'icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open('v9').then(c => c.addAll(FILES))));
self.addEventListener('fetch', e => e.respondWith(
  fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) { const copy = r.clone(); caches.open('v9').then(c => c.put(e.request, copy)); } return r; })
    .catch(() => caches.match(e.request))));
