/* meta.js: đọc tên bài, ca sĩ, album và ảnh bìa từ MP3 (ID3v2.2/2.3/2.4) và M4A (MP4).
   Không dùng thư viện ngoài, không phải ES module. Dữ liệu hỏng hoặc bị cắt cụt: không bao giờ ném lỗi.
   API: NNMeta.id3Size(bytes) -> số byte của thẻ ID3 (0 nếu không có)
        NNMeta.parse(arrayBuffer) -> { title, artist, album, picture: { mime, data } } hoặc null */
(function (root) {
  'use strict';

  /* ---------- tiện ích đọc byte ---------- */
  function u32(b, o) { return b[o] * 16777216 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
  function u24(b, o) { return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2]; }
  function syncsafe(b, o) {
    return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  }
  function ascii(b, o, n) {
    var s = '';
    for (var i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  // mảng mã ký tự -> chuỗi, chia khúc để không tràn stack
  function codes(u) {
    var s = '';
    for (var i = 0; i < u.length; i += 4096) s += String.fromCharCode.apply(null, u.slice(i, i + 4096));
    return s;
  }

  /* ---------- giải mã văn bản ---------- */
  var decoders = {};
  function utf8Manual(b) {
    var u = [], i = 0, c, n;
    while (i < b.length) {
      c = b[i++];
      if (c < 0x80) { u.push(c); continue; }
      n = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC0 ? 1 : 0;
      if (!n || i + n > b.length) { u.push(0xFFFD); continue; }
      c &= 0x3F >> n;
      while (n--) c = (c << 6) | (b[i++] & 0x3F);
      if (c > 0xFFFF) { c -= 0x10000; u.push(0xD800 | (c >> 10), 0xDC00 | (c & 0x3FF)); } else u.push(c);
    }
    return codes(u);
  }
  function utf16Manual(b, le) {
    var u = [];
    for (var i = 0; i + 1 < b.length; i += 2) u.push(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
    return codes(u);
  }
  function dec(label, b) {
    if (typeof TextDecoder !== 'undefined') {
      try { return (decoders[label] || (decoders[label] = new TextDecoder(label))).decode(b); } catch (e) { /* dùng bản tự viết */ }
    }
    return label === 'utf-8' ? utf8Manual(b) : utf16Manual(b, label === 'utf-16le');
  }
  // enc: 0 latin1, 1 UTF-16 có BOM, 2 UTF-16BE, 3 UTF-8
  function decodeText(enc, b) {
    var s;
    if (enc === 0) s = codes(b);
    else if (enc === 3) s = dec('utf-8', b);
    else if (enc === 1 || enc === 2) {
      var le = enc === 1;
      if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) { le = false; b = b.subarray(2); }
      else if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) { le = true; b = b.subarray(2); }
      s = dec(le ? 'utf-16le' : 'utf-16be', b.subarray(0, b.length & ~1));
    } else return '';
    // nhiều giá trị ngăn bằng NUL: lấy giá trị đầu tiên không rỗng
    var parts = s.split('\u0000');
    for (var i = 0; i < parts.length; i++) {
      var v = parts[i].replace(/^\uFEFF/, '').trim();
      if (v) return v;
    }
    return '';
  }

  /* ---------- ảnh ---------- */
  function sniff(d) {
    if (d.length >= 3 && d[0] === 0xFF && d[1] === 0xD8 && d[2] === 0xFF) return 'image/jpeg';
    if (d.length >= 4 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4E && d[3] === 0x47) return 'image/png';
    if (ascii(d, 0, 4) === 'GIF8') return 'image/gif';
    if (ascii(d, 0, 4) === 'RIFF' && ascii(d, 8, 4) === 'WEBP') return 'image/webp';
    return '';
  }
  // ưu tiên nhận dạng theo nội dung; nhãn sai/thiếu như 'jpg', 'image/jpg' cũng được sửa
  function normMime(m, d) {
    m = (m || '').trim().toLowerCase();
    var s = sniff(d);
    if (s) return s;
    if (m === 'png' || m === 'image/png') return 'image/png';
    if (!m || m.indexOf('/') < 0 || m === 'image/jpg') return 'image/jpeg';
    return m;
  }

  /* ---------- ID3v2 ---------- */
  function id3Size(b) {
    if (!b || b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
    return 10 + syncsafe(b, 6) + (b[3] === 4 && (b[5] & 0x10) ? 10 : 0);
  }
  // bỏ byte 0x00 chèn sau 0xFF (unsynchronisation)
  function unsync(b) {
    var out = new Uint8Array(b.length), j = 0;
    for (var i = 0; i < b.length; i++) {
      out[j++] = b[i];
      if (b[i] === 0xFF && b[i + 1] === 0x00) i++;
    }
    return out.subarray(0, j);
  }
  function validId(b, p, n) {
    if (p + n > b.length) return false;
    for (var i = p; i < p + n; i++) {
      var c = b[i];
      if (!((c >= 0x41 && c <= 0x5A) || (c >= 0x30 && c <= 0x39))) return false;
    }
    return true;
  }
  // (chỉ dùng cho v2.4) vị trí p có phải: đầu một frame hợp lệ, đúng cuối thẻ, hoặc phần đệm toàn 0 tới cuối?
  // pad = nơi bắt đầu dãy byte 0 ở cuối thẻ (tính sẵn một lần, tránh quét lại nhiều lần)
  function frameStartOk(b, p, pad) {
    if (p === b.length) return true;
    if (p > b.length) return false;
    if (b[p] === 0) return p >= pad;
    if (!validId(b, p, 4) || p + 10 > b.length) return false;
    // cờ frame v2.4 chỉ dùng một số bit; kích thước phải > 0
    return (b[p + 8] & 0x8F) === 0 && (b[p + 9] & 0xB0) === 0 && u32(b, p + 4) > 0;
  }
  function parsePic(d, v22) {
    if (d.length < 4) return null;
    var enc = d[0], p, mime = '';
    if (v22) {
      var f = ascii(d, 1, 3).toUpperCase();
      mime = f === 'PNG' ? 'image/png' : f === 'JPG' ? 'image/jpeg' : '';
      p = 4;
    } else {
      var z = d.indexOf(0, 1);
      if (z < 0) return null;
      mime = ascii(d, 1, z - 1);
      if (mime === '-->') return null;            // chỉ là link tới ảnh bên ngoài
      p = z + 1;
    }
    var type = d[p++];
    // mô tả kết thúc bằng 00 (hoặc 00 00 căn theo 2 byte với UTF-16)
    if (enc === 1 || enc === 2) {
      while (p + 1 < d.length && (d[p] !== 0 || d[p + 1] !== 0)) p += 2;
      p += 2;
    } else {
      while (p < d.length && d[p] !== 0) p++;
      p++;
    }
    if (p >= d.length) return null;
    var img = d.subarray(p);
    return { type: type, mime: normMime(mime, img), data: img };
  }

  var TEXT = { TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist',
               TALB: 'album', TAL: 'album', TPE2: 'band', TP2: 'band' };

  function parseID3(b) {
    var ver = b[3], flags = b[5];
    if (ver < 2 || ver > 4) return null;
    var body = b.subarray(10, Math.min(b.length, 10 + syncsafe(b, 6)));
    if ((flags & 0x80) && ver < 4) body = unsync(body); // v2.2/2.3: unsync toàn thẻ
    var p = 0;
    if (flags & 0x40) {
      if (ver === 2) return null;                // v2.2: cờ nén, không hỗ trợ
      p = ver === 3 ? 4 + u32(body, 0) : syncsafe(body, 0); // v2.3 không tính chính nó; v2.4 có tính
    }
    var idLen = ver === 2 ? 3 : 4, hdr = ver === 2 ? 6 : 10;
    var txt = {}, pics = [], pad = -1;
    while (p + hdr <= body.length && body[p] !== 0) {   // gặp byte 0 = phần đệm
      if (!validId(body, p, idLen)) break;
      var id = ascii(body, p, idLen), sz, fl = 0;
      if (ver === 2) sz = u24(body, p + 3);
      else if (ver === 3) sz = u32(body, p + 4);
      else {
        sz = syncsafe(body, p + 4);
        // lỗi phổ biến của iTunes: v2.4 nhưng kích thước frame ghi kiểu thường
        var plain = u32(body, p + 4);
        if (pad < 0) for (pad = body.length; pad > 0 && body[pad - 1] === 0; pad--);
        if (plain !== sz && !frameStartOk(body, p + hdr + sz, pad) && frameStartOk(body, p + hdr + plain, pad)) sz = plain;
      }
      if (ver > 2) fl = (body[p + 8] << 8) | body[p + 9];
      var start = p + hdr, stop = start + sz;
      if (stop > body.length) break;              // bị cắt cụt
      p = stop;
      var key = TEXT[id], isPic = id === 'APIC' || id === 'PIC';
      if (!key && !isPic) continue;
      var d = body.subarray(start, stop);
      if (ver === 3) {
        if (fl & 0x00C0) continue;                // nén / mã hoá
        if (fl & 0x0020) d = d.subarray(1);       // grouping
      } else if (ver === 4) {
        if (fl & 0x000C) continue;                // nén / mã hoá
        if (fl & 0x0040) d = d.subarray(1);       // grouping
        if (fl & 0x0001) d = d.subarray(4);       // data length indicator
        if ((fl & 0x0002) || (flags & 0x80)) d = unsync(d); // sau khi bỏ các byte phụ ở đầu
      }
      if (!d.length) continue;
      if (key) {
        if (!txt[key]) { var v = decodeText(d[0], d.subarray(1)); if (v) txt[key] = v; }
      } else {
        var pic = parsePic(d, ver === 2);
        if (pic) pics.push(pic);
      }
    }
    var front = null;
    for (var i = 0; i < pics.length; i++) if (pics[i].type === 3) { front = pics[i]; break; }
    front = front || pics[0];
    return result(txt.title, txt.artist || txt.band, txt.album,
      front ? { mime: front.mime, data: front.data } : null);
  }

  /* ---------- MP4 / M4A ---------- */
  // tìm atom con tên `name` trong [s, e); trả về [đầu dữ liệu, cuối, đủ trong buffer?]
  function child(b, s, e, name) {
    var p = s;
    while (p + 8 <= e) {
      var size = u32(b, p), hdr = 8;
      if (size === 1) {
        if (p + 16 > e) return null;
        size = u32(b, p + 8) * 4294967296 + u32(b, p + 12);
        hdr = 16;
      } else if (size === 0) size = e - p;          // tới cuối
      if (size < hdr) return null;
      if (ascii(b, p + 4, 4) === name) return [p + hdr, Math.min(p + size, e), p + size <= e];
      p += size;
    }
    return null;
  }
  function parseMP4(b) {
    var moov = child(b, 0, b.length, 'moov');
    if (!moov) return null;
    var udta = child(b, moov[0], moov[1], 'udta');
    var meta = (udta && child(b, udta[0], udta[1], 'meta')) || child(b, moov[0], moov[1], 'meta');
    if (!meta) return null;
    var ms = meta[0];
    var nx = ascii(b, ms + 4, 4);
    if (nx !== 'hdlr' && nx !== 'ilst') ms += 4;  // full box: bỏ 4 byte version/flags (QuickTime thì không có)
    var ilst = child(b, ms, meta[1], 'ilst');
    if (!ilst) return null;
    function item(name) {
      var it = child(b, ilst[0], ilst[1], name);
      var d = it && child(b, it[0], it[1], 'data');
      if (!d || !d[2] || d[1] - d[0] < 8) return null;
      return { type: u32(b, d[0]), data: b.subarray(d[0] + 8, d[1]) };
    }
    function text(name) { var it = item(name); return it ? decodeText(3, it.data) : ''; }
    var pic = null, c = item('covr');
    if (c && c.data.length) {
      var m = sniff(c.data) || (c.type === 14 ? 'image/png' : 'image/jpeg');
      pic = { mime: m, data: c.data };
    }
    return result(text('\u00a9nam'), text('\u00a9ART') || text('aART'), text('\u00a9alb'), pic);
  }

  function result(title, artist, album, picture) {
    var r = {}, any = false;
    if (title) { r.title = title; any = true; }
    if (artist) { r.artist = artist; any = true; }
    if (album) { r.album = album; any = true; }
    if (picture && picture.data && picture.data.length) { r.picture = picture; any = true; }
    return any ? r : null;
  }

  function parse(buf) {
    try {
      var b = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
      if (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return parseID3(b);
      if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') return parseMP4(b);
      return null;
    } catch (e) {
      return null;
    }
  }

  root.NNMeta = { id3Size: id3Size, parse: parse };
})(typeof self !== 'undefined' ? self : globalThis);
