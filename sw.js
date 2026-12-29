const FILES = ['./', 'index.html', 'style.css?v=5', 'app.js?v=5', 'jszip.min.js?v=5', 'manifest.json', 'icon.png'];
self.addEventListener('install', e => e.waitUntil(caches.open('v5').then(c => c.addAll(FILES))));
self.addEventListener('fetch', e => e.respondWith(
  fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) { const copy = r.clone(); caches.open('v5').then(c => c.put(e.request, copy)); } return r; })
    .catch(() => caches.match(e.request))));
