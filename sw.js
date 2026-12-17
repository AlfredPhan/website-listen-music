// Lưu giao diện để mở được khi mạng yếu / mất mạng.
// Không can thiệp vào file nhạc (iOS cần Range request trực tiếp cho <audio>).
//
// Toàn bộ giao diện lấy từ một bộ nhớ đệm có đánh số phiên bản, nên không bao giờ
// trộn index.html mới với app.js cũ. MỖI LẦN SỬA GIAO DIỆN: tăng số phiên bản dưới đây.
// Trình duyệt sẽ tải bản mới ở nền và dùng nó từ lần mở app tiếp theo.
const CACHE = 'duongve-v5';
const SHELL = [
  './', 'index.html', 'style.css', 'fonts.css', 'meta.js', 'app.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'fonts/be-vietnam-pro-latin-400.woff2',
  'fonts/be-vietnam-pro-latin-500.woff2',
  'fonts/be-vietnam-pro-latin-600.woff2',
  'fonts/be-vietnam-pro-latin-700.woff2',
  'fonts/be-vietnam-pro-latin-ext-400.woff2',
  'fonts/be-vietnam-pro-latin-ext-500.woff2',
  'fonts/be-vietnam-pro-latin-ext-600.woff2',
  'fonts/be-vietnam-pro-latin-ext-700.woff2',
  'fonts/be-vietnam-pro-vietnamese-400.woff2',
  'fonts/be-vietnam-pro-vietnamese-500.woff2',
  'fonts/be-vietnam-pro-vietnamese-600.woff2',
  'fonts/be-vietnam-pro-vietnamese-700.woff2',
  'fonts/big-shoulders-display-latin-ext.woff2',
  'fonts/big-shoulders-display-latin.woff2',
  'fonts/big-shoulders-display-vietnamese.woff2',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' để lấy bản mới từ máy chủ, không dùng bản HTTP cũ
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;            // GitHub API, v.v.
  if (url.pathname.includes('/music/')) return;          // file nhạc: để trình duyệt tự xử lý
  if (req.headers.has('range')) return;

  // Bộ nhớ đệm trước (mở app tức thì, kể cả khi mất sóng); không có thì lấy từ mạng
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true }) ||
      (req.mode === 'navigate' ? await cache.match('index.html') : undefined);
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) e.waitUntil(cache.put(req, res.clone()));
      return res;
    } catch {
      return Response.error();
    }
  })());
});
