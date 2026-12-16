/* Nghe Nhạc — trình phát nhạc cá nhân, không quảng cáo.
 * Phát nền trên iOS nhờ thẻ <audio> + Media Session API (điều khiển ở màn hình khoá).
 * Nguồn nhạc:
 *   1) File trong thư mục music/ của repo GitHub (tự đọc danh sách qua GitHub API,
 *      dự phòng bằng music/playlist.json).
 *   2) File chọn từ máy (app Tệp), lưu trong IndexedDB.
 */
(() => {
  'use strict';

  // ---- Cấu hình: dùng khi không tự nhận ra repo từ địa chỉ trang ----
  const DEFAULT_OWNER = 'AlfredPhan';
  const DEFAULT_REPO = 'website-listen-music';
  const MUSIC_DIR = 'music';
  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|mp4|caf|aif|aiff)$/i;

  // ---- DOM ----
  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const listEl = $('list');
  const statusEl = $('status');
  const emptyEl = $('empty');
  const searchEl = $('search');
  const seekEl = $('seek');
  const sheetEl = $('sheet');
  const miniEl = $('mini');

  // ---- Trạng thái ----
  let tracks = [];            // {id, title, artist, source:'repo'|'local', url?, offline:boolean}
  let currentId = null;
  let currentObjectUrl = null;
  let filter = 'all';
  let query = '';
  let seeking = false;
  let errorStreak = 0;
  let shuffleOrder = [];      // danh sách id khi bật ngẫu nhiên
  const busy = new Set();     // id đang tải về

  const saved = loadState();
  let shuffle = !!saved.shuffle;
  let repeat = saved.repeat || 'all'; // 'off' | 'all' | 'one'

  // ================= IndexedDB =================
  const DB_NAME = 'nghe-nhac';
  const STORE = 'tracks';
  let dbPromise = null;

  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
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
  function withStore(mode, run, retried = false) {
    return db().then((d) => new Promise((resolve, reject) => {
      let t;
      try { t = d.transaction(STORE, mode); } catch (e) { reject(e); return; }
      run(t.objectStore(STORE), t, resolve, reject);
    })).catch((e) => {
      dbPromise = null;
      if (retried) throw e;
      return withStore(mode, run, true);
    });
  }

  function tx(mode, fn) {
    return withStore(mode, (store, t, resolve, reject) => {
      let result;
      const r = fn(store);
      if (r) r.onsuccess = () => { result = r.result; };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Giao dịch bị huỷ'));
    });
  }

  const idbPut = (rec) => tx('readwrite', (s) => s.put(rec));
  const idbGet = (id) => tx('readonly', (s) => s.get(id));
  const idbDel = (id) => tx('readwrite', (s) => s.delete(id));
  // Chỉ lấy thông tin, không giữ Blob trong bộ nhớ
  const idbMetaAll = () => withStore('readonly', (store, t, resolve, reject) => {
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

  // "Ca sĩ - Tên bài.mp3" -> { artist, title }
  function parseName(filename) {
    let base = filename.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
    const parts = base.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
    }
    return { artist: '', title: base };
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

  // Ảnh bìa đơn giản: chữ cái đầu + màu cố định theo tên bài
  function artFor(t) {
    const name = (t.title || '?').trim();
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    const hue = h % 360;
    const words = name.split(/\s+/).filter(Boolean);
    const first = (w) => (w ? Array.from(w)[0] : '');
    const initials = (first(words[0]) + (words.length > 1 ? first(words[words.length - 1]) : '')).toUpperCase();
    return { color: `hsl(${hue} 32% 46%)`, initials: initials || '♪' };
  }

  function paintArt(el, t) {
    if (!t) { el.classList.add('empty'); el.style.removeProperty('--c'); el.textContent = ''; return; }
    const a = artFor(t);
    el.classList.remove('empty');
    el.style.setProperty('--c', a.color);
    el.textContent = a.initials;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function icon(pathD, extra) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    if (extra) svg.innerHTML = extra;
    if (pathD) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', pathD);
      svg.append(p);
    }
    return svg;
  }
  const ICON_DOWNLOAD = 'M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14';
  const ICON_SAVED = 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1 5h2v6.2l2.3-2.3 1.4 1.4L12 17l-4.7-4.7 1.4-1.4 2.3 2.3z';
  const DOTS = '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>';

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

  // ================= Đọc danh sách nhạc =================
  // fetch có giới hạn thời gian: mạng chập chờn trên đường không được làm treo app
  function fetchWithTimeout(url, opts = {}, ms = 6000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    return fetch(url, { ...opts, signal: ac.signal }).finally(() => clearTimeout(timer));
  }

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
    setStatus('Đang tải danh sách…');
    let stored = [];
    try { stored = await idbMetaAll(); } catch { toast('Không mở được bộ nhớ của trình duyệt'); }

    // Hiện ngay danh sách đã biết (nhạc trên máy + danh sách lần trước), rồi mới hỏi mạng
    const cached = cachedRepoList();
    if (!tracks.length && (stored.length || (cached && cached.files.length))) {
      setTracks(cached ? cached.files : [], stored);
    }

    const names = await fetchRepoList(force);
    setTracks(names, stored);

    const total = tracks.length;
    setStatus(total ? `${total} bài` : '');
    return total;
  }

  function setTracks(names, stored) {
    const storedById = new Map(stored.map((r) => [r.id, r]));
    const byTitle = (a, b) => a.title.localeCompare(b.title, 'vi', { sensitivity: 'base', numeric: true });

    const repoTracks = names.map((name) => {
      const id = `repo:${name}`;
      const { artist, title } = parseName(name);
      return {
        id, title, artist, source: 'repo',
        url: `${MUSIC_DIR}/${encodeURIComponent(name)}`,
        offline: storedById.has(id),
      };
    }).sort(byTitle);
    const repoIds = new Set(repoTracks.map((t) => t.id));

    // Bài đã tải về nhưng không còn trên repo vẫn nghe được (offline)
    const orphanRepo = stored
      .filter((r) => r.source === 'repo' && !repoIds.has(r.id))
      .map((r) => ({ id: r.id, title: r.title, artist: r.artist, source: 'repo', url: null, offline: true }));

    const localTracks = stored
      .filter((r) => r.source === 'local')
      .sort((a, b) => (a.added || 0) - (b.added || 0))
      .map((r) => ({ id: r.id, title: r.title, artist: r.artist, source: 'local', offline: true }));

    tracks = [...repoTracks, ...orphanRepo, ...localTracks];
    syncShuffle();
    render();
  }

  // ================= Hiển thị =================
  const norm = (s) => (s || '').normalize('NFC').toLowerCase();

  function visibleTracks() {
    const q = norm(query.trim());
    return tracks.filter((t) => {
      if (filter === 'offline' && !t.offline) return false;
      if (!q) return true;
      return norm(`${t.title} ${t.artist}`).includes(q);
    });
  }

  function render() {
    const vis = visibleTracks();
    listEl.textContent = '';
    emptyEl.hidden = tracks.length !== 0;
    const frag = document.createDocumentFragment();

    vis.forEach((t) => {
      const li = document.createElement('li');
      li.className = 'item' + (t.id === currentId ? ' playing' : '');
      li.dataset.id = t.id;

      const art = document.createElement('div');
      art.className = 'art row';
      paintArt(art, t);

      const main = document.createElement('div');
      main.className = 'item-main';

      const meta = document.createElement('div');
      meta.className = 'i-meta';
      const title = document.createElement('div');
      title.className = 'i-title';
      title.textContent = t.title;
      const sub = document.createElement('div');
      sub.className = 'i-sub';
      const eq = document.createElement('span');
      eq.className = 'eq';
      eq.innerHTML = '<i></i><i></i><i></i>';
      sub.append(eq);
      if (t.offline) sub.append(icon(ICON_SAVED));
      const subText = document.createElement('span');
      subText.className = 'i-sub-text';
      subText.textContent = t.artist || (t.source === 'local' ? 'Trên máy' : 'Không rõ nghệ sĩ');
      sub.append(subText);
      meta.append(title, sub);

      const act = document.createElement('button');
      act.type = 'button';
      act.className = 'i-act';
      if (busy.has(t.id)) {
        act.disabled = true;
        act.classList.add('muted', 'dots');
        act.append(icon(null, DOTS));
        act.setAttribute('aria-label', 'Đang tải');
      } else if (t.source === 'repo' && !t.offline) {
        act.dataset.action = 'download';
        act.append(icon(ICON_DOWNLOAD));
        act.setAttribute('aria-label', 'Tải về để nghe offline');
      } else {
        act.dataset.action = 'delete';
        act.classList.add('muted', 'dots');
        act.append(icon(null, DOTS));
        act.setAttribute('aria-label', t.source === 'local' ? 'Xoá khỏi máy' : 'Xoá bản tải về');
      }

      main.append(meta, act);
      li.append(art, main);
      frag.append(li);
    });

    listEl.append(frag);
    if (tracks.length && !vis.length) setStatus('Không có bài nào phù hợp');
    else if (tracks.length) setStatus(`${vis.length === tracks.length ? '' : vis.length + '/'}${tracks.length} bài`);
  }

  function markPlaying() {
    listEl.querySelectorAll('.item').forEach((li) => {
      li.classList.toggle('playing', li.dataset.id === currentId);
    });
  }

  function updateNowPlaying(t) {
    $('nowTitle').textContent = t ? t.title : 'Chưa chọn bài';
    $('nowArtist').textContent = t ? (t.artist || (t.source === 'local' ? 'Trên máy' : 'Không rõ nghệ sĩ')) : ' ';
    $('miniTitle').textContent = t ? t.title : '';
    paintArt($('miniArt'), t);
    paintArt($('bigArt'), t);
    miniEl.hidden = !t;
    document.title = t ? t.title : 'Nhạc';
  }

  // ---- Màn hình đang phát ----
  function openSheet() {
    sheetEl.classList.add('open');
    sheetEl.setAttribute('aria-hidden', 'false');
  }
  function closeSheet() {
    sheetEl.classList.remove('open');
    sheetEl.setAttribute('aria-hidden', 'true');
    sheetEl.style.transform = '';
  }
  function bindSheetSwipe() {
    // Vuốt xuống để thu nhỏ
    let startY = null, dy = 0;
    sheetEl.addEventListener('touchstart', (e) => {
      if (e.target.closest('input[type=range]')) return;
      startY = e.touches[0].clientY; dy = 0;
      sheetEl.style.transition = 'none';
    }, { passive: true });
    sheetEl.addEventListener('touchmove', (e) => {
      if (startY === null) return;
      dy = Math.max(0, e.touches[0].clientY - startY);
      sheetEl.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    const end = () => {
      if (startY === null) return;
      sheetEl.style.transition = '';
      if (dy > 120) closeSheet(); else sheetEl.style.transform = '';
      startY = null;
    };
    sheetEl.addEventListener('touchend', end);
    sheetEl.addEventListener('touchcancel', end);
  }

  function paintProgress() {
    const d = audio.duration;
    const c = seeking ? +seekEl.value : audio.currentTime;
    const pct = isFinite(d) && d > 0 ? Math.min(100, (c / d) * 100) : 0;
    seekEl.style.setProperty('--p', pct + '%');
    $('miniBar').style.width = pct + '%';
    $('cur').textContent = fmt(c);
    $('dur').textContent = '-' + fmt(isFinite(d) ? d - c : 0);
  }

  // ================= Phát nhạc =================
  const byId = (id) => tracks.find((t) => t.id === id);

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
  const isSilent = () => silentUrl && audio.src === silentUrl;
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
    updateNowPlaying(t);
    updateMediaSession(t);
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

  function next(auto = false) {
    if (auto && repeat === 'one') {
      audio.currentTime = 0;
      play();
      return;
    }
    const id = neighbor(1);
    if (!id) {
      if (auto) { audio.pause(); audio.currentTime = 0; toast('Đã hết danh sách'); }
      return;
    }
    loadTrack(id, { auto });
  }

  // Bỏ qua bài lỗi; dừng nếu cả danh sách đều lỗi
  function skipFrom(id) {
    errorStreak++;
    if (errorStreak >= tracks.length) { errorStreak = 0; return; }
    const nid = neighbor(1, id);
    if (nid && nid !== id) loadTrack(nid, { auto: true });
  }

  function prev() {
    // Giống các app nhạc: đang nghe quá 3 giây thì quay về đầu bài
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    const id = neighbor(-1);
    if (id) loadTrack(id);
  }

  function rebuildShuffle() {
    const ids = tracks.map((t) => t.id);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    // Bài đang nghe đứng đầu để "bài sau" không lặp lại nó
    if (currentId && ids.includes(currentId)) {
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

  // ================= Media Session (màn hình khoá / Control Center) =================
  const ARTWORK = [
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
  ];

  function updateMediaSession(t) {
    if (!('mediaSession' in navigator) || !t) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist || '',
        album: 'Nghe Nhạc',
        artwork: ARTWORK.map((a) => ({ ...a, src: new URL(a.src, location.href).href })),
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
      setStatus(`Đang lưu ${i + 1}/${files.length}: ${f.name}`);
      const { artist, title } = parseName(f.name);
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
    for (const id of todo) { // tuần tự để không nghẽn mạng
      const t = byId(id);
      if (t && !t.offline && t.url) await downloadTrack(t);
    }
  }

  async function deleteTrack(t) {
    const msg = t.source === 'local'
      ? `Xoá "${t.title}" khỏi máy?`
      : `Xoá bản tải về của "${t.title}"? (vẫn nghe online được)`;
    if (!confirm(msg)) return;
    try { await idbDel(t.id); } catch { toast('Xoá thất bại'); return; }
    if (t.id === currentId && t.source === 'local') {
      pause();
      audio.removeAttribute('src');
      audio.load();
      if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
      currentId = null;
      updateNowPlaying(null);
    }
    await loadLibrary();
  }

  // ================= Sự kiện =================
  function bindUI() {
    const toggle = () => {
      if (audio.paused) { primeAudio(); play(); } else pause();
    };
    $('btnPlay').addEventListener('click', toggle);
    $('miniPlay').addEventListener('click', toggle);
    $('btnNext').addEventListener('click', () => { primeAudio(); next(); });
    $('miniNext').addEventListener('click', () => { primeAudio(); next(); });
    $('btnPrev').addEventListener('click', () => { primeAudio(); prev(); });
    $('miniOpen').addEventListener('click', openSheet);
    $('sheetClose').addEventListener('click', closeSheet);
    bindSheetSwipe();

    $('btnShuffle').addEventListener('click', () => {
      shuffle = !shuffle;
      if (shuffle) rebuildShuffle();
      syncModeButtons();
      saveState();
      toast(shuffle ? 'Phát ngẫu nhiên: bật' : 'Phát ngẫu nhiên: tắt', 1500);
    });

    $('btnRepeat').addEventListener('click', () => {
      repeat = repeat === 'all' ? 'one' : repeat === 'one' ? 'off' : 'all';
      syncModeButtons();
      saveState();
      toast({ all: 'Lặp lại cả danh sách', one: 'Lặp lại 1 bài', off: 'Tắt lặp lại' }[repeat], 1500);
    });

    $('btnRefresh').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.classList.contains('spin')) return;
      btn.classList.add('spin');
      try {
        const n = await loadLibrary(true);
        toast(n ? `${n} bài hát` : 'Chưa có bài nào');
      } finally {
        btn.classList.remove('spin');
      }
    });

    // Nhấn giữ nút Làm mới để tải tất cả về máy
    let holdTimer;
    const refreshBtn = $('btnRefresh');
    refreshBtn.addEventListener('touchstart', () => {
      holdTimer = setTimeout(() => {
        if (confirm('Tải tất cả bài online về máy để nghe offline?')) downloadAll();
      }, 800);
    }, { passive: true });
    ['touchend', 'touchmove', 'touchcancel'].forEach((ev) =>
      refreshBtn.addEventListener(ev, () => clearTimeout(holdTimer), { passive: true }));

    $('fileInput').addEventListener('change', (e) => {
      addLocalFiles(e.target.files);
      e.target.value = '';
    });

    searchEl.addEventListener('input', () => { query = searchEl.value; render(); });

    document.querySelectorAll('.seg').forEach((tab) => tab.addEventListener('click', () => {
      document.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === tab));
      filter = tab.dataset.filter;
      render();
    }));

    listEl.addEventListener('click', (e) => {
      const li = e.target.closest('.item');
      if (!li) return;
      const t = byId(li.dataset.id);
      if (!t) return;
      const btn = e.target.closest('.i-act');
      if (btn) {
        if (btn.dataset.action === 'download') downloadTrack(t);
        else if (btn.dataset.action === 'delete') deleteTrack(t);
        return;
      }
      if (t.id === currentId && audio.src && !isSilent()) {
        toggle();
      } else {
        primeAudio();
        loadTrack(t.id);
      }
    });

    // Thanh tua
    seekEl.addEventListener('input', () => { seeking = true; paintProgress(); });
    seekEl.addEventListener('change', () => {
      if (isFinite(audio.duration)) audio.currentTime = +seekEl.value;
      seeking = false;
      updatePositionState();
    });

    // Audio
    audio.addEventListener('play', () => {
      document.body.classList.add('is-playing');
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    });
    audio.addEventListener('pause', () => {
      document.body.classList.remove('is-playing');
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
      saveState();
    });
    audio.addEventListener('playing', () => { errorStreak = 0; updatePositionState(); });
    audio.addEventListener('loadedmetadata', () => {
      seekEl.max = isFinite(audio.duration) ? audio.duration : 0;
      paintProgress();
      updatePositionState();
    });
    let lastSave = 0;
    audio.addEventListener('timeupdate', () => {
      if (!seeking) {
        seekEl.value = audio.currentTime;
        paintProgress();
      }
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
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveState(); });
    window.addEventListener('pagehide', saveState);
  }

  function syncModeButtons() {
    $('btnShuffle').classList.toggle('on', shuffle);
    $('btnShuffle').setAttribute('aria-pressed', String(shuffle));
    $('btnRepeat').classList.toggle('on', repeat !== 'off');
    $('repeatOne').hidden = repeat !== 'one';
  }

  // ================= Khởi động =================
  async function init() {
    bindUI();
    syncModeButtons();
    setupMediaSession();

    await loadLibrary();

    // Mở lại bài đang nghe dở (không tự phát; iOS yêu cầu người dùng bấm Phát)
    if (saved.currentId && byId(saved.currentId)) {
      await loadTrack(saved.currentId, { autoplay: false, startAt: saved.time || 0 });
    }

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
