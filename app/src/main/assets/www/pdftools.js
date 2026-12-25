/* Documenta — herramientas PDF sobre el archivo original (sin convertir las páginas en imagen).
   Usa pdf-lib. Todo ocurre en el teléfono, sin internet. */
(function (root) {
  'use strict';
  const L = () => root.PDFLib || (typeof require === 'function' ? require('pdf-lib') : null);
  const S = () => root.Scan || (typeof require === 'function' ? require('./core.js') : null);
  const T = {};

  /* ---------- utilidades ---------- */
  const enc = new TextEncoder();
  const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  const unhex = s => { s = s.replace(/[^0-9a-f]/gi, ''); if (s.length % 2) s += '0'; const o = new Uint8Array(s.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(s.substr(i * 2, 2), 16); return o; };
  const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const latin1 = b => { let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return s; };
  const fromLatin1 = s => { const o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i) & 255; return o; };
  const subtle = () => (root.crypto || globalThis.crypto).subtle;

  /** Texto apto para las fuentes estándar (WinAnsi): lo demás se cambia por algo parecido. */
  function winAnsi(s) {
    // WinAnsi también trae € ‚ ƒ „ … † ‡ ˆ ‰ Š ‹ Œ Ž ' ' " " • – — ˜ ™ š › œ ž Ÿ
    return String(s).normalize('NFC').replace(/\t/g, '    ')
      .replace(/[^\x20-\x7E\xA0-\xFF\n\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]/g, c => { const d = c.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); return /^[\x20-\x7E]$/.test(d) ? d : '?'; });
  }
  T.winAnsi = winAnsi;

  async function load(bytes, opts) {
    const { PDFDocument } = L();
    return PDFDocument.load(bytes, Object.assign({ updateMetadata: false }, opts || {}));
  }
  async function save(doc, opts) { return doc.save(Object.assign({ useObjectStreams: true }, opts || {})); }
  T.isEncrypted = bytes => /\/Encrypt\s/.test(latin1(bytes.subarray(Math.max(0, bytes.length - 4096)))) || /\/Encrypt\s/.test(latin1(bytes.subarray(0, Math.min(bytes.length, 200000))));
  T.pageCount = async bytes => (await load(bytes, { ignoreEncryption: true })).getPageCount();

  /* ---------- unir, dividir, organizar ---------- */
  T.merge = async function (list) {
    const { PDFDocument } = L();
    const out = await PDFDocument.create();
    for (const b of list) {
      const src = await load(b);
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach(p => out.addPage(p));
    }
    return save(out);
  };
  /** groups: [[índices de página], ...] → un PDF por grupo */
  T.split = async function (bytes, groups) {
    const { PDFDocument } = L();
    const src = await load(bytes);
    const res = [];
    for (const g of groups) {
      const out = await PDFDocument.create();
      (await out.copyPages(src, g)).forEach(p => out.addPage(p));
      res.push(await save(out));
    }
    return res;
  };
  /** order: [{i: índice original, rot: grados extra}] — reordena, quita y gira */
  T.organize = async function (bytes, order) {
    const { PDFDocument, degrees } = L();
    const src = await load(bytes);
    const out = await PDFDocument.create();
    const pages = await out.copyPages(src, order.map(o => o.i));
    pages.forEach((p, k) => {
      const r = ((order[k].rot || 0) + p.getRotation().angle) % 360;
      p.setRotation(degrees((r + 360) % 360));
      out.addPage(p);
    });
    return save(out);
  };
  /** Rangos tipo «1-3, 5, 8-» → [[0,1,2],[4],[7,…]] */
  T.parseRanges = function (txt, n) {
    const out = [];
    for (const part of String(txt).split(/[,;]+/)) {
      const m = part.trim().match(/^(\d+)?\s*(?:-\s*(\d+)?)?$/);
      if (!m || (!m[1] && !m[2])) { if (part.trim()) throw new Error(`No entiendo «${part.trim()}»`); continue; }
      const a = m[1] ? +m[1] : 1, b = part.includes('-') ? (m[2] ? +m[2] : n) : a;
      if (a < 1 || b > n || a > b) throw new Error(`El rango «${part.trim()}» no existe (el PDF tiene ${n} páginas)`);
      const g = []; for (let i = a; i <= b; i++) g.push(i - 1); out.push(g);
    }
    if (!out.length) throw new Error('Escribe al menos un rango, por ejemplo 1-3');
    return out;
  };

  /* ---------- coordenadas visibles (respeta páginas giradas) ---------- */
  function view(page) {
    const { width: W, height: H } = page.getSize();
    const r = ((page.getRotation().angle % 360) + 360) % 360;
    const VW = r % 180 ? H : W, VH = r % 180 ? W : H;
    // visible (origen abajo a la izquierda) → espacio de la página
    const at = (vx, vy) => r === 0 ? [vx, vy] : r === 90 ? [W - vy, vx] : r === 180 ? [W - vx, H - vy] : [vy, H - vx];
    return { W, H, VW, VH, r, at };
  }
  T._view = view;
  const rgbOf = c => { const { rgb } = L(); const m = String(c || '#000').replace('#', ''); const n = parseInt(m.length === 3 ? m.replace(/./g, x => x + x) : m, 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };

  /* ---------- números de página ---------- */
  /** opts: {pos:'bc'|'br'|'bl'|'tc'|'tr'|'tl', fmt:'n'|'pagina'|'de', start:1, size:11, margin:28, skipFirst:false, from:1, to:n} */
  T.pageNumbers = async function (bytes, opts) {
    const { StandardFonts, degrees } = L();
    const doc = await load(bytes);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages(), n = pages.length;
    const o = Object.assign({ pos: 'bc', fmt: 'de', start: 1, size: 11, margin: 28, from: 1, to: n }, opts);
    const total = (o.to - o.from + 1) + (o.start - 1);
    pages.forEach((p, i) => {
      if (i + 1 < o.from || i + 1 > o.to) return;
      const num = i + 1 - o.from + o.start;
      const txt = winAnsi(o.fmt === 'n' ? String(num) : o.fmt === 'pagina' ? `Página ${num}` : o.fmt === 'de' ? `Página ${num} de ${total}` : `${num} / ${total}`);
      const v = view(p), w = font.widthOfTextAtSize(txt, o.size);
      const vx = o.pos[1] === 'l' ? o.margin : o.pos[1] === 'r' ? v.VW - o.margin - w : (v.VW - w) / 2;
      const vy = o.pos[0] === 'b' ? o.margin - o.size * 0.25 : v.VH - o.margin - o.size * 0.75;
      const [x, y] = v.at(vx, vy);
      if (o.box !== false) {
        const pad = o.size * 0.35, [bx, by] = v.at(vx - pad, vy - pad * 0.9);
        p.drawRectangle({ x: bx, y: by, width: w + pad * 2, height: o.size * 1.05 + pad * 1.4, color: rgbOf('#ffffff'), opacity: 0.85, rotate: degrees(v.r) });
      }
      p.drawText(txt, { x, y, size: o.size, font, color: rgbOf(o.color || '#333333'), rotate: degrees(v.r) });
    });
    return save(doc);
  };

  /* ---------- marca de agua ---------- */
  /** opts: {text, size, opacity, color, mode:'diag'|'tile'|'center', pages:'all'|[índices]} */
  T.watermark = async function (bytes, opts) {
    const { StandardFonts, degrees } = L();
    const doc = await load(bytes);
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const o = Object.assign({ size: 0, opacity: 0.18, color: '#c62828', mode: 'diag' }, opts);
    const txt = winAnsi(o.text || 'COPIA');
    doc.getPages().forEach((p, i) => {
      if (Array.isArray(o.pages) && !o.pages.includes(i)) return;
      const v = view(p);
      const draw = (cx, cy, size, ang) => {
        const w = font.widthOfTextAtSize(txt, size), a = ang * Math.PI / 180;
        // centro del texto en (cx, cy) visibles
        const vx = cx - Math.cos(a) * w / 2 + Math.sin(a) * size * 0.35, vy = cy - Math.sin(a) * w / 2 - Math.cos(a) * size * 0.35;
        const [x, y] = v.at(vx, vy);
        p.drawText(txt, { x, y, size, font, color: rgbOf(o.color), opacity: o.opacity, rotate: degrees(ang + v.r) });
      };
      if (o.mode === 'tile') {
        const size = o.size || Math.min(v.VW, v.VH) / 14, stepX = font.widthOfTextAtSize(txt, size) + size * 3, stepY = size * 5;
        for (let y = -v.VH * 0.2, row = 0; y < v.VH * 1.2; y += stepY, row++) for (let x = (row % 2) * stepX / 2 - stepX; x < v.VW + stepX; x += stepX) draw(x, y, size, 30);
      } else {
        const ang = o.mode === 'center' ? 0 : Math.atan2(v.VH, v.VW) * 180 / Math.PI;
        const diag = o.mode === 'center' ? v.VW * 0.8 : Math.hypot(v.VW, v.VH) * 0.75;
        const size = o.size || Math.min(140, diag / Math.max(1, font.widthOfTextAtSize(txt, 1)));
        draw(v.VW / 2, v.VH / 2, size, ang);
      }
    });
    return save(doc);
  };

  /* ---------- proteger con contraseña (AES-128, estándar PDF) ---------- */
  function walkStrings(obj, fn) {
    const { PDFDict, PDFArray, PDFString, PDFHexString } = L();
    if (obj instanceof PDFDict) {
      for (const [k, v] of obj.entries()) {
        if (v instanceof PDFString || v instanceof PDFHexString) obj.set(k, fn(v)); else walkStrings(v, fn);
      }
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) { const v = obj.get(i); if (v instanceof PDFString || v instanceof PDFHexString) obj.set(i, fn(v)); else walkStrings(v, fn); }
    }
  }
  const strBytes = v => v.asBytes ? v.asBytes() : fromLatin1(v.decodeText ? v.decodeText() : String(v));
  function streamBytes(s) { return s.getContents ? s.getContents() : s.contents; }
  T.protect = async function (bytes, password) {
    const { PDFDict, PDFStream, PDFRawStream, PDFHexString, PDFName, PDFArray, PDFNumber } = L();
    const doc = await load(bytes);
    const ctx = doc.context;
    const E = S().makeEncryption(password);
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      const num = ref.objectNumber, gen = ref.generationNumber;
      const strEnc = v => PDFHexString.of(hex(E.stream(num, strBytes(v), gen)));
      if (obj instanceof PDFStream) {
        const t = obj.dict.get(PDFName.of('Type'));
        if (t && (t.asString() === '/XRef')) continue;
        const data = streamBytes(obj);
        walkStrings(obj.dict, strEnc);
        const ns = PDFRawStream.of(obj.dict, E.stream(num, data, gen));
        ctx.assign(ref, ns);
      } else if (obj instanceof PDFDict || obj instanceof PDFArray) walkStrings(obj, strEnc);
    }
    const m = E.dict.match(/\/O <([0-9a-f]+)> \/U <([0-9a-f]+)> \/P (-?\d+)/);
    const cf = ctx.obj({ StdCF: { AuthEvent: 'DocOpen', CFM: 'AESV2', Length: 16 } });
    const ed = ctx.obj({ Filter: 'Standard', V: 4, R: 4, Length: 128, CF: cf, StmF: 'StdCF', StrF: 'StdCF', P: +m[3] });
    ed.set(PDFName.of('O'), PDFHexString.of(m[1])); ed.set(PDFName.of('U'), PDFHexString.of(m[2]));
    const eref = ctx.register(ed);
    ctx.trailerInfo.Encrypt = eref;
    const idh = PDFHexString.of(E.id);
    ctx.trailerInfo.ID = ctx.obj([idh, idh]);
    // sin flujos de objetos: cada objeto queda cifrado por separado, como pide la norma
    return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  };

  /* ---------- desbloquear (quitar la contraseña sabiendo la clave) ---------- */
  const md5 = b => S()._md5(b), rc4 = (k, d) => S()._rc4(k, d);
  async function aesDecrypt(key, data) {
    if (data.length < 32 || data.length % 16) return new Uint8Array(0);
    const k = await subtle().importKey('raw', key, 'AES-CBC', false, ['decrypt']);
    return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: data.subarray(0, 16) }, k, data.subarray(16)));
  }
  async function aesRaw(key, data, iv, dir) { // sin relleno
    const k = await subtle().importKey('raw', key, 'AES-CBC', false, [dir]);
    if (dir === 'encrypt') return new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv }, k, data)).subarray(0, data.length);
    // para descifrar sin relleno se agrega un bloque que descifra a relleno válido
    const last = data.subarray(data.length - 16);
    const ke = await subtle().importKey('raw', key, 'AES-CBC', false, ['encrypt']);
    const extra = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: last }, ke, new Uint8Array(16).fill(16))).subarray(0, 16);
    return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv }, k, cat(data, extra)));
  }
  async function sha(n, d) { return new Uint8Array(await subtle().digest('SHA-' + n, d)); }
  async function hash2B(pw, salt, udata) { // algoritmo 2.B (R6)
    let K = await sha(256, cat(pw, salt, udata)), i = 0, E;
    for (;;) {
      const one = cat(pw, K, udata), K1 = new Uint8Array(one.length * 64);
      for (let j = 0; j < 64; j++) K1.set(one, j * one.length);
      E = await aesRaw(K.subarray(0, 16), K1, K.subarray(16, 32), 'encrypt');
      let s = 0; for (let j = 0; j < 16; j++) s += E[j];
      K = await sha([256, 384, 512][s % 3], E);
      i++;
      if (i >= 64 && E[E.length - 1] <= i - 32) break;
    }
    return K.subarray(0, 32);
  }
  function pwBytes(pw, utf8) { return utf8 ? enc.encode(String(pw).normalize('NFKC')).subarray(0, 127) : S().padPw(pw); }
  /** Calcula la clave del archivo. Devuelve {key, aes, v} o null si la contraseña no sirve. */
  async function fileKey(E, idBytes, password) {
    const R = E.R, V = E.V;
    if (R >= 5) {
      const pw = pwBytes(password, true), U = E.U, O = E.O;
      const h = R === 6 ? hash2B : async (p, s) => sha(256, cat(p, s));
      if (eq(await h(pw, U.subarray(32, 40), new Uint8Array(0)), U.subarray(0, 32))) return { key: await aesRaw(await h(pw, U.subarray(40, 48), new Uint8Array(0)), E.UE, new Uint8Array(16), 'decrypt'), aes: true, v: 5 };
      const u48 = U.subarray(0, 48);
      if (eq(await h(pw, O.subarray(32, 40), u48), O.subarray(0, 32))) return { key: await aesRaw(await h(pw, O.subarray(40, 48), u48), E.OE, new Uint8Array(16), 'decrypt'), aes: true, v: 5 };
      return null;
    }
    const n = R === 2 ? 5 : (E.Length || 40) / 8;
    const keyFromUser = up => {
      const pb = new Uint8Array([E.P & 255, (E.P >> 8) & 255, (E.P >> 16) & 255, (E.P >>> 24) & 255]);
      let k = md5(cat(up, E.O, pb, idBytes, R >= 4 && E.EncryptMetadata === false ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)));
      if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, n));
      return k.subarray(0, n);
    };
    const checkU = k => {
      if (R === 2) return eq(rc4(k, S().PADPW()), E.U);
      let x = rc4(k, md5(cat(S().PADPW(), idBytes)));
      for (let i = 1; i <= 19; i++) x = rc4(k.map(b => b ^ i), x);
      return eq(x, E.U.subarray(0, 16));
    };
    let k = keyFromUser(pwBytes(password, false));
    if (checkU(k)) return { key: k, aes: E.aes, v: R };
    // ¿es la contraseña de propietario?
    let ok = md5(pwBytes(password, false));
    if (R >= 3) for (let i = 0; i < 50; i++) ok = md5(ok);
    ok = ok.subarray(0, n);
    let up = E.O;
    if (R === 2) up = rc4(ok, up); else for (let i = 19; i >= 0; i--) up = rc4(ok.map(b => b ^ i), up);
    k = keyFromUser(up);
    if (checkU(k)) return { key: k, aes: E.aes, v: R };
    return null;
  }
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  function objKey(FK, num, gen) {
    if (FK.v === 5) return FK.key;
    const k = md5(cat(FK.key, new Uint8Array([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]), FK.aes ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0)));
    return k.subarray(0, Math.min(FK.key.length + 5, 16));
  }
  async function decryptData(FK, num, gen, data) {
    const k = objKey(FK, num, gen);
    if (!FK.aes) return rc4(k, data);
    try { return await aesDecrypt(k, data); }
    catch (e) { if (T._debug) console.log('no se pudo descifrar el objeto', num, data.length); return data; } // ya venía sin cifrar
  }
  /** Lee el diccionario /Encrypt directamente del archivo (antes de que pdf-lib lo toque). */
  function readEncrypt(bytes) {
    const s = latin1(bytes);
    const tm = [...s.matchAll(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/g)].pop();
    if (!tm) return null;
    const om = new RegExp(`(?:^|[^0-9])${tm[1]}\\s+${tm[2]}\\s+obj([\\s\\S]*?)endobj`).exec(s);
    if (!om) return null;
    const d = om[1];
    const num = k => { const m = d.match(new RegExp(`/${k}\\s+(-?\\d+)`)); return m ? +m[1] : undefined; };
    const str = k => {
      const m = d.match(new RegExp(`/${k}\\s*(<[0-9a-fA-F\\s]*>|\\((?:\\\\[\\s\\S]|[^\\\\)])*\\))`));
      if (!m) return new Uint8Array(0);
      if (m[1][0] === '<') return unhex(m[1].slice(1, -1));
      return fromLatin1(m[1].slice(1, -1).replace(/\\([0-7]{1,3}|[\s\S])/g, (_, c) => /^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c)));
    };
    const idm = s.match(/\/ID\s*\[\s*<([0-9a-fA-F]+)>/);
    return {
      ref: [+tm[1], +tm[2]], V: num('V'), R: num('R'), P: num('P'), Length: keyBits(d),
      O: str('O'), U: str('U'), OE: str('OE'), UE: str('UE'),
      EncryptMetadata: !/\/EncryptMetadata\s+false/.test(d),
      aes: /\/AESV[23]/.test(d), id: idm ? unhex(idm[1]) : new Uint8Array(0)
    };
  }
  T.readEncrypt = readEncrypt;
  /** Largo de la clave en bits: el /Length de arriba va en bits; el del filtro (/CF) va en bytes. */
  function keyBits(d) {
    const all = [...d.matchAll(/\/Length\s+(\d+)/g)].map(m => +m[1]);
    const bits = all.filter(v => v >= 40);
    if (bits.length) return Math.max(...bits);
    const bytes = all.filter(v => v >= 5 && v <= 32);
    return bytes.length ? Math.max(...bytes) * 8 : 40;
  }
  /** Descifra los flujos de objetos (ObjStm) en los bytes, para que pdf-lib pueda leerlos. Devuelve bytes nuevos y los objetos que venían dentro. */
  async function decryptObjStms(bytes, FK) {
    let s = latin1(bytes);
    const inside = new Set();
    const re = /(?<![0-9])(\d+)\s+(\d+)\s+obj\s*<<((?:(?!>>\s*stream|endobj|\sobj\b)[\s\S])*?\/Type\s*\/ObjStm(?:(?!endobj)[\s\S])*?)>>\s*stream\r?\n/g;
    const parts = []; let last = 0, m;
    while ((m = re.exec(s))) {
      const lenm = m[3].match(/\/Length\s+(\d+)(\s+\d+\s+R)?/);
      if (!lenm || lenm[2]) continue; // longitud indirecta: no la tocamos
      const start = m.index + m[0].length, len = +lenm[1];
      const dec = await decryptData(FK, +m[1], +m[2], bytes.subarray(start, start + len));
      const header = m[0].replace(/\/Length\s+\d+/, '/Length ' + dec.length);
      parts.push(s.slice(last, m.index), header, latin1(dec));
      last = start + len;
      re.lastIndex = last;
      // números de objeto guardados dentro (para no descifrar sus textos otra vez)
      try {
        const raw = new Uint8Array(await new Response(new Blob([dec]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
        const nm = m[3].match(/\/N\s+(\d+)/), n = nm ? +nm[1] : 0;
        const nums = latin1(raw.subarray(0, 4000)).trim().split(/\s+/).slice(0, n * 2);
        for (let i = 0; i < nums.length; i += 2) inside.add(+nums[i]);
      } catch (e) {}
    }
    if (!parts.length) return { bytes, inside };
    parts.push(s.slice(last));
    return { bytes: fromLatin1(parts.join('')), inside };
  }
  T.unlock = async function (bytes, password) {
    const { PDFStream, PDFRawStream, PDFDict, PDFArray, PDFName, PDFHexString } = L();
    const E = readEncrypt(bytes);
    if (!E) return bytes; // no tenía contraseña
    if (E.V >= 4 && !E.aes && E.R === 4) E.aes = false;
    const FK = await fileKey(E, E.id, password || '');
    if (!FK) { const e = new Error('Contraseña incorrecta'); e.code = 'pw'; throw e; }
    const pre = await decryptObjStms(bytes, FK);
    const doc = await load(pre.bytes, { ignoreEncryption: true, throwOnInvalidObject: false });
    const ctx = doc.context;
    const encRef = ctx.trailerInfo.Encrypt;
    const skip = new Set([encRef && encRef.objectNumber]);
    const strDec = async (num, gen, v) => PDFHexString.of(hex(await decryptData(FK, num, gen, strBytes(v))));
    const jobs = [];
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      const num = ref.objectNumber, gen = ref.generationNumber;
      if (skip.has(num) || pre.inside.has(num)) continue;
      const fixStrings = async o => {
        const list = [];
        walkStrings(o, v => { list.push(v); return v; });
        if (!list.length) return;
        const dec = await Promise.all(list.map(v => strDec(num, gen, v)));
        let k = 0; walkStrings(o, () => dec[k++]);
      };
      if (obj instanceof PDFStream) {
        const t = obj.dict.get(PDFName.of('Type'));
        const tn = t && t.asString ? t.asString() : '';
        if (tn === '/XRef' || tn === '/ObjStm') continue;
        if (tn === '/Metadata' && !E.EncryptMetadata) continue;
        jobs.push((async () => {
          await fixStrings(obj.dict);
          const data = await decryptData(FK, num, gen, streamBytes(obj));
          ctx.assign(ref, PDFRawStream.of(obj.dict, data));
        })());
      } else if (obj instanceof PDFDict || obj instanceof PDFArray) jobs.push(fixStrings(obj));
    }
    await Promise.all(jobs);
    delete ctx.trailerInfo.Encrypt;
    if (encRef) ctx.delete(encRef);
    return doc.save({ useObjectStreams: true, updateFieldAppearances: false });
  };

  /* ---------- comprimir: vuelve a guardar las fotos que lleva dentro ---------- */
  /** recode(jpegBytes|{rgba,w,h}, maxSide, quality) → {data, w, h} (JPEG) o null */
  T.compress = async function (bytes, level, recode, onProgress) {
    const { PDFRawStream, PDFName, PDFNumber } = L();
    const doc = await load(bytes);
    const ctx = doc.context;
    const L2 = { low: { side: 2400, q: 0.82 }, mid: { side: 1700, q: 0.7 }, high: { side: 1100, q: 0.55 } }[level] || { side: 1700, q: 0.7 };
    const imgs = [];
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const st = obj.dict.get(PDFName.of('Subtype'));
      if (!st || st.asString() !== '/Image') continue;
      imgs.push([ref, obj]);
    }
    let k = 0;
    for (const [ref, obj] of imgs) {
      k++; if (onProgress) onProgress(k, imgs.length);
      const d = obj.dict, f = d.get(PDFName.of('Filter'));
      const filter = f ? (f.asString ? f.asString() : (f.size && f.size() === 1 ? f.get(0).asString() : 'multi')) : '';
      const bpc = d.get(PDFName.of('BitsPerComponent')), cs = d.get(PDFName.of('ColorSpace'));
      const csn = cs && cs.asString ? cs.asString() : '';
      if (d.get(PDFName.of('ImageMask')) || d.get(PDFName.of('Decode'))) continue;
      let out = null;
      try {
        if (filter === '/DCTDecode' && (csn === '/DeviceRGB' || csn === '/DeviceGray')) out = await recode(obj.contents, L2.side, L2.q);
        else if (filter === '/FlateDecode' && bpc && bpc.asNumber() === 8 && (csn === '/DeviceRGB' || csn === '/DeviceGray') && !d.get(PDFName.of('DecodeParms'))) {
          const w = d.get(PDFName.of('Width')).asNumber(), h = d.get(PDFName.of('Height')).asNumber();
          const raw = new Uint8Array(await new Response(new Blob([obj.contents]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
          const ch = csn === '/DeviceRGB' ? 3 : 1;
          if (raw.length < w * h * ch) continue;
          const rgba = new Uint8ClampedArray(w * h * 4);
          for (let i = 0, j = 0; i < w * h; i++, j += ch) { rgba[i * 4] = raw[j]; rgba[i * 4 + 1] = raw[j + (ch === 3 ? 1 : 0)]; rgba[i * 4 + 2] = raw[j + (ch === 3 ? 2 : 0)]; rgba[i * 4 + 3] = 255; }
          out = await recode({ rgba, w, h, gray: ch === 1 }, L2.side, L2.q);
        }
      } catch (e) { out = null; }
      if (!out || out.data.length >= obj.contents.length * 0.95) continue;
      d.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
      d.delete(PDFName.of('DecodeParms'));
      d.set(PDFName.of('Width'), PDFNumber.of(out.w)); d.set(PDFName.of('Height'), PDFNumber.of(out.h));
      d.set(PDFName.of('ColorSpace'), PDFName.of(out.gray ? 'DeviceGray' : 'DeviceRGB'));
      d.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
      ctx.assign(ref, PDFRawStream.of(d, out.data));
    }
    return save(doc);
  };

  /* ---------- editar y firmar: dibujos sobre la página original ---------- */
  /** edits: [{page, ops:[...], flatten?: {jpeg, w, h}}]; coordenadas en puntos visibles, origen arriba a la izquierda.
      ops: {t:'line', pts:[[x,y]...], w, color, opacity, mult} · {t:'text', x, y, size, color, lines} · {t:'rect', x, y, w, h, color} · {t:'img', png|jpg, x, y, w, h} */
  T.applyEdits = async function (bytes, edits) {
    const { StandardFonts, degrees, LineCapStyle, BlendMode, PDFDocument } = L();
    const doc = await load(bytes);
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const pages = doc.getPages();
    for (const e of edits) {
      let p = pages[e.page];
      if (!p) continue;
      if (e.flatten) {
        // página convertida en imagen (para tapar datos de verdad: el texto de abajo desaparece)
        const v = view(p);
        const img = await doc.embedJpg(e.flatten.jpeg);
        const np = doc.insertPage(e.page, [v.VW, v.VH]);
        doc.removePage(e.page + 1);
        np.drawImage(img, { x: 0, y: 0, width: v.VW, height: v.VH });
        pages[e.page] = np;
        continue;
      }
      const v = view(p), Y = y => v.VH - y;
      for (const o of e.ops || []) {
        if (o.t === 'line') {
          for (let k = 1; k < o.pts.length; k++) {
            const [ax, ay] = v.at(o.pts[k - 1][0], Y(o.pts[k - 1][1])), [bx, by] = v.at(o.pts[k][0], Y(o.pts[k][1]));
            p.drawLine({ start: { x: ax, y: ay }, end: { x: bx, y: by }, thickness: o.w, color: rgbOf(o.color), opacity: o.opacity ?? 1, lineCap: LineCapStyle.Round, blendMode: o.mult ? BlendMode.Multiply : undefined });
          }
          if (o.pts.length === 1) { const [ax, ay] = v.at(o.pts[0][0], Y(o.pts[0][1])); p.drawCircle({ x: ax, y: ay, size: o.w / 2, color: rgbOf(o.color), opacity: o.opacity ?? 1 }); }
        } else if (o.t === 'text') {
          o.lines.forEach((ln, k) => { const [x, y] = v.at(o.x, Y(o.y + o.size * (0.85 + k * 1.2))); p.drawText(winAnsi(ln), { x, y, size: o.size, font, color: rgbOf(o.color), rotate: degrees(v.r) }); });
        } else if (o.t === 'rect') {
          const [x, y] = v.at(o.x, Y(o.y + o.h)); p.drawRectangle({ x, y, width: o.w, height: o.h, color: rgbOf(o.color), rotate: degrees(v.r) });
        } else if (o.t === 'img') {
          const img = o.png ? await doc.embedPng(o.png) : await doc.embedJpg(o.jpg);
          const [x, y] = v.at(o.x, Y(o.y + o.h)); p.drawImage(img, { x, y, width: o.w, height: o.h, rotate: degrees(v.r) });
        }
      }
    }
    return save(doc);
  };

  /* ---------- Word, Excel y PowerPoint a PDF ---------- */
  const XP = () => root.DOMParser ? new root.DOMParser() : new (require('@xmldom/xmldom').DOMParser)();
  const xml = s => XP().parseFromString(s, 'application/xml');
  const kids = (el, name) => Array.from(el ? el.childNodes : []).filter(n => n.nodeType === 1 && (!name || n.localName === name));
  const kid = (el, name) => kids(el, name)[0];
  const desc = (el, name) => el ? Array.from(el.getElementsByTagNameNS ? el.getElementsByTagNameNS('*', name) : el.getElementsByTagName(name)) : [];
  const attr = (el, name) => { if (!el) return null; for (const a of Array.from(el.attributes || [])) if (a.localName === name || a.name === name) return a.value; return null; };
  const dec = new TextDecoder();
  /** atributo r:id (relación), distinto del «id» numérico */
  const rid = el => { for (const a of Array.from(el.attributes || [])) if (a.localName === 'id' && (/relationships/.test(a.namespaceURI || '') || /^r:/.test(a.name))) return a.value; return null; };
  async function getText(zip, name) { const e = zip.get(name); return e ? dec.decode(await e.get()) : null; }
  async function relsOf(zip, path) {
    const dir = path.replace(/[^/]*$/, ''), base = path.slice(dir.length);
    const t = await getText(zip, `${dir}_rels/${base}.rels`); const m = new Map();
    if (!t) return m;
    for (const r of desc(xml(t), 'Relationship')) {
      let tg = attr(r, 'Target'); if (!tg) continue;
      if (attr(r, 'TargetMode') === 'External') continue;
      tg = tg.startsWith('/') ? tg.slice(1) : normPath(dir + tg);
      m.set(attr(r, 'Id'), tg);
    }
    return m;
  }
  function normPath(p) { const out = []; for (const s of p.split('/')) { if (s === '..') out.pop(); else if (s !== '.') out.push(s); } return out.join('/'); }
  async function fonts(doc) {
    const { StandardFonts } = L();
    return { r: await doc.embedFont(StandardFonts.Helvetica), b: await doc.embedFont(StandardFonts.HelveticaBold), i: await doc.embedFont(StandardFonts.HelveticaOblique), bi: await doc.embedFont(StandardFonts.HelveticaBoldOblique) };
  }
  const fontOf = (F, s) => s.b && s.i ? F.bi : s.b ? F.b : s.i ? F.i : F.r;
  /** Parte texto con estilos en renglones de ancho máximo. segs: [{text, b, i, size, color}] */
  function wrap(F, segs, maxW) {
    const words = [];
    for (const s of segs) {
      const parts = winAnsi(s.text).split(/(\s+|\n)/);
      for (const w of parts) if (w) words.push(Object.assign({}, s, { text: w }));
    }
    const lines = []; let cur = [], cw = 0;
    const push = () => { while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) { cw -= cur[cur.length - 1].w; cur.pop(); } lines.push({ segs: cur, w: cw, h: Math.max(10, ...cur.map(x => x.size)) }); cur = []; cw = 0; };
    for (const w of words) {
      if (w.text === '\n') { push(); continue; }
      const f = fontOf(F, w); const ww = f.widthOfTextAtSize(w.text, w.size);
      if (/^\s+$/.test(w.text) && !cur.length) continue;
      if (cw + ww > maxW && cur.length) push();
      if (/^\s+$/.test(w.text) && !cur.length) continue;
      if (ww > maxW) { // palabra más larga que el renglón: se corta
        let t = w.text;
        while (t.length) { let n = t.length; while (n > 1 && f.widthOfTextAtSize(t.slice(0, n), w.size) > maxW - cw) n--; cur.push(Object.assign({}, w, { text: t.slice(0, n), w: f.widthOfTextAtSize(t.slice(0, n), w.size) })); cw += cur[cur.length - 1].w; t = t.slice(n); if (t.length) push(); }
        continue;
      }
      cur.push(Object.assign({}, w, { w: ww })); cw += ww;
    }
    if (cur.length || !lines.length) push();
    return lines;
  }
  function drawLine(page, F, line, x, yTop, align, width) {
    const off = align === 'center' ? (width - line.w) / 2 : align === 'right' ? width - line.w : 0;
    let cx = x + off; const base = yTop - line.h * 0.95;
    for (const s of line.segs) {
      page.drawText(s.text, { x: cx, y: base, size: s.size, font: fontOf(F, s), color: rgbOf(s.color || '#000000') });
      if (s.u) page.drawLine({ start: { x: cx, y: base - 1.5 }, end: { x: cx + s.w, y: base - 1.5 }, thickness: 0.6, color: rgbOf(s.color || '#000000') });
      cx += s.w;
    }
  }
  async function embedAny(doc, bytes) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return doc.embedPng(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return doc.embedJpg(bytes);
    return null;
  }

  T.docxToPdf = async function (zip) {
    const { PDFDocument } = L();
    const docXml = await getText(zip, 'word/document.xml');
    if (!docXml) throw new Error('No es un documento de Word (.docx)');
    const rels = await relsOf(zip, 'word/document.xml');
    const X = xml(docXml), body = desc(X, 'body')[0];
    const sect = kids(body, 'sectPr')[0];
    const pgSz = kid(sect, 'pgSz'), pgMar = kid(sect, 'pgMar');
    const PW = (+attr(pgSz, 'w') || 12240) / 20, PH = (+attr(pgSz, 'h') || 15840) / 20;
    const M = { t: (+attr(pgMar, 'top') || 1440) / 20, b: (+attr(pgMar, 'bottom') || 1440) / 20, l: (+attr(pgMar, 'left') || 1440) / 20, r: (+attr(pgMar, 'right') || 1440) / 20 };
    const CW = PW - M.l - M.r;
    const pdf = await PDFDocument.create(); const F = await fonts(pdf);
    let page = null, y = 0;
    const newPage = () => { page = pdf.addPage([PW, PH]); y = PH - M.t; };
    const need = h => { if (!page || y - h < M.b) newPage(); };
    newPage();
    const runSegs = (p, base) => {
      const segs = [];
      for (const r of desc(p, 'r')) {
        if (r.parentNode && r.parentNode.localName === 'del') continue;
        const pr = kid(r, 'rPr');
        const s = Object.assign({}, base);
        if (pr) {
          const b = kid(pr, 'b'), i = kid(pr, 'i'), sz = kid(pr, 'sz'), c = kid(pr, 'color'), u = kid(pr, 'u');
          if (b) s.b = attr(b, 'val') !== '0' && attr(b, 'val') !== 'false';
          if (i) s.i = attr(i, 'val') !== '0' && attr(i, 'val') !== 'false';
          if (sz) s.size = +attr(sz, 'val') / 2;
          if (c && attr(c, 'val') && attr(c, 'val') !== 'auto') s.color = '#' + attr(c, 'val');
          if (u && attr(u, 'val') !== 'none') s.u = true;
        }
        for (const n of kids(r)) {
          if (n.localName === 't') segs.push(Object.assign({}, s, { text: n.textContent }));
          else if (n.localName === 'tab') segs.push(Object.assign({}, s, { text: '    ' }));
          else if (n.localName === 'br' && attr(n, 'type') !== 'page') segs.push(Object.assign({}, s, { text: '\n' }));
          else if (n.localName === 'br' && attr(n, 'type') === 'page') segs.push({ pageBreak: true });
          else if (n.localName === 'drawing') {
            const blip = desc(n, 'blip')[0], ext = desc(n, 'extent')[0];
            if (blip) segs.push({ image: rels.get(attr(blip, 'embed')), cx: +attr(ext, 'cx') / 12700, cy: +attr(ext, 'cy') / 12700 });
          }
        }
      }
      return segs;
    };
    const paraStyle = p => {
      const pr = kid(p, 'pPr'), st = attr(kid(pr, 'pStyle'), 'val') || '', jc = attr(kid(pr, 'jc'), 'val') || 'left';
      const hm = st.match(/(?:Heading|Ttulo|Titulo|Título)\s*(\d)/i);
      const base = { size: 11, color: '#000000' };
      if (/^Title$|^Puesto$|^Titulo$/i.test(st)) Object.assign(base, { size: 24, b: true });
      else if (hm) Object.assign(base, { size: [0, 18, 15, 13, 12, 11, 11][+hm[1]] || 12, b: true, color: '#1f3864' });
      const list = !!kid(pr, 'numPr') || /List|Lista|Vi[ñn]eta/i.test(st);
      return { base, align: jc === 'center' ? 'center' : (jc === 'right' || jc === 'end') ? 'right' : 'left', list, heading: !!hm || /^Title$/i.test(st) };
    };
    const drawPara = async (p, x, width, dry) => {
      const st = paraStyle(p);
      const segs = runSegs(p, st.base);
      let h = 0; const out = [];
      let buf = [];
      const flush = () => {
        if (!buf.length && out.length) return;
        const ind = st.list ? 14 : 0;
        const ls = wrap(F, st.list ? [Object.assign({}, st.base, { text: '•  ' }), ...buf] : (buf.length ? buf : [Object.assign({}, st.base, { text: ' ' })]), width - ind);
        ls.forEach((l, k) => { out.push({ line: l, x: x + (st.list && k ? ind : 0), h: l.h * 1.25 }); h += l.h * 1.25; });
        buf = [];
      };
      for (const s of segs) {
        if (s.pageBreak) { flush(); out.push({ pageBreak: true }); continue; }
        if (s.image) { flush(); out.push({ image: s }); continue; }
        buf.push(s);
      }
      flush();
      if (dry) return h;
      for (const o of out) {
        if (o.pageBreak) { newPage(); continue; }
        if (o.image) {
          const e = zip.get(o.image.image); if (!e) continue;
          const img = await embedAny(pdf, await e.get()); if (!img) continue;
          let w = o.image.cx || img.width * 0.75, hh = o.image.cy || img.height * 0.75;
          const k = Math.min(1, width / w, (PH - M.t - M.b) / hh); w *= k; hh *= k;
          need(hh + 4);
          page.drawImage(img, { x: st.align === 'center' ? x + (width - w) / 2 : x, y: y - hh, width: w, height: hh }); y -= hh + 4;
          continue;
        }
        need(o.h);
        drawLine(page, F, o.line, o.x, y, st.align, width - (o.x - x)); y -= o.h;
      }
      y -= st.heading ? 6 : 5;
      return h;
    };
    const drawTable = async tbl => {
      const grid = desc(kid(tbl, 'tblGrid'), 'gridCol').map(g => +attr(g, 'w') / 20);
      const rows = kids(tbl, 'tr');
      const ncol = Math.max(grid.length, ...rows.map(r => kids(r, 'tc').length));
      let ws = grid.length === ncol ? grid : new Array(ncol).fill(CW / ncol);
      const tot = ws.reduce((a, b) => a + b, 0); ws = ws.map(w => w * CW / tot);
      for (const r of rows) {
        const cells = kids(r, 'tc');
        // alto de la fila
        const contents = [];
        let rh = 0, col = 0;
        for (const c of cells) {
          const span = +attr(kid(kid(c, 'tcPr'), 'gridSpan'), 'val') || 1;
          const w = ws.slice(col, col + span).reduce((a, b) => a + b, 0);
          const lines = [];
          for (const p of kids(c, 'p')) { const st = paraStyle(p); const segs = runSegs(p, Object.assign({}, st.base, { size: Math.min(st.base.size, 10.5) })).filter(s => !s.image && !s.pageBreak); wrap(F, segs.length ? segs : [{ text: ' ', size: 10 }], w - 8).forEach(l => lines.push({ l, align: st.align })); }
          const h = lines.reduce((a, x) => a + x.l.h * 1.2, 0) + 8;
          contents.push({ x: col, w, lines }); rh = Math.max(rh, h); col += span;
        }
        need(rh);
        let cx = M.l;
        for (let k = 0; k < contents.length; k++) {
          const c = contents[k];
          const x = M.l + ws.slice(0, c.x).reduce((a, b) => a + b, 0);
          page.drawRectangle({ x, y: y - rh, width: c.w, height: rh, borderColor: rgbOf('#9aa5a0'), borderWidth: 0.6 });
          let yy = y - 4;
          for (const { l, align } of c.lines) { drawLine(page, F, l, x + 4, yy, align, c.w - 8); yy -= l.h * 1.2; }
          cx += c.w;
        }
        y -= rh;
      }
      y -= 8;
    };
    for (const el of kids(body)) {
      if (el.localName === 'p') await drawPara(el, M.l, CW);
      else if (el.localName === 'tbl') await drawTable(el);
      else if (el.localName === 'sdt') for (const p of desc(el, 'p')) await drawPara(p, M.l, CW);
    }
    return pdf.save();
  };

  T.xlsxToPdf = async function (zip) {
    const { PDFDocument } = L();
    const wb = await getText(zip, 'xl/workbook.xml');
    if (!wb) throw new Error('No es un libro de Excel (.xlsx)');
    const rels = await relsOf(zip, 'xl/workbook.xml');
    const ssT = await getText(zip, 'xl/sharedStrings.xml');
    const shared = ssT ? desc(xml(ssT), 'si').map(si => desc(si, 't').map(t => t.textContent).join('')) : [];
    const pdf = await PDFDocument.create(); const F = await fonts(pdf);
    const colIdx = ref => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
    for (const sh of desc(xml(wb), 'sheet')) {
      const name = attr(sh, 'name'), path = rels.get(rid(sh));
      const t = path && await getText(zip, path); if (!t) continue;
      const X = xml(t);
      const rows = [];
      for (const r of desc(X, 'row')) {
        const ri = (+attr(r, 'r') || rows.length + 1) - 1, row = [];
        for (const c of kids(r, 'c')) {
          const ty = attr(c, 't'), v = kid(c, 'v');
          let val = '';
          if (ty === 's') val = shared[+(v && v.textContent)] || '';
          else if (ty === 'inlineStr') val = desc(c, 't').map(x => x.textContent).join('');
          else if (ty === 'b') val = v && v.textContent === '1' ? 'VERDADERO' : 'FALSO';
          else val = v ? v.textContent : '';
          if (/^-?\d+\.\d{6,}$/.test(val)) val = String(Math.round(+val * 1e4) / 1e4);
          row[colIdx(attr(c, 'r') || 'A1')] = val;
        }
        rows[ri] = row;
      }
      const data = rows.map(r => r || []);
      while (data.length && !data[data.length - 1].some(x => x)) data.pop();
      if (!data.length) continue;
      const ncol = Math.max(...data.map(r => r.length));
      // anchos: de la hoja si los trae, si no según el contenido
      const ws = new Array(ncol).fill(0).map((_, j) => Math.min(42, Math.max(4, ...data.map(r => String(r[j] ?? '').length))));
      for (const col of desc(X, 'col')) { const w = +attr(col, 'width'); for (let j = +attr(col, 'min') - 1; j < Math.min(ncol, +attr(col, 'max')); j++) if (w) ws[j] = Math.min(60, w); }
      const charsTot = ws.reduce((a, b) => a + b, 0);
      const land = charsTot > 95;
      const [PW, PH] = land ? [792, 612] : [612, 792], M = 30, CW = PW - 2 * M;
      let size = Math.max(6, Math.min(10, CW / (charsTot * 0.55)));
      const cw = ws.map(w => w / charsTot * CW);
      let page, y;
      const newPage = (first) => { page = pdf.addPage([PW, PH]); y = PH - M; const title = winAnsi(name) + (first ? '' : ' (continuación)'); page.drawText(title, { x: M, y: y - 12, size: 12, font: F.b, color: rgbOf('#00704a') }); y -= 22; };
      newPage(true);
      data.forEach((r, i) => {
        const cells = cw.map((w, j) => wrap(F, [{ text: String(r[j] ?? ''), size, b: i === 0 }], w - 6));
        const rh = Math.max(...cells.map(ls => ls.length)) * size * 1.25 + 5;
        if (y - rh < M) newPage(false);
        let x = M;
        cw.forEach((w, j) => {
          page.drawRectangle({ x, y: y - rh, width: w, height: rh, borderColor: rgbOf('#b9c4be'), borderWidth: 0.4, color: i === 0 ? rgbOf('#eef3f0') : undefined });
          const isNum = /^-?[\d.,]+%?$/.test(String(r[j] ?? '').trim());
          let yy = y - 2.5;
          for (const l of cells[j]) { drawLine(page, F, Object.assign({}, l, { h: size * 1.25 }), x + 3, yy, isNum && i ? 'right' : 'left', w - 6); yy -= size * 1.25; }
          x += w;
        });
        y -= rh;
      });
    }
    if (!pdf.getPageCount()) throw new Error('El libro no tiene datos');
    return pdf.save();
  };

  T.pptxToPdf = async function (zip) {
    const { PDFDocument } = L();
    const pres = await getText(zip, 'ppt/presentation.xml');
    if (!pres) throw new Error('No es una presentación de PowerPoint (.pptx)');
    const P = xml(pres), rels = await relsOf(zip, 'ppt/presentation.xml');
    const sz = desc(P, 'sldSz')[0];
    const SW = (+attr(sz, 'cx') || 12192000) / 12700, SH = (+attr(sz, 'cy') || 6858000) / 12700;
    const pdf = await PDFDocument.create(); const F = await fonts(pdf);
    const E = v => (+v || 0) / 12700;
    for (const sid of desc(P, 'sldId')) {
      const path = rels.get(rid(sid)); const t = path && await getText(zip, path); if (!t) continue;
      const srels = await relsOf(zip, path);
      const S1 = xml(t);
      const page = pdf.addPage([SW, SH]);
      const bg = desc(desc(S1, 'bg')[0], 'srgbClr')[0];
      page.drawRectangle({ x: 0, y: 0, width: SW, height: SH, color: rgbOf(bg ? '#' + attr(bg, 'val') : '#ffffff') });
      const tree = desc(S1, 'spTree')[0];
      for (const el of kids(tree)) {
        const xf = desc(el, 'xfrm')[0];
        let x = 0, y = 0, w = SW, h = SH;
        if (xf) { const off = kid(xf, 'off'), ext = kid(xf, 'ext'); x = E(attr(off, 'x')); y = E(attr(off, 'y')); w = E(attr(ext, 'cx')); h = E(attr(ext, 'cy')); }
        if (el.localName === 'pic') {
          const blip = desc(el, 'blip')[0]; const tg = blip && srels.get(attr(blip, 'embed'));
          const e = tg && zip.get(tg); if (!e) continue;
          const img = await embedAny(pdf, await e.get()); if (!img) continue;
          page.drawImage(img, { x, y: SH - y - h, width: w, height: h });
        } else if (el.localName === 'sp') {
          const ph = desc(el, 'ph')[0], phType = attr(ph, 'type') || (ph ? 'body' : '');
          const isTitle = phType === 'title' || phType === 'ctrTitle';
          if (!xf) { // marcador sin posición: posición típica del diseño
            if (phType === 'ctrTitle') { x = SW * 0.1; y = SH * 0.26; w = SW * 0.8; h = SH * 0.24; }
            else if (phType === 'subTitle') { x = SW * 0.15; y = SH * 0.54; w = SW * 0.7; h = SH * 0.2; }
            else if (phType === 'title') { x = SW * 0.07; y = SH * 0.05; w = SW * 0.86; h = SH * 0.18; }
            else { x = SW * 0.07; y = SH * 0.26; w = SW * 0.86; h = SH * 0.66; }
          }
          const centered = phType === 'ctrTitle' || phType === 'subTitle';
          const spPr = kid(el, 'spPr'), fill = spPr && kid(spPr, 'solidFill'), fc = fill && desc(fill, 'srgbClr')[0];
          if (fc) page.drawRectangle({ x, y: SH - y - h, width: w, height: h, color: rgbOf('#' + attr(fc, 'val')) });
          const tb = kid(el, 'txBody'); if (!tb) continue;
          let yy = SH - y - 4;
          for (const p of kids(tb, 'p')) {
            const algn = attr(kid(p, 'pPr'), 'algn');
            const segs = [];
            const defSize = isTitle ? (phType === 'ctrTitle' ? 40 : 32) : phType === 'subTitle' ? 22 : 18;
            for (const r of kids(p).filter(n => n.localName === 'r' || n.localName === 'br' || n.localName === 'fld')) {
              if (r.localName === 'br') { segs.push({ text: '\n', size: defSize }); continue; }
              const pr = kid(r, 'rPr'), col = pr && desc(pr, 'srgbClr')[0];
              segs.push({ text: (kid(r, 't') || {}).textContent || '', size: pr && attr(pr, 'sz') ? +attr(pr, 'sz') / 100 : defSize, b: pr && attr(pr, 'b') === '1' || isTitle, i: pr && attr(pr, 'i') === '1', color: col ? '#' + attr(col, 'val') : phType === 'subTitle' ? '#555555' : '#1f1f1f' });
            }
            const bullet = phType === 'body' && segs.length && !kid(kid(p, 'pPr'), 'buNone');
            if (!segs.length) { yy -= defSize * 0.6; continue; }
            const lines = wrap(F, bullet ? [Object.assign({}, segs[0], { text: '•  ' }), ...segs] : segs, w - 10);
            for (const l of lines) { if (yy - l.h < SH - y - h - 20) break; drawLine(page, F, l, x + 5, yy, algn === 'ctr' || (centered && !algn) ? 'center' : algn === 'r' ? 'right' : 'left', w - 10); yy -= l.h * 1.2; }
            yy -= 4;
          }
        }
      }
    }
    if (!pdf.getPageCount()) throw new Error('La presentación no tiene diapositivas');
    return pdf.save();
  };

  /* ---------- comparar: diferencias por renglón ---------- */
  /** a, b: [{page, text}] → [{op:'=', '-', '+', text, pa, pb}] */
  T.diffLines = function (a, b) {
    const n = a.length, m = b.length;
    if (n * m > 4e6) { // documentos enormes: comparación simple por conjuntos
      const sb = new Set(b.map(x => x.text)), sa = new Set(a.map(x => x.text));
      return [...a.filter(x => !sb.has(x.text)).map(x => ({ op: '-', text: x.text, pa: x.page })), ...b.filter(x => !sa.has(x.text)).map(x => ({ op: '+', text: x.text, pb: x.page }))];
    }
    const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
    const A = a.map(x => norm(x.text)), B = b.map(x => norm(x.text));
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = []; let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { out.push({ op: '=', text: b[j].text, pa: a[i].page, pb: b[j].page }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ op: '-', text: a[i].text, pa: a[i].page }); i++; }
      else { out.push({ op: '+', text: b[j].text, pb: b[j].page }); j++; }
    }
    while (i < n) { out.push({ op: '-', text: a[i].text, pa: a[i].page }); i++; }
    while (j < m) { out.push({ op: '+', text: b[j].text, pb: b[j].page }); j++; }
    return out;
  };

  /* ---------- formularios ---------- */
  function fieldKind(f) {
    const P = L();
    if (f instanceof P.PDFTextField) return 'text';
    if (f instanceof P.PDFCheckBox) return 'check';
    if (f instanceof P.PDFRadioGroup) return 'radio';
    if (f instanceof P.PDFDropdown || f instanceof P.PDFOptionList) return 'select';
    if (f instanceof P.PDFSignature) return 'sig';
    return '';
  }
  T.formFields = async function (bytes) {
    const doc = await load(bytes);
    let form; try { form = doc.getForm(); } catch (e) { return []; }
    const out = [];
    for (const f of form.getFields()) {
      const k = fieldKind(f), name = f.getName();
      try {
        if (k === 'text') out.push({ name, type: 'text', value: f.getText() || '', multi: f.isMultiline(), max: f.getMaxLength() });
        else if (k === 'check') out.push({ name, type: 'check', value: f.isChecked() });
        else if (k === 'radio') out.push({ name, type: 'radio', value: f.getSelected() || '', options: f.getOptions() });
        else if (k === 'select') out.push({ name, type: 'select', value: (f.getSelected() || [])[0] || '', options: f.getOptions() });
        else if (k === 'sig') out.push({ name, type: 'sig' });
      } catch (e) {}
    }
    return out;
  };
  function flattenForm(doc) {
    const { PDFName, PDFRef, PDFDict, PDFStream, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } = L();
    const ctx = doc.context, pages = doc.getPages();
    const pageOf = new Map(pages.map(p => [p.ref.toString(), p]));
    let form; try { form = doc.getForm(); } catch (e) { return; }
    const widgetRefs = new Set();
    for (const f of form.getFields()) for (const w of f.acroField.getWidgets()) {
      try {
        const flags = w.dict.get(PDFName.of('F'));
        if (flags && (flags.asNumber() & 2)) continue; // oculto
        let ap = w.getNormalAppearance(), apRef = ap instanceof PDFRef ? ap : null;
        if (apRef) ap = ctx.lookup(apRef);
        if (ap instanceof PDFDict && !(ap instanceof PDFStream)) {
          const st = w.getAppearanceState(); const s = st && ap.get(st);
          if (!s) continue;
          apRef = s instanceof PDFRef ? s : ctx.register(s); ap = ctx.lookup(apRef);
        }
        if (!(ap instanceof PDFStream)) continue;
        if (!apRef) apRef = ctx.register(ap);
        let page = w.P() && pageOf.get(w.P().toString());
        if (!page) page = pages.find(p => { const a = p.node.Annots(); if (!a) return false; for (let i = 0; i < a.size(); i++) { const x = a.get(i); if (ctx.lookup(x) === w.dict) return true; } return false; });
        if (!page) continue;
        const r = w.getRectangle(), bb = ap.dict.lookup(PDFName.of('BBox'));
        const b = bb ? bb.asArray().map(n => n.asNumber()) : [0, 0, r.width, r.height];
        const bw = (b[2] - b[0]) || 1, bh = (b[3] - b[1]) || 1;
        const name = page.node.newXObject('Plano', apRef);
        page.pushOperators(pushGraphicsState(), concatTransformationMatrix(r.width / bw, 0, 0, r.height / bh, r.x - b[0] * r.width / bw, r.y - b[1] * r.height / bh), drawObject(name), popGraphicsState());
      } catch (e) {}
    }
    for (const p of pages) {
      const a = p.node.Annots(); if (!a) continue;
      const keep = [];
      for (let i = 0; i < a.size(); i++) { const d = ctx.lookup(a.get(i)); const st = d && d.get && d.get(PDFName.of('Subtype')); if (!(st && st.asString() === '/Widget')) keep.push(a.get(i)); }
      p.node.set(PDFName.of('Annots'), ctx.obj(keep));
    }
    doc.catalog.delete(PDFName.of('AcroForm'));
  }
  T.fillForm = async function (bytes, values, flatten) {
    const { StandardFonts } = L();
    const doc = await load(bytes);
    const form = doc.getForm();
    for (const [name, v] of Object.entries(values)) {
      let f; try { f = form.getField(name); } catch (e) { continue; }
      const k = fieldKind(f);
      try {
        if (k === 'text') f.setText(winAnsi(String(v ?? '')));
        else if (k === 'check') v ? f.check() : f.uncheck();
        else if ((k === 'radio' || k === 'select') && v) f.select(v);
      } catch (e) {}
    }
    const font = await doc.embedFont(StandardFonts.Helvetica);
    try { form.updateFieldAppearances(font); } catch (e) {}
    if (flatten) flattenForm(doc);
    return save(doc, { updateFieldAppearances: false });
  };

  /* ---------- anotaciones de PDF (resaltado, nota, texto) ---------- */
  function pdfStrLit(s) { return '(' + winAnsi(s).replace(/[\\()]/g, m => '\\' + m) + ')'; }
  /** notes: [{page, t:'hl'|'note'|'free', x, y, w, h (pt visibles, arriba-izq), text, color}] */
  T.annotate = async function (bytes, notes, opts) {
    const { PDFName, PDFString, PDFArray, PDFNumber } = L();
    const doc = await load(bytes);
    const ctx = doc.context, pages = doc.getPages();
    if (opts && opts.removeAll) for (const p of pages) {
      const a = p.node.Annots(); if (!a) continue;
      const keep = [];
      for (let i = 0; i < a.size(); i++) { const d = ctx.lookup(a.get(i)); const st = d && d.get(PDFName.of('Subtype')); if (st && st.asString() === '/Widget') keep.push(a.get(i)); }
      p.node.set(PDFName.of('Annots'), ctx.obj(keep));
    }
    if (notes.some(n => n.t === 'free')) {
      // los lectores buscan la fuente del texto (/Helv) en los recursos del formulario
      let af = doc.catalog.lookup(PDFName.of('AcroForm'));
      if (!af) { af = ctx.obj({ Fields: [] }); doc.catalog.set(PDFName.of('AcroForm'), ctx.register(af)); }
      let dr = af.lookup(PDFName.of('DR'));
      if (!dr) { dr = ctx.obj({}); af.set(PDFName.of('DR'), dr); }
      let fo = dr.lookup(PDFName.of('Font'));
      if (!fo) { fo = ctx.obj({}); dr.set(PDFName.of('Font'), fo); }
      if (!fo.get(PDFName.of('Helv'))) fo.set(PDFName.of('Helv'), ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' })));
    }
    const col = c => { const n = parseInt(String(c || '#ffd400').replace('#', ''), 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
    const now = PDFString.fromDate(new Date());
    for (const n of notes) {
      const p = pages[n.page]; if (!p) continue;
      const v = view(p);
      if (n.t === 'ink') {
        const P = n.pts.map(([x, y]) => v.at(x, v.VH - y));
        const lw = n.lw || 1.5, [r, g, b] = col(n.color || '#1a3fb0');
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const [x, y] of P) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y); }
        x1 -= lw; y1 -= lw; x2 += lw; y2 += lw;
        const path = P.map(([x, y], k) => `${(x - x1).toFixed(2)} ${(y - y1).toFixed(2)} ${k ? 'l' : 'm'}`).join(' ');
        const ap = ctx.stream(`${r} ${g} ${b} RG ${lw.toFixed(2)} w 1 J 1 j ${path} S`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, x2 - x1, y2 - y1], Matrix: [1, 0, 0, 1, 0, 0] });
        const dict = ctx.obj({ Type: 'Annot', Subtype: 'Ink', Rect: [x1, y1, x2, y2], InkList: [P.flat()], C: [r, g, b], BS: { W: lw }, F: 4, AP: { N: ctx.register(ap) } });
        // el AP se dibuja con su BBox en el Rect: se mueve al origen
        dict.set(PDFName.of('T'), PDFString.of('Documenta')); dict.set(PDFName.of('M'), now); dict.set(PDFName.of('P'), p.ref);
        p.node.addAnnot(ctx.register(dict));
        continue;
      }
      const a1 = v.at(n.x, v.VH - n.y), a2 = v.at(n.x + n.w, v.VH - n.y - n.h);
      const x1 = Math.min(a1[0], a2[0]), x2 = Math.max(a1[0], a2[0]), y1 = Math.min(a1[1], a2[1]), y2 = Math.max(a1[1], a2[1]);
      const w = x2 - x1, hgt = y2 - y1, [r, g, b] = col(n.color);
      let dict;
      if (n.t === 'hl') {
        const ap = ctx.stream(`/G0 gs ${r} ${g} ${b} rg 0 0 ${w.toFixed(2)} ${hgt.toFixed(2)} re f`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, hgt], Matrix: [1, 0, 0, 1, 0, 0], Resources: { ExtGState: { G0: { BM: 'Multiply', ca: 0.45, CA: 0.45 } } } });
        dict = ctx.obj({ Type: 'Annot', Subtype: 'Highlight', Rect: [x1, y1, x2, y2], QuadPoints: [x1, y2, x2, y2, x1, y1, x2, y1], C: [r, g, b], CA: 0.45, F: 4, AP: { N: ctx.register(ap) } });
      } else if (n.t === 'note') {
        const s = 22;
        const ap = ctx.stream(`${r} ${g} ${b} rg 0.3 w 0 0 0 RG 1 1 ${s - 2} ${s - 6} re B 0 0 0 rg 4 ${s - 10} m ${s - 4} ${s - 10} l S 4 ${s - 14} m ${s - 4} ${s - 14} l S 5 5 m 9 1 l 9 5 l f`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, s, s] });
        dict = ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [x1, y2 - s, x1 + s, y2], Name: 'Comment', C: [r, g, b], F: 28, Open: false, AP: { N: ctx.register(ap) } });
      } else {
        const size = n.size || 12, lines = winAnsi(n.text || '').split('\n');
        const ops = [n.fg ? '' : `${r} ${g} ${b} rg 0 0 ${w.toFixed(2)} ${hgt.toFixed(2)} re f`, 'BT', `/F1 ${size} Tf ${n.fg ? `${r} ${g} ${b} rg` : '0 g'}`, `4 ${(hgt - size - 3).toFixed(2)} Td`, `${(size * 1.2).toFixed(2)} TL`];
        lines.forEach((l, k) => ops.push(`${k ? 'T* ' : ''}${pdfStrLit(l)} Tj`));
        ops.push('ET');
        const ap = ctx.stream(ops.join('\n'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, hgt], Resources: { Font: { F1: { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' } } } });
        dict = ctx.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [x1, y1, x2, y2], F: 4, AP: { N: ctx.register(ap) } });
        dict.set(PDFName.of('DA'), PDFString.of(n.fg ? `/Helv ${size} Tf ${r} ${g} ${b} rg` : `/Helv ${size} Tf 0 g`));
        if (!n.fg) dict.set(PDFName.of('C'), ctx.obj([r, g, b]));
        dict.set(PDFName.of('BS'), ctx.obj({ W: 0 }));
      }
      dict.set(PDFName.of('Contents'), PDFString.of(winAnsi(n.text || '')));
      dict.set(PDFName.of('T'), PDFString.of(winAnsi(n.author || 'Documenta')));
      dict.set(PDFName.of('M'), now);
      dict.set(PDFName.of('P'), p.ref);
      p.node.addAnnot(ctx.register(dict));
    }
    return save(doc);
  };

  /* ---------- encabezado y pie de página ---------- */
  /** o: {hl, hc, hr, fl, fc, fr, size, color, name, logo:{data, png}, skipFirst} · marcadores {pagina} {total} {fecha} {nombre} */
  T.headerFooter = async function (bytes, o) {
    const { StandardFonts, degrees, rgb } = L();
    const doc = await load(bytes);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages(), n = pages.length, size = o.size || 9, M = 24;
    const date = new Date().toLocaleDateString('es-SV', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const logo = o.logo ? (o.logo.png ? await doc.embedPng(o.logo.data) : await doc.embedJpg(o.logo.data)) : null;
    pages.forEach((p, i) => {
      if (o.skipFirst && i === 0) return;
      const v = view(p);
      const fill = s => winAnsi(String(s || '').replace(/\{pagina\}/gi, i + 1).replace(/\{total\}/gi, n).replace(/\{fecha\}/gi, date).replace(/\{nombre\}/gi, o.name || ''));
      const put = (txt, align, top) => {
        if (!txt) return;
        const w = font.widthOfTextAtSize(txt, size);
        const vx = align === 'l' ? M + (top && logo ? 46 : 0) : align === 'r' ? v.VW - M - w : (v.VW - w) / 2;
        const vy = top ? v.VH - M - size * 0.8 : M - size * 0.2;
        const [x, y] = v.at(vx, vy);
        p.drawText(txt, { x, y, size, font, color: rgbOf(o.color || '#444444'), rotate: degrees(v.r) });
      };
      put(fill(o.hl), 'l', true); put(fill(o.hc), 'c', true); put(fill(o.hr), 'r', true);
      put(fill(o.fl), 'l', false); put(fill(o.fc), 'c', false); put(fill(o.fr), 'r', false);
      if (o.line) {
        const lt = (a, b, vy) => { const [x1, y1] = v.at(a, vy), [x2, y2] = v.at(b, vy); p.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.5, color: rgbOf('#9aa5a0') }); };
        if (o.hl || o.hc || o.hr || logo) lt(M, v.VW - M, v.VH - M - size * 1.4);
        if (o.fl || o.fc || o.fr) lt(M, v.VW - M, M + size * 1.2);
      }
      if (logo) {
        const lh = Math.min(36, size * 3.2), lw = lh * logo.width / logo.height;
        const [x, y] = v.at(M, v.VH - M - lh + size * 0.6);
        p.drawImage(logo, { x, y, width: Math.min(lw, 120), height: lh * Math.min(1, 120 / lw), rotate: degrees(v.r) });
      }
    });
    return save(doc);
  };

  /* ---------- varias páginas por hoja ---------- */
  T.nUp = async function (bytes, o) {
    const { PDFDocument, degrees, rgb } = L();
    const src = await load(bytes);
    const out = await PDFDocument.create();
    const n = o.n || 2, cols = n === 2 ? 2 : n === 4 ? 2 : n === 6 ? 2 : 3, rows = Math.ceil(n / cols);
    const pages = src.getPages();
    const first = view(pages[0]);
    let [PW, PH] = o.paper === 'a4' ? [595.28, 841.89] : o.paper === 'carta' ? [612, 792] : [first.VW, first.VH];
    // 2 por hoja: la hoja va acostada si las páginas son verticales
    if (n === 2 && PW < PH) [PW, PH] = [PH, PW];
    if (n === 6 && PW > PH) [PW, PH] = [PH, PW];
    const emb = await out.embedPages(pages);
    const gap = 10, M = 18, cw = (PW - 2 * M - (cols - 1) * gap) / cols, ch = (PH - 2 * M - (rows - 1) * gap) / rows;
    for (let s = 0; s < pages.length; s += n) {
      const sheet = out.addPage([PW, PH]);
      for (let k = 0; k < n && s + k < pages.length; k++) {
        const pg = pages[s + k], e = emb[s + k], v = view(pg);
        const c = k % cols, r = Math.floor(k / cols);
        const sc = Math.min(cw / v.VW, ch / v.VH), w = v.VW * sc, h = v.VH * sc;
        const x0 = M + c * (cw + gap) + (cw - w) / 2, y0 = PH - M - r * (ch + gap) - (ch - h) / 2 - h;
        // la página guardada va sin girar: se dibuja girada para que se vea derecha
        const W = v.W * sc, H = v.H * sc;
        const pos = v.r === 0 ? [x0, y0] : v.r === 90 ? [x0, y0 + h] : v.r === 180 ? [x0 + w, y0 + h] : [x0 + w, y0];
        sheet.drawPage(e, { x: pos[0], y: pos[1], width: W, height: H, rotate: degrees(-v.r) });
        if (o.border !== false) sheet.drawRectangle({ x: x0, y: y0, width: w, height: h, borderColor: rgb(0.7, 0.74, 0.72), borderWidth: 0.6 });
      }
    }
    return save(out);
  };

  /* ---------- agregar páginas escaneadas a un PDF ---------- */
  /** imgs: [{data, png, w, h}]; at: índice donde insertar (0 = al inicio) */
  T.insertImages = async function (bytes, imgs, at) {
    const doc = await load(bytes);
    const n = doc.getPageCount(), ref = doc.getPages()[Math.min(Math.max(0, at - 1), n - 1)];
    const v = ref ? view(ref) : { VW: 612, VH: 792 };
    let pos = Math.max(0, Math.min(n, at));
    for (const im of imgs) {
      const img = im.png ? await doc.embedPng(im.data) : await doc.embedJpg(im.data);
      // la página nueva toma la forma de la foto con el ancho de las demás páginas
      const PW = v.VW, PH = Math.round(PW * im.h / im.w);
      const p = doc.insertPage(pos++, [PW, PH]);
      p.drawImage(img, { x: 0, y: 0, width: PW, height: PH });
    }
    return save(doc);
  };


  /* guardado incremental: agrega al final solo lo nuevo o cambiado, sin tocar los bytes originales */
  function objBytes(o) { const n = o.sizeInBytes(), b = new Uint8Array(n); o.copyBytesInto(b, 0); return b; }
  function snapshot(doc) {
    const m = new Map();
    for (const [ref, o] of doc.context.enumerateIndirectObjects()) m.set(ref.objectNumber + ' ' + ref.generationNumber, objBytes(o));
    return m;
  }
  function sameBytes(a, b) { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
  function incrementalSave(doc, orig, snap) {
    const { PDFName } = L();
    const s0 = latin1(orig.subarray(Math.max(0, orig.length - 2048)));
    const mm = [...s0.matchAll(/startxref\s+(\d+)/g)].pop();
    if (!mm) return null;
    const prev = +mm[1];
    const enc = new TextEncoder();
    const parts = [orig, enc.encode('\n')];
    let off = orig.length + 1;
    const entries = [];
    let maxN = doc.context.largestObjectNumber;
    for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
      const k = ref.objectNumber + ' ' + ref.generationNumber, b = objBytes(o);
      const before = snap.get(k);
      if (before && sameBytes(before, b)) continue;
      const head = enc.encode(`${ref.objectNumber} ${ref.generationNumber} obj\n`), tail = enc.encode('\nendobj\n');
      entries.push([ref.objectNumber, ref.generationNumber, off]);
      parts.push(head, b, tail); off += head.length + b.length + tail.length;
      maxN = Math.max(maxN, ref.objectNumber);
    }
    const ti = doc.context.trailerInfo;
    const useStream = /^\s*\d+\s+\d+\s+obj/.test(latin1(orig.subarray(prev, prev + 40)));
    if (useStream) {
      const n = maxN + 1; entries.push([n, 0, off]); entries.sort((a, b) => a[0] - b[0]);
      const idx = [], data = [];
      for (let i = 0; i < entries.length;) {
        let j = i; while (j + 1 < entries.length && entries[j + 1][0] === entries[j][0] + 1) j++;
        idx.push(entries[i][0], j - i + 1);
        for (let k = i; k <= j; k++) { const o = entries[k][2]; data.push(1, (o >>> 24) & 255, (o >>> 16) & 255, (o >>> 8) & 255, o & 255, (entries[k][1] >> 8) & 255, entries[k][1] & 255); }
        i = j + 1;
      }
      let d = `<< /Type /XRef /Size ${n + 1} /W [1 4 2] /Index [${idx.join(' ')}] /Root ${ti.Root} /Prev ${prev} /Length ${data.length}`;
      if (ti.Info) d += ` /Info ${ti.Info}`;
      if (ti.ID) d += ` /ID ${latin1(objBytes(ti.ID))}`;
      const head = enc.encode(`${n} 0 obj\n${d} >>\nstream\n`), tail2 = enc.encode(`\nendstream\nendobj\nstartxref\n${off}\n%%EOF\n`);
      const out = new Uint8Array(off + head.length + data.length + tail2.length); let p = 0;
      for (const x of parts) { out.set(x, p); p += x.length; }
      out.set(head, p); p += head.length; out.set(data, p); p += data.length; out.set(tail2, p);
      return out;
    }
    entries.sort((a, b) => a[0] - b[0]);
    let xr = 'xref\n';
    for (let i = 0; i < entries.length;) {
      let j = i; while (j + 1 < entries.length && entries[j + 1][0] === entries[j][0] + 1) j++;
      xr += `${entries[i][0]} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) xr += `${String(entries[k][2]).padStart(10, '0')} ${String(entries[k][1]).padStart(5, '0')} n \n`;
      i = j + 1;
    }
    const tr = doc.context.obj({});
    tr.set(PDFName.of('Size'), doc.context.obj(maxN + 1));
    tr.set(PDFName.of('Root'), ti.Root);
    if (ti.Info) tr.set(PDFName.of('Info'), ti.Info);
    if (ti.ID) tr.set(PDFName.of('ID'), ti.ID);
    tr.set(PDFName.of('Prev'), doc.context.obj(prev));
    const tail = enc.encode(xr + 'trailer\n' + latin1(objBytes(tr)) + `\nstartxref\n${off}\n%%EOF\n`);
    parts.push(tail);
    const out = new Uint8Array(off + tail.length); let p = 0;
    for (const x of parts) { out.set(x, p); p += x.length; }
    return out;
  }

  /* ---------- firma digital con certificado (.p12 / .pfx) ---------- */
  const forge = () => root.forge || (typeof require === 'function' ? require('node-forge') : null);
  T.readCert = function (p12bytes, password) {
    const F = forge();
    const asn = F.asn1.fromDer(F.util.binary.raw.encode(p12bytes));
    let p12;
    try { p12 = F.pkcs12.pkcs12FromAsn1(asn, false, password); }
    catch (e) { const er = new Error('Contraseña del certificado incorrecta'); er.code = 'pw'; throw er; }
    const certs = (p12.getBags({ bagType: F.pki.oids.certBag })[F.pki.oids.certBag] || []).map(b => b.cert).filter(Boolean);
    const keyBag = (p12.getBags({ bagType: F.pki.oids.pkcs8ShroudedKeyBag })[F.pki.oids.pkcs8ShroudedKeyBag] || [])[0] || (p12.getBags({ bagType: F.pki.oids.keyBag })[F.pki.oids.keyBag] || [])[0];
    if (!keyBag || !certs.length) throw new Error('El archivo no trae certificado y llave privada');
    const key = keyBag.key;
    // el certificado de la persona es el que corresponde a la llave
    const pub = F.pki.setRsaPublicKey(key.n, key.e);
    const cert = certs.find(c => c.publicKey && c.publicKey.n && c.publicKey.n.equals(pub.n)) || certs[0];
    const cn = (cert.subject.getField('CN') || {}).value || 'Firmante';
    return { key, cert, chain: certs, name: cn, until: cert.validity.notAfter, issuer: (cert.issuer.getField('CN') || cert.issuer.getField('O') || {}).value || '' };
  };
  /** o: {page, x, y, w, h (pt visibles), reason, location, visible} */
  T.signDigital = async function (bytes, certInfo, o) {
    const { PDFName, PDFString, PDFHexString, PDFArray, PDFNumber, StandardFonts, degrees } = L();
    const F = forge();
    const doc = await load(bytes);
    const snap = snapshot(doc);
    { let mx = 0; for (const m of latin1(bytes).matchAll(/\/Size\s+(\d+)/g)) mx = Math.max(mx, +m[1]); if (mx - 1 > doc.context.largestObjectNumber) doc.context.largestObjectNumber = mx - 1; }
    const ctx = doc.context, pages = doc.getPages(), page = pages[Math.min(o.page || 0, pages.length - 1)];
    const SIG = 16384;
    const when = new Date();
    if (o.visible !== false) {
      const v = view(page), font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
      const box = { x: o.x ?? v.VW - 250, y: o.y ?? v.VH - 90, w: o.w ?? 220, h: o.h ?? 56 };
      const [bx, by] = v.at(box.x, v.VH - box.y - box.h);
      page.drawRectangle({ x: bx, y: by, width: box.w, height: box.h, borderColor: rgbOf('#0b6b47'), borderWidth: 1, color: rgbOf('#f2f8f5'), rotate: degrees(v.r) });
      const lines = [[bold, 'Firmado digitalmente por:'], [bold, winAnsi(certInfo.name)], [font, when.toLocaleString('es-SV')], [font, winAnsi(o.reason || '')]].filter(l => l[1]);
      const fs = Math.min(9, box.h / (lines.length * 1.3));
      lines.forEach(([f, t], k) => { const [x, y] = v.at(box.x + 6, v.VH - box.y - 4 - fs * (1 + k * 1.25)); page.drawText(t, { x, y, size: fs, font: f, color: rgbOf('#14201a'), rotate: degrees(v.r) }); });
    }
    const sig = ctx.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached' });
    sig.set(PDFName.of('ByteRange'), ctx.obj([0, 9999999999, 9999999998, 9999999997]));
    sig.set(PDFName.of('Contents'), PDFHexString.of('0'.repeat(SIG * 2)));
    sig.set(PDFName.of('M'), PDFString.fromDate(when));
    sig.set(PDFName.of('Name'), PDFString.of(winAnsi(certInfo.name)));
    if (o.reason) sig.set(PDFName.of('Reason'), PDFString.of(winAnsi(o.reason)));
    if (o.location) sig.set(PDFName.of('Location'), PDFString.of(winAnsi(o.location)));
    const sigRef = ctx.register(sig);
    const widget = ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', Rect: [0, 0, 0, 0], F: 132, P: page.ref, V: sigRef });
    widget.set(PDFName.of('T'), PDFString.of('Firma' + Date.now()));
    const wref = ctx.register(widget);
    page.node.addAnnot(wref);
    const form = doc.getForm(); // crea /AcroForm si no existe
    const af = doc.catalog.lookup(PDFName.of('AcroForm'));
    let fields = af.lookup(PDFName.of('Fields'));
    if (!fields) { fields = ctx.obj([]); af.set(PDFName.of('Fields'), fields); }
    fields.push(wref);
    af.set(PDFName.of('SigFlags'), PDFNumber.of(3));
    await doc.flush();
    let pdf = incrementalSave(doc, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), snap) || await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
    // poner los números del ByteRange y la firma PKCS#7 dentro del hueco reservado
    const s = latin1(pdf);
    const placeholder = '[ 0 9999999999 9999999998 9999999997 ]';
    const brm = s.indexOf(placeholder);
    if (brm < 0) throw new Error('No se pudo preparar la firma');
    const cm = s.indexOf('/Contents <' + '0'.repeat(32), brm);
    if (cm < 0 || cm - brm > 200) throw new Error('No se pudo preparar la firma');
    const start = cm + '/Contents '.length, end = start + SIG * 2 + 2;
    const br = [0, start, end, pdf.length - end];
    const brTxt = `[${br.join(' ')}]`;
    if (brTxt.length > placeholder.length) throw new Error('El PDF es demasiado grande para firmar');
    const fixed = s.slice(0, brm) + brTxt + ' '.repeat(placeholder.length - brTxt.length) + s.slice(brm + placeholder.length);
    const signed = fixed.slice(0, start) + fixed.slice(end);
    const p7 = F.pkcs7.createSignedData();
    p7.content = F.util.createBuffer(signed);
    for (const c of certInfo.chain) p7.addCertificate(c);
    p7.addSigner({ key: certInfo.key, certificate: certInfo.cert, digestAlgorithm: F.pki.oids.sha256,
      authenticatedAttributes: [{ type: F.pki.oids.contentType, value: F.pki.oids.data }, { type: F.pki.oids.messageDigest }, { type: F.pki.oids.signingTime, value: when }] });
    p7.sign({ detached: true });
    const der = F.asn1.toDer(p7.toAsn1()).getBytes();
    let hexSig = ''; for (let i = 0; i < der.length; i++) hexSig += der.charCodeAt(i).toString(16).padStart(2, '0');
    if (hexSig.length > SIG * 2) throw new Error('La firma no cabe en el espacio reservado');
    const out = fixed.slice(0, start + 1) + hexSig + '0'.repeat(SIG * 2 - hexSig.length) + fixed.slice(end - 1);
    return fromLatin1(out);
  };

  if (typeof module === 'object' && module.exports) module.exports = T;
  else root.PdfTools = T;
})(typeof window !== 'undefined' ? window : globalThis);
