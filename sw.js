// Lưu giao diện để mở được khi mạng yếu / mất mạng.
// Không can thiệp vào file nhạc (iOS cần Range request trực tiếp cho <audio>).
const CACHE = 'nhac-v1';
const SHELL = [
  './', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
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

  // Mạng trước để luôn có bản mới nhất; nhưng nếu mạng chậm quá 3 giây
  // (sóng yếu khi đi đường) thì mở ngay bản đã lưu.
  const fromCache = () => caches.match(req, { ignoreSearch: true })
    .then((hit) => hit || (req.mode === 'navigate' ? caches.match('index.html') : undefined));

  const network = fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)));
    }
    return res;
  });
  network.catch(() => {}); // tránh lỗi "unhandled rejection" khi bản đã lưu được dùng trước

  e.respondWith((async () => {
    const timeout = new Promise((resolve) => setTimeout(resolve, 3000, null));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
      const cached = await fromCache();
      return cached || await network;
    } catch {
      const cached = await fromCache();
      return cached || Response.error();
    }
  })());
});
