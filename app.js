/* ĐƯỜNG VỀ — trình nghe nhạc cá nhân, không quảng cáo.
 * Phát nền trên iOS nhờ thẻ <audio> + Media Session API (điều khiển ở màn hình khoá).
 * Nguồn nhạc:
 *   1) File trong thư mục music/ của repo GitHub (đọc danh sách qua GitHub API,
 *      dự phòng bằng music/playlist.json).
 *   2) File chọn từ máy (app Tệp), lưu trong IndexedDB.
 * Ảnh bìa: đọc từ thẻ ID3 / MP4 trong file (meta.js); không có thì tự vẽ poster.
 */
(() => {
  'use strict';

  // ---- Cấu hình: dùng khi không tự nhận ra repo từ địa chỉ trang ----
  const DEFAULT_OWNER = 'AlfredPhan';
  const DEFAULT_REPO = 'website-listen-music';
  const MUSIC_DIR = 'music';
  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|mp4|caf|aif|aiff)$/i;
  const DEFAULT_ACCENT = '#ff4b1f';

  // ---- DOM ----
  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const listEl = $('list');
  const statusEl = $('status');
  const emptyEl = $('empty');
  const searchEl = $('search');
  const sheetEl = $('sheet');
  const miniEl = $('mini');
  const heroEl = $('hero');
  const artWrap = $('artWrap');
  const queueEl = $('queue');
  const progressEl = $('progress');

  // ---- Trạng thái ----
  let tracks = [];            // {id, no, title, artist, named, source:'repo'|'local', url?, offline}
  let currentId = null;
  let currentObjectUrl = null;
  let filter = 'all';
  let query = '';
  let seeking = false;
  let seekRatio = 0;
  let errorStreak = 0;
  let shuffleOrder = [];      // thứ tự khi bật ngẫu nhiên
  let upNext = [];            // "Phát tiếp theo" do người dùng chọn
  const busy = new Set();     // id đang tải về

  const saved = loadState();
  let shuffle = !!saved.shuffle;
  let repeat = saved.repeat || 'all'; // 'off' | 'all' | 'one'

  // ================= IndexedDB =================
  const DB_NAME = 'nghe-nhac';
  const STORE = 'tracks';     // file nhạc (Blob)
  const META = 'meta';        // thông tin + ảnh bìa đã đọc
  let dbPromise = null;

  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 2);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
          if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const d = req.result;
          // iOS có thể đóng kết nối khi app chạy nền lâu: lần sau sẽ mở lại
          d.onclose = () => { dbPromise = null; };
          d.onversionchange = () => { dbPromise = null; try { d.close(); } catch { /* bỏ qua */ } };
          resolve(d);
        };
        req.onerror = () => { dbPromise = null; reject(req.error); };
        req.onblocked = () => { dbPromise = null; reject(new Error('IndexedDB bị chặn')); };
      });
    }
    return dbPromise;
  }

  // Chạy một thao tác IndexedDB; nếu kết nối đã chết thì mở lại và thử thêm 1 lần
  function withStore(name, mode, run, retried = false) {
    return db().then((d) => new Promise((resolve, reject) => {
      let t;
      try { t = d.transaction(name, mode); } catch (e) { reject(e); return; }
      run(t.objectStore(name), t, resolve, reject);
    })).catch((e) => {
      dbPromise = null;
      if (retried) throw e;
      return withStore(name, mode, run, true);
    });
  }

  function tx(name, mode, fn) {
    return withStore(name, mode, (store, t, resolve, reject) => {
      let result;
      const r = fn(store);
      if (r) r.onsuccess = () => { result = r.result; };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Giao dịch bị huỷ'));
    });
  }

  const idbPut = (rec) => tx(STORE, 'readwrite', (s) => s.put(rec));
  const idbGet = (id) => tx(STORE, 'readonly', (s) => s.get(id));
  const idbDel = (id) => tx(STORE, 'readwrite', (s) => s.delete(id));
  const metaGet = (id) => tx(META, 'readonly', (s) => s.get(id));
  const metaPut = (rec) => tx(META, 'readwrite', (s) => s.put(rec));
  const metaDel = (id) => tx(META, 'readwrite', (s) => s.delete(id));
  // Chỉ lấy thông tin, không giữ Blob trong bộ nhớ
  const idbMetaAll = () => withStore(STORE, 'readonly', (store, t, resolve, reject) => {
    const out = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      const { blob, ...meta } = c.value;
      out.push(meta);
      c.continue();
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Giao dịch bị huỷ'));
  });

  // Tên bài / ca sĩ đã đọc từ file ở lần trước, để tìm kiếm và sắp xếp đúng ngay khi mở app
  const tagCache = new Map();
  const loadTagCache = () => withStore(META, 'readonly', (store, t, resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      const { id, v, title, artist } = c.value;
      if (v === META_V) tagCache.set(id, { title, artist });
      c.continue();
    };
    t.oncomplete = () => resolve(tagCache);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Giao dịch bị huỷ'));
  });

  // ================= Tiện ích =================
  function loadState() {
    try { return JSON.parse(localStorage.getItem('nn-state') || '{}'); } catch { return {}; }
  }
  function saveState() {
    try {
      localStorage.setItem('nn-state', JSON.stringify({
        currentId, time: pendingStart || (isSilent() ? 0 : audio.currentTime) || 0, shuffle, repeat,
      }));
    } catch { /* bộ nhớ đầy hoặc chế độ riêng tư */ }
  }

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  const pad2 = (n) => String(n).padStart(2, '0');

  // ---- names:start
  // Tách tên bài và ca sĩ từ tên file hoặc từ tên bài trong thẻ ID3.
  // Hiểu cả dạng "Ca sĩ - Tên bài" lẫn tên video tải từ YouTube/TikTok:
  // "Tên bài (Remix) - Ca sĩ ♫ mô tả [mã video]", "TÊN BÀI | CA SĨ | OFFICIAL MV"
  const NOISE_WORD = /\b(official|offical|music|video|mv|m\/v|lyrics?|audio|visuali[sz]er|4k|hd|hq|full|vietsub|engsub|karaoke|teaser|clip|\d+\s*kbps)\b/gi;
  const isNoise = (s) => !s.replace(NOISE_WORD, '').replace(/[\s\-–—|/.,:()[\]]+/g, '');
  const TITLEISH = /\b(remix|mashup|lofi|lo-fi|cover|acoustic|version|ver\.?|beat|instrumental|live|edm|vinahouse|nonstop|medley|remaster(ed)?|edit|demo)\b/i;
  const LATIN = /[A-Za-zÀ-ỹ]/;
  const NOTES = /[♫♪🎼🎵🎶]/u;
  const PLACEHOLDER = new Set(['Bài hát không tên', 'Nhạc TikTok']);
  // Dấu hiệu "đây là tên bài": chữ Remix/Live/Cover… trong ngoặc hoặc ở cuối (vd. "Tên bài (ctri Remix)")
  const titleMark = (s) => {
    if ((s.match(/\(([^)]*)\)/g) || []).some((p) => TITLEISH.test(p))) return true;
    const last = s.replace(/\s+\d{2,4}$/, '').split(/\s+/).pop() || '';
    return TITLEISH.test(last);
  };
  const cleanArtist = (s) => s.replace(/\s*[([](prod|produced)\b[^)\]]*[)\]]/gi, '').replace(/\s+/g, ' ').trim();
  const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // "Sơn Tùng M-TP" khớp "Sơn Tùng M-TP Official", "Đen" khớp "Đen Vâu"
  const sameName = (a, b) => {
    const x = normName(a), y = normName(b);
    return !!x && !!y && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' '));
  };

  function parseName(raw, isFile) {
    let s = String(raw || '');
    if (isFile) s = s.replace(/\.[a-z0-9]{2,4}$/i, '');
    const tiktok = /tiktok|ssstik|snaptik|musicaldown/i.test(s);
    s = s
      .replace(/^(ssstik\.io|snaptik(\.app)?|musicaldown(\.com)?|savefrom(\.net)?|y2mate(\.com)?)[\s_-]*/i, '')
      .replace(/\s_\s/g, ' | ').replace(/_/g, ' ').replace(/[｜¦]/g, ' | ')
      .replace(/^[\s♫♪🎼🎵🎶]+/u, '')                // nốt nhạc trang trí ở đầu
      .replace(new RegExp('\\s*' + NOTES.source + '.*$', 'u'), '') // phần mô tả sau nốt nhạc
      .replace(/\s*[[【][^\]】]*[\]】]/g, '')       // [mã video], [Official Lyric Video]
      .replace(/\s*\(([^)]*)\)/g, (m, inner) => (isNoise(inner) ? '' : m))
      .replace(/\s#\S+/g, '')
      .replace(/\s+/g, ' ').trim();
    if (/^\d+$/.test(s)) s = '';

    const segs = s.split(/\s*\|\s*/).map((x) => x.trim()).filter((x) => x && !isNoise(x));
    const dash = (segs[0] || '').split(/\s+[-–—]\s+/).filter((x) => x && !isNoise(x));
    let title = dash[0] || '', artist = '', L = '', R = '';
    if (dash.length >= 2) {
      // Mặc định "Ca sĩ - Tên bài" (như README); chỉ đảo khi vế trước rõ là tên bài
      L = dash[0]; R = dash.slice(1).join(' - ');
      [title, artist] = titleMark(L) && !titleMark(R) ? [L, R] : [R, L];
    } else if (dash.length === 1 && segs.length >= 2) {
      // Kiểu YouTube "TÊN BÀI | CA SĨ"
      [title, artist] = titleMark(segs[1]) && !titleMark(segs[0]) ? [segs[1], segs[0]] : [dash[0], segs[1]];
    }
    title = title.trim();
    artist = cleanArtist(artist);
    const empty = !title;
    if (empty) title = tiktok ? 'Nhạc TikTok' : 'Bài hát không tên';
    return { artist, title, named: !!artist, empty, L, R };
  }

  const isChannel = (s) => /\b(music|official|offical|channel|records?|entertainment|media|studio|tv|vn|label|production)\b/i.test(s);
  const junkTag = (s) => /^\s*(track|bài|audio|untitled|unknown|new recording|kênh)\s*\d*\s*$/i.test(s)
    || /(www\.|\.(com|net|org|vn|io)(\b|_))/i.test(s);

  // Ghép thông tin trong file (rec) với tên đoán từ tên file (fallback). null = không có gì để dùng
  function nameFromTags(fallback, rec) {
    const raw = rec && rec.title && !junkTag(rec.title) ? rec.title : '';
    const anyArtist = rec && rec.artist && !junkTag(rec.artist) ? cleanArtist(rec.artist) : '';
    const tagArtist = anyArtist && !isChannel(anyArtist) ? anyArtist : '';
    const fbReal = !PLACEHOLDER.has(fallback.title);
    const p = raw ? parseName(raw, false) : null;
    if ((!p || p.empty) && !tagArtist) return null;

    let title = fallback.title, artist = '';
    if (p && !p.empty) {
      title = p.title; artist = p.artist;
      if (p.L) {
        // Tên bài trong file có dạng "A - B": vế nào trùng tên ca sĩ trong file thì là ca sĩ
        const inL = sameName(p.L, anyArtist), inR = sameName(p.R, anyArtist);
        if (inL !== inR) {
          [artist, title] = inL ? [cleanArtist(p.L), p.R] : [cleanArtist(p.R), p.L];
        } else if (tagArtist && titleMark(p.R) && !titleMark(p.L)) {
          // "Bohemian Rhapsody - Remastered 2011" kèm ca sĩ "Queen": cả chuỗi là tên bài
          title = p.L + ' - ' + p.R; artist = tagArtist;
        }
      }
      // Tên trong file toàn chữ nước ngoài (vd. tiếng Trung) mà tên file có chữ Việt: giữ tên file
      if (!LATIN.test(title) && LATIN.test(fallback.title) && fbReal) title = fallback.title;
    }
    // Tên file "Tên bài - Ca sĩ" bị đọc ngược: "ca sĩ" đoán từ tên file thật ra là tên bài
    let fbArtist = fallback.artist || '';
    if (fbArtist && normName(fbArtist) === normName(title)) fbArtist = fbReal ? fallback.title : '';
    artist = artist || tagArtist || fbArtist;
    if (artist && normName(artist) === normName(title)) artist = '';
    return { title, artist };
  }
  // ---- names:end

  function hash(str) {
    let h = 2166136261;
    for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  let toastTimer;
  function toast(msg, ms = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function setStatus(msg) { statusEl.textContent = msg || ''; }

  function repoInfo() {
    const host = location.hostname;
    if (host.endsWith('.github.io')) {
      const owner = host.split('.')[0];
      const seg = location.pathname.split('/').filter(Boolean)[0];
      // Trang dạng owner.github.io (không có tên repo trong đường dẫn)
      const repo = seg && !seg.includes('.') ? seg : `${owner}.github.io`;
      return { owner, repo };
    }
    return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
  }

  // fetch có giới hạn thời gian: mạng chập chờn trên đường không được làm treo app
  function fetchWithTimeout(url, opts = {}, ms = 6000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    return fetch(url, { ...opts, signal: ac.signal }).finally(() => clearTimeout(timer));
  }

  // Đọc tối đa n byte đầu của một Response rồi ngắt (không tải cả file)
  async function readUpTo(res, n) {
    if (!res.body || !res.body.getReader) {
      const b = new Uint8Array(await res.arrayBuffer());
      return b.subarray(0, n);
    }
    const reader = res.body.getReader();
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, n - got);
      out.set(value.subarray(0, take), got);
      got += take;
    }
    reader.cancel().catch(() => {});
    return out.subarray(0, got);
  }

  function limiter(n) {
    let active = 0;
    const q = [];
    const pump = () => {
      while (active < n && q.length) {
        const { fn, resolve, reject } = q.shift();
        active++;
        Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; pump(); });
      }
    };
    return (fn) => new Promise((resolve, reject) => { q.push({ fn, resolve, reject }); pump(); });
  }

  // ================= Màu =================
  function hexToRgb(hex) {
    const v = parseInt(hex.slice(1), 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > .5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h * 60, s, l];
  }
  function hslToHex(h, s, l) {
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return '#' + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
  }
  function luminance(hex) {
    const c = hexToRgb(hex).map((v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
    return .2126 * c[0] + .7152 * c[1] + .0722 * c[2];
  }

  // Lấy màu "có lửa" nhất của ảnh: gom theo dải màu, ưu tiên màu rực
  function vibrantFrom(source) {
    const N = 28;
    const c = document.createElement('canvas');
    c.width = c.height = N;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, N, N);
    const d = ctx.getImageData(0, 0, N, N).data;
    const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    for (let i = 0; i < d.length; i += 4) {
      const [h, s, l] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
      const score = s * s * Math.max(0, 1 - Math.abs(l - .55) * 1.8);
      if (score < .03) continue;
      const bin = bins[Math.floor(h / 30) % 12];
      bin.w += score; bin.r += d[i] * score; bin.g += d[i + 1] * score; bin.b += d[i + 2] * score;
    }
    const best = bins.reduce((a, b) => (b.w > a.w ? b : a));
    if (best.w < 1.2) return null; // ảnh gần như đen trắng
    const [h, s, l] = rgbToHsl(best.r / best.w, best.g / best.w, best.b / best.w);
    return hslToHex(h, Math.min(.95, Math.max(.62, s)), Math.min(.6, Math.max(.5, l)));
  }

  function setAccent(color) {
    const c = color || DEFAULT_ACCENT;
    const root = document.documentElement.style;
    const lum = luminance(c);
    root.setProperty('--accent', c);
    // .179 là điểm mà chữ đen và chữ kem có độ tương phản bằng nhau
    root.setProperty('--on-accent', lum > .179 ? '#0e0d0b' : '#f2ede3');
    // Màu nhấn quá tối thì làm sáng lên khi dùng làm chữ trên nền đen
    const [h, s] = rgbToHsl(...hexToRgb(c));
    root.setProperty('--accent-text', lum < .2 ? hslToHex(h, Math.max(s, .5), .7) : c);
  }

  // ================= Ảnh bìa =================
  const META_V = 1;
  const arts = new Map();      // id -> { thumb, color, real }
  const artJobs = new Map();
  let fullArt = { id: null, url: null };
  const metaLimit = limiter(2);

  // Bảng màu poster tự vẽ: [nền, chữ, nhấn]
  const PALETTES = [
    ['#ff4b1f', '#0e0d0b', '#f2ede3'],
    ['#f2ede3', '#0e0d0b', '#ff4b1f'],
    ['#2440ff', '#f2ede3', '#ffd21f'],
    ['#ffd21f', '#0e0d0b', '#ff4b1f'],
    ['#0f6b4f', '#f2ede3', '#ffd21f'],
    ['#8a1c12', '#f2ede3', '#ff8a5c'],
    ['#161513', '#ff4b1f', '#f2ede3'],
    ['#00a6c8', '#0e0d0b', '#f2ede3'],
    ['#ff8a00', '#0e0d0b', '#f2ede3'],
    ['#26241f', '#ffd21f', '#f2ede3'],
  ];

  let fontsReady = null;
  function waitFonts() {
    if (!fontsReady) {
      fontsReady = document.fonts
        ? Promise.all([
          document.fonts.load('900 64px "Big Shoulders Display"', 'ĐƯỜNG VỀ ÂĂÊÔƠƯ'),
          document.fonts.load('700 20px "Be Vietnam Pro"', 'Đường Về'),
        ]).catch(() => {})
        : Promise.resolve();
    }
    return fontsReady;
  }

  let noiseTile = null;
  function noise() {
    if (!noiseTile) {
      noiseTile = document.createElement('canvas');
      noiseTile.width = noiseTile.height = 128;
      const ctx = noiseTile.getContext('2d');
      const img = ctx.createImageData(128, 128);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = Math.random() * 255;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    }
    return noiseTile;
  }

  // Ngắt dòng chữ hoa sao cho vừa khung, cỡ chữ lớn nhất có thể
  function fitLines(ctx, text, maxW, maxLines, maxSize, minSize, weight = 900) {
    const words = text.toUpperCase().split(/\s+/).filter(Boolean);
    for (let size = maxSize; size >= minSize; size -= 2) {
      ctx.font = `${weight} ${size}px "Big Shoulders Display", "Arial Narrow", sans-serif`;
      const lines = [];
      let line = '';
      let ok = true;
      for (const w of words) {
        const test = line ? `${line} ${w}` : w;
        if (ctx.measureText(test).width <= maxW) line = test;
        else {
          if (!line || ctx.measureText(w).width > maxW) { ok = false; break; }
          lines.push(line);
          line = w;
        }
      }
      if (line) lines.push(line);
      if (ok && lines.length <= maxLines) return { size, lines };
    }
    ctx.font = `${weight} ${minSize}px "Big Shoulders Display", sans-serif`;
    return { size: minSize, lines: [text.toUpperCase()].slice(0, maxLines) };
  }

  function road(ctx, x, y, w, h, color, dash, gap) {
    ctx.fillStyle = color;
    for (let i = x; i < x + w; i += dash + gap) ctx.fillRect(i, y, Math.min(dash, x + w - i), h);
  }

  // Poster tự vẽ cho bài không có ảnh bìa
  function drawPoster(S, t) {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const ctx = c.getContext('2d');
    const h = hash(t.id);
    const [bg, fg, ac] = PALETTES[h % PALETTES.length];
    const variant = (h >>> 8) % 3;
    const u = S / 100;
    const title = t.title || 'Không tên';
    const artist = (t.artist || 'Đường Về').toUpperCase();
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, S, S);
    ctx.textBaseline = 'alphabetic';

    const small = (txt, x, y, color, align = 'left') => {
      ctx.font = `700 ${3.6 * u}px "Be Vietnam Pro", sans-serif`;
      ctx.fillStyle = color;
      ctx.textAlign = align;
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${0.5 * u}px`;
      ctx.fillText(txt, x, y);
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      ctx.textAlign = 'left';
    };

    if (variant === 0) {
      // Tên ca sĩ trên cùng, tên bài khổng lồ dưới đáy
      small(artist.slice(0, 32), 7 * u, 11 * u, fg);
      ctx.fillStyle = fg;
      ctx.fillRect(7 * u, 14 * u, 86 * u, 0.6 * u);
      const { size, lines } = fitLines(ctx, title, 86 * u, 4, 34 * u, 12 * u);
      ctx.fillStyle = fg;
      lines.forEach((ln, i) => ctx.fillText(ln, 6.5 * u, 93 * u - (lines.length - 1 - i) * size * .88));
      ctx.fillStyle = ac;
      ctx.fillRect(83 * u, 7 * u, 10 * u, 4 * u);
    } else if (variant === 1) {
      // Tên bài phía trên, một "con đường" cắt ngang, số bài ở góc
      const { size, lines } = fitLines(ctx, title, 86 * u, 3, 30 * u, 12 * u);
      ctx.fillStyle = fg;
      lines.forEach((ln, i) => ctx.fillText(ln, 6.5 * u, 8 * u + size * .8 + i * size * .88));
      ctx.fillStyle = fg;
      ctx.fillRect(0, 70 * u, S, 12 * u);
      road(ctx, 3 * u, 75.4 * u, 94 * u, 1.2 * u, bg, 7 * u, 4 * u);
      small(artist.slice(0, 30), 7 * u, 93 * u, fg);
      small(pad2(t.no || 1), 93 * u, 93 * u, ac, 'right');
    } else {
      // Số bài khổng lồ nét viền làm nền, tên bài đè lên
      ctx.font = `900 ${110 * u}px "Big Shoulders Display", sans-serif`;
      ctx.lineWidth = 0.7 * u;
      ctx.strokeStyle = fg;
      ctx.globalAlpha = .35;
      ctx.strokeText(pad2(t.no || 1), -4 * u, 92 * u);
      ctx.globalAlpha = 1;
      const { size, lines } = fitLines(ctx, title, 80 * u, 3, 26 * u, 11 * u);
      const top = 58 * u - (lines.length * size * .88) / 2;
      ctx.fillStyle = ac;
      ctx.fillRect(7 * u, top - 4 * u, 6 * u, 1.4 * u);
      ctx.fillStyle = fg;
      lines.forEach((ln, i) => ctx.fillText(ln, 7 * u, top + size * .8 + i * size * .88));
      small(artist.slice(0, 30), 7 * u, 93 * u, fg);
    }

    // Hạt in
    ctx.globalAlpha = .07;
    ctx.globalCompositeOperation = 'overlay';
    ctx.fillStyle = ctx.createPattern(noise(), 'repeat');
    ctx.fillRect(0, 0, S, S);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    const tone = (bg === '#161513' || bg === '#26241f' || bg === '#f2ede3') ? (fg === '#0e0d0b' ? ac : fg) : bg;
    return { canvas: c, color: tone };
  }

  const toBlob = (canvas, type = 'image/jpeg', q = .86) =>
    new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, q));

  function shrink(source, size) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    const sw = source.width, sh = source.height;
    const side = Math.min(sw, sh);
    ctx.drawImage(source, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, size, size);
    return c;
  }

  async function posterArt(t) {
    await waitFonts();
    const { canvas, color } = drawPoster(600, t);
    const blob = await toBlob(shrink(canvas, 256));
    return { thumb: blob ? URL.createObjectURL(blob) : '', color, real: false };
  }

  async function posterFull(t) {
    await waitFonts();
    const blob = await toBlob(drawPoster(1000, t).canvas, 'image/jpeg', .9);
    return blob ? URL.createObjectURL(blob) : '';
  }

  function loadImage(blob) {
    if (window.createImageBitmap) return createImageBitmap(blob);
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Ảnh hỏng')); };
      img.src = url;
    });
  }

  // Lấy phần đầu file chứa thẻ thông tin (không tải cả bài)
  const TAG_CAP = 2 << 20; // thẻ lớn hơn 2 MB (ảnh bìa quá nặng) thì bỏ qua, dùng poster
  async function headOfBlob(blob, P) {
    const first = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const n = P.id3Size(first);
    if (n) return n > 8 << 20 ? null : blob.slice(0, n).arrayBuffer();
    // Chỉ m4a/mp4 mới cần đọc cả file (thông tin có thể nằm cuối); wav/flac thì bỏ qua
    const isMp4 = String.fromCharCode(...first.subarray(4, 8)) === 'ftyp';
    if (isMp4 && blob.size <= 40 << 20) return blob.arrayBuffer();
    return null;
  }

  // Tải một đoạn byte; hẹn giờ phủ cả lúc đọc dữ liệu (mạng chập chờn không làm treo)
  async function fetchBytes(url, from, to, ms) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${from}-${to}` }, signal: ac.signal });
      if (res.status !== 206) {
        if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
        throw new Error(`range ${res.status}`); // lỗi tạm thời: không lưu, lần sau thử lại
      }
      return await readUpTo(res, to - from + 1);
    } finally {
      clearTimeout(timer);
    }
  }

  async function headOfUrl(url, P) {
    const first = await fetchBytes(url, 0, 9, 8000);
    const n = P.id3Size(first);
    const isMp4 = /\.(m4a|mp4)$/i.test(url);
    if (!n && !isMp4) return null;
    if (n > TAG_CAP) return null;
    const want = n || 512 * 1024;
    const bytes = await fetchBytes(url, 0, want - 1, 20000);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  // Ảnh bìa gốc có thể 3000px: thu về tối đa 1200px cho nhẹ bộ nhớ
  async function normalizeCover(img, blob) {
    if (Math.max(img.width, img.height) <= 1400) return blob;
    return (await toBlob(shrink(img, 1200), 'image/jpeg', .9)) || blob;
  }

  // Đọc thông tin + ảnh bìa. Trả về bản ghi để lưu, hoặc undefined nếu chưa đọc được (thử lại sau)
  async function extractMeta(t) {
    const P = window.NNMeta;
    if (!P) return undefined;
    let buf = null;
    if (t.offline) {
      const rec = await idbGet(t.id); // lỗi thì ném ra: không lưu kết quả rỗng
      if (rec && rec.blob) buf = await headOfBlob(rec.blob, P);
    } else if (t.url) {
      if (!navigator.onLine) return undefined;
      const saveData = navigator.connection && navigator.connection.saveData;
      if (saveData) return undefined;
      buf = await headOfUrl(t.url, P);
    } else {
      return undefined;
    }
    const rec = { id: t.id, v: META_V, title: '', artist: '', album: '', thumb: null, cover: null, color: null };
    const tags = buf ? P.parse(buf) : null;
    if (tags) {
      rec.title = tags.title || '';
      rec.artist = tags.artist || '';
      rec.album = tags.album || '';
      if (tags.picture && tags.picture.data && tags.picture.data.length > 200) {
        try {
          const cover = new Blob([tags.picture.data], { type: tags.picture.mime || 'image/jpeg' });
          const img = await loadImage(cover);
          rec.color = vibrantFrom(img);
          rec.thumb = await toBlob(shrink(img, 256));
          rec.cover = await normalizeCover(img, cover);
          if (img.close) img.close();
        } catch { /* ảnh hỏng: dùng poster */ }
      }
    }
    return rec;
  }

  // Ưu tiên tên bài / ca sĩ ghi trong file; tên file chỉ dùng khi file không có thông tin
  function applyTags(t, rec) {
    if (t.tagged) return false;
    t.tagged = true;
    const n = nameFromTags(t, rec);
    if (!n || (n.title === t.title && n.artist === t.artist)) return false;
    t.title = n.title;
    t.artist = n.artist;
    return true;
  }

  function ensureArt(t) {
    if (!t) return Promise.resolve(null);
    if (arts.has(t.id)) return Promise.resolve(arts.get(t.id));
    if (artJobs.has(t.id)) return artJobs.get(t.id);
    const job = (async () => {
      let rec = await metaGet(t.id).catch(() => null);
      if (!rec || rec.v !== META_V) {
        // Bài online đang phát: đợi nhạc chạy rồi mới đọc ảnh bìa, để không tranh băng thông 4G
        if (!t.offline && t.id === currentId && playIntent && audio.readyState < 3) {
          await new Promise((r) => { audio.addEventListener('playing', r, { once: true }); setTimeout(r, 15000); });
        }
        const run = () => extractMeta(t);
        const got = await (t.id === currentId ? run() : metaLimit(run)).catch(() => undefined);
        if (got) { rec = got; metaPut(got).catch(() => {}); tagCache.set(t.id, { title: got.title, artist: got.artist }); }
      }
      // Danh sách có thể đã được làm mới trong lúc chờ: ghi vào bản đang dùng
      const live = byId(t.id) || t;
      if (rec && applyTags(live, rec)) scheduleTextRefresh();
      const art = rec && rec.thumb
        ? { thumb: URL.createObjectURL(rec.thumb), color: rec.color, real: true }
        : await posterArt(live);
      arts.set(t.id, art);
      paintAll(t.id);
      return art;
    })().catch(async () => {
      const art = await posterArt(t);
      arts.set(t.id, art);
      paintAll(t.id);
      return art;
    }).finally(() => artJobs.delete(t.id));
    artJobs.set(t.id, job);
    return job;
  }

  function paintEl(el, art) {
    if (art && art.thumb) el.style.backgroundImage = `url("${art.thumb}")`;
  }
  function paintAll(id) {
    const art = arts.get(id);
    if (!art) return;
    document.querySelectorAll('[data-art]').forEach((el) => { if (el.dataset.art === id) paintEl(el, art); });
  }

  // Chỉ đọc ảnh bìa cho những dòng sắp hiện trên màn hình
  const io = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        ensureArt(byId(e.target.dataset.art));
      }
    }, { rootMargin: '400px 0px' })
    : null;

  function bindArt(el, t, lazy = true) {
    if (!t) { el.removeAttribute('data-art'); el.style.backgroundImage = ''; return; }
    el.dataset.art = t.id;
    const art = arts.get(t.id);
    if (art) { paintEl(el, art); return; }
    el.style.backgroundImage = '';
    if (lazy && io) io.observe(el); else ensureArt(t);
  }

  async function currentFullArt(t) {
    if (fullArt.id === t.id && fullArt.url) return fullArt.url;
    const rec = await metaGet(t.id).catch(() => null);
    const url = rec && rec.cover ? URL.createObjectURL(rec.cover) : await posterFull(t);
    if (currentId !== t.id) { if (url) URL.revokeObjectURL(url); return null; }
    if (fullArt.url) URL.revokeObjectURL(fullArt.url);
    fullArt = { id: t.id, url };
    return url;
  }

  // Ảnh bìa lớn + màu chủ đạo + màn hình khoá cho bài đang nghe
  async function applyCurrentArt(t) {
    const art = arts.get(t.id);
    if (art) setAccent(art.color);
    const url = await currentFullArt(t);
    if (!url || currentId !== t.id) return;
    const img = $('npArt');
    if (img.src !== url) img.src = url;
    updateMediaSession(t, url);
  }

  let refreshTimer = null;
  function scheduleTextRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      render();
      const t = byId(currentId);
      if (t) updateNowPlaying(t, false);
    }, 250);
  }

  // ================= Đọc danh sách nhạc =================
  const REPO_CACHE_KEY = 'nn-repo-list';
  function cachedRepoList() {
    try { return JSON.parse(localStorage.getItem(REPO_CACHE_KEY) || 'null'); } catch { return null; }
  }

  async function fetchRepoList(force) {
    const cached = cachedRepoList();
    // Dùng bộ nhớ đệm 10 phút để không vượt giới hạn 60 lần/giờ của GitHub API
    if (!force && cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.files;

    const { owner, repo } = repoInfo();
    let files = null;

    try {
      const res = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${repo}/contents/${MUSIC_DIR}`, {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          files = data.filter((f) => f.type === 'file' && AUDIO_EXT.test(f.name)).map((f) => f.name);
        }
      } else if (res.status === 404) {
        files = [];
      }
    } catch { /* mất mạng hoặc bị chặn */ }

    if (files === null) {
      // Dự phòng: music/playlist.json (mảng tên file)
      try {
        const res = await fetchWithTimeout(`${MUSIC_DIR}/playlist.json`, { cache: 'no-store' }, 4000);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            files = data.map((x) => (typeof x === 'string' ? x : x && x.file)).filter((n) => n && AUDIO_EXT.test(n));
          }
        }
      } catch { /* bỏ qua */ }
    }

    if (files === null) return cached ? cached.files : [];

    try { localStorage.setItem(REPO_CACHE_KEY, JSON.stringify({ at: Date.now(), files })); } catch { /* bỏ qua */ }
    return files;
  }

  async function loadLibrary(force = false) {
    if (!tracks.length) setStatus('Đang tải…');
    let stored = [];
    try { stored = await idbMetaAll(); } catch { toast('Không mở được bộ nhớ của trình duyệt'); }
    if (!tagCache.size) await loadTagCache().catch(() => {});

    // Hiện ngay danh sách đã biết (nhạc trên máy + danh sách lần trước), rồi mới hỏi mạng
    const cached = cachedRepoList();
    if (!tracks.length && (stored.length || (cached && cached.files.length))) {
      setTracks(cached ? cached.files : [], stored);
    }

    const names = await fetchRepoList(force);
    setTracks(names, stored);
    return tracks.length;
  }

  function setTracks(names, stored) {
    const storedById = new Map(stored.map((r) => [r.id, r]));
    const old = new Map(tracks.map((t) => [t.id, t]));
    const keep = (t) => {
      // Giữ tên lấy từ thẻ ID3 đã đọc trước đó
      const o = old.get(t.id);
      if (o && o.tagged) { t.title = o.title; t.artist = o.artist; t.tagged = true; }
      else if (tagCache.has(t.id)) applyTags(t, tagCache.get(t.id));
      return t;
    };
    const byTitle = (a, b) => a.title.localeCompare(b.title, 'vi', { sensitivity: 'base', numeric: true });

    const repoTracks = names.map((name) => {
      const id = `repo:${name}`;
      const { artist, title, named } = parseName(name, true);
      return keep({
        id, title, artist, named, source: 'repo',
        url: `${MUSIC_DIR}/${encodeURIComponent(name)}`,
        offline: storedById.has(id),
      });
    }).sort(byTitle);
    const repoIds = new Set(repoTracks.map((t) => t.id));

    // Bài đã tải về nhưng không còn trên repo vẫn nghe được (offline)
    const orphanRepo = stored
      .filter((r) => r.source === 'repo' && !repoIds.has(r.id))
      .map((r) => keep({ id: r.id, title: r.title, artist: r.artist, named: !!r.artist, source: 'repo', url: null, offline: true }));

    const localTracks = stored
      .filter((r) => r.source === 'local')
      .sort((a, b) => (a.added || 0) - (b.added || 0))
      .map((r) => keep({ id: r.id, title: r.title, artist: r.artist, named: !!r.artist, source: 'local', offline: true }));

    tracks = [...repoTracks, ...orphanRepo, ...localTracks];
    tracks.forEach((t, i) => { t.no = i + 1; });
    upNext = upNext.filter((id) => byId(id));
    syncShuffle();
    render();
    renderRecent();
    const cur = byId(currentId);
    if (cur) updateNowPlaying(cur, false);
  }

  // ================= Hiển thị =================
  const norm = (s) => (s || '').normalize('NFC').toLowerCase();
  const byId = (id) => tracks.find((t) => t.id === id);

  function visibleTracks() {
    const q = norm(query.trim());
    return tracks.filter((t) => {
      if (filter === 'offline' && !t.offline) return false;
      if (!q) return true;
      return norm(`${t.title} ${t.artist}`).includes(q);
    });
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(inner, cls) {
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    if (cls) s.setAttribute('class', cls);
    s.innerHTML = inner;
    return s;
  }
  const I = {
    more: '<rect x="3" y="11" width="4" height="2.4"/><rect x="10" y="11" width="4" height="2.4"/><rect x="17" y="11" width="4" height="2.4"/>',
    down: '<path d="M12 3v13m0 0-5-5m5 5 5-5M4 21h16"/>',
    next: '<path d="M4 6h11M4 11h11M4 16h6M15 14v7l5-3.5z"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
    plus: '<path d="M12 4v16M4 12h16"/>',
    all: '<path d="M4 18h16M8 14l4 4 4-4M12 3v15"/>',
  };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function render() {
    const vis = visibleTracks();
    listEl.textContent = '';
    emptyEl.hidden = tracks.length !== 0;
    document.querySelector('.actions').hidden = tracks.length === 0;
    const frag = document.createDocumentFragment();

    for (const t of vis) {
      const li = el('li', 'row' + (t.id === currentId ? ' playing' : ''));
      li.dataset.id = t.id;

      const num = el('span', 'r-num', pad2(t.no));
      const eq = el('span', 'eq');
      eq.innerHTML = '<i></i><i></i><i></i>';
      num.append(eq);

      const art = el('span', 'art');
      bindArt(art, t);

      const meta = el('span', 'r-meta');
      const sub = el('span', 'r-sub');
      if (t.offline) sub.append(el('i', 'r-saved'));
      sub.append(el('span', 'r-sub-text', t.artist || (t.source === 'local' ? 'Trên máy' : 'Chưa rõ ca sĩ')));
      meta.append(el('span', 'r-title', t.title), sub);
      meta.firstChild.style.display = 'block';

      const more = el('button', 'r-more' + (busy.has(t.id) ? ' busy' : ''));
      more.type = 'button';
      more.dataset.action = 'more';
      more.setAttribute('aria-label', 'Tuỳ chọn bài hát');
      more.append(svg(busy.has(t.id) ? I.down : I.more, busy.has(t.id) ? 'line' : 'fill'));

      li.append(num, art, meta, more);
      frag.append(li);
    }

    listEl.append(frag);
    if (tracks.length && !vis.length) setStatus('Không thấy bài nào');
    else setStatus(tracks.length ? `${vis.length === tracks.length ? '' : vis.length + ' / '}${tracks.length} bài` : '');
  }

  function markPlaying() {
    listEl.querySelectorAll('.row').forEach((li) => li.classList.toggle('playing', li.dataset.id === currentId));
  }

  // ---- Vừa nghe ----
  const RECENT_KEY = 'nn-recent';
  function recentIds() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; }
  }
  function pushRecent(id) {
    const ids = [id, ...recentIds().filter((x) => x !== id)].slice(0, 20);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(ids)); } catch { /* bỏ qua */ }
    renderRecent();
  }
  function renderRecent() {
    // Bài đang nghe đã có ở poster phía trên, không lặp lại ở đây
    const items = recentIds().filter((id) => id !== currentId).map(byId).filter(Boolean).slice(0, 12);
    const box = $('recent');
    $('recentSec').hidden = items.length < 1;
    box.textContent = '';
    for (const t of items) {
      const card = el('button', 'card');
      card.type = 'button';
      card.dataset.id = t.id;
      const art = el('span', 'art');
      bindArt(art, t);
      card.append(art, el('span', 'card-title', t.title), el('span', 'card-sub', t.artist || ' '));
      box.append(card);
    }
  }

  // ---- Ngày giờ ----
  const DAYS = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
  function tickClock() {
    const d = new Date();
    const h = d.getHours();
    $('today').textContent = `${DAYS[d.getDay()]} ${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
    $('clock').textContent = `${pad2(h)}:${pad2(d.getMinutes())}`;
    $('mood').textContent = h < 5 ? 'Khuya rồi' : h < 10 ? 'Giờ đi làm' : h < 16 ? 'Giữa ngày' : h < 20 ? 'Giờ tan tầm' : 'Đêm xuống';
  }

  // ---- Bài đang nghe ----
  function fitTitle(node, max, min) {
    node.style.webkitLineClamp = 'unset';
    let size = max;
    node.style.fontSize = size + 'px';
    while (size > min && node.scrollHeight > size * (0.98 * 2 + 0.16) + 4) {
      size -= 2;
      node.style.fontSize = size + 'px';
    }
    node.style.webkitLineClamp = '';
  }

  function updateNowPlaying(t, withArt = true) {
    const total = tracks.length;
    const no = t ? `${pad2(t.no)} / ${pad2(total)}` : '';
    const artist = t ? (t.artist || (t.source === 'local' ? 'Trên máy' : 'Chưa rõ ca sĩ')) : '';
    $('nowTitle').textContent = t ? t.title : 'Chưa chọn bài';
    $('nowArtist').textContent = t ? artist : ' ';
    $('miniTitle').textContent = t ? t.title : '';
    $('miniSub').textContent = artist;
    $('heroTitle').textContent = t ? t.title : '';
    $('heroSub').textContent = artist;
    $('heroNo').textContent = no;
    $('npNo').textContent = no;
    sheetEl.dataset.no = t ? pad2(t.no) : '';
    bindArt($('miniArt'), t, false);
    bindArt($('heroArt'), t, false);
    miniEl.hidden = !t;
    heroEl.hidden = !t;
    document.title = t ? `${t.title} · Đường Về` : 'Đường Về';
    if (sheetEl.classList.contains('open')) { fitTitle($('nowTitle'), titleMax(), 30); placeBand(); }
    if (t && withArt) {
      const art = arts.get(t.id);
      setAccent(art ? art.color : null);
      // Màn hình khoá đổi tên bài ngay; ảnh bìa cập nhật sau khi đọc xong
      updateMediaSession(t, fullArt.id === t.id ? fullArt.url : null);
      ensureArt(t).then(() => { if (currentId === t.id) applyCurrentArt(byId(t.id) || t); });
    }
    $('playAllCount').textContent = tracks.length ? `${tracks.length} bài` : '';
    renderRecent();
    if (!queueEl.hidden) renderQueue();
  }

  // Mảng màu poster cắt ngang ảnh bìa ở khoảng 62% chiều cao ảnh
  function placeBand() {
    const s = sheetEl.getBoundingClientRect();
    const r = artWrap.getBoundingClientRect();
    if (!r.height) return;
    sheetEl.style.setProperty('--band', `${Math.round(r.top - s.top + r.height * 0.62)}px`);
  }
  const titleMax = () => (innerHeight < 680 ? 42 : 56);

  function updateHeroLabel() {
    $('heroEyebrow').textContent = audio.paused ? 'Nghe tiếp' : 'Đang nghe';
  }

  // ---- Màn hình đang phát ----
  function openSheet() {
    sheetEl.classList.add('open');
    sheetEl.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => { fitTitle($('nowTitle'), titleMax(), 30); placeBand(); });
  }
  function closeSheet() {
    sheetEl.classList.remove('open');
    sheetEl.setAttribute('aria-hidden', 'true');
    sheetEl.style.transform = '';
  }

  function toggleQueue() {
    const show = queueEl.hidden;
    queueEl.hidden = !show;
    artWrap.style.visibility = show ? 'hidden' : '';
    $('btnQueue').classList.toggle('on', show);
    if (show) renderQueue();
  }

  function upcoming(limit = 30) {
    const out = [];
    const seen = new Set([currentId]);
    for (const id of upNext) { if (!seen.has(id) && playable(byId(id))) { out.push({ id, manual: true }); seen.add(id); } }
    const order = playOrder();
    const start = order.indexOf(currentId); // -1 khi chưa có bài: bắt đầu từ bài đầu tiên
    for (let k = 1; k <= order.length && out.length < limit; k++) {
      const idx = start + k;
      if (idx >= order.length && repeat === 'off') break;
      const id = order[idx % order.length];
      if (seen.has(id) || !playable(byId(id))) continue;
      seen.add(id);
      out.push({ id, manual: false });
    }
    return out;
  }

  function renderQueue() {
    const list = $('queueList');
    list.textContent = '';
    upcoming().forEach(({ id, manual }, i) => {
      const t = byId(id);
      const li = el('li', 'q-row');
      li.dataset.id = id;
      const art = el('span', 'art');
      bindArt(art, t);
      const meta = el('span', 'r-meta');
      const title = el('span', 'r-title', t.title);
      title.style.display = 'block';
      const sub = el('span', 'r-sub');
      if (manual) sub.append(el('span', 'q-tag', 'Chèn'));
      sub.append(el('span', 'r-sub-text', t.artist || (t.source === 'local' ? 'Trên máy' : 'Chưa rõ ca sĩ')));
      meta.append(title, sub);
      // Đánh số theo thứ tự sẽ phát (1, 2, 3…), không theo số bài trong tracklist
      li.append(el('span', 'r-num', String(i + 1)), art, meta);
      list.append(li);
    });
    if (!list.children.length) list.append(el('li', 'q-row q-end', 'Hết danh sách — bài này là bài cuối.'));
  }

  function paintProgress() {
    const d = audio.duration;
    const c = seeking ? seekRatio * (isFinite(d) ? d : 0) : audio.currentTime;
    const pct = isFinite(d) && d > 0 ? Math.min(100, (c / d) * 100) : 0;
    $('fill').style.width = pct + '%';
    $('miniBar').style.width = pct + '%';
    $('heroFill').style.width = pct + '%';
    $('cur').textContent = fmt(c);
    $('dur').textContent = '-' + fmt(isFinite(d) ? d - c : 0);
    progressEl.setAttribute('aria-valuenow', String(Math.round(pct)));
  }

  // ---- Bảng tuỳ chọn ----
  const actsheet = $('actsheet');
  function showActions(head, items) {
    const h = $('actHead');
    h.textContent = '';
    if (head) {
      const art = el('span', 'art');
      bindArt(art, head, false);
      const txt = el('div');
      txt.append(el('div', 'ah-title', head.title), el('div', 'ah-sub', head.artist || (head.source === 'local' ? 'Trên máy' : '')));
      h.append(art, txt);
    }
    const box = $('actItems');
    box.textContent = '';
    for (const it of items) {
      const b = el('button', 'act' + (it.danger ? ' danger' : ''));
      b.type = 'button';
      b.append(svg(it.icon, 'line'), el('span', '', it.label));
      b.addEventListener('click', () => { hideActions(); it.run(); });
      box.append(b);
    }
    actsheet.hidden = false;
  }
  function hideActions() { actsheet.hidden = true; }

  function trackActions(t) {
    const items = [];
    if (t.id !== currentId) {
      items.push({ label: 'Phát tiếp theo', icon: I.next, run: () => {
        upNext = [t.id, ...upNext.filter((x) => x !== t.id)];
        toast(`Tiếp theo: ${t.title}`);
        if (!queueEl.hidden) renderQueue();
      } });
    }
    if (t.source === 'repo' && !t.offline && t.url) {
      items.push({ label: 'Tải về để nghe khi mất mạng', icon: I.down, run: () => downloadTrack(t) });
    }
    if (t.source === 'repo' && t.offline) {
      items.push({ label: 'Xoá bản đã tải về', icon: I.trash, danger: true, run: () => deleteTrack(t) });
    }
    if (t.source === 'local') {
      items.push({ label: 'Xoá khỏi máy', icon: I.trash, danger: true, run: () => deleteTrack(t) });
    }
    showActions(t, items);
  }

  function menuActions() {
    showActions(null, [
      { label: 'Làm mới danh sách', icon: I.refresh, run: async () => {
        const n = await loadLibrary(true);
        toast(n ? `${n} bài trong thư viện` : 'Chưa có bài nào');
      } },
      { label: 'Tải tất cả để nghe khi mất mạng', icon: I.all, run: () => downloadAll() },
      { label: 'Thêm nhạc từ máy', icon: I.plus, run: () => $('fileInput').click() },
    ]);
  }

  // ================= Phát nhạc =================
  // Trả về { src, objectUrl } — objectUrl khác null nếu là bản lưu trong máy
  async function sourceFor(t) {
    if (t.offline) {
      try {
        const rec = await idbGet(t.id);
        if (rec && rec.blob) {
          const url = URL.createObjectURL(rec.blob);
          return { src: url, objectUrl: url };
        }
      } catch { /* rơi xuống bản online */ }
    }
    return { src: t.url || null, objectUrl: null };
  }

  // ---- Mở khoá âm thanh của iOS ----
  // iOS chỉ cho phát khi có thao tác chạm. Đọc bài từ bộ nhớ máy là việc bất đồng bộ,
  // nên ngay lúc chạm ta phát một đoạn im lặng để "mở khoá" thẻ audio trước.
  let unlocked = false;
  let silentUrl = null;
  function silentSrc() {
    if (!silentUrl) {
      const n = 800, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
      const w = (o, s) => [...s].forEach((c, i) => { b[o + i] = c.charCodeAt(0); });
      w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVEfmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
      w(36, 'data'); v.setUint32(40, n, true); b.fill(128, 44);
      silentUrl = URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
    }
    return silentUrl;
  }
  const isSilent = () => !!silentUrl && audio.src === silentUrl;
  // Gọi ĐỒNG BỘ trong trình xử lý chạm, trước mọi await
  function primeAudio() {
    if (unlocked) return;
    unlocked = true;
    if (audio.src && !isSilent()) {
      audio.play().catch(() => {});
      return;
    }
    audio.src = silentSrc();
    audio.play().catch(() => {});
  }

  let playIntent = false;   // bài hiện tại được nạp để phát ngay (không phải chỉ khôi phục)
  let pendingSeek = null;   // listener khôi phục vị trí nghe dở
  let pendingStart = 0;     // vị trí sẽ tua tới khi bài nạp xong
  let loadSeq = 0;

  // autoplay=false: chỉ nạp bài (khi mở lại trang), không phát
  // auto=true: được gọi tự động (hết bài / lỗi) — nếu không phát được thì nhảy bài tiếp
  async function loadTrack(id, { autoplay = true, startAt = 0, auto = false } = {}) {
    const t = byId(id);
    if (!t) return false;
    const seq = ++loadSeq;

    if (pendingSeek) { audio.removeEventListener('loadedmetadata', pendingSeek); pendingSeek = null; }
    pendingStart = 0;

    const { src, objectUrl } = await sourceFor(t);
    // Nếu người dùng đã chọn bài khác trong lúc chờ, bỏ qua
    if (seq !== loadSeq) { if (objectUrl) URL.revokeObjectURL(objectUrl); return false; }

    if (!src) {
      toast('Bài này chưa được tải về máy');
      if (auto) skipFrom(id);
      return false;
    }

    currentId = id;
    playIntent = autoplay;
    upNext = upNext.filter((x) => x !== id);
    updateNowPlaying(t);
    markPlaying();

    const oldObjectUrl = currentObjectUrl;
    currentObjectUrl = objectUrl;
    audio.src = src;
    if (oldObjectUrl) URL.revokeObjectURL(oldObjectUrl);

    if (startAt > 0) {
      pendingStart = startAt;
      pendingSeek = () => {
        pendingSeek = null;
        if (currentId === id) { try { audio.currentTime = startAt; } catch { /* bỏ qua */ } }
        pendingStart = 0;
      };
      audio.addEventListener('loadedmetadata', pendingSeek, { once: true });
    }
    audio.load();
    paintProgress();
    saveState();
    if (autoplay) return play();
    return true;
  }

  async function play() {
    if (!audio.src || isSilent()) {
      const first = currentId || (shuffle ? shuffleOrder.find((x) => playable(byId(x))) : (visibleTracks().find(playable) || {}).id);
      if (!first) { toast('Chưa có bài hát nào'); return false; }
      return loadTrack(first);
    }
    try {
      await audio.play();
      return true;
    } catch (e) {
      if (e && e.name === 'NotAllowedError') toast('Bấm nút Phát để bắt đầu nghe');
      return false;
    }
  }

  function pause() { audio.pause(); }
  function toggle() {
    if (audio.paused) { primeAudio(); play(); } else pause();
  }

  // Khi mất mạng (hoặc đang ở tab "Đã tải về") chỉ phát bài đã có trong máy
  function playable(t) {
    if (!t) return false;
    if (t.offline) return true;
    return !!t.url && navigator.onLine && filter !== 'offline';
  }

  function playOrder() {
    return shuffle ? shuffleOrder : tracks.map((t) => t.id);
  }

  function neighbor(step, fromId = currentId) {
    const order = playOrder();
    const n = order.length;
    if (!n) return null;
    let idx = order.indexOf(fromId);
    if (idx === -1) idx = step > 0 ? -1 : 0;
    for (let k = 1; k <= n; k++) {
      let j = idx + step * k;
      if (j >= n || j < 0) {
        if (repeat === 'off' && step > 0) return null;
        j = ((j % n) + n) % n;
      }
      const id = order[j];
      if (playable(byId(id))) return id;
    }
    return null;
  }

  function takeUpNext() {
    while (upNext.length) {
      const id = upNext.shift();
      if (playable(byId(id))) return id;
    }
    return null;
  }

  function next(auto = false) {
    if (auto && repeat === 'one') {
      audio.currentTime = 0;
      play();
      return;
    }
    const id = takeUpNext() || neighbor(1);
    if (!id) {
      if (auto) { audio.pause(); audio.currentTime = 0; toast('Hết danh sách rồi'); }
      return;
    }
    loadTrack(id, { auto });
  }

  // Bỏ qua bài lỗi; dừng nếu cả danh sách đều lỗi
  function skipFrom(id) {
    errorStreak++;
    if (errorStreak >= tracks.length) { errorStreak = 0; return; }
    const nid = takeUpNext() || neighbor(1, id);
    if (nid && nid !== id) loadTrack(nid, { auto: true });
  }

  function prev() {
    // Giống máy nghe nhạc: đang nghe quá 3 giây thì quay về đầu bài
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    const id = neighbor(-1);
    if (id) loadTrack(id);
  }

  function rebuildShuffle(keepCurrent = true) {
    const ids = tracks.map((t) => t.id);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    // Bài đang nghe đứng đầu để "bài sau" không lặp lại nó
    if (keepCurrent && currentId && ids.includes(currentId)) {
      ids.splice(ids.indexOf(currentId), 1);
      ids.unshift(currentId);
    }
    shuffleOrder = ids;
  }

  // Khi danh sách thay đổi: giữ thứ tự ngẫu nhiên cũ, thêm bài mới vào vị trí ngẫu nhiên
  function syncShuffle() {
    const ids = new Set(tracks.map((t) => t.id));
    if (!shuffleOrder.length) { rebuildShuffle(); return; }
    shuffleOrder = shuffleOrder.filter((id) => ids.has(id));
    const known = new Set(shuffleOrder);
    for (const id of ids) {
      if (!known.has(id)) shuffleOrder.splice(1 + Math.floor(Math.random() * shuffleOrder.length), 0, id);
    }
  }

  function playAll(shuffled) {
    primeAudio();
    shuffle = shuffled;
    upNext = [];
    if (shuffled) rebuildShuffle(false);
    syncModeButtons();
    saveState();
    const first = shuffled ? shuffleOrder.find((id) => playable(byId(id))) : (tracks.find(playable) || {}).id;
    if (!first) { toast(navigator.onLine ? 'Chưa có bài hát nào' : 'Chưa có bài nào được tải về máy'); return; }
    loadTrack(first);
  }

  // ================= Media Session (màn hình khoá / Control Center) =================
  const ICONS = [
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
  ];

  function updateMediaSession(t, coverUrl) {
    if (!('mediaSession' in navigator) || !t) return;
    const artwork = ICONS.map((a) => ({ ...a, src: new URL(a.src, location.href).href }));
    if (coverUrl) artwork.unshift({ src: coverUrl, sizes: '1000x1000' });
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist || '',
        album: 'Đường Về',
        artwork,
      });
    } catch { /* trình duyệt cũ */ }
  }

  function updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const d = audio.duration;
    if (!isFinite(d) || d <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: d,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(Math.max(audio.currentTime, 0), d),
      });
    } catch { /* bỏ qua */ }
  }

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const handlers = {
      play: () => play(),
      pause: () => pause(),
      previoustrack: () => prev(),
      nexttrack: () => next(),
      seekto: (d) => {
        if (d.seekTime == null) return;
        if (d.fastSeek && 'fastSeek' in audio) audio.fastSeek(d.seekTime);
        else audio.currentTime = d.seekTime;
        updatePositionState();
      },
      stop: () => { pause(); audio.currentTime = 0; },
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try { ms.setActionHandler(action, fn); } catch { /* hành động không được hỗ trợ */ }
    }
    // Không đăng ký seekbackward/seekforward để iOS hiện nút "bài trước/bài sau"
    for (const action of ['seekbackward', 'seekforward']) {
      try { ms.setActionHandler(action, null); } catch { /* bỏ qua */ }
    }
  }

  // ================= Thêm / tải / xoá =================
  async function addLocalFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));
    if (!files.length) { toast('Không có file nhạc nào được chọn'); return; }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    let ok = 0;
    for (const [i, f] of files.entries()) {
      setStatus(`Đang lưu ${i + 1}/${files.length}`);
      const { artist, title } = parseName(f.name, true);
      const id = `local:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        // Đọc ra ArrayBuffer trước: ổn định hơn khi lưu File của iOS vào IndexedDB
        const buf = await f.arrayBuffer();
        const blob = new Blob([buf], { type: f.type || guessType(f.name) });
        await idbPut({ id, title, artist, source: 'local', added: Date.now() + i, size: f.size, blob });
        ok++;
      } catch (e) {
        console.error(e);
        toast(`Không lưu được "${f.name}" (có thể bộ nhớ đầy)`);
      }
    }
    await loadLibrary();
    toast(`Đã thêm ${ok} bài vào máy`);
  }

  function guessType(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return {
      mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac',
      wav: 'audio/wav', flac: 'audio/flac', caf: 'audio/x-caf', aif: 'audio/aiff', aiff: 'audio/aiff',
    }[ext] || 'audio/mpeg';
  }

  async function downloadTrack(t) {
    if (!t.url || busy.has(t.id)) return;
    busy.add(t.id);
    render();
    try {
      const res = await fetch(t.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const typed = blob.type && blob.type.startsWith('audio/') ? blob : new Blob([blob], { type: guessType(t.url) });
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      await idbPut({ id: t.id, title: t.title, artist: t.artist, source: 'repo', added: Date.now(), size: typed.size, blob: typed });
      t.offline = true;
      const live = byId(t.id); // danh sách có thể đã được làm mới trong lúc tải
      if (live) live.offline = true;
      toast(`Đã tải về: ${t.title}`);
    } catch (e) {
      console.error(e);
      toast('Tải về thất bại, kiểm tra mạng rồi thử lại');
    } finally {
      busy.delete(t.id);
      render();
    }
  }

  async function downloadAll() {
    const todo = tracks.filter((t) => t.source === 'repo' && !t.offline && t.url).map((t) => t.id);
    if (!todo.length) { toast('Tất cả bài đã có trong máy'); return; }
    toast(`Đang tải ${todo.length} bài về máy…`);
    for (const id of todo) { // tuần tự để không nghẽn mạng
      const t = byId(id);
      if (t && !t.offline && t.url) await downloadTrack(t);
    }
  }

  async function deleteTrack(t) {
    // Bài trên máy, hoặc bài đã tải nhưng không còn trên GitHub: xoá là mất hẳn
    const vanishes = t.source === 'local' || !t.url;
    const msg = vanishes
      ? `Xoá "${t.title}" khỏi máy?`
      : `Xoá bản tải về của "${t.title}"? (vẫn nghe online được)`;
    if (!confirm(msg)) return;
    try { await idbDel(t.id); } catch { toast('Xoá thất bại'); return; }
    if (vanishes) { metaDel(t.id).catch(() => {}); tagCache.delete(t.id); }
    if (t.id === currentId && vanishes) {
      pause();
      audio.removeAttribute('src');
      audio.load();
      if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
      currentId = null;
      updateNowPlaying(null);
      setAccent(null);
    }
    await loadLibrary();
  }

  // ================= Cử chỉ trên màn hình đang phát =================
  function bindSheetGestures() {
    let x0 = 0, y0 = 0, dx = 0, dy = 0, axis = null, onArt = false, active = false;
    sheetEl.addEventListener('touchstart', (e) => {
      if (e.target.closest('.np-progress')) { active = false; return; }
      const inQueue = e.target.closest('.queue');
      if (inQueue && queueEl.scrollTop > 0) { active = false; return; }
      active = true;
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
      dx = dy = 0; axis = null;
      onArt = !!e.target.closest('#artWrap') && queueEl.hidden;
    }, { passive: true });

    sheetEl.addEventListener('touchmove', (e) => {
      if (!active) return;
      dx = e.touches[0].clientX - x0;
      dy = e.touches[0].clientY - y0;
      if (!axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
        axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        if (axis === 'y') sheetEl.style.transition = 'none';
        if (axis === 'x' && onArt) artWrap.classList.add('swiping');
      }
      if (axis === 'y' && dy > 0) sheetEl.style.transform = `translateY(${dy}px)`;
      if (axis === 'x' && onArt) artWrap.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
    }, { passive: true });

    const end = () => {
      if (!active) return;
      active = false;
      if (axis === 'y') {
        sheetEl.style.transition = '';
        if (dy > 110) closeSheet(); else sheetEl.style.transform = '';
      } else if (axis === 'x' && onArt) {
        artWrap.classList.remove('swiping');
        if (Math.abs(dx) > 70) {
          // Vuốt ảnh bìa: trái = bài sau, phải = bài trước
          const dir = dx < 0 ? -1 : 1;
          artWrap.style.transition = 'transform .22s ease-in, opacity .22s';
          artWrap.style.transform = `translateX(${dir * 120}%) rotate(${dir * 8}deg)`;
          artWrap.style.opacity = '0';
          primeAudio();
          if (dir < 0) next(); else { audio.currentTime = 0; prev(); }
          setTimeout(() => {
            artWrap.style.transition = 'none';
            artWrap.style.transform = `translateX(${-dir * 60}%)`;
            void artWrap.offsetWidth; // chốt vị trí xuất phát trước khi trượt vào
            requestAnimationFrame(() => {
              artWrap.style.transition = '';
              artWrap.style.transform = '';
              artWrap.style.opacity = '';
            });
          }, 230);
        } else {
          artWrap.style.transform = '';
        }
      }
    };
    sheetEl.addEventListener('touchend', end);
    sheetEl.addEventListener('touchcancel', end);
  }

  function bindProgress() {
    const roadEl = progressEl.querySelector('.road');
    const ratioAt = (x) => {
      const r = roadEl.getBoundingClientRect();
      return Math.min(1, Math.max(0, (x - r.left) / r.width));
    };
    progressEl.addEventListener('pointerdown', (e) => {
      if (!isFinite(audio.duration)) return;
      seeking = true;
      progressEl.classList.add('dragging');
      progressEl.setPointerCapture(e.pointerId);
      seekRatio = ratioAt(e.clientX);
      paintProgress();
    });
    progressEl.addEventListener('pointermove', (e) => {
      if (!seeking) return;
      seekRatio = ratioAt(e.clientX);
      paintProgress();
    });
    const done = () => {
      if (!seeking) return;
      seeking = false;
      progressEl.classList.remove('dragging');
      if (isFinite(audio.duration)) audio.currentTime = seekRatio * audio.duration;
      updatePositionState();
      paintProgress();
    };
    progressEl.addEventListener('pointerup', done);
    progressEl.addEventListener('pointercancel', done);
  }

  // ================= Sự kiện =================
  function bindUI() {
    $('btnPlay').addEventListener('click', toggle);
    $('miniPlay').addEventListener('click', toggle);
    $('heroPlay').addEventListener('click', toggle);
    $('btnNext').addEventListener('click', () => { primeAudio(); next(); });
    $('miniNext').addEventListener('click', () => { primeAudio(); next(); });
    $('btnPrev').addEventListener('click', () => { primeAudio(); prev(); });
    $('miniOpen').addEventListener('click', openSheet);
    $('heroOpen').addEventListener('click', openSheet);
    $('sheetClose').addEventListener('click', closeSheet);
    $('btnQueue').addEventListener('click', toggleQueue);
    $('btnPlayAll').addEventListener('click', () => playAll(false));
    $('btnShuffleAll').addEventListener('click', () => playAll(true));
    $('btnMenu').addEventListener('click', menuActions);
    actsheet.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) hideActions(); });
    bindSheetGestures();
    bindProgress();

    $('btnShuffle').addEventListener('click', () => {
      shuffle = !shuffle;
      if (shuffle) rebuildShuffle();
      syncModeButtons();
      saveState();
      if (!queueEl.hidden) renderQueue();
      toast(shuffle ? 'Phát ngẫu nhiên: bật' : 'Phát ngẫu nhiên: tắt', 1500);
    });

    $('btnRepeat').addEventListener('click', () => {
      repeat = repeat === 'all' ? 'one' : repeat === 'one' ? 'off' : 'all';
      syncModeButtons();
      saveState();
      if (!queueEl.hidden) renderQueue();
      toast({ all: 'Lặp lại cả danh sách', one: 'Lặp lại 1 bài', off: 'Tắt lặp lại' }[repeat], 1500);
    });

    $('fileInput').addEventListener('change', (e) => {
      addLocalFiles(e.target.files);
      e.target.value = '';
    });

    searchEl.addEventListener('input', () => { query = searchEl.value; render(); });

    document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === tab));
      filter = tab.dataset.filter;
      render();
    }));

    const pick = (id) => {
      if (id === currentId && audio.src && !isSilent()) { toggle(); return; }
      primeAudio();
      loadTrack(id);
    };

    listEl.addEventListener('click', (e) => {
      const li = e.target.closest('.row');
      if (!li) return;
      const t = byId(li.dataset.id);
      if (!t) return;
      if (e.target.closest('[data-action=more]')) { trackActions(t); return; }
      pick(t.id);
    });

    $('recent').addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (card) pick(card.dataset.id);
    });

    $('queueList').addEventListener('click', (e) => {
      const li = e.target.closest('.q-row');
      if (!li || !li.dataset.id) return;
      primeAudio();
      loadTrack(li.dataset.id);
    });

    // Audio
    audio.addEventListener('play', () => {
      document.body.classList.add('is-playing');
      updateHeroLabel();
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    });
    audio.addEventListener('pause', () => {
      document.body.classList.remove('is-playing');
      updateHeroLabel();
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
      saveState();
    });
    let lastRecent = null;
    audio.addEventListener('playing', () => {
      errorStreak = 0;
      updatePositionState();
      if (currentId && !isSilent() && lastRecent !== currentId) { lastRecent = currentId; pushRecent(currentId); }
    });
    audio.addEventListener('loadedmetadata', () => { paintProgress(); updatePositionState(); });
    let lastSave = 0;
    audio.addEventListener('timeupdate', () => {
      if (!seeking) paintProgress();
      const now = Date.now();
      if (now - lastSave > 5000) { lastSave = now; saveState(); }
    });
    audio.addEventListener('ratechange', updatePositionState);
    audio.addEventListener('seeked', updatePositionState);
    audio.addEventListener('ended', () => { if (!isSilent()) next(true); });
    audio.addEventListener('error', () => {
      if (!audio.src || !currentId || isSilent()) return;
      const failed = currentId;
      const t = byId(failed);
      toast(`Không phát được: ${t ? t.title : 'bài này'}`);
      // Khi khoá màn hình, hẹn giờ có thể bị iOS hoãn: chuyển bài ngay.
      if (document.hidden) skipFrom(failed);
      else setTimeout(() => { if (currentId === failed) skipFrom(failed); }, 800);
    });

    // Lưu vị trí khi rời trang / chuyển app
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) saveState(); else tickClock();
    });
    window.addEventListener('pagehide', saveState);
    window.addEventListener('resize', () => {
      if (sheetEl.classList.contains('open')) { fitTitle($('nowTitle'), titleMax(), 30); placeBand(); }
    });

    // Ẩn thanh phát nhỏ khi poster "đang nghe" ở trang chủ đang hiện trên màn hình
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([e]) => {
        document.body.classList.toggle('hero-in', e.isIntersecting && !heroEl.hidden);
      }, { threshold: 0.35 }).observe(heroEl);
    }
  }

  function syncModeButtons() {
    $('btnShuffle').classList.toggle('on', shuffle);
    $('btnShuffle').setAttribute('aria-pressed', String(shuffle));
    $('btnRepeat').classList.toggle('on', repeat !== 'off');
    $('repeatLabel').textContent = { all: 'Lặp cả list', one: 'Lặp 1 bài', off: 'Không lặp' }[repeat];
  }

  // ================= Khởi động =================
  async function init() {
    tickClock();
    setInterval(tickClock, 20000);
    bindUI();
    syncModeButtons();
    setupMediaSession();

    await loadLibrary();

    // Mở lại bài đang nghe dở (không tự phát; iOS yêu cầu người dùng bấm Phát)
    if (saved.currentId && byId(saved.currentId)) {
      await loadTrack(saved.currentId, { autoplay: false, startAt: saved.time || 0 });
    }
    updateHeroLabel();

    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }

    // Gợi ý một lần: dùng từ Màn hình chính (Safari và app lưu nhạc riêng biệt,
    // và Safari có thể xoá dữ liệu web sau 7 ngày không mở)
    const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
    if (isIOS && !standalone && !localStorage.getItem('nn-hint')) {
      try { localStorage.setItem('nn-hint', '1'); } catch { /* bỏ qua */ }
      setTimeout(() => toast('Mẹo: bấm Chia sẻ → "Thêm vào MH chính" để dùng như một app', 6000), 1200);
    }
  }

  // Cho phép hiệu ứng :active khi chạm trên iOS
  document.addEventListener('touchstart', () => {}, { passive: true });

  init();
})();
