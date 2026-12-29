/* Torogoz Scan: procesamiento de imagen y PDF (sin interfaz).
   Funciona igual en el navegador (window.Scan) y en Node (module.exports). */
(function (root) {
  'use strict';
  const S = {};
  S.MAX_SIDE = 4096; // ~12 MP en 4:3: calidad alta sin agotar la memoria del teléfono

  function del(...ms) { for (const m of ms) if (m && !m.isDeleted()) m.delete(); }

  function toGray(cv, src) {
    const g = new cv.Mat();
    const ch = src.channels();
    if (ch === 1) src.copyTo(g);
    else cv.cvtColor(src, g, ch === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    return g;
  }

  function toRGB(cv, src) {
    const out = new cv.Mat();
    if (src.channels() === 4) cv.cvtColor(src, out, cv.COLOR_RGBA2RGB);
    else src.copyTo(out);
    return out;
  }

  /* ---------- Detección de la hoja ----------
     1) Bordes en color (Lab) tras suavizar la textura del fondo.
     2) Líneas rectas (Hough): se prueban parejas de líneas horizontales × verticales.
     3) Contornos de 4 lados como respaldo.
     Cada candidato se califica por cuánto de sus 4 lados cae sobre bordes reales y por su tamaño. */

  function polyArea(p) {
    let s = 0;
    for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a.x * b.y - b.x * a.y; }
    return Math.abs(s) / 2;
  }

  function order(p) {
    const by = f => p.reduce((a, b) => (f(b) < f(a) ? b : a));
    return [by(q => q.x + q.y), by(q => q.y - q.x), by(q => -(q.x + q.y)), by(q => -(q.y - q.x))];
  }

  function convex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const s = Math.sign((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x));
      if (!s) return false;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }

  function intersect(l1, l2) {
    const [x1, y1, x2, y2] = l1, [x3, y3, x4, y4] = l2;
    const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(d) < 1e-6) return null;
    const a = x1 * y2 - y1 * x2, b = x3 * y4 - y3 * x4;
    return { x: (a * (x3 - x4) - (x1 - x2) * b) / d, y: (a * (y3 - y4) - (y1 - y2) * b) / d };
  }

  /** Fracción de un lado que cae sobre bordes (ev: máscara de bordes engrosada). */
  function sideCoverage(ev, W, H, p, q) {
    const n = Math.floor(Math.max(Math.abs(q.x - p.x), Math.abs(q.y - p.y)) / 2) + 1;
    let inside = 0, hit = 0;
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : i / (n - 1);
      const x = Math.round(p.x + (q.x - p.x) * t), y = Math.round(p.y + (q.y - p.y) * t);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      inside++;
      if (ev[y * W + x]) hit++;
    }
    return inside < n * 0.8 ? 0 : hit / inside;
  }

  function scoreQuad(q, ev, W, H) {
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const c = sideCoverage(ev, W, H, q[i], q[(i + 1) % 4]);
      if (c < 0.3) return -1;
      sum += c;
    }
    return (sum / 4) * Math.sqrt(polyArea(q) / (W * H));
  }

  function houghLines(cv, ed, W, H) {
    const lines = new cv.Mat();
    cv.HoughLinesP(ed, lines, 1, Math.PI / 180, 40, Math.min(W, H) * 0.12, 20);
    const raw = [];
    for (let i = 0; i < lines.rows; i++) {
      const d = lines.data32S;
      raw.push([d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]]);
    }
    lines.delete();
    raw.sort((a, b) => Math.hypot(b[2] - b[0], b[3] - b[1]) - Math.hypot(a[2] - a[0], a[3] - a[1]));
    const keep = [];
    const deg6 = 6 * Math.PI / 180;
    for (const l of raw) {
      const ang = ((Math.atan2(l[3] - l[1], l[2] - l[0]) % Math.PI) + Math.PI) % Math.PI;
      const mx = (l[0] + l[2]) / 2, my = (l[1] + l[3]) / 2;
      let dup = false;
      for (const k of keep) {
        const da = Math.abs(ang - k.ang);
        if (Math.min(da, Math.PI - da) < deg6) {
          const [x1, y1, x2, y2] = k.l;
          const dist = Math.abs((y2 - y1) * mx - (x2 - x1) * my + x2 * y1 - y2 * x1) / Math.hypot(x2 - x1, y2 - y1);
          if (dist < 12) { dup = true; break; }
        }
      }
      if (!dup) keep.push({ l, ang });
    }
    const flat = a => Math.min(a, Math.PI - a) < Math.PI / 4;
    return {
      hz: keep.filter(k => flat(k.ang)).slice(0, 20).map(k => k.l),
      vt: keep.filter(k => !flat(k.ang)).slice(0, 20).map(k => k.l)
    };
  }

  /* ---- Lados curvos: cada lado es una curva cuadrática que pasa por sus 2 esquinas y su punto medio ---- */
  function bez(p0, m, p2, t) {
    const cx = 2 * m.x - (p0.x + p2.x) / 2, cy = 2 * m.y - (p0.y + p2.y) / 2, u = 1 - t;
    return { x: u * u * p0.x + 2 * t * u * cx + t * t * p2.x, y: u * u * p0.y + 2 * t * u * cy + t * t * p2.y };
  }
  S.bez = bez;

  /* Lados con contorno detallado (hojas onduladas): después de los 16 números van 7 puntos
     intermedios por lado (t = 1/8 … 7/8), 56 números más. Sin ellos, cada lado es la curva simple. */
  S.DETAIL = 7;
  /** 9 puntos del lado i (esquina, 7 intermedios, esquina), en las unidades de n */
  function sidePts(n, i) {
    const C = k => ({ x: n[2 * k], y: n[2 * k + 1] }), p0 = C(i), p2 = C((i + 1) % 4), m = C(4 + i), out = [p0];
    const has = n.length >= 16 + 8 * S.DETAIL;
    for (let k = 1; k <= S.DETAIL; k++) {
      if (has) { const j = 16 + (i * S.DETAIL + k - 1) * 2; out.push({ x: n[j], y: n[j + 1] }); }
      else out.push(bez(p0, m, p2, k / (S.DETAIL + 1)));
    }
    out.push(p2);
    return out;
  }
  S.sidePts = sidePts;
  /** Punto en t (0..1) de una curva suave (Catmull-Rom) que pasa por los puntos dados, igual de espaciados */
  function evalSide(P, t) {
    const n = P.length - 1, f = Math.min(n - 1e-9, Math.max(0, t * n)), i = Math.floor(f), u = f - i;
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(n, i + 2)];
    const u2 = u * u, u3 = u2 * u;
    const k = (a, b, c2, d) => 0.5 * (2 * b + (-a + c2) * u + (2 * a - 5 * b + 4 * c2 - d) * u2 + (-a + 3 * b - 3 * c2 + d) * u3);
    return { x: k(p0.x, p1.x, p2.x, p3.x), y: k(p0.y, p1.y, p2.y, p3.y) };
  }
  S.evalSide = evalSide;
  /** ¿Algún lado se aparta de su curva simple? (si no, el detalle sobra) */
  S.hasDetail = function (n, tol = 0.004, inner = false) {
    if (n.length < 16 + 8 * S.DETAIL) return false;
    for (let i = 0; i < 4; i++) {
      const P = sidePts(n, i), C = k => ({ x: n[2 * k], y: n[2 * k + 1] });
      // inner: solo el tramo central (las esquinas redondeadas no hacen ondulada a una hoja)
      for (let k = inner ? 2 : 1; k <= (inner ? S.DETAIL - 1 : S.DETAIL); k++) { const b = bez(C(i), C(4 + i), C((i + 1) % 4), k / (S.DETAIL + 1)); if (Math.hypot(P[k].x - b.x, P[k].y - b.y) > tol) return true; }
    }
    return false;
  };
  /** Quita el detalle de un lado (vuelve a la curva simple por su punto medio) */
  S.plainSide = function (n, i) {
    if (n.length < 16 + 8 * S.DETAIL) return;
    const C = k => ({ x: n[2 * k], y: n[2 * k + 1] });
    for (let k = 1; k <= S.DETAIL; k++) { const b = bez(C(i), C(4 + i), C((i + 1) % 4), k / (S.DETAIL + 1)), j = 16 + (i * S.DETAIL + k - 1) * 2; n[j] = b.x; n[j + 1] = b.y; }
  };

  function curveCoverage(ev, W, H, p0, m, p2) {
    const len = Math.hypot(p2.x - p0.x, p2.y - p0.y) + 2 * Math.hypot(m.x - (p0.x + p2.x) / 2, m.y - (p0.y + p2.y) / 2);
    const n = Math.max(8, Math.floor(len / 2));
    let inside = 0, hit = 0;
    for (let i = 0; i <= n; i++) {
      const p = bez(p0, m, p2, i / n), x = Math.round(p.x), y = Math.round(p.y);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      inside++;
      if (ev[y * W + x]) hit++;
    }
    return inside < (n + 1) * 0.8 ? 0 : hit / inside;
  }

  /** Esquinas reales: cerca de cada esquina, los dos lados deben caer sobre un borde.
      Un recuadro "estirado" hasta otro borde del fondo tiene esquinas en medio de la nada. */
  function cornerSupport(q, mids, ev, W, H) {
    let worst = 1;
    for (let i = 0; i < 4; i++) {
      const prev = (i + 3) % 4;
      // tramo final del lado anterior y tramo inicial del lado siguiente (15 % de cada lado)
      const a = curveCoverageT(ev, W, H, q[prev], mids[prev], q[i], 0.85, 1);
      const b = curveCoverageT(ev, W, H, q[i], mids[i], q[(i + 1) % 4], 0, 0.15);
      worst = Math.min(worst, (a + b) / 2);
    }
    return worst;
  }
  function curveCoverageT(ev, W, H, p0, m, p2, t0, t1) {
    const len = Math.hypot(p2.x - p0.x, p2.y - p0.y) * (t1 - t0);
    const n = Math.max(6, Math.floor(len / 2));
    let inside = 0, hit = 0;
    for (let i = 0; i <= n; i++) {
      const p = bez(p0, m, p2, t0 + (t1 - t0) * i / n), x = Math.round(p.x), y = Math.round(p.y);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      inside++;
      if (ev[y * W + x]) hit++;
    }
    return inside ? hit / inside : 0;
  }

  /** Ajusta el punto medio de cada lado al borde real (para hojas curvas o dobladas). */
  function snapMids(q, ev, W, H) {
    const mids = [], covs = [];
    for (let i = 0; i < 4; i++) {
      const p0 = q[i], p2 = q[(i + 1) % 4];
      const m0 = { x: (p0.x + p2.x) / 2, y: (p0.y + p2.y) / 2 };
      const L = Math.hypot(p2.x - p0.x, p2.y - p0.y) || 1;
      const nx = -(p2.y - p0.y) / L, ny = (p2.x - p0.x) / L;
      let best = m0, bc = curveCoverage(ev, W, H, p0, m0, p2);
      const R = Math.round(L * 0.12);
      for (let d = -R; d <= R; d += 1) {
        if (!d) continue;
        const m = { x: m0.x + nx * d, y: m0.y + ny * d };
        const c = curveCoverage(ev, W, H, p0, m, p2);
        // exige una mejora clara para curvar: si no, el lado se queda recto
        if (c > bc + 0.04 + Math.abs(d) / L * 0.15) { bc = c; best = m; }
      }
      mids.push(best); covs.push(bc);
    }
    return { mids, covs };
  }


  function hullQuads(cv, bin, A) {
    const out = [];
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const list = [];
    for (let i = 0; i < contours.size(); i++) { const c = contours.get(i); list.push([c, cv.contourArea(c)]); }
    list.sort((x, y) => y[1] - x[1]);
    for (const [c] of list.slice(0, 4)) {
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const ha = cv.contourArea(hull);
      if (ha > 0.08 * A && ha < 0.97 * A) {
        const peri = cv.arcLength(hull, true);
        for (const f of [0.02, 0.03, 0.045, 0.06, 0.08]) {
          const ap = new cv.Mat();
          cv.approxPolyDP(hull, ap, f * peri, true);
          const n = ap.rows;
          if (n === 4) {
            const p = [];
            for (let j = 0; j < 4; j++) p.push({ x: ap.data32S[j * 2], y: ap.data32S[j * 2 + 1] });
            out.push(order(p));
          }
          ap.delete();
          if (n <= 4) break;
        }
      }
      hull.delete();
    }
    list.forEach(([c]) => c.delete());
    del(contours, hier);
    return out;
  }

  /** Silueta real del papel (sirve para hojas onduladas, arrugadas o curvas): el contorno exterior
      más grande, sus 4 esquinas y cada lado punto por punto. */
  function contourShapes(cv, bin, A) {
    const out = [];
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    const list = [];
    for (let i = 0; i < contours.size(); i++) { const ct = contours.get(i); list.push([ct, cv.contourArea(ct)]); }
    list.sort((x, y) => y[1] - x[1]);
    for (const [ct, ar] of list.slice(0, 2)) {
      const T_ = m => { if (S._trace) S._trace.push(['sil-no', m, +(ar / A).toFixed(2)]); };
      if (ar < 0.12 * A || ar > 0.97 * A) { T_('area'); continue; }
      const hull = new cv.Mat(); cv.convexHull(ct, hull, false, true);
      const ha = cv.contourArea(hull);
      if (ar / ha < 0.75) { T_('solidez ' + (ar / ha).toFixed(2)); hull.delete(); continue; } // con entrantes grandes: no es una sola hoja
      let q = null;
      const peri = cv.arcLength(hull, true);
      for (const f of [0.02, 0.03, 0.045, 0.06, 0.08, 0.1]) {
        const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, f * peri, true);
        if (ap.rows === 4) { q = []; for (let j = 0; j < 4; j++) q.push({ x: ap.data32S[j * 2], y: ap.data32S[j * 2 + 1] }); }
        const r = ap.rows; ap.delete(); if (r <= 4) break;
      }
      hull.delete();
      if (!q) { T_('esquinas'); continue; }
      q = order(q);
      const D = ct.data32S, N = ct.rows, pt = k => ({ x: D[2 * (((k % N) + N) % N)], y: D[2 * (((k % N) + N) % N) + 1] });
      // índice del contorno más cercano a cada esquina
      const idx = q.map(p => { let b = 0, bd = 1e18; for (let k = 0; k < N; k++) { const d = (D[2 * k] - p.x) ** 2 + (D[2 * k + 1] - p.y) ** 2; if (d < bd) { bd = d; b = k; } } return b; });
      const fwd = (a, b) => (b - a + N) % N;
      const f1 = fwd(idx[0], idx[1]), f2 = fwd(idx[0], idx[2]), f3 = fwd(idx[0], idx[3]);
      const dir = f1 < f2 && f2 < f3 ? 1 : f3 < f2 && f2 < f1 ? -1 : 0;
      if (!dir) { T_('orden'); continue; }
      const det = [], mids = [];
      let ok = true;
      for (let i = 0; i < 4 && ok; i++) {
        const a = idx[i], b = idx[(i + 1) % 4], n = dir === 1 ? fwd(a, b) : fwd(b, a);
        const seg = []; for (let k = 0; k <= n; k++) seg.push(pt(a + dir * k));
        const p0 = q[i], p2 = q[(i + 1) % 4], chord = Math.hypot(p2.x - p0.x, p2.y - p0.y) || 1;
        // largo por tramos y remuestreo por longitud de arco, suavizado
        const cum = [0]; for (let k = 1; k < seg.length; k++) cum.push(cum[k - 1] + Math.hypot(seg[k].x - seg[k - 1].x, seg[k].y - seg[k - 1].y));
        const len = cum[cum.length - 1];
        if (len < chord * 0.9 || len > chord * 1.35) { T_('largo ' + i + ' ' + (len / chord).toFixed(2)); ok = false; break; }
        const at = s => { let lo = 0, hi = cum.length - 1; while (hi - lo > 1) { const md = (lo + hi) >> 1; if (cum[md] < s) lo = md; else hi = md; } const w = Math.max(3, Math.round(seg.length * 0.015)); let sx = 0, sy = 0, cn = 0; for (let k = Math.max(0, lo - w); k <= Math.min(seg.length - 1, lo + w); k++) { sx += seg[k].x; sy += seg[k].y; cn++; } return { x: sx / cn, y: sy / cn }; };
        const nx = -(p2.y - p0.y) / chord, ny = (p2.x - p0.x) / chord;
        let dev = 0; for (const p of seg) dev = Math.max(dev, Math.abs((p.x - p0.x) * nx + (p.y - p0.y) * ny));
        if (dev > chord * 0.15) { T_('desvio ' + i + ' ' + (dev / chord).toFixed(2)); ok = false; break; }
        const pts = []; for (let k = 1; k <= S.DETAIL; k++) pts.push(at(len * k / (S.DETAIL + 1)));
        det.push(pts); mids.push(at(len / 2));
      }
      if (ok) out.push({ q, mids, det, seg: true });
    }
    list.forEach(([ct]) => ct.delete());
    del(contours, hier);
    return out;
  }
  /** Máscara del papel por color: cada píxel se compara con el color de la orilla de la foto (la mesa)
      y con el del centro (el papel). El tono (a, b) no cambia con la sombra, el brillo sí. */
  function paperMask(cv, lab, W, H) {
    const D = lab.data, ch = 3, bw = Math.max(2, Math.round(Math.min(W, H) * 0.04));
    const med = arr => { arr.sort((x, y) => x - y); return arr[arr.length >> 1]; };
    const sample = (inBorder) => {
      const L = [], a = [], b = [];
      for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) {
        const border = x < bw || y < bw || x >= W - bw || y >= H - bw;
        const center = Math.abs(x - W / 2) < W * 0.15 && Math.abs(y - H / 2) < H * 0.15;
        if (inBorder ? border : center) { const i = (y * W + x) * ch; L.push(D[i]); a.push(D[i + 1]); b.push(D[i + 2]); }
      }
      return [med(L), med(a), med(b)];
    };
    const bg = sample(true), pa = sample(false);
    const dab = Math.hypot(bg[1] - pa[1], bg[2] - pa[2]), dL = Math.abs(bg[0] - pa[0]);
    if (dab < 4 && dL < 10) return null; // papel y fondo iguales: no se puede separar así
    const m = new cv.Mat(H, W, cv.CV_8UC1), M = m.data;
    // peso del tono frente al brillo: si el tono distingue, la sombra no engaña
    const wL = dab >= 6 ? 0.25 : 1;
    for (let k = 0, i = 0; k < W * H; k++, i += 3) {
      const db = wL * Math.abs(D[i] - bg[0]) + 2 * Math.hypot(D[i + 1] - bg[1], D[i + 2] - bg[2]);
      const dp = wL * Math.abs(D[i] - pa[0]) + 2 * Math.hypot(D[i + 1] - pa[1], D[i + 2] - pa[2]);
      M[k] = dp < db ? 255 : 0;
    }
    const k1 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)), k2 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(15, 15));
    cv.morphologyEx(m, m, cv.MORPH_OPEN, k1); cv.morphologyEx(m, m, cv.MORPH_CLOSE, k2);
    del(k1, k2);
    return m;
  }

  /** Cobertura de borde a lo largo de un lado detallado */
  function polyCoverage(ev, W, H, P9) {
    let inside = 0, hit = 0;
    for (let k = 0; k <= 160; k++) { const p = evalSide(P9, k / 160), x = Math.round(p.x), y = Math.round(p.y); if (x < 0 || y < 0 || x >= W || y >= H) continue; inside++; if (ev[y * W + x]) hit++; }
    return inside < 130 ? 0 : hit / inside;
  }

  /** ¿Lo que queda fuera del recuadro detectado es el mismo papel que lo de adentro?
      Entonces el recuadro es algo DENTRO de la hoja (una tabla, un cuadro, un logo) y la foto
      ya es la hoja completa: un escaneo, una captura o un PDF convertido. */
  function sameAsOutside(cv, lab, best, W, H) {
    const poly = [];
    for (let i = 0; i < 4; i++) for (let t = 0; t < 1; t += 0.125) poly.push(bez(best.q[i], best.mids[i], best.q[(i + 1) % 4], t));
    const mask = cv.Mat.zeros(H, W, cv.CV_8UC1);
    const mv = new cv.MatVector();
    const pm = cv.matFromArray(poly.length, 1, cv.CV_32SC2, poly.flatMap(p => [Math.round(p.x), Math.round(p.y)]));
    mv.push_back(pm);
    cv.fillPoly(mask, mv, new cv.Scalar(255));
    const outside = new cv.Mat();
    cv.bitwise_not(mask, outside);
    // anillo interior: el papel justo adentro del borde detectado
    const k = Math.max(3, Math.round(Math.min(W, H) * 0.05)) | 1;
    const ker = cv.Mat.ones(k, k, cv.CV_8U);
    const inner = new cv.Mat(), ring = new cv.Mat();
    cv.erode(mask, inner, ker);
    cv.subtract(mask, inner, ring);
    const outA = cv.countNonZero(outside);
    let res = false;
    if (outA > 0.04 * W * H && cv.countNonZero(ring) > 50) {
      const mo = new cv.Mat(), so = new cv.Mat(), mi = new cv.Mat(), si = new cv.Mat();
      cv.meanStdDev(lab, mo, so, outside);
      cv.meanStdDev(lab, mi, si, ring);
      const o = mo.data64F, os = so.data64F, r = mi.data64F;
      // diferencia de color (escala Lab de 8 bits ≈ ΔE)
      const dE = Math.hypot((o[0] - r[0]) * 100 / 255, o[1] - r[1], o[2] - r[2]);
      S._dbg = { dE: +dE.toFixed(1), Lout: +(o[0] * 100 / 255).toFixed(1), sdOut: +(os[0] * 100 / 255).toFixed(1), chroma: +Math.hypot(o[1] - 128, o[2] - 128).toFixed(1) };
      // afuera: claro, parejo, sin color fuerte y casi igual al papel de adentro
      res = o[0] * 100 / 255 > 70 && os[0] * 100 / 255 < 3 && Math.hypot(o[1] - 128, o[2] - 128) < 14 && dE < 6;
      // fondo oscuro que se mete por huecos de la orilla: son varios recuadros (pantalla en modo oscuro), no una hoja
      if (!res && o[0] * 100 / 255 < 30 && os[0] * 100 / 255 < 1.5) {
        const Lc = new cv.Mat(), dk = new cv.Mat(), mv2 = new cv.MatVector();
        cv.split(lab, mv2); mv2.get(0).copyTo(Lc); mv2.delete();
        cv.threshold(Lc, dk, o[0] + 20, 255, cv.THRESH_BINARY_INV);
        cv.bitwise_and(dk, ring, dk);
        const frac = cv.countNonZero(dk) / Math.max(1, cv.countNonZero(ring));
        S._dbg.huecos = +frac.toFixed(3);
        if (frac > 0.15) res = true;
        del(Lc, dk);
      }
      del(mo, so, mi, si);
    } else S._dbg = { outA };
    del(mask, mv, pm, outside, ker, inner, ring);
    return res;
  }

  function box4(q) { const xs = q.map(p => p.x), ys = q.map(p => p.y); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
  function overlap(a, b) {
    const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    const inter = ix * iy, sa = (a[2] - a[0]) * (a[3] - a[1]), sb = (b[2] - b[0]) * (b[3] - b[1]);
    return inter / Math.max(1, Math.min(sa, sb));
  }

  function detectAt(cv, src, size) {
    const scale = size / Math.max(src.cols, src.rows);
    const small = new cv.Mat();
    if (scale < 1) cv.resize(src, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
    else src.copyTo(small);
    const rgb = toRGB(cv, small);
    small.delete();
    const W = rgb.cols, H = rgb.rows, A = W * H;

    // Suavizado que borra textura y ruido pero respeta los bordes
    const med = new cv.Mat(), blur = new cv.Mat();
    cv.medianBlur(rgb, med, 5);
    cv.bilateralFilter(med, blur, 9, 60, 9, cv.BORDER_DEFAULT);
    del(rgb, med);

    // Bordes en Lab; la luminosidad se iguala (CLAHE) para fotos oscuras o con sombra
    const lab = new cv.Mat();
    cv.cvtColor(blur, lab, cv.COLOR_RGB2Lab);
    const lab2 = lab.clone(); // para comparar lo de adentro y lo de afuera del candidato
    const chans = new cv.MatVector();
    cv.split(lab, chans);
    const ed = cv.Mat.zeros(H, W, cv.CV_8UC1);
    const clahe = new cv.CLAHE(2.0, new cv.Size(8, 8));
    for (let i = 0; i < 3; i++) {
      const c = chans.get(i), e = new cv.Mat();
      if (i === 0) clahe.apply(c, c);
      cv.Canny(c, e, i === 0 ? 30 : 15, i === 0 ? 90 : 45);
      cv.bitwise_or(ed, e, ed);
      del(c, e);
    }
    clahe.delete();
    del(lab, chans);
    const ev = new cv.Mat();
    const k5 = cv.Mat.ones(5, 5, cv.CV_8U);
    cv.dilate(ed, ev, k5);
    const evData = ev.data;

    const cands = [];
    const add = (q, s) => { if (s > 0) cands.push({ q, s }); };

    // Combinaciones de líneas rectas
    const { hz, vt } = houghLines(cv, ed, W, H);
    const mx = 0.02 * W, my = 0.02 * H;
    for (let a = 0; a < hz.length; a++) for (let b = a + 1; b < hz.length; b++) {
      for (let c = 0; c < vt.length; c++) for (let d = c + 1; d < vt.length; d++) {
        const p = [intersect(hz[a], vt[c]), intersect(hz[a], vt[d]), intersect(hz[b], vt[d]), intersect(hz[b], vt[c])];
        if (p.some(v => !v || v.x < -mx || v.x > W + mx || v.y < -my || v.y > H + my)) continue;
        const q = order(p);
        if (polyArea(q) < 0.08 * A || !convex(q)) continue;
        add(q, scoreQuad(q, evData, W, H));
      }
    }

    // Contornos (4 lados) y envolventes (sirven para hojas con lados curvos)
    const gray = new cv.Mat();
    cv.cvtColor(blur, gray, cv.COLOR_RGB2GRAY);
    const k3 = cv.Mat.ones(3, 3, cv.CV_8U);
    const bins = [];
    for (const [lo, hi] of [[30, 90], [50, 150]]) {
      const e = new cv.Mat();
      cv.Canny(gray, e, lo, hi);
      cv.dilate(e, e, k3);
      bins.push(e);
    }
    const th = new cv.Mat();
    cv.threshold(gray, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_CLOSE, k3);
    bins.push(th);
    const hullOnly = [];
    for (const ks of [7, 13]) {
      const cl = new cv.Mat(), k = cv.Mat.ones(ks, ks, cv.CV_8U);
      cv.morphologyEx(ed, cl, cv.MORPH_CLOSE, k);
      k.delete();
      hullOnly.push(cl);
    }
    for (const bin of bins) {
      const contours = new cv.MatVector(), hier = new cv.Mat();
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      const list = [];
      for (let i = 0; i < contours.size(); i++) { const c = contours.get(i); list.push([c, cv.contourArea(c)]); }
      list.sort((x, y) => y[1] - x[1]);
      for (const [c, ar] of list.slice(0, 6)) {
        if (ar < 0.08 * A || ar > 0.98 * A) continue;
        const ap = new cv.Mat();
        cv.approxPolyDP(c, ap, 0.02 * cv.arcLength(c, true), true);
        if (ap.rows === 4 && cv.isContourConvex(ap)) {
          const p = [];
          for (let j = 0; j < 4; j++) p.push({ x: ap.data32S[j * 2], y: ap.data32S[j * 2 + 1] });
          const q = order(p);
          add(q, scoreQuad(q, evData, W, H));
        }
        ap.delete();
      }
      list.forEach(([c]) => c.delete());
      del(contours, hier);
    }
    const shapes = [];
    try { const pm0 = paperMask(cv, lab2, W, H); if (pm0) bins.push(pm0); } catch (e) {}
    for (const bin of bins.concat(hullOnly)) {
      for (const q of hullQuads(cv, bin, A)) if (convex(q)) cands.push({ q, s: 0.001 }); // se califican con lados curvos
      try { for (const sh of contourShapes(cv, bin, A)) shapes.push(sh); } catch (e) {}
      bin.delete();
    }
    // tinta sobre fondo claro de papel: un borde de hoja nunca deja afuera texto impreso así
    const inkP = new cv.Mat(), bgM = new cv.Mat();
    cv.adaptiveThreshold(gray, inkP, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, 25, 18);
    const kb = cv.Mat.ones(15, 15, cv.CV_8U);
    cv.morphologyEx(gray, bgM, cv.MORPH_CLOSE, kb); kb.delete();
    // "papel claro" relativo a esta foto: con poca luz el papel se ve gris, pero sigue siendo lo más claro
    let thrP = 175;
    { const B = bgM.data, hist = new Array(256).fill(0); for (let i = 0; i < B.length; i += 7) hist[B[i]]++; let tot = 0; for (const v of hist) tot += v; let acc = 0, p90 = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= tot * 0.1) { p90 = v; break; } } thrP = Math.max(90, Math.min(175, Math.round(p90 * 0.8))); }
    cv.threshold(bgM, bgM, thrP, 255, cv.THRESH_BINARY);
    cv.bitwise_and(inkP, bgM, inkP);
    const bright = bgM; // zonas claras de papel; se separan por lo oscuro (mesa, fondo)
    del(blur, gray, ed, k5, k3);

    // Los mejores candidatos se recalifican permitiendo lados curvos
    cands.sort((x, y) => y.s - x.s);
    const pool = cands.filter(c => c.s > 0.001).slice(0, 10).concat(cands.filter(c => c.s === 0.001).slice(0, 12));
    // contraste a través de cada lado: la orilla del papel separa dos tonos en todo su largo;
    // un lado que cae en la textura de la mesa tiene lo mismo a ambos lados
    const LD = lab2.data, Lat = (x, y) => { x = Math.min(W - 1, Math.max(0, Math.round(x))); y = Math.min(H - 1, Math.max(0, Math.round(y))); return LD[(y * W + x) * 3]; };
    const sideContrast = (P9fn) => {
      let worst = 1;
      const d = Math.max(3, Math.round(Math.max(W, H) * 0.008));
      for (let i = 0; i < 4; i++) {
        let hit = 0, tot = 0;
        for (let k = 1; k < 18; k++) {
          const t = 0.06 + 0.88 * k / 18, a = P9fn(i, t - 0.01), b = P9fn(i, t + 0.01), p = P9fn(i, t);
          const L = Math.hypot(b.x - a.x, b.y - a.y) || 1, nx = -(b.y - a.y) / L, ny = (b.x - a.x) / L;
          // promedio de 3 puntos a cada lado
          let s1 = 0, s2 = 0; for (const e of [-1, 0, 1]) { const ex = (b.x - a.x) / L * e * d, ey = (b.y - a.y) / L * e * d; s1 += Lat(p.x + nx * d + ex, p.y + ny * d + ey); s2 += Lat(p.x - nx * d + ex, p.y - ny * d + ey); }
          if (Math.abs(s1 - s2) / 3 > 10) hit++; tot++;
        }
        worst = Math.min(worst, tot ? hit / tot : 0);
      }
      return worst;
    };
    let best = null, bestS = -1;
    const scored = [];
    for (const { q } of pool) {
      const { mids, covs } = snapMids(q, evData, W, H);
      if (Math.min(...covs) < 0.3) continue;
      // área aproximada incluyendo la curvatura
      const poly = [];
      for (let i = 0; i < 4; i++) for (let t = 0; t < 1; t += 0.125) poly.push(bez(q[i], mids[i], q[(i + 1) % 4], t));
      const corner = cornerSupport(q, mids, evData, W, H);
      const sc = sideContrast((i, t) => bez(q[i], mids[i], q[(i + 1) % 4], t));
      const s = (covs.reduce((x, y) => x + y, 0) / 4) * Math.sqrt(polyArea(poly) / A) * (0.5 + 0.5 * corner) * (0.6 + 0.4 * sc);
      scored.push({ q, mids, s });
      if (s > bestS) { bestS = s; best = { q, mids }; }
    }
    // siluetas con lados punto por punto (hojas onduladas)
    for (const sh of shapes) {
      const P9 = i => [sh.q[i]].concat(sh.det[i], [sh.q[(i + 1) % 4]]);
      // ¿ondulada de verdad? tramo central de algún lado lejos de su curva simple
      let wav = 0;
      // contra la recta entre los puntos a 1/8 y 7/8 del lado (ya fuera de las esquinas redondeadas)
      for (let i = 0; i < 4; i++) {
        const D = sh.det[i], a0 = D[0], a1 = D[S.DETAIL - 1], L = Math.hypot(a1.x - a0.x, a1.y - a0.y) || 1;
        // en relación con el ruido del contorno: unos 2,5 px pesan más en una foto pequeña
        const fl = Math.max(0.006, 2.5 / L);
        for (let k = 1; k < S.DETAIL - 1; k++) wav = Math.max(wav, Math.abs((D[k].x - a0.x) * (a1.y - a0.y) - (D[k].y - a0.y) * (a1.x - a0.x)) / L / L / fl * 0.006);
      }
      if (S._trace) S._trace.push(['sil-onda', +wav.toFixed(4)]);
      if (wav < 0.006) continue; // lados simples: la detección normal (con afinado) es más precisa
      const covs = [0, 1, 2, 3].map(i => polyCoverage(evData, W, H, P9(i)));
      if (S._trace) S._trace.push(['sil-cov', covs.map(v => +v.toFixed(2))]);
      if (Math.min(...covs) < 0.45) continue;
      const poly = []; for (let i = 0; i < 4; i++) for (let k = 0; k < 16; k++) poly.push(evalSide(P9(i), k / 16));
      const sc = sideContrast((i, t) => evalSide(P9(i), t));
      const s = (covs.reduce((x, y) => x + y, 0) / 4) * Math.sqrt(polyArea(poly) / A) * (0.5 + 0.5 * Math.min(...covs)) * (0.6 + 0.4 * sc);
      if (S._trace) S._trace.push(['silueta', covs.map(v => +v.toFixed(2)), +s.toFixed(3), +bestS.toFixed(3)]);
      // la silueta gana si sigue mejor el borde (o igual, pero con más papel adentro)
      scored.push({ q: sh.q, mids: sh.mids, det: sh.det, s: s / 1.02 });
      if (s > bestS * 1.02) { bestS = s; best = { q: sh.q, mids: sh.mids, det: sh.det }; }
    }
    // otras hojas en la misma foto (para «separar»): candidatos buenos que no se encimen con el mejor
    const others = [];
    if (best) {
      const bb = box4(best.q);
      for (const { q } of pool) {
        if (others.length >= 3) break;
        const b2 = box4(q);
        if ([bb].concat(others.map(o => box4(o.q))).some(x => overlap(x, b2) > 0.1)) continue;
        const { mids, covs } = snapMids(q, evData, W, H);
        if (Math.min(...covs) < 0.35 || polyArea(q) < 0.06 * A) continue;
        const sc = (covs.reduce((x, y) => x + y, 0) / 4) * Math.sqrt(polyArea(q) / A) * (0.5 + 0.5 * cornerSupport(q, mids, evData, W, H));
        if (sc >= bestS * 0.55) others.push({ q, mids });
      }
    }
    ev.delete();
    let lblM = null;
    const inkOutOf = cand => {
      const poly = [];
      for (let i = 0; i < 4; i++) for (let t = 0; t < 1; t += 0.0625) { const p = cand.det ? evalSide([cand.q[i]].concat(cand.det[i], [cand.q[(i + 1) % 4]]), t) : bez(cand.q[i], cand.mids[i], cand.q[(i + 1) % 4], t); poly.push(Math.round(p.x), Math.round(p.y)); }
      const pm = cv.Mat.zeros(H, W, cv.CV_8UC1), pv = new cv.MatVector(), pp = cv.matFromArray(poly.length / 2, 1, cv.CV_32SC2, poly);
      pv.push_back(pp); cv.fillPoly(pm, pv, new cv.Scalar(255));
      const kd = cv.Mat.ones(Math.max(3, Math.round(Math.max(W, H) * 0.02)), Math.max(3, Math.round(Math.max(W, H) * 0.02)), cv.CV_8U);
      const er = new cv.Mat(), ke = cv.Mat.ones(9, 9, cv.CV_8U); cv.erode(pm, er, ke); ke.delete();
      cv.dilate(pm, pm, kd); kd.delete();
      // solo cuenta la tinta sobre el MISMO papel (unida al de adentro); otra hoja aparte no cuenta
      if (!lblM) { lblM = new cv.Mat(); cv.connectedComponents(bright, lblM, 8, cv.CV_32S); }
      const L32 = lblM.data32S, PM = pm.data, IK = inkP.data, ER = er.data, own = new Set();
      for (let i = 0; i < ER.length; i += 3) if (ER[i] && L32[i]) own.add(L32[i]);
      let all = 0, outC = 0;
      for (let i = 0; i < IK.length; i++) if (IK[i] && own.has(L32[i])) { all++; if (!PM[i]) outC++; }
      del(pm, pv, pp, er);
      return { frac: all ? outC / all : 0, n: outC };
    };
    // letras partidas por el borde: manchas pequeñas de tinta con una parte adentro y otra afuera
    let ccL = null, ccS = null;
    const cutLetters = cand => {
      if (!ccL) { ccL = new cv.Mat(); ccS = new cv.Mat(); const cen = new cv.Mat(); cv.connectedComponentsWithStats(inkP, ccL, ccS, cen, 8, cv.CV_32S); cen.delete(); }
      const poly = [];
      for (let i = 0; i < 4; i++) for (let t = 0; t < 1; t += 0.03125) { const p = cand.det ? evalSide([cand.q[i]].concat(cand.det[i], [cand.q[(i + 1) % 4]]), t) : bez(cand.q[i], cand.mids[i], cand.q[(i + 1) % 4], t); poly.push(Math.round(p.x), Math.round(p.y)); }
      const pm = cv.Mat.zeros(H, W, cv.CV_8UC1), pv = new cv.MatVector(), pp = cv.matFromArray(poly.length / 2, 1, cv.CV_32SC2, poly);
      pv.push_back(pp); cv.fillPoly(pm, pv, new cv.Scalar(255));
      const L = ccL.data32S, st = ccS.data32S, nC = ccS.rows, PM = pm.data, lim = Math.max(W, H) * 0.05;
      const inF = new Uint8Array(nC), outF = new Uint8Array(nC);
      for (let i = 0; i < L.length; i++) { const l = L[i]; if (!l) continue; if (PM[i]) inF[l] = 1; else outF[l] = 1; }
      let n = 0;
      for (let l = 1; l < nC; l++) {
        const w = st[l * 5 + 2], h = st[l * 5 + 3], a = st[l * 5 + 4];
        if (inF[l] && outF[l] && a >= 6 && w < lim && h < lim) n++; // tamaño de letra, cruzada por el borde
      }
      del(pm, pv, pp);
      return n;
    };
    let inkFlat = false;
    if (best) {
      const cut = cutLetters(best);
      if (S._trace) S._trace.push(['letrasPartidas', cut]);
      if (cut >= 10) {
        // el borde atraviesa texto: no es la orilla de la hoja
        let alt = null;
        for (const cd of scored.filter(x => x.s >= bestS * 0.5 && x.q !== best.q).sort((x, y) => y.s - x.s).slice(0, 8)) if (cutLetters(cd) < 4 && inkOutOf(cd).frac <= 0.1) { alt = cd; break; }
        if (S._trace) S._trace.push(['alternativa-letras', !!alt]);
        if (alt) { best = { q: alt.q, mids: alt.mids, det: alt.det }; bestS = alt.s; } else inkFlat = true;
      }
    }
    if (best && !inkFlat) {
      let io = inkOutOf(best);
      if (S._trace) S._trace.push(['tintaFuera', +io.frac.toFixed(3), io.n]);
      if (io.frac > 0.1 && io.n > 0.002 * A) {
        // el mejor deja texto afuera: se prueba el siguiente candidato bueno que lo contenga
        let alt = null;
        for (const cd of scored.filter(x => x.s >= bestS * 0.75 && x.q !== best.q).sort((x, y) => y.s - x.s).slice(0, 8)) {
          const r2 = inkOutOf(cd);
          if ((r2.frac <= 0.03 || r2.n <= 0.0005 * A) && cutLetters(cd) < 4) { alt = cd; break; }
        }
        if (S._trace) S._trace.push(['alternativa', !!alt, alt && +alt.s.toFixed(3)]);
        if (alt) { best = { q: alt.q, mids: alt.mids, det: alt.det }; bestS = alt.s; }
        else inkFlat = true;
      }
    }
    if (lblM) lblM.delete();
    if (ccL) del(ccL, ccS);
    if (inkFlat) { del(inkP, bright, lab2); return { pts: null, score: 1, flat: true, ink: true, more: [] }; }
    del(inkP, bright);
    if (!best) { del(lab2); return null; }
    const cl = v => Math.min(1, Math.max(0, v));
    let pts = best.q.concat(best.mids).flatMap(p => [cl(p.x / W), cl(p.y / H)]);
    if (best.det) pts = pts.concat(best.det.flat().flatMap(p => [cl(p.x / W), cl(p.y / H)]));
    const flat = sameAsOutside(cv, lab2, best, W, H);
    del(lab2);
    const more = flat ? [] : others.map(o => o.q.concat(o.mids).flatMap(p => [cl(p.x / W), cl(p.y / H)]));
    return { pts, score: bestS, flat, more };
  }


  /** Afina los lados en la foto a buena resolución. En el tramo central de cada lado (15-85 %),
      lejos de esquinas redondeadas, se busca el salto de color más fuerte a lo largo de la
      perpendicular y se ajusta una recta. Las esquinas quedan en el cruce de los lados rectos,
      y un lado solo queda curvo si el borde se aparta de la recta de forma clara y pareja. */
  function refineFull(cv, src, pts) {
    const scale = Math.min(1, 1600 / Math.max(src.cols, src.rows));
    const sm = new cv.Mat();
    if (scale < 1) cv.resize(src, sm, new cv.Size(0, 0), scale, scale, cv.INTER_AREA); else src.copyTo(sm);
    const rgb = toRGB(cv, sm); sm.delete();
    const W = rgb.cols, H = rgb.rows, D = rgb.data, ch = rgb.channels();
    const px = (x, y, c) => { // bilineal
      x = Math.min(W - 1.001, Math.max(0, x)); y = Math.min(H - 1.001, Math.max(0, y));
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = (y0 * W + x0) * ch;
      return (D[i + c] * (1 - fx) + D[i + ch + c] * fx) * (1 - fy) + (D[i + W * ch + c] * (1 - fx) + D[i + W * ch + ch + c] * fx) * fy;
    };
    const P = [0, 1, 2, 3].map(i => ({ x: pts[2 * i] * W, y: pts[2 * i + 1] * H }));
    const M = [0, 1, 2, 3].map(i => ({ x: pts[8 + 2 * i] * W, y: pts[9 + 2 * i] * H }));
    const R = Math.max(6, Math.round(Math.max(W, H) * 0.012));
    const lines = [], straight = [], founds = [];
    for (let i = 0; i < 4; i++) {
      const p0 = P[i], p2 = P[(i + 1) % 4], m = M[i];
      const L = Math.hypot(p2.x - p0.x, p2.y - p0.y) || 1;
      const nx = -(p2.y - p0.y) / L, ny = (p2.x - p0.x) / L;
      const found = [];
      for (let k = 0; k <= 48; k++) {
        const t = 0.15 + 0.7 * k / 48;
        const b = bez(p0, m, p2, t); // se parte de la curva detectada
        const prof = [];
        for (let d = -R - 1; d <= R + 1; d++) { const x = b.x + nx * d, y = b.y + ny * d; prof.push([px(x, y, 0), px(x, y, 1), px(x, y, 2)]); }
        let best = -1, bd = 0, bv = 0;
        for (let j = 1; j < prof.length - 1; j++) {
          const g = Math.abs(prof[j + 1][0] - prof[j - 1][0]) + Math.abs(prof[j + 1][1] - prof[j - 1][1]) + Math.abs(prof[j + 1][2] - prof[j - 1][2]);
          const d = j - R - 1, sc = g * (1 - 0.5 * Math.abs(d) / R);
          if (sc > best) { best = sc; bd = d; bv = g; }
        }
        if (bv < 24) continue; // sin borde claro aquí
        found.push({ x: b.x + nx * bd, y: b.y + ny * bd, t });
      }
      founds.push(found);
      if (found.length < 20) { lines.push(null); straight.push(false); continue; }
      const fit = Q => {
        let mx = 0, my = 0; for (const p of Q) { mx += p.x; my += p.y; } mx /= Q.length; my /= Q.length;
        let sxx = 0, syy = 0, sxy = 0; for (const p of Q) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
        const a = 0.5 * Math.atan2(2 * sxy, sxx - syy);
        return { mx, my, ux: Math.cos(a), uy: Math.sin(a) };
      };
      const sd = (l, p) => (p.x - l.mx) * -l.uy + (p.y - l.my) * l.ux;
      let l = fit(found);
      for (let it = 0; it < 2; it++) { const k = found.filter(p => Math.abs(sd(l, p)) <= 2); if (k.length >= found.length * 0.6) l = fit(k); }
      const res = found.map(p => Math.abs(sd(l, p))).sort((a, b) => a - b), med = res[res.length >> 1];
      const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
      const bow = Math.abs(avg(found.filter(p => p.t > 0.4 && p.t < 0.6).map(p => sd(l, p))) - avg(found.filter(p => p.t < 0.25 || p.t > 0.75).map(p => sd(l, p))));
      const ok = med <= 1.5 && bow <= Math.max(2, L * 0.006);
      if (S._trace) S._trace.push(['lado', i, found.length, +med.toFixed(2), +bow.toFixed(2), ok]);
      lines.push(l); straight.push(ok);
    }
    rgb.delete();
    const cross = (a, b) => {
      const det = a.ux * b.uy - a.uy * b.ux; if (Math.abs(det) < 1e-6) return null;
      const t = ((b.mx - a.mx) * b.uy - (b.my - a.my) * b.ux) / det;
      return { x: a.mx + a.ux * t, y: a.my + a.uy * t };
    };
    const diag = Math.hypot(W, H), Q = P.map(p => ({ ...p }));
    for (let i = 0; i < 4; i++) {
      const prev = (i + 3) % 4;
      if (!straight[prev] || !straight[i]) continue;
      const c = cross(lines[prev], lines[i]);
      if (c && Math.hypot(c.x - P[i].x, c.y - P[i].y) < diag * 0.04) Q[i] = { x: Math.min(W, Math.max(0, c.x)), y: Math.min(H, Math.max(0, c.y)) };
    }
    const out = pts.slice();
    for (let i = 0; i < 4; i++) { out[2 * i] = Q[i].x / W; out[2 * i + 1] = Q[i].y / H; }
    for (let i = 0; i < 4; i++) {
      const a = Q[i], b = Q[(i + 1) % 4];
      // lado recto: punto medio en la recta; lado curvo: se conserva la curva detectada
      if (straight[i]) { out[8 + 2 * i] = (a.x + b.x) / 2 / W; out[9 + 2 * i] = (a.y + b.y) / 2 / H; }
      else {
        // lado curvo: el punto medio se ajusta al borde real encontrado a buena resolución
        const f = (founds[i] || []).filter(p => Math.abs(p.t - 0.5) < 0.07);
        if (f.length >= 4) { out[8 + 2 * i] = f.reduce((s, p) => s + p.x, 0) / f.length / W; out[9 + 2 * i] = f.reduce((s, p) => s + p.y, 0) / f.length / H; }
      }
    }
    return out;
  }
  /** Hoja digital (PDF, captura o escaneo) con un marco tenue cerca de la orilla: busca en cada lado,
      dentro del 12 % exterior, una línea o salto de tono parejo a lo largo de casi todo el lado.
      Devuelve 16 números como S.detect, o null si no hay marco claro. */
  function pageFrame(cv, src) {
    const s = Math.min(1, 1000 / Math.max(src.cols, src.rows)), sm = new cv.Mat();
    if (s < 1) cv.resize(src, sm, new cv.Size(0, 0), s, s, cv.INTER_AREA); else src.copyTo(sm);
    const g = new cv.Mat();
    if (sm.channels() === 1) sm.copyTo(g); else cv.cvtColor(sm, g, sm.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    sm.delete();
    const W = g.cols, H = g.rows, D = g.data, at = (x, y) => D[y * W + x];
    // fuerza de borde en la posición k (fila o columna), medida a lo largo del 10-90 % del lado
    const strength = (horiz, k, out) => {
      const n = horiz ? W : H, a = Math.round(n * 0.1), b = Math.round(n * 0.9);
      let hit = 0, tot = 0, stp = 0;
      for (let t = a; t < b; t += 2) {
        const v = (d) => horiz ? at(t, Math.min(H - 1, Math.max(0, k + d))) : at(Math.min(W - 1, Math.max(0, k + d)), t);
        const c0 = v(0), o3 = v(-3 * out), i3 = v(3 * out);
        // línea delgada más oscura que ambos lados, o salto de tono claro
        const ln = c0 < o3 - 4 && c0 < i3 - 4;
        if (ln || Math.abs(i3 - o3) > 10) hit++;
        // nitidez: salto entre vecinos inmediatos (la sombra es gradual, la orilla del papel es brusca)
        stp += ln ? Math.max(o3, i3) - c0 : Math.abs(v(out) - v(-out));
        tot++;
      }
      strength.step = tot ? stp / tot : 0;
      return tot ? hit / tot : 0;
    };
    const side = (horiz, from0) => {
      const n = horiz ? H : W, lim = Math.round(n * 0.12), out = from0 ? -1 : 1;
      // desde afuera hacia adentro: la primera línea o salto NÍTIDO y parejo (la sombra gradual no cuenta);
      // luego, a pocos píxeles, el punto más brusco de ese borde
      let best = -1, bk = -1, bsc = -1;
      for (let j = 2; j < lim; j++) {
        const k = from0 ? j : n - 1 - j, f = strength(horiz, k, out);
        if (f < 0.6 || strength.step < 8) continue;
        for (let jj = j; jj < Math.min(lim, j + 6); jj++) {
          const k2 = from0 ? jj : n - 1 - jj, f2 = strength(horiz, k2, out), sc = f2 * strength.step;
          if (f2 >= 0.6 && sc > bsc) { bsc = sc; best = f2; bk = k2; }
        }
        break;
      }
      if (best < 0.6) return null;
      // un marco es una línea pareja (el texto no) y afuera de él no queda nada impreso
      const n2 = horiz ? W : H, vals = [];
      for (let t = Math.round(n2 * 0.1); t < n2 * 0.9; t += 2) vals.push(horiz ? at(t, bk) : at(bk, t));
      const mu = vals.reduce((x, y) => x + y, 0) / vals.length, sd = Math.sqrt(vals.reduce((x, y) => x + (y - mu) ** 2, 0) / vals.length);
      let dark = 0, cnt = 0;
      for (let j = from0 ? 0 : bk + 2; j < (from0 ? bk - 1 : n); j++) for (let t = 0; t < n2; t += 2) { const v = horiz ? at(t, j) : at(j, t); if (v < 140) dark++; cnt++; }
      if (S._trace) S._trace.push(['lado-marco', horiz, from0, +best.toFixed(2), +sd.toFixed(1), cnt ? +(dark / cnt).toFixed(4) : 0]);
      if (sd > 22 || (cnt && dark / cnt > 0.004)) return null;
      // se recorta del lado de adentro de la línea
      // con una línea, se pasa su grosor; con un salto de tono, basta con quedar justo adentro
      strength(horiz, bk, out);
      let k = bk;
      for (let j = 1; j <= 4; j++) { const k2 = bk - out * j; const v1 = horiz ? at(W >> 1, k2) : at(k2, H >> 1), v0 = horiz ? at(W >> 1, bk) : at(bk, H >> 1); if (k2 > 0 && k2 < n - 1 && v1 < v0 + 6 && v1 < 200) k = k2; else break; }
      return (k - out * 1) / n;
    };
    const T = side(true, true), B = side(true, false), L = side(false, true), R = side(false, false);
    g.delete();
    const found = [T, B, L, R].filter(v => v != null).length;
    if (S._trace) S._trace.push(['marco', [T, B, L, R].map(v => v == null ? null : +v.toFixed(3))]);
    if (found < 3) return null;
    const t = T ?? 0, b = B ?? 1, l = L ?? 0, r = R ?? 1;
    if (b - t < 0.5 || r - l < 0.5) return null;
    const c4 = [l, t, r, t, r, b, l, b];
    const res = c4.concat(S.midsFor(c4)); res.found = found;
    return res;
  }

  /** Devuelve 16 números 0..1: 4 esquinas (sup-izq, sup-der, inf-der, inf-izq) y los puntos medios
      de los lados (arriba, derecha, abajo, izquierda), o null si no encuentra la hoja. */
  /** Último recurso: la hoja como la zona clara y sin color más grande, que se sale de la foto por algún lado
      (los bordes que tocan la orilla no se ven como líneas). Devuelve 8 números normalizados + medios, o null. */
  S.paperRegion = function (cv, src) {
    const k = Math.min(1, 500 / Math.max(src.cols, src.rows)), s = new cv.Mat();
    cv.resize(src, s, new cv.Size(Math.round(src.cols * k), Math.round(src.rows * k)), 0, 0, cv.INTER_AREA);
    const W = s.cols, H = s.rows, rgb = new cv.Mat(); cv.cvtColor(s, rgb, s.channels() === 4 ? cv.COLOR_RGBA2RGB : cv.COLOR_BGR2RGB); s.delete();
    const lab = new cv.Mat(); cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab); rgb.delete();
    const ch = new cv.MatVector(); cv.split(lab, ch); lab.delete();
    const L = ch.get(0), A = ch.get(1), B = ch.get(2); ch.delete();
    const Lb = new cv.Mat(); cv.GaussianBlur(L, Lb, new cv.Size(0, 0), 2); L.delete();
    const tmp = new cv.Mat(), t = cv.threshold(Lb, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU); tmp.delete();
    const m = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), md = m.data, ld = Lb.data, ad = A.data, bd = B.data;
    let inS = 0, inN = 0, outS = 0, outN = 0;
    for (let i = 0; i < W * H; i++) { const ca = ad[i] - 128, cb = bd[i] - 128; if (ld[i] > t && ca * ca + cb * cb < 625) { md[i] = 255; } }
    A.delete(); B.delete();
    const k15 = cv.Mat.ones(15, 15, cv.CV_8U), k9 = cv.Mat.ones(9, 9, cv.CV_8U);
    cv.morphologyEx(m, m, cv.MORPH_CLOSE, k15); cv.morphologyEx(m, m, cv.MORPH_OPEN, k9); k15.delete(); k9.delete();
    const lab2 = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat(), n = cv.connectedComponentsWithStats(m, lab2, st, ce, 8);
    let best = 0, ba = 0; for (let i = 1; i < n; i++) { const a = st.intAt(i, 4); if (a > ba) { ba = a; best = i; } }
    const res = (() => {
      if (!best || ba < W * H * 0.15 || ba > W * H * 0.97) return null;
      // la hoja debe ser bastante más clara que lo de alrededor
      const L32 = lab2.data32S; for (let i = 0; i < W * H; i++) { if (L32[i] === best) { inS += ld[i]; inN++; } else { outS += ld[i]; outN++; } }
      if (!outN || inS / inN - outS / outN < 25) return null;
      const comp = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), cd = comp.data; for (let i = 0; i < W * H; i++) if (L32[i] === best) cd[i] = 255;
      const cs = new cv.MatVector(), hi = new cv.Mat(); cv.findContours(comp, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE); comp.delete(); hi.delete();
      if (!cs.size()) { cs.delete(); return null; }
      const ct = cs.get(0), Craw = []; for (let i = 0; i < ct.rows; i++) Craw.push([ct.data32S[2 * i], ct.data32S[2 * i + 1]]);
      const hull = new cv.Mat(); cv.convexHull(ct, hull, false, true); cs.delete();
      const P = []; for (let i = 0; i < hull.rows; i++) P.push([hull.data32S[2 * i], hull.data32S[2 * i + 1]]); hull.delete();
      // esquinas: los puntos más extremos en las 4 diagonales
      const pick = f => P.reduce((a, b) => f(b) > f(a) ? b : a);
      const q0 = [pick(p => -p[0] - p[1]), pick(p => p[0] - p[1]), pick(p => p[0] + p[1]), pick(p => p[1] - p[0])];
      // otra propuesta: el contorno simplificado a 4 puntos; por esquina se queda la combinación que mejor cubre la hoja
      let q1 = null;
      { const hm = cv.matFromArray(P.length, 1, cv.CV_32SC2, P.flat()), per = cv.arcLength(hm, true), ap = new cv.Mat();
        for (let e = 0.01; e <= 0.1; e += 0.005) { cv.approxPolyDP(hm, ap, e * per, true); if (ap.rows <= 4) break; }
        if (ap.rows === 4) { const A4 = []; for (let i = 0; i < 4; i++) A4.push([ap.data32S[2 * i], ap.data32S[2 * i + 1]]);
          q1 = q0.map(p => A4.reduce((a, b) => Math.hypot(b[0] - p[0], b[1] - p[1]) < Math.hypot(a[0] - p[0], a[1] - p[1]) ? b : a)); }
        hm.delete(); ap.delete(); }
      const iou = qq => { const pm = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), pv = new cv.MatVector(), pp = cv.matFromArray(4, 1, cv.CV_32SC2, qq.flat()); pv.push_back(pp); cv.fillPoly(pm, pv, new cv.Scalar(255));
        let it2 = 0, un = 0; const pd = pm.data; for (let i = 0; i < W * H; i++) { const a2 = pd[i] > 0, b2 = L32[i] === best; if (a2 && b2) it2++; if (a2) un++; } pm.delete(); pv.delete(); pp.delete(); return it2 / ba - 0.5 * (un - it2) / Math.max(1, un); };   // cubrir toda la hoja pesa más que pasarse un poco
      let q = q0, bi = iou(q0);
      if (q1) for (let msk = 1; msk < 16; msk++) { const qq = q0.map((p, i) => msk >> i & 1 ? q1[i] : p); const v = iou(qq); if (v > bi + 0.002) { bi = v; q = qq; } }
      // lados rectos: cada lado de la hoja se ajusta como recta con los tramos del contorno que van en su dirección,
      // y las esquinas salen de cruzarlas (así una esquina doblada o redondeada no achica el recorte)
      const fit = (() => {
        const lines = [], n2 = P.length, cos15 = Math.cos(15 * Math.PI / 180);
        for (let sd = 0; sd < 4; sd++) {
          const a = q[sd], b = q[(sd + 1) % 4]; let dx = b[0] - a[0], dy = b[1] - a[1]; const Ls = Math.hypot(dx, dy) || 1; dx /= Ls; dy /= Ls;
          let sw = 0, cx = 0, cy = 0; const pts = [];
          for (let i = 0; i < n2; i++) {
            const p = P[i], r = P[(i + 1) % n2], ex = r[0] - p[0], ey = r[1] - p[1], le = Math.hypot(ex, ey);
            if (le < 3 || Math.abs((ex * dx + ey * dy) / le) < cos15) continue;
            const mx = (p[0] + r[0]) / 2 - a[0], my = (p[1] + r[1]) / 2 - a[1], tt = mx * dx + my * dy;
            if (tt < -0.05 * Ls || tt > 1.05 * Ls || Math.abs(-mx * dy + my * dx) > 0.08 * Ls) continue;
            pts.push([p, le], [r, le]); sw += 2 * le; cx += (p[0] + r[0]) * le; cy += (p[1] + r[1]) * le;
          }
          if (!pts.length) return null;
          cx /= sw; cy /= sw; let sxx = 0, sxy = 0, syy = 0;
          for (const [p, w] of pts) { const X = p[0] - cx, Y = p[1] - cy; sxx += w * X * X; sxy += w * X * Y; syy += w * Y * Y; }
          const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy); lines.push([cx, cy, Math.cos(ang), Math.sin(ang)]);
        }
        const out = [];
        for (let sd = 0; sd < 4; sd++) {
          const [x1, y1, u1, v1] = lines[(sd + 3) % 4], [x2, y2, u2, v2] = lines[sd], det = u1 * -v2 - -u2 * v1;
          if (Math.abs(det) < 1e-6) return null;
          const t1 = ((x2 - x1) * -v2 - -u2 * (y2 - y1)) / det, px = x1 + t1 * u1, py = y1 + t1 * v1;
          if (px < -0.15 * W || px > 1.15 * W || py < -0.15 * H || py > 1.15 * H) return null;
          out.push([Math.min(Math.max(px, 0), W - 1), Math.min(Math.max(py, 0), H - 1)]);
        }
        return out;
      })();
      if (fit && iou(fit) >= bi - 0.01) q = fit;
      const area = Math.abs(q.reduce((s2, p, i) => { const r2 = q[(i + 1) % 4]; return s2 + p[0] * r2[1] - r2[0] * p[1]; }, 0)) / 2;
      if (area < W * H * 0.15 || ba / area < 0.8) return null;
      // solo para hojas que se salen de la foto (si se ve entera, el detector normal ya la habría encontrado),
      // y con algún borde visible (si no, la foto ya es la hoja)
      const onEdge = p => p[0] <= 3 || p[1] <= 3 || p[0] >= W - 4 || p[1] >= H - 4;
      // (al menos 2 esquinas a la vista: con 3 en la orilla casi siempre es una caja o la mesa, no la hoja)
      if (q.filter(onEdge).length > 2 || !q.some(onEdge)) return null;
      // y con letras encima: muchas manchitas oscuras pequeñas (una mascota sobre una sábana no cuenta)
      const g = new cv.Mat(); cv.adaptiveThreshold(Lb, g, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, 21, 18);
      const gd = g.data; for (let i = 0; i < W * H; i++) if (L32[i] !== best) gd[i] = 0;
      const l3 = new cv.Mat(), s3 = new cv.Mat(), c3 = new cv.Mat(), n3 = cv.connectedComponentsWithStats(g, l3, s3, c3, 8);
      const hs = []; for (let i = 1; i < n3; i++) { const a3 = s3.intAt(i, 4); if (a3 >= 3 && a3 <= 400) hs.push(s3.intAt(i, 3)); }
      [g, l3, s3, c3].forEach(x => x.delete());
      hs.sort((x, y) => x - y);
      // las letras son manchitas bajas y parecidas (el pelo de una mascota o una tela da manchas más altas)
      if (hs.length < 40 || hs[hs.length >> 1] > 6) return null;
      const pts = []; for (const p of q) pts.push(p[0] / W, p[1] / H);
      // lados curvos (hoja doblada o abombada): el punto medio de cada lado se pone sobre la orilla real de la hoja
      const mids = [];
      for (let sd = 0; sd < 4; sd++) {
        const a = q[sd], b = q[(sd + 1) % 4], mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
        let dx = b[0] - a[0], dy = b[1] - a[1]; const Ls = Math.hypot(dx, dy) || 1; dx /= Ls; dy /= Ls;
        let best2 = null, bd = Infinity;
        // si el lado va por la orilla de la foto, queda recto
        if (!(onEdge(a) && onEdge(b))) for (const p of Craw) {
          const ux = p[0] - mx, uy = p[1] - my, along = ux * dx + uy * dy, off = -ux * dy + uy * dx;
          if (Math.abs(along) > 0.04 * Ls || Math.abs(off) > 0.08 * Ls) continue;
          if (onEdge(p)) continue;
          if (Math.abs(along) < bd) { bd = Math.abs(along); best2 = [mx + off * -dy, my + off * dx]; }   // donde la orilla cruza la perpendicular del medio
        }
        const m2 = best2 || [mx, my]; mids.push(m2[0] / W, m2[1] / H);
      }
      pts.mids = mids;
      return pts;
    })();
    Lb.delete(); m.delete(); lab2.delete(); st.delete(); ce.delete();
    return res ? res.concat(res.mids) : null;
  };
  S.detect = function (cv, src) {
    S.lastFlat = false;
    S.lastMore = [];
    let r = detectAt(cv, src, 600);
    if (S._trace) S._trace.push(['600', r && r.pts && r.pts.slice(0, 8).map(v => +v.toFixed(2)), r && +r.score.toFixed(3), S._dbg]);
    if (r && r.flat) { // la foto ya es la hoja: si tiene un marco tenue alrededor, se recorta ahí
      const fr = r.ink ? pageFrame(cv, src) : null;
      if (fr && fr.found === 4) return fr; // con los 4 lados: un marco a medias suele ser otra cosa
      S.lastFlat = true; return null;
    }
    if (!r || r.score < 0.45) {
      // foto con ruido, borrosa o con poca luz: a menor resolución el ruido pesa menos
      const r2 = detectAt(cv, src, 360);
      if (S._trace) S._trace.push(['360', r2 && r2.pts && r2.pts.slice(0, 8).map(v => +v.toFixed(2)), r2 && +r2.score.toFixed(3), S._dbg]);
      if (r2 && (!r || (r2.flat ? false : r2.score > r.score))) r = r2;
    }
    if (r && r.flat) { const fr = r.ink ? pageFrame(cv, src) : null; if (fr && fr.found === 4) return fr; S.lastFlat = true; return null; }
    S.lastMore = r && r.more ? r.more : [];
    if (!r) return null;
    // hoja digital que casi llena la foto (PDF, captura, WhatsApp): el borde exacto del papel
    // es su línea o el cambio de tono contra la sombra; si coincide con lo detectado, manda ese
    {
      const q = r.pts, xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
      const bx = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      if ((bx[2] - bx[0]) * (bx[3] - bx[1]) > 0.7) {
        let fr = null; try { fr = pageFrame(cv, src); } catch (e) {}
        if (fr && fr.found === 4) {
          const fb = [fr[0], fr[1], fr[4], fr[5]];
          const ix = Math.max(0, Math.min(bx[2], fb[2]) - Math.max(bx[0], fb[0])), iy = Math.max(0, Math.min(bx[3], fb[3]) - Math.max(bx[1], fb[1]));
          const iou = ix * iy / ((bx[2] - bx[0]) * (bx[3] - bx[1]) + (fb[2] - fb[0]) * (fb[3] - fb[1]) - ix * iy);
          if (S._trace) S._trace.push(['marco-vs', +iou.toFixed(3)]);
          if (iou > 0.85) return fr;
        }
      }
    }
    if (r.pts.length > 16) {
      if (S.hasDetail(r.pts, 0.005, true)) return r.pts; // hoja ondulada: se respeta el contorno real
      r.pts = r.pts.slice(0, 16);
    }
    try { return refineFull(cv, src, r.pts); } catch (e) { return r.pts; }
  };

  S.midsFor = c => [0, 1, 2, 3].flatMap(i => [(c[2 * i] + c[2 * ((i + 1) % 4)]) / 2, (c[2 * i + 1] + c[2 * ((i + 1) % 4) + 1]) / 2]);
  S.defaultPoints = () => { const c = [0.05, 0.05, 0.95, 0.05, 0.95, 0.95, 0.05, 0.95]; return c.concat(S.midsFor(c)); };

  /* ---------- Enderezado ----------
     Homografía de las 4 esquinas + parche de Coons sobre los lados curvos.
     Con lados rectos equivale a la corrección de perspectiva clásica. */
  function homography(cv, from, to) {
    const a = cv.matFromArray(4, 1, cv.CV_32FC2, from.flatMap(p => [p.x, p.y]));
    const b = cv.matFromArray(4, 1, cv.CV_32FC2, to.flatMap(p => [p.x, p.y]));
    const M = cv.getPerspectiveTransform(a, b);
    const h = Array.from(M.data64F);
    del(a, b, M);
    return h;
  }
  const applyH = (h, x, y) => { const w = h[6] * x + h[7] * y + h[8]; return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w }; };

  function curveLen(p0, m, p2) {
    let L = 0, prev = p0;
    for (let i = 1; i <= 40; i++) { const p = bez(p0, m, p2, i / 40); L += Math.hypot(p.x - prev.x, p.y - prev.y); prev = p; }
    return L;
  }

  /** Recorta un margen mínimo (0,4 %) para que no se cuele el fondo en las orillas. */
  function trim(cv, m) {
    const k = Math.round(0.004 * Math.min(m.cols, m.rows));
    if (k < 1) return m;
    const roi = m.roi(new cv.Rect(k, k, m.cols - 2 * k, m.rows - 2 * k));
    const out = roi.clone();
    del(roi, m);
    return out;
  }

  S.warp = function (cv, src, n) {
    const W = src.cols, H = src.rows;
    if (n.length < 16) n = n.concat(S.midsFor(n));
    const P = i => ({ x: n[2 * i] * W, y: n[2 * i + 1] * H });
    const c = [P(0), P(1), P(2), P(3)], m = [P(4), P(5), P(6), P(7)];
    const plen = P2 => { let L = 0; for (let t = 1; t <= 40; t++) { const a = evalSide(P2, (t - 1) / 40), b = evalSide(P2, t / 40); L += Math.hypot(b.x - a.x, b.y - a.y); } return L; };
    const px = P2 => P2.map(p => ({ x: p.x * W, y: p.y * H }));
    const SD = [0, 1, 2, 3].map(i => px(sidePts(n, i)));
    let w = Math.max(plen(SD[0]), plen(SD[2]));
    let h = Math.max(plen(SD[1]), plen(SD[3]));
    const lim = S.MAX_SIDE / Math.max(w, h);
    if (lim < 1) { w *= lim; h *= lim; }
    w = Math.max(10, Math.round(w)); h = Math.max(10, Math.round(h));

    // Lados en el espacio "rectificado" (cuadrado unitario) mediante la homografía inversa
    const unit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
    const Hf = homography(cv, unit, c);   // unitario → foto
    const Hi = homography(cv, c, unit);   // foto → unitario
    const um = m.map(p => applyH(Hi, p.x, p.y));
    const straight = [{ x: 0.5, y: 0 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }, { x: 0, y: 0.5 }];
    const detail = S.hasDetail(n, 0.0015);
    const curved = detail || um.some((p, i) => Math.hypot(p.x - straight[i].x, p.y - straight[i].y) > 0.004);

    const out = new cv.Mat();
    if (!curved) {
      const s = cv.matFromArray(4, 1, cv.CV_32FC2, c.flatMap(q => [q.x, q.y]));
      const t = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w - 1, 0, w - 1, h - 1, 0, h - 1]);
      const M = cv.getPerspectiveTransform(s, t);
      cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
      del(s, t, M);
      return trim(cv, out);
    }

    // Lados curvos: mapa de remuestreo calculado en franjas para no agotar la memoria
    const [T, R, B, L] = um, [p00, p10, p11, p01] = unit;
    // lados en el espacio rectificado; abajo e izquierda se recorren al revés (de 0 a 1 en u y v)
    const US = SD.map(P2 => P2.map(p => applyH(Hi, p.x, p.y)));
    const eT = u => detail ? evalSide(US[0], u) : bez(p00, T, p10, u);
    const eB = u => detail ? evalSide(US[2], 1 - u) : bez(p01, B, p11, u);
    const eL = v => detail ? evalSide(US[3], 1 - v) : bez(p00, L, p01, v);
    const eR = v => detail ? evalSide(US[1], v) : bez(p10, R, p11, v);
    out.delete();
    const dst = new cv.Mat(h, w, src.type());
    const TT = [], BB = [];
    for (let x = 0; x < w; x++) { const u = w > 1 ? x / (w - 1) : 0; TT.push(eT(u)); BB.push(eB(u)); }
    const STRIP = 256;
    for (let y0 = 0; y0 < h; y0 += STRIP) {
      const sh = Math.min(STRIP, h - y0);
      const mapX = new cv.Mat(sh, w, cv.CV_32FC1), mapY = new cv.Mat(sh, w, cv.CV_32FC1);
      const fx = mapX.data32F, fy = mapY.data32F;
      for (let yy = 0; yy < sh; yy++) {
        const v = h > 1 ? (y0 + yy) / (h - 1) : 0;
        const l = eL(v), r = eR(v);
        for (let x = 0; x < w; x++) {
          const u = w > 1 ? x / (w - 1) : 0;
          const t = TT[x], b = BB[x];
          const sx = (1 - v) * t.x + v * b.x + (1 - u) * l.x + u * r.x - ((1 - u) * (1 - v) * p00.x + u * (1 - v) * p10.x + (1 - u) * v * p01.x + u * v * p11.x);
          const sy = (1 - v) * t.y + v * b.y + (1 - u) * l.y + u * r.y - ((1 - u) * (1 - v) * p00.y + u * (1 - v) * p10.y + (1 - u) * v * p01.y + u * v * p11.y);
          const k = Hf[6] * sx + Hf[7] * sy + Hf[8];
          const i = yy * w + x;
          fx[i] = (Hf[0] * sx + Hf[1] * sy + Hf[2]) / k;
          fy[i] = (Hf[3] * sx + Hf[4] * sy + Hf[5]) / k;
        }
      }
      const strip = new cv.Mat();
      cv.remap(src, strip, mapX, mapY, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
      const roi = dst.roi(new cv.Rect(0, y0, w, sh));
      strip.copyTo(roi);
      del(roi, strip, mapX, mapY);
    }
    return trim(cv, dst);
  };

  /** Tamaño de la página enderezada (largo de sus lados), en px de una foto W×H */
  S.warpSize = function (n, W, H) {
    if (n.length < 16) n = n.concat(S.midsFor(n));
    const plen = P2 => { let L = 0; for (let t = 1; t <= 40; t++) { const a = evalSide(P2, (t - 1) / 40), b = evalSide(P2, t / 40); L += Math.hypot(b.x - a.x, b.y - a.y); } return L; };
    const SD = [0, 1, 2, 3].map(i => sidePts(n, i).map(p => ({ x: p.x * W, y: p.y * H })));
    return [Math.max(plen(SD[0]), plen(SD[2])), Math.max(plen(SD[1]), plen(SD[3]))];
  };

  /** Aplana con la malla de UVDoc (2×45×31, en -1..1, alineada a las esquinas de la imagen de entrada).
      La malla se calcula con la foto pequeña y se aplica aquí a la foto en resolución completa. */
  S.applyGrid = function (cv, src, g, outW, outH) {
    const GW = 31, GH = 45, W = src.cols, H = src.rows, N = GW * GH;
    outW = Math.max(10, Math.round(outW)); outH = Math.max(10, Math.round(outH));
    const dst = new cv.Mat(outH, outW, src.type()), STRIP = 256;
    const ux = new Float32Array(outW), ui = new Int32Array(outW);
    for (let x = 0; x < outW; x++) { const u = outW > 1 ? x / (outW - 1) * (GW - 1) : 0, i0 = Math.min(GW - 2, Math.floor(u)); ui[x] = i0; ux[x] = u - i0; }
    for (let y0 = 0; y0 < outH; y0 += STRIP) {
      const sh = Math.min(STRIP, outH - y0);
      const mapX = new cv.Mat(sh, outW, cv.CV_32FC1), mapY = new cv.Mat(sh, outW, cv.CV_32FC1), fx = mapX.data32F, fy = mapY.data32F;
      for (let yy = 0; yy < sh; yy++) {
        const v = outH > 1 ? (y0 + yy) / (outH - 1) * (GH - 1) : 0, j0 = Math.min(GH - 2, Math.floor(v)), fv = v - j0;
        for (let x = 0; x < outW; x++) {
          const i0 = ui[x], fu = ux[x], k = j0 * GW + i0;
          const bl = (o) => (g[o + k] * (1 - fu) + g[o + k + 1] * fu) * (1 - fv) + (g[o + k + GW] * (1 - fu) + g[o + k + GW + 1] * fu) * fv;
          const p = yy * outW + x;
          fx[p] = (bl(0) + 1) / 2 * (W - 1); fy[p] = (bl(N) + 1) / 2 * (H - 1);
        }
      }
      const strip = new cv.Mat();
      cv.remap(src, strip, mapX, mapY, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
      const roi = dst.roi(new cv.Rect(0, y0, outW, sh)); strip.copyTo(roi);
      del(roi, strip, mapX, mapY);
    }
    return dst;
  };

  S.fit = function (cv, m, maxSide) {
    const s = maxSide / Math.max(m.cols, m.rows);
    const out = new cv.Mat();
    if (s >= 1) m.copyTo(out); else cv.resize(m, out, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    return out;
  };

  /** Gira 90° a la derecha y libera la original. */
  S.rotate = function (cv, m) {
    const out = new cv.Mat();
    cv.transpose(m, out);
    cv.flip(out, out, 1);
    m.delete();
    return out;
  };

  /* ---------- Filtros ---------- */

  S.FILTERS = [
    ['original', 'Original'],
    ['mejorado', 'Mejorado'],
    ['vivo', 'Color vivo'],
    ['sombras', 'Sin sombras'],
    ['pizarra', 'Pizarra'],
    ['contraste', 'Alto contraste'],
    ['grises', 'Grises'],
    ['tinta', 'Tinta'],
    ['bn', 'Blanco y negro']
  ];

  /** Estima el papel (iluminación + sombras) en baja resolución. El cierre morfológico borra el texto
      sin desplazar el borde de una sombra, así no queda una raya donde termina. */
  function background(cv, ch) {
    const s = Math.min(1, 1000 / Math.max(ch.cols, ch.rows));
    const sm = new cv.Mat();
    cv.resize(ch, sm, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    const k = cv.Mat.ones(7, 7, cv.CV_8U);
    cv.morphologyEx(sm, sm, cv.MORPH_CLOSE, k);
    const med = new cv.Mat();
    cv.medianBlur(sm, med, 11);
    const bg = new cv.Mat();
    cv.resize(med, bg, new cv.Size(ch.cols, ch.rows), 0, 0, cv.INTER_LINEAR);
    const one = new cv.Mat(bg.rows, bg.cols, bg.type(), new cv.Scalar(1));
    cv.max(bg, one, bg);
    del(sm, k, med, one);
    return bg;
  }

  /** Divide entre el fondo: papel blanco parejo y sin sombras. */
  function flatten(cv, ch) {
    const bg = background(cv, ch);
    const out = new cv.Mat();
    cv.divide(ch, bg, out, 255, -1);
    bg.delete();
    return out;
  }

  function flattenColor(cv, rgb) {
    const parts = new cv.MatVector();
    cv.split(rgb, parts);
    const flat = new cv.MatVector();
    const tmp = [];
    for (let i = 0; i < parts.size(); i++) {
      const c = parts.get(i);
      const f = flatten(cv, c);
      flat.push_back(f);
      tmp.push(c, f);
    }
    const out = new cv.Mat();
    cv.merge(flat, out);
    del(...tmp, parts, flat);
    return out;
  }

  function histogram(data) {
    const h = new Float64Array(256);
    for (let i = 0; i < data.length; i++) h[data[i]]++;
    return h;
  }
  function percentile(h, total, p) {
    const target = total * p / 100;
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += h[v]; if (acc >= target) return v; }
    return 255;
  }

  /** Nivel de ruido: cuánto varía el papel una vez quitada la iluminación. */
  function noiseLevel(cv, gray) {
    const s = Math.min(1, 800 / Math.max(gray.cols, gray.rows));
    const sm = new cv.Mat();
    cv.resize(gray, sm, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    const n = flatten(cv, sm);
    sm.delete();
    const d = n.data, h = histogram(d), p40 = percentile(h, d.length, 40);
    let c = 0, sum = 0, sq = 0;
    for (let v = p40; v < 256; v++) { c += h[v]; sum += h[v] * v; sq += h[v] * v * v; }
    n.delete();
    if (!c) return 0;
    const mean = sum / c;
    return Math.sqrt(Math.max(0, sq / c - mean * mean));
  }

  /** Quita ruido solo si la foto lo tiene (poca luz, mala cámara, compresión). */
  function denoise(cv, m, sig) {
    const out = new cv.Mat();
    if (sig < 3) { m.copyTo(out); return out; }
    cv.medianBlur(m, out, sig >= 4 ? 5 : 3);
    cv.GaussianBlur(out, out, new cv.Size(0, 0), Math.min(2.5, 0.35 * sig), Math.min(2.5, 0.35 * sig), cv.BORDER_DEFAULT);
    return out;
  }

  /** Niveles automáticos: el texto queda negro y el papel blanco, aunque la foto esté lavada u oscura. */
  function levels(m, gray) {
    const h = histogram(gray.data), t = gray.data.length;
    const hi = Math.min(250, percentile(h, t, 60));
    const lo = Math.min(percentile(h, t, 0.8), hi - 40);
    const a = 255 / (hi - lo);
    m.convertTo(m, -1, a, -lo * a);
  }

  function sharpen(cv, m, amount) {
    const sigma = Math.max(1, Math.min(m.cols, m.rows) / 1500);
    const blur = new cv.Mat();
    cv.GaussianBlur(m, blur, new cv.Size(0, 0), sigma, sigma, cv.BORDER_DEFAULT);
    cv.addWeighted(m, 1 + amount, blur, -amount, 0, m);
    blur.delete();
  }

  /** Iluminación del papel. Se mide SOLO en el papel (claro y sin color) y se rellena hacia adentro de
      las zonas de color o fotos con convolución normalizada a varias escalas. Así un botón rojo grande o
      una foto no se toman por "sombra" y no se aclaran (antes se volvían rosados). */
  function illumination(cv, L, chroma) {
    const s = Math.min(1, 400 / Math.max(L.cols, L.rows));
    const sm = new cv.Mat(), cs = new cv.Mat();
    cv.resize(L, sm, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    cv.resize(chroma, cs, new cv.Size(sm.cols, sm.rows), 0, 0, cv.INTER_AREA);
    const w = sm.cols, h = sm.rows, n = w * h;
    // brillo local máximo (cierre chico: borra el texto)
    const k = Math.max(5, Math.floor(0.025 * Math.max(w, h)) | 1);
    const ker = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k));
    const clo = new cv.Mat(); cv.morphologyEx(sm, clo, cv.MORPH_CLOSE, ker);
    const sd = sm.data, cd = cs.data, kd = clo.data;
    const p95 = percentile(histogram(sd), n, 95);
    const num = new cv.Mat(h, w, cv.CV_32F), den = new cv.Mat(h, w, cv.CV_32F);
    const nd = num.data32F, dd = den.data32F;
    let paper = 0;
    for (let i = 0; i < n; i++) {
      const ok = cd[i] < 24 && kd[i] > 0.4 * p95 ? 1 : 0;
      dd[i] = ok; nd[i] = ok * kd[i]; paper += ok;
    }
    const out = new Float32Array(n).fill(-1);
    if (paper > n * 0.03) {
      const bn = new cv.Mat(), bd = new cv.Mat();
      for (const sg of [1.5, 3, 6, 12, 24, 48, 96]) {
        cv.GaussianBlur(num, bn, new cv.Size(0, 0), sg, sg, cv.BORDER_REFLECT);
        cv.GaussianBlur(den, bd, new cv.Size(0, 0), sg, sg, cv.BORDER_REFLECT);
        const a = bn.data32F, c = bd.data32F;
        let left = 0;
        for (let i = 0; i < n; i++) if (out[i] < 0) { if (c[i] > 0.12) out[i] = a[i] / c[i]; else left++; }
        if (!left) break;
      }
      del(bn, bd);
    }
    const res = new cv.Mat(h, w, cv.CV_8UC1), rd = res.data;
    for (let i = 0; i < n; i++) rd[i] = out[i] < 0 ? p95 : Math.min(255, Math.max(1, Math.round(out[i])));
    cv.GaussianBlur(res, res, new cv.Size(0, 0), 1.2, 1.2, cv.BORDER_DEFAULT);
    const bg = new cv.Mat();
    cv.resize(res, bg, new cv.Size(L.cols, L.rows), 0, 0, cv.INTER_LINEAR);
    del(sm, cs, ker, clo, num, den, res);
    return bg;
  }

  /** Mejora que respeta los colores: corrige sombras y luz solo en la luminosidad,
      estira el contraste, equilibra el blanco y aviva un poco el color. */
  function enhance(cv, rgb, o) {
    const lab = new cv.Mat();
    cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    const W = lab.cols, H = lab.rows, N = W * H, d = lab.data;
    const L = new cv.Mat(H, W, cv.CV_8UC1), ld = L.data;
    const C = new cv.Mat(H, W, cv.CV_8UC1), chd = C.data;
    for (let i = 0; i < N; i++) { ld[i] = d[3 * i]; const ca = Math.abs(d[3 * i + 1] - 128) + Math.abs(d[3 * i + 2] - 128); chd[i] = ca > 255 ? 255 : ca; }

    // 1) sombras e iluminación desigual
    const bg = illumination(cv, L, C), bd = bg.data;
    C.delete();
    const target = percentile(histogram(bd), N, 95);
    for (let i = 0; i < N; i++) {
      let g = target / (bd[i] || 1);
      g = g < 1 ? 1 : g > 3 ? 3 : g;
      const v = ld[i] * (1 + (g - 1) * o.shadow);
      ld[i] = v > 255 ? 255 : v;
    }
    bg.delete();

    // 2) niveles: papel a blanco, lo más oscuro a negro (con tope para no exagerar el ruido)
    const h = histogram(ld);
    const lo = percentile(h, N, 0.5), hi = Math.max(percentile(h, N, 97), lo + 50);
    const gain = Math.min(o.maxGain, 248 / (hi - lo));

    // 3) balance de blancos medido en las zonas claras
    const p70 = percentile(h, N, 70);
    let sa = 0, sb = 0, c = 0;
    for (let i = 0; i < N; i += 3) if (ld[i] > p70) { sa += d[3 * i + 1]; sb += d[3 * i + 2]; c++; }
    const da = c ? (sa / c - 128) * o.wb : 0, db = c ? (sb / c - 128) * o.wb : 0;

    const wk = o.white ? 0.62 * 255 : 0;  // desde aquí el papel se lleva suave a blanco puro
    for (let i = 0; i < N; i++) {
      let v = (ld[i] - lo) * gain;
      if (o.white && v > wk) v = wk + (v - wk) * (255 - wk) / (238 - wk);
      d[3 * i] = v < 0 ? 0 : v > 255 ? 255 : v;
      let a = (d[3 * i + 1] - da - 128) * o.sat + 128, b = (d[3 * i + 2] - db - 128) * o.sat + 128;
      d[3 * i + 1] = a < 0 ? 0 : a > 255 ? 255 : a;
      d[3 * i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
    L.delete();
    const out = new cv.Mat();
    cv.cvtColor(lab, out, cv.COLOR_Lab2RGB);
    lab.delete();
    if (o.sharpen) sharpen(cv, out, o.sharpen);
    return out;
  }

  /** Devuelve una Mat nueva: RGB (3 canales) o gris (1 canal). */
  S.applyFilter = function (cv, src, f) {
    const rgb = toRGB(cv, src);
    if (f === 'original') return rgb;
    if (f === 'vivo') {
      // fotos y documentos a color: contraste local (CLAHE) y color más vivo, sin blanquear nada
      const lab = new cv.Mat(); cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab); rgb.delete();
      const parts = new cv.MatVector(); cv.split(lab, parts);
      const L = parts.get(0), A = parts.get(1), B = parts.get(2);
      const cl = new cv.CLAHE(2.0, new cv.Size(8, 8)); cl.apply(L, L); cl.delete();
      A.convertTo(A, -1, 1.22, -128 * 0.22); B.convertTo(B, -1, 1.22, -128 * 0.22);
      const mv = new cv.MatVector(); mv.push_back(L); mv.push_back(A); mv.push_back(B);
      cv.merge(mv, lab);
      const out = new cv.Mat(); cv.cvtColor(lab, out, cv.COLOR_Lab2RGB);
      del(lab, parts, L, A, B, mv);
      sharpen(cv, out, 0.3);
      return out;
    }

    const g0 = toGray(cv, rgb);
    const sig = noiseLevel(cv, g0);
    const noisy = sig >= 3;

    if (f !== 'bn') {
      g0.delete();
      const base = denoise(cv, rgb, sig);
      rgb.delete();
      const opts = {
        mejorado: { shadow: 1.0, sat: 1.15, wb: 0.7, maxGain: 2.5, white: true, sharpen: noisy ? 0.3 : 0.6 },
        sombras: { shadow: 1.0, sat: 1.0, wb: 0.6, maxGain: 2.0, white: true, sharpen: noisy ? 0 : 0.2 },
        pizarra: { shadow: 1.0, sat: 1.7, wb: 0.9, maxGain: 3.0, sharpen: noisy ? 0.2 : 0.5 },
        contraste: { shadow: 1.0, sat: 1.1, wb: 0.7, maxGain: 3.0, white: true, sharpen: noisy ? 0.3 : 0.6 },
        grises: { shadow: 1.0, sat: 0, wb: 0, maxGain: 2.5, white: true, sharpen: noisy ? 0.2 : 0.4 },
        tinta: { shadow: 1.0, sat: 0, wb: 0, maxGain: 3.0, sharpen: noisy ? 0.3 : 0.6 }
      }[f] || { shadow: 0.85, sat: 1.15, wb: 0.6, maxGain: 2.5, sharpen: 0.4 };
      const out = enhance(cv, base, opts);
      base.delete();
      if (f === 'pizarra') {
        // fondo de la pizarra totalmente blanco; los trazos de marcador conservan su color
        const g = toGray(cv, out), m = new cv.Mat();
        cv.threshold(g, m, 205, 255, cv.THRESH_BINARY);
        out.setTo(new cv.Scalar(255, 255, 255, 255), m);
        del(g, m);
      }
      if (f === 'contraste') out.convertTo(out, -1, 1.35, -50);
      if (f === 'grises' || f === 'tinta') {
        const g = toGray(cv, out); out.delete();
        if (f === 'tinta') {
          // texto bien negro y papel blanco, sin perder el suavizado de las letras
          const lut = new cv.Mat(1, 256, cv.CV_8U);
          for (let v = 0; v < 256; v++) lut.data[v] = Math.round(255 * Math.pow(v / 255, 2.2));
          cv.LUT(g, lut, g);
          lut.delete();
          g.convertTo(g, -1, 1.25, 0);
        }
        return g;
      }
      return out;
    }

    // Blanco y negro (pensado para texto). Primero se quitan las sombras midiendo solo el papel (las
    // zonas de color grandes no se aclaran); después: texto por umbral local + zonas oscuras grandes
    // (encabezados, recuadros) sólidas, con su texto claro legible adentro.
    const base = denoise(cv, rgb, sig); rgb.delete(); g0.delete();
    const en = enhance(cv, base, { shadow: 1.0, sat: 0, wb: 0, maxGain: 2.5, sharpen: 0 }); base.delete();
    const n = toGray(cv, en); en.delete();
    let block = Math.floor(Math.min(n.cols, n.rows) / 50) | 1;
    if (block < 15) block = 15;
    const a = new cv.Mat();
    cv.adaptiveThreshold(n, a, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, noisy ? 12 + 2 * sig : 12);
    const otsu = new cv.Mat();
    const T = cv.threshold(n, otsu, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    // solo lo bastante oscuro cuenta como zona sólida
    const solid = new cv.Mat(); cv.threshold(n, solid, Math.min(T, 150) * 0.8, 255, cv.THRESH_BINARY);
    const paper = new cv.Mat();
    cv.threshold(n, paper, Math.min(229, T + 0.5 * (255 - T)), 255, cv.THRESH_BINARY); // papel claro → blanco: sin puntitos
    cv.bitwise_or(a, paper, a);
    cv.bitwise_and(a, solid, a);
    del(paper, n, otsu, solid);
    if (noisy) cv.medianBlur(a, a, 5);
    return a;
  };

  /* ---------- Ajustes manuales ---------- */

  /** Brillo y contraste (-50..50) y nitidez (0..100), sobre la imagen ya filtrada. */
  S.adjust = function (cv, m, a) {
    if (!a) return;
    const b = +a.b || 0, c = +a.c || 0, sh = +a.s || 0;
    if (b || c) {
      const alpha = 1 + c / 100;
      m.convertTo(m, -1, alpha, b * 2.55 - (alpha - 1) * 128);
    }
    if (sh > 0) sharpen(cv, m, sh / 100 * 1.2);
  };

  /* ---------- Datos dentro del texto: teléfonos, correos, enlaces, fechas, montos, tarjeta de presentación ---------- */
  const MESES = { ene: 0, enero: 0, feb: 1, febrero: 1, mar: 2, marzo: 2, abr: 3, abril: 3, may: 4, mayo: 4, jun: 5, junio: 5, jul: 6, julio: 6, ago: 7, agosto: 7, sep: 8, sept: 8, septiembre: 8, setiembre: 8, oct: 9, octubre: 9, nov: 10, noviembre: 10, dic: 11, diciembre: 11,
    jan: 0, january: 0, february: 1, march: 2, apr: 3, april: 3, june: 5, july: 6, aug: 7, august: 7, september: 8, october: 9, dec: 11, december: 11 };
  function horaEn(s) {
    const m = s.match(/(\d{1,2})(?::(\d{2}))?\s*(a\.?\s*m\.?|p\.?\s*m\.?|am|pm|hrs?|h)\b/i) || s.match(/\b(\d{1,2}):(\d{2})\b/);
    if (!m) return null;
    let h = +m[1]; const mi = +(m[2] || 0), ap = (m[3] || '').toLowerCase().replace(/[\s.]/g, '');
    if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    return [h, mi];
  }
  S.findData = function (text, now = new Date()) {
    const t = String(text || ''), out = { phones: [], emails: [], urls: [], dates: [], money: [] };
    const add = (arr, v, extra) => { if (!arr.some(x => x.value === v)) arr.push(Object.assign({ value: v }, extra || {})); };
    for (const m of t.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)) add(out.emails, m[0].replace(/[.,;]+$/, ''));
    for (const m of t.matchAll(/\b((?:https?:\/\/|www\.)[^\s<>"]+|[a-z0-9-]+\.(?:com|net|org|gob\.sv|edu\.sv|com\.sv|sv|io|app)(?:\/[^\s]*)?)/gi)) {
      const v = m[0].replace(/[.,;)]+$/, ''); if (/@/.test(t.slice(Math.max(0, m.index - 40), m.index + v.length)) && !/^(https?:|www\.)/i.test(v)) continue;
      add(out.urls, v, { url: /^https?:/i.test(v) ? v : 'https://' + v });
    }
    for (const m of t.matchAll(/(?:\+?\(?\d{1,3}\)?[\s.-]?)?(?:\d[\s.-]?){7,11}\d/g)) {
      const raw = m[0].trim(), d = raw.replace(/\D/g, '');
      if (d.length < 8 || d.length > 15) continue;
      if (/\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}/.test(raw)) continue;                      // es una fecha
      if (/^\d{8}-?\d$/.test(raw.replace(/\s/g, '')) && raw.includes('-')) continue;     // DUI
      const local = d.length === 8 && /^[267]/.test(d), intl = raw.startsWith('+') || d.length >= 10;
      if (!local && !intl) continue;
      add(out.phones, raw, { tel: (raw.startsWith('+') ? '+' : '') + d, wa: d.length === 8 ? '503' + d : d });
    }
    // fechas: 25/12/2026, 25-12-26, 25 de diciembre (de 2026), dic 25, 2026-12-25
    const push = (y, mo, da, idx, len) => {
      if (mo < 0 || mo > 11 || da < 1 || da > 31) return;
      if (y < 100) y += 2000;
      const near = t.slice(idx, idx + len + 30), hm = horaEn(near);
      const d = new Date(y, mo, da, hm ? hm[0] : 9, hm ? hm[1] : 0);
      if (isNaN(d)) return;
      add(out.dates, t.substr(idx, len) + (hm ? ' ' + near.slice(len).match(/^[^\n]*/)[0].trim().slice(0, 18) : ''), { ms: d.getTime(), allDay: !hm });
    };
    for (const m of t.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) push(+m[1], +m[2] - 1, +m[3], m.index, m[0].length);
    for (const m of t.matchAll(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/g)) push(+m[3], +m[2] - 1, +m[1], m.index, m[0].length);
    for (const m of t.matchAll(/\b(\d{1,2})\s+(?:de\s+)?([a-záéíóú]{3,10})\.?(?:\s+(?:de\s+|del\s+)?(\d{4}))?/gi)) {
      const mo = MESES[m[2].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')]; if (mo === undefined) continue;
      let y = m[3] ? +m[3] : now.getFullYear();
      if (!m[3] && new Date(y, mo, +m[1]) < new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) y++;
      push(y, mo, +m[1], m.index, m[0].length);
    }
    for (const m of t.matchAll(/(?:\$|US\$|USD|€)\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\b\d+(?:\.\d{2})\s?(?:dólares|USD)\b/g)) add(out.money, m[0].trim());
    return out;
  };
  /** Tarjeta de presentación → contacto (nombre, cargo, empresa, teléfono, correo, web). */
  S.parseCard = function (text) {
    const lines = String(text || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
    const d = S.findData(text);
    const CARGO = /\b(gerente|director|directora|jefe|jefa|coordinador|coordinadora|supervisor|supervisora|ingenier[oa]|ing\.|lic\.|licenciad[oa]|abogad[oa]|doctor|doctora|dr\.|dra\.|arquitect[oa]|asesor|asesora|ejecutiv[oa]|vendedor|ventas|contador|contadora|técnico|tecnico|analista|consultor|consultora|presidente|ceo|manager|owner|propietari[oa]|representante|asistente|diseñador|diseñadora)\b/i;
    const EMPRESA = /\b(s\.?\s?a\.?(\s?de\s?c\.?\s?v\.?)?|ltda|limitada|inc\.?|corp|corporaci[oó]n|company|cía|grupo|empresa|servicios|soluciones|tienda|distribuidora|consultores|studio|estudio|agencia)\b/i;
    const isData = l => d.emails.some(x => l.includes(x.value)) || d.phones.some(x => l.includes(x.value)) || d.urls.some(x => l.includes(x.value)) || /\d{3,}/.test(l);
    let name = '', title = '', company = '';
    for (const l of lines) {
      if (isData(l)) continue;
      if (!title && CARGO.test(l)) { title = l; continue; }
      if (!company && EMPRESA.test(l)) { company = l; continue; }
    }
    for (const l of lines) {
      if (isData(l) || l === title || l === company) continue;
      const w = l.split(/\s+/);
      if (w.length >= 2 && w.length <= 5 && w.every(x => /^[A-ZÁÉÍÓÚÑ][a-záéíóúñ'.-]+$|^[A-ZÁÉÍÓÚÑ]{2,}$/.test(x))) { name = l; break; }
    }
    if (!company) company = lines.find(l => l !== name && l !== title && !isData(l) && /^[A-ZÁÉÍÓÚÑ0-9 &.-]{3,}$/.test(l)) || '';
    return { name, title, company, phone: d.phones[0] ? d.phones[0].value : '', email: d.emails[0] ? d.emails[0].value : '', web: d.urls[0] ? d.urls[0].value : '' };
  };

  /** Esquinas redondeadas (tarjetas, capturas, credenciales): el fondo que se ve en las puntas se
      rellena con el color del borde de la hoja. Solo actúa si la punta es de otro color. */
  S.fillCorners = function (cv, rgb) {
    const W = rgb.cols, H = rgb.rows, d = rgb.data, ch = rgb.channels();
    if (ch < 3) return false;
    const r = Math.max(6, Math.round(Math.min(W, H) * 0.12));
    if (r * 3 > Math.min(W, H)) return false;
    const px = (x, y) => (y * W + x) * ch;
    let changed = false;
    for (const [fx, fy] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const X = x => fx ? W - 1 - x : x, Y = y => fy ? H - 1 - y : y;
      // color del borde de la hoja junto a la punta (fuera de la zona redondeada)
      const s = [];
      for (let t = r; t < 2 * r; t += 2) for (let k = 1; k <= 3; k++) { s.push(px(X(t), Y(k))); s.push(px(X(k), Y(t))); }
      const med = c => { const v = s.map(i => d[i + c]).sort((a, b) => a - b); return v[v.length >> 1]; };
      const ref = [med(0), med(1), med(2)];
      let c0 = [0, 0, 0], n0 = 0;
      for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) { const i = px(X(x), Y(y)); c0[0] += d[i]; c0[1] += d[i + 1]; c0[2] += d[i + 2]; n0++; }
      c0 = c0.map(v => v / n0);
      const dist = (i, c) => Math.hypot(d[i] - c[0], d[i + 1] - c[1], d[i + 2] - c[2]);
      if (Math.hypot(c0[0] - ref[0], c0[1] - ref[1], c0[2] - ref[2]) < 35) continue;
      // crece desde la punta por el color del fondo, sin pasar al color de la hoja
      const seen = new Uint8Array(r * r), q = [0]; seen[0] = 1; const fill = [];
      while (q.length) {
        const p = q.pop(), x = p % r, y = (p - x) / r, i = px(X(x), Y(y));
        if (dist(i, c0) > 45 || dist(i, ref) < 25) continue;
        fill.push(i);
        for (const [nx, ny] of [[x + 1, y], [x, y + 1], [x - 1, y], [x, y - 1]]) {
          if (nx < 0 || ny < 0 || nx >= r || ny >= r) continue;
          const k = ny * r + nx; if (!seen[k]) { seen[k] = 1; q.push(k); }
        }
      }
      if (fill.length > r * r * 0.6) continue;     // no parece una punta redondeada
      for (const i of fill) { d[i] = ref[0]; d[i + 1] = ref[1]; d[i + 2] = ref[2]; if (ch === 4) d[i + 3] = 255; }
      changed = changed || fill.length > 0;
    }
    return changed;
  };

  /** Orillas oscuras que se colaron del fondo (mesa) en un recorte un poco flojo: se rellenan con el
      color del papel. Solo franjas angostas pegadas al borde, de otro color que el papel. */
  /** Lo oscuro que quedó en las orillas de la hoja ya limpia (la sombra de una esquina doblada, franjas de la
      mesa o tela): se pinta del color del papel. Solo manchas pegadas (o casi) al borde que no parecen texto:
      franjas largas y delgadas a lo largo de un borde, o manchas grandes metidas en una esquina. */
  S.cleanBorderBlobs = function (cv, src, out) {
    const W = out.cols, H = out.rows, ch = out.channels(), od = out.data, N = W * H, S0 = Math.min(W, H);
    const g = new cv.Mat(); if (ch === 1) out.copyTo(g); else cv.cvtColor(out, g, ch === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    const gd = g.data, hist = new Uint32Array(256); for (let i = 0; i < N; i++) hist[gd[i]]++;
    let paper = 255, acc = 0; for (let t = 255; t >= 0; t--) { acc += hist[t]; if (acc >= N * 0.4) { paper = t; break; } }
    if (paper < 170) { g.delete(); return false; }                  // el papel no quedó claro: no se toca
    const m = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), md = m.data, thr = paper - 60;
    for (let i = 0; i < N; i++) if (gd[i] < thr) md[i] = 255;
    g.delete();
    const l = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat(), n = cv.connectedComponentsWithStats(m, l, st, ce, 8);
    const kill = new Uint8Array(n); let any = false;
    const tol = Math.max(2, S0 * 0.012), cbx = 0.22;
    for (let i = 1; i < n; i++) {
      const x = st.intAt(i, 0), y = st.intAt(i, 1), w = st.intAt(i, 2), h = st.intAt(i, 3), a = st.intAt(i, 4);
      const tl = x <= tol, tr = x + w >= W - tol, tt = y <= tol, tb = y + h >= H - tol;
      if (!(tl || tr || tt || tb) || a < 6 || a > N * 0.06) continue;
      // franja delgada y larga pegada a un borde
      // (que cubra casi todo su largo en la orilla misma: un renglón cortado por la orilla solo la toca a ratos)
      const L0 = l.data32S, edgeCov = (vert, side) => {
        let hit = 0; const len = vert ? h : w;
        for (let t = 0; t < len; t++) {
          let f = false;
          for (let k = 0; k < 3 && !f; k++) {
            const xx = vert ? (side ? W - 1 - k : k) : x + t, yy = vert ? y + t : (side ? H - 1 - k : k);
            if (L0[yy * W + xx] === i) f = true;
          }
          if (f) hit++;
        }
        return hit / Math.max(1, len);
      };
      const stripV = (tl || tr) && w <= W * 0.035 && h >= H * 0.05 && edgeCov(true, tr && !tl) >= 0.7;
      const stripH = (tt || tb) && h <= H * 0.035 && w >= W * 0.05 && edgeCov(false, tb && !tt) >= 0.7;
      // mancha grande dentro de una esquina (no una letra suelta)
      const inCx = x + w <= W * cbx || x >= W * (1 - cbx), inCy = y + h <= H * cbx || y >= H * (1 - cbx);
      const corner = inCx && inCy && Math.max(w, h) >= S0 * 0.06;
      if (stripV || stripH || corner) kill[i] = 1;
    }
    // un logo o sello de color pegado a la orilla no es fondo: solo se quita lo gris u oscuro sin color
    if (ch >= 3) {
      const L1 = l.data32S, sc = new Float64Array(n), cn = new Uint32Array(n);
      for (let p = 0; p < N; p += 2) { const q = L1[p]; if (!kill[q]) continue; const j = p * ch, r = od[j], g2 = od[j + 1], b2 = od[j + 2]; sc[q] += Math.max(r, g2, b2) - Math.min(r, g2, b2); cn[q]++; }
      for (let q = 1; q < n; q++) if (kill[q] && cn[q] && sc[q] / cn[q] > 28) kill[q] = 0;
    }
    for (let q = 1; q < n; q++) if (kill[q]) { any = true; break; }
    if (any) {
      const L = l.data32S, k2 = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), kd = k2.data;
      for (let i = 0; i < N; i++) if (kill[L[i]]) kd[i] = 255;
      // un poco más ancho que la mancha, para no dejar su orilla gris
      const ker = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)); cv.dilate(k2, k2, ker); ker.delete();
      // color del papel: mediana de lo claro
      const hs = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)], C = Math.min(ch, 3); let cnt = 0;
      for (let i = 0; i < N; i += 5) { const j = i * ch; let v = 0; for (let q = 0; q < C; q++) v += od[j + q]; if (v / C >= paper - 8) { for (let q = 0; q < C; q++) hs[q][od[j + q]]++; cnt++; } }
      const med = h3 => { let s = 0; for (let t = 0; t < 256; t++) { s += h3[t]; if (s >= cnt / 2) return t; } return 255; };
      const pv = [0, 1, 2].map(q => cnt ? med(hs[q]) : 255);
      for (let i = 0; i < N; i++) if (kd[i]) { const j = i * ch; for (let q = 0; q < C; q++) od[j + q] = pv[q]; }
      k2.delete();
    }
    [m, l, st, ce].forEach(x => x.delete());
    return any;
  };
  S.cleanEdges = function (cv, rgb) {
    const W = rgb.cols, H = rgb.rows, d = rgb.data, ch = rgb.channels();
    const band = Math.max(4, Math.round(Math.min(W, H) * 0.065));
    const px = (x, y) => (y * W + x) * ch;
    let n = 0;
    for (let side = 0; side < 4; side++) {
      const len = side % 2 ? H : W;
      // punto del lado: t a lo largo, k hacia adentro
      const at = (t, k) => side === 0 ? px(t, k) : side === 1 ? px(W - 1 - k, t) : side === 2 ? px(t, H - 1 - k) : px(k, t);
      // color del papel de este lado (un poco hacia adentro)
      const s0 = [], s1 = [], s2 = [];
      const g3 = ch >= 3;
      for (let t = 0; t < len; t += 3) { const i = at(t, Math.round(band * 1.6)); s0.push(d[i]); s1.push(g3 ? d[i + 1] : d[i]); s2.push(g3 ? d[i + 2] : d[i]); }
      const med = a => a.sort((x, y) => x - y)[a.length >> 1];
      const ref = [med(s0), med(s1), med(s2)], refL = ref[0] + ref[1] + ref[2];
      if (refL < 3 * 120) continue;                       // el papel de este lado no es claro: no se toca
      const run = new Int16Array(len); let dark = 0;
      for (let t = 0; t < len; t++) {
        let s = 0, e = at(t, 0), eL = (g3 ? d[e] + d[e + 1] + d[e + 2] : 3 * d[e]);
        while (s < 3 && refL - eL < 3 * 45) { s++; e = at(t, s); eL = (g3 ? d[e] + d[e + 1] + d[e + 2] : 3 * d[e]); }   // 1–2 px claros en la orilla no la salvan
        if (refL - eL < 3 * 45) continue;                  // la orilla no es más oscura que el papel
        let k = s;
        while (k < band) { const i = at(t, k), L = g3 ? d[i] + d[i + 1] + d[i + 2] : 3 * d[i]; if (refL - L < 3 * 30 || Math.abs(L - eL) > 3 * 50) break; k++; }
        if (k >= band) continue;                           // no termina dentro de la franja: es contenido
        run[t] = k; if (k) dark++;
      }
      if (dark < len * 0.08) continue;                     // un puntito suelto no es una orilla
      for (let t = 0; t < len; t++) for (let k = 0; k < run[t] + (run[t] ? 1 : 0) && k < band; k++) { const i = at(t, k); d[i] = ref[0]; if (g3) { d[i + 1] = ref[1]; d[i + 2] = ref[2]; } n++; }
    }
    return n > 0;
  };

  /** Contorno de un objeto de cualquier forma (círculo, etiqueta, pieza): n puntos 0..1, o null. */
  S.contour = function (cv, src, n = 24) {
    const s = Math.min(1, 640 / Math.max(src.cols, src.rows));
    const sm = new cv.Mat(); cv.resize(src, sm, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    const g = new cv.Mat(); cv.cvtColor(sm, g, sm.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    cv.GaussianBlur(g, g, new cv.Size(5, 5), 0);
    const e = new cv.Mat(); cv.Canny(g, e, 40, 120);
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7));
    cv.morphologyEx(e, e, cv.MORPH_CLOSE, k); cv.dilate(e, e, k);
    const cs = new cv.MatVector(), hi = new cv.Mat();
    cv.findContours(e, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    let best = null, ba = sm.cols * sm.rows * 0.04;
    for (let i = 0; i < cs.size(); i++) { const c = cs.get(i), a = cv.contourArea(c); if (a > ba && a < sm.cols * sm.rows * 0.97) { ba = a; best = Array.from(c.data32S); } c.delete(); }
    const SW = sm.cols, SH = sm.rows;
    del(sm, g, e, k, cs, hi);
    if (!best) return null;
    // remuestreo uniforme por el perímetro
    const P = []; for (let i = 0; i < best.length; i += 2) P.push([best[i], best[i + 1]]);
    const L = [0]; for (let i = 1; i <= P.length; i++) { const a = P[i - 1], b = P[i % P.length]; L.push(L[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1])); }
    const T = L[L.length - 1], out = [];
    let j = 0;
    for (let q = 0; q < n; q++) {
      const t = T * q / n; while (L[j + 1] < t) j++;
      const a = P[j], b = P[(j + 1) % P.length], f = (t - L[j]) / Math.max(1e-6, L[j + 1] - L[j]);
      out.push((a[0] + (b[0] - a[0]) * f) / SW, (a[1] + (b[1] - a[1]) * f) / SH);
    }
    return out;
  };

  /** Recorte de forma libre: lo de afuera del contorno queda blanco. shape: [x,y,…] 0..1 */
  S.shapeCrop = function (cv, src, shape) {
    const W = src.cols, H = src.rows, xs = [], ys = [];
    for (let i = 0; i < shape.length; i += 2) { xs.push(shape[i] * W); ys.push(shape[i + 1] * H); }
    const x0 = Math.max(0, Math.floor(Math.min(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const x1 = Math.min(W, Math.ceil(Math.max(...xs))), y1 = Math.min(H, Math.ceil(Math.max(...ys)));
    const w = Math.max(4, x1 - x0), h = Math.max(4, y1 - y0);
    const roi = src.roi(new cv.Rect(x0, y0, Math.min(w, W - x0), Math.min(h, H - y0)));
    const out = roi.clone(); roi.delete();
    const mask = new cv.Mat(out.rows, out.cols, cv.CV_8U, new cv.Scalar(0));
    const pts = cv.matFromArray(xs.length, 1, cv.CV_32SC2, xs.flatMap((x, i) => [Math.round(x - x0), Math.round(ys[i] - y0)]));
    const pv = new cv.MatVector(); pv.push_back(pts);
    cv.fillPoly(mask, pv, new cv.Scalar(255), cv.LINE_AA);
    cv.GaussianBlur(mask, mask, new cv.Size(3, 3), 0);
    // mezcla suave con blanco en el borde
    const od = out.data, md = mask.data, ch = out.channels();
    for (let i = 0; i < md.length; i++) { const a = md[i] / 255; if (a < 1) for (let c = 0; c < 3; c++) od[i * ch + c] = Math.round(od[i * ch + c] * a + 255 * (1 - a)); }
    del(mask, pts, pv);
    if (S.MAX_SIDE && Math.max(out.cols, out.rows) > S.MAX_SIDE) { const f = S.fit(cv, out, S.MAX_SIDE); out.delete(); return f; }
    return out;
  };

  /** Fotos viejas o borrosas: quita polvo y grano, recupera el color desteñido, da contraste local y nitidez. k: 0..1 */
  S.restorePhoto = function (cv, src, k = 1) {
    const rgb = toRGB(cv, src);
    // 1) polvo y grano (sin borrar los bordes)
    const den = new cv.Mat(); cv.medianBlur(rgb, den, 3);
    const bil = new cv.Mat(); cv.bilateralFilter(den, bil, 7, 35 * k + 10, 7, cv.BORDER_DEFAULT); den.delete();
    // 2) color desteñido: cada canal se estira entre sus percentiles (también corrige el tinte amarillo o rojo)
    const N = bil.rows * bil.cols, d = bil.data;
    for (let ch = 0; ch < 3; ch++) {
      const h = new Float64Array(256); for (let i = ch; i < d.length; i += 3) h[d[i]]++;
      const lo = percentile(h, N, 0.6), hi = Math.max(lo + 30, percentile(h, N, 99.4));
      const lut = new Uint8Array(256); for (let v = 0; v < 256; v++) { const t = (v - lo) / (hi - lo) * 255; lut[v] = Math.max(0, Math.min(255, Math.round(v + (t - v) * k))); }
      for (let i = ch; i < d.length; i += 3) d[i] = lut[d[i]];
    }
    // 3) contraste local suave en la luz y un poco más de color
    const lab = new cv.Mat(); cv.cvtColor(bil, lab, cv.COLOR_RGB2Lab); bil.delete();
    const parts = new cv.MatVector(); cv.split(lab, parts);
    const L = parts.get(0), A = parts.get(1), B = parts.get(2);
    const cl = new cv.CLAHE(1.6 * k + 0.4, new cv.Size(8, 8)); cl.apply(L, L); cl.delete();
    const sat = 1 + 0.18 * k; A.convertTo(A, -1, sat, -128 * (sat - 1)); B.convertTo(B, -1, sat, -128 * (sat - 1));
    const mv = new cv.MatVector(); mv.push_back(L); mv.push_back(A); mv.push_back(B); cv.merge(mv, lab);
    const out = new cv.Mat(); cv.cvtColor(lab, out, cv.COLOR_Lab2RGB);
    del(lab, parts, L, A, B, mv);
    // 4) nitidez para lo borroso
    sharpen(cv, out, 0.9 * k);
    return out;
  };

  /** Libro abierto: posición del lomo (0..1 a lo ancho) si la foto tiene dos páginas, o null. */
  S.findGutter = function (cv, src) {
    const g0 = toGray(cv, src), s = Math.min(1, 700 / g0.cols), g = new cv.Mat();
    cv.resize(g0, g, new cv.Size(0, 0), s, s, cv.INTER_AREA); g0.delete();
    const W = g.cols, H = g.rows, d = g.data;
    if (W < H * 1.15) { g.delete(); return null; }          // una página sola es más alta que ancha
    const col = new Float64Array(W);
    for (let x = 0; x < W; x++) { let t = 0; for (let y = Math.round(H * 0.1); y < H * 0.9; y++) t += d[y * W + x]; col[x] = t / (H * 0.8); }
    g.delete();
    const sm = new Float64Array(W), r = Math.max(2, Math.round(W / 120));
    for (let x = 0; x < W; x++) { let t = 0, n = 0; for (let k = -r; k <= r; k++) { const q = x + k; if (q >= 0 && q < W) { t += col[q]; n++; } } sm[x] = t / n; }
    let best = -1, bv = 1e9;
    for (let x = Math.round(W * 0.35); x < W * 0.65; x++) if (sm[x] < bv) { bv = sm[x]; best = x; }
    const sorted = Array.from(sm).sort((a, b) => a - b), med = sorted[sorted.length >> 1];
    if (best < 0 || (med - bv) / med < 0.05) return null;     // sin sombra del lomo
    return best / W;
  };

  /** Voltea en espejo (horizontal). */
  S.mirror = function (cv, m) { cv.flip(m, m, 1); };

  /** Quita trazos de tinta azul o roja (bolígrafo, sellos de color) y deja la letra impresa. */
  S.removeInk = function (cv, src) {
    const rgb = toRGB(cv, src);
    const hsv = new cv.Mat();
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const d = hsv.data, out = rgb.data, n = rgb.rows * rgb.cols;
    // color del papel: lo más claro y menos saturado
    let pr = 0, pg = 0, pb = 0, pc = 0;
    for (let i = 0; i < n; i += 7) if (d[3 * i + 1] < 40 && d[3 * i + 2] > 170) { pr += out[3 * i]; pg += out[3 * i + 1]; pb += out[3 * i + 2]; pc++; }
    const paper = pc ? [pr / pc, pg / pc, pb / pc] : [255, 255, 255];
    // máscara de la tinta, engrosada para llevarse también el borde suave del trazo
    const mask = cv.Mat.zeros(rgb.rows, rgb.cols, cv.CV_8UC1), md = mask.data;
    for (let i = 0; i < n; i++) {
      const hh = d[3 * i], ss = d[3 * i + 1], vv = d[3 * i + 2];
      const blue = hh >= 95 && hh <= 135, red = hh <= 10 || hh >= 165;
      if (ss > 40 && vv > 45 && (blue || red)) md[i] = 255;
    }
    hsv.delete();
    const k = Math.max(3, Math.round(Math.min(rgb.cols, rgb.rows) / 400) * 2 + 1);
    const ker = cv.Mat.ones(k, k, cv.CV_8U);
    cv.dilate(mask, mask, ker);
    rgb.setTo(new cv.Scalar(paper[0], paper[1], paper[2]), mask);
    del(mask, ker);
    return rgb;
  };

  /* ---------- PDF propio ---------- */

  /** Ancho, alto y componentes del encabezado SOF de un JPG. */
  S.jpegInfo = function (b) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8], c: b[i + 9] };
      }
      i += 2 + len;
    }
    throw new Error('JPG inválido');
  };

  /** Empaqueta a 1 bit (blanco = 1). px: valores de gris, o RGBA con stride 4. */
  S.packBits = function (px, w, h, stride) {
    const rb = (w + 7) >> 3;
    const out = new Uint8Array(rb * h);
    for (let y = 0; y < h; y++) {
      const row = y * w, dst = y * rb;
      for (let x = 0; x < w; x++) {
        if (px[(row + x) * stride] > 127) out[dst + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return out;
  };

  S.deflate = async function (u8) {
    if (typeof CompressionStream === 'undefined') return null; // navegador viejo: se guarda sin comprimir
    const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };

  S.PAPER = { carta: [612, 792], a4: [595.28, 841.89] };

  const CARD_RATIO = 85.6 / 53.98;                    // tarjeta ISO ID-1 (DUI, licencia, tarjetas bancarias)
  const CARD_PT = [85.6 / 25.4 * 72, 53.98 / 25.4 * 72]; // su tamaño real en puntos
  /** ¿Tiene forma de tarjeta? (tolerancia para recortes imperfectos) */
  function cardLike(w, h) { const a = Math.max(w, h) / Math.min(w, h); return a > CARD_RATIO * 0.86 && a < CARD_RATIO * 1.14; }
  S.cardLike = cardLike;

  /** Proporción con que se dibuja cada escaneo. Las tarjetas se corrigen a su forma exacta. */
  function shapes(group) {
    const r = group.map(im => cardLike(im.w, im.h) ? (im.w >= im.h ? CARD_RATIO : 1 / CARD_RATIO) : im.w / im.h);
    // si todos tienen forma parecida, se dibujan exactamente del mismo tamaño
    const mx = Math.max(...r), mn = Math.min(...r);
    if (mx / mn <= 1.18) { const avg = r.reduce((x, y) => x + y, 0) / r.length; return r.map(() => avg); }
    return r;
  }

  /** Reparte las imágenes de una hoja: prueba cada número de columnas y se queda con la que
      deja las imágenes más grandes. Todas las de forma parecida comparten la misma escala.
      scale: 'fill' (lo más grande posible), 'real' (tarjetas a tamaño real) o un número 0.1–1
      (porcentaje del tamaño máximo, centrado). Rectángulos en puntos, origen abajo a la izquierda. */
  function layoutSheet(group, pw, ph, margin, gap, scale) {
    const n = group.length, aw = pw - 2 * margin, ah = ph - 2 * margin;
    const r = shapes(group);
    const allCards = group.every(im => cardLike(im.w, im.h));
    if (scale === 'real' && allCards) {
      // Como una fotocopia: tarjetas a tamaño real, juntas y centradas en la parte de arriba
      const g = 24;
      const dims = r.map(a => a >= 1 ? CARD_PT : [CARD_PT[1], CARD_PT[0]]);
      const cw = Math.max(...dims.map(d => d[0])), ch = Math.max(...dims.map(d => d[1]));
      const top = n === 1 ? (ph - ch) / 2 : 72; // una sola: centrada
      // 2 tarjetas: una encima de otra (frente y reverso), como se fotocopia un DUI
      const cols = n <= 2 ? 1 : Math.max(1, Math.min(n, Math.floor((aw + g) / (cw + g))));
      const rows = Math.ceil(n / cols);
      if (top + rows * ch + (rows - 1) * g <= ph - margin) {
        const used = Math.min(n, cols);
        const x0 = (pw - (used * cw + (used - 1) * g)) / 2;
        return dims.map(([w, h], i) => {
          const row = Math.floor(i / cols), c = i % cols;
          const x = x0 + c * (cw + g) + (cw - w) / 2, yTop = top + row * (ch + g) + (ch - h) / 2;
          return { x, y: ph - yTop - h, w, h };
        });
      }
    }
    const k = typeof scale === 'number' ? Math.min(1, Math.max(0.1, scale)) : 1;
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const cw = (aw - gap * (cols - 1)) / cols, ch = (ah - gap * (rows - 1)) / rows;
      if (cw <= 0 || ch <= 0) continue;
      const common = Math.min(...r.map(a => Math.min(cw / a, ch))); // misma altura para todas
      let area = 0;
      const rects = r.map((a, i) => {
        const h = common * k, w = h * a;
        area += w * h;
        const row = Math.floor(i / cols), c = i % cols;
        const x = margin + c * (cw + gap) + (cw - w) / 2;
        const yTop = margin + row * (ch + gap) + (ch - h) / 2;
        return { x, y: ph - yTop - h, w, h };
      });
      if (!best || area > best.area + 1e-6) best = { area, rects };
    }
    return best.rects;
  }

  /** Plan del PDF a partir de las medidas de cada escaneo ([{w, h}]):
      [{pw, ph, rects: [{x, y, w, h, i}]}]. Sirve para el PDF y para la vista previa. */
  S.plan = function (dims, opts) {
    opts = opts || {};
    const per = opts.perSheet === 0 ? dims.length : Math.max(1, opts.perSheet || 1);
    const paper = per > 1 && opts.paper === 'ajustada' ? 'carta' : (opts.paper || 'ajustada');
    const scale = opts.scale === undefined ? 'fill' : opts.scale;
    const sheets = [];
    for (let s = 0; s < dims.length; s += per) {
      const group = dims.slice(s, s + per);
      let pw, ph, rects;
      if (opts.exact) {
        // página de tamaño exacto (puntos), imagen a página completa: para imprimir a tamaño real
        [pw, ph] = opts.exact;
        rects = [{ x: 0, y: 0, w: pw, h: ph }];
      } else if (paper === 'ajustada') {
        // la página toma la forma del escaneo (las tarjetas, su proporción exacta)
        const a = shapes(group)[0];
        pw = a >= 1 ? 842 : 842 * a; ph = a >= 1 ? 842 / a : 842;
        rects = [{ x: 0, y: 0, w: pw, h: ph }];
      } else {
        [pw, ph] = S.PAPER[paper] || S.PAPER.carta;
        rects = layoutSheet(group, pw, ph, 28, 14, scale);
      }
      sheets.push({ pw, ph, rects: rects.map((r, k) => Object.assign(r, { i: s + k })) });
    }
    return sheets;
  };

  /**
   * imgs: [{data, w, h, cs:'/DeviceRGB'|'/DeviceGray', bpc, filter:'/DCTDecode'|'/FlateDecode'|null}]
   * opts.perSheet: 1, 2, 4 o 0 (= todas en una hoja)
   * opts.paper: 'ajustada' (la hoja toma la forma de cada escaneo), 'carta' o 'a4'
   * opts.scale: 'fill' (toda la hoja), 'real' (tarjetas a tamaño real) o 0.1–1 (centrado a ese tamaño)
   * Las imágenes nunca se recomprimen: varias en una hoja solo se colocan con distinta escala.
   */
  /** Texto para un string de PDF (WinAnsi): acentos y ñ con escapes octales; lo demás, «?». */
  function pdfStr(t) {
    let o = '';
    const plain = String(t).replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u2026/g, '...');
    for (const ch of plain) {
      let c = ch.codePointAt(0);
      if (c > 255 || (c > 126 && c < 160)) c = 63;
      if (c === 40 || c === 41 || c === 92) o += '\\' + String.fromCharCode(c);
      else if (c < 32 || c > 126) o += '\\' + c.toString(8).padStart(3, '0');
      else o += String.fromCharCode(c);
    }
    return o;
  }

  /** Capa de texto invisible (OCR) sobre una imagen: el PDF se puede buscar y copiar.
      lines: [[texto, x, y, ancho, alto]] en fracciones de la imagen (origen arriba a la izquierda). */
  function textLayer(lines, r) {
    const out = ['BT', '3 Tr'];
    for (const [t, x, y, w, h] of lines) {
      const s = String(t || '').trim();
      if (!s || !(w > 0) || !(h > 0)) continue;
      const fs = Math.max(1, h * r.h * 0.82);
      const lw = w * r.w;
      const natural = s.length * 0.52 * fs;               // ancho aproximado en Helvetica
      const tz = Math.min(400, Math.max(20, 100 * lw / natural));
      const px = r.x + x * r.w, py = r.y + (1 - y - h) * r.h + h * r.h * 0.2;
      out.push(`/F1 ${fs.toFixed(2)} Tf ${tz.toFixed(1)} Tz 1 0 0 1 ${px.toFixed(2)} ${py.toFixed(2)} Tm (${pdfStr(s)}) Tj`);
    }
    out.push('ET');
    return out.join('\n');
  }

  /** Marca de agua: texto en diagonal, repetido y semitransparente (vector, no toca la imagen). */
  function watermarkOps(wm, pw, ph) {
    const t = String(wm.text).trim().slice(0, 60);
    const ang = Math.atan2(ph, pw), cs = Math.cos(ang), sn = Math.sin(ang);
    const diag = Math.hypot(pw, ph);
    const fs = Math.max(10, Math.min(120, diag * 0.55 / (t.length * 0.55)));
    const w = t.length * 0.55 * fs;
    const col = wm.color === 'red' ? '0.8 0.1 0.1' : wm.color === 'blue' ? '0.1 0.25 0.75' : '0.3 0.3 0.3';
    const out = ['q /GS1 gs ' + col + ' rg BT'];
    const rows = wm.repeat === false ? [0] : [-0.33, 0, 0.33];
    for (const k of rows) {
      // centro de cada renglón, desplazado en perpendicular a la diagonal
      const cx = pw / 2 - sn * k * diag * 0.5, cy = ph / 2 + cs * k * diag * 0.5;
      const x = cx - cs * w / 2 + sn * fs * 0.35, y = cy - sn * w / 2 - cs * fs * 0.35;
      out.push(`/F1 ${fs.toFixed(1)} Tf ${cs.toFixed(4)} ${sn.toFixed(4)} ${(-sn).toFixed(4)} ${cs.toFixed(4)} ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfStr(t)}) Tj`);
    }
    out.push('ET Q');
    return out.join('\n');
  }

  /* ---------- Cifrado del PDF (contraseña de apertura, AES-128, estándar PDF 1.6) ---------- */
  function md5(bytes) {
    const K = new Int32Array(64), R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    const n = bytes.length, total = ((n + 8) >> 6) + 1, w = new Int32Array(total * 16);
    for (let i = 0; i < n; i++) w[i >> 2] |= bytes[i] << ((i % 4) * 8);
    w[n >> 2] |= 0x80 << ((n % 4) * 8);
    w[total * 16 - 2] = n * 8; w[total * 16 - 1] = Math.floor(n / 536870912);
    let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    for (let o = 0; o < w.length; o += 16) {
      let a = a0, b = b0, c = c0, d = d0;
      for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (b & c) | (~b & d); g = i; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        const t = d; d = c; c = b;
        const x = (a + f + K[i] + w[o + g]) | 0, s = R[(i >> 4) * 4 + (i % 4)];
        b = (b + ((x << s) | (x >>> (32 - s)))) | 0; a = t;
      }
      a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
    }
    const out = new Uint8Array(16);
    [a0, b0, c0, d0].forEach((v, i) => { for (let k = 0; k < 4; k++) out[i * 4 + k] = (v >>> (8 * k)) & 255; });
    return out;
  }
  function rc4(key, data) {
    const s = new Uint8Array(256); for (let i = 0; i < 256; i++) s[i] = i;
    for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
    const out = new Uint8Array(data.length);
    for (let k = 0, i = 0, j = 0; k < data.length; k++) { i = (i + 1) & 255; j = (j + s[i]) & 255; [s[i], s[j]] = [s[j], s[i]]; out[k] = data[k] ^ s[(s[i] + s[j]) & 255]; }
    return out;
  }
  // AES-128 (solo cifrado, modo CBC)
  const SBOX = (() => {
    const s = new Uint8Array(256), p = new Uint8Array(256), l = new Uint8Array(256);
    for (let i = 0, x = 1; i < 255; i++) { p[i] = x; l[x] = i; x ^= (x << 1) ^ (x & 0x80 ? 0x1b : 0); x &= 255; }
    for (let i = 0; i < 256; i++) {
      let x = i ? p[(255 - l[i]) % 255] : 0, y = x;
      for (let k = 0; k < 4; k++) { y = ((y << 1) | (y >> 7)) & 255; x ^= y; }
      s[i] = x ^ 0x63;
    }
    return s;
  })();
  const xt = b => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 255;
  function aesKeys(key) {
    const w = new Uint8Array(176); w.set(key);
    for (let i = 16, rc = 1; i < 176; i += 4) {
      let t = w.slice(i - 4, i);
      if (i % 16 === 0) { t = new Uint8Array([SBOX[t[1]] ^ rc, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]]); rc = xt(rc); }
      for (let k = 0; k < 4; k++) w[i + k] = w[i - 16 + k] ^ t[k];
    }
    return w;
  }
  function aesBlock(w, b) {
    let s = b.slice();
    for (let k = 0; k < 16; k++) s[k] ^= w[k];
    for (let r = 1; r <= 10; r++) {
      const t = new Uint8Array(16);
      for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) t[c * 4 + row] = SBOX[s[((c + row) % 4) * 4 + row]];
      if (r < 10) for (let c = 0; c < 4; c++) {
        const a0 = t[c * 4], a1 = t[c * 4 + 1], a2 = t[c * 4 + 2], a3 = t[c * 4 + 3], x = a0 ^ a1 ^ a2 ^ a3;
        t[c * 4] ^= x ^ xt(a0 ^ a1); t[c * 4 + 1] ^= x ^ xt(a1 ^ a2); t[c * 4 + 2] ^= x ^ xt(a2 ^ a3); t[c * 4 + 3] ^= x ^ xt(a3 ^ a0);
      }
      for (let k = 0; k < 16; k++) t[k] ^= w[r * 16 + k];
      s = t;
    }
    return s;
  }
  function rand(n) { const b = new Uint8Array(n); (globalThis.crypto || root.crypto).getRandomValues(b); return b; }
  function aesCbc(key, data) {
    const w = aesKeys(key), iv = rand(16), pad = 16 - (data.length % 16);
    const out = new Uint8Array(16 + data.length + pad); out.set(iv);
    let prev = iv;
    for (let o = 0; o < data.length + pad; o += 16) {
      const b = new Uint8Array(16);
      for (let k = 0; k < 16; k++) { const i = o + k; b[k] = (i < data.length ? data[i] : pad) ^ prev[k]; }
      prev = aesBlock(w, b); out.set(prev, 16 + o);
    }
    return out;
  }
  S._aes = (key, block) => aesBlock(aesKeys(key), block); S._md5 = md5; S._rc4 = (k, d) => rc4(k, d);
  S.makeEncryption = pw => makeEncryption(pw); S.padPw = pw => padPw(pw); S.PADPW = () => PADPW;
  const PADPW = new Uint8Array([0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08, 0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A]);
  function padPw(pw) {
    const out = new Uint8Array(32); let n = 0;
    for (const ch of String(pw).normalize('NFC')) { if (n >= 32) break; const c = ch.codePointAt(0); out[n++] = c < 256 ? c : 63; }
    out.set(PADPW.subarray(0, 32 - n), n);
    return out;
  }
  const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  /** Prepara el cifrado R4/AESV2: devuelve diccionario, ID y la función para cifrar cada flujo. */
  function makeEncryption(userPw) {
    const id = rand(16), P = -4; // todos los permisos; la contraseña protege la apertura
    let h = md5(padPw(hex(rand(16)))); // contraseña de propietario aleatoria
    for (let i = 0; i < 50; i++) h = md5(h);
    let O = rc4(h, padPw(userPw));
    for (let i = 1; i <= 19; i++) O = rc4(h.map(b => b ^ i), O);
    const pb = new Uint8Array([P & 255, (P >> 8) & 255, (P >> 16) & 255, (P >>> 24) & 255]);
    let key = md5(cat(padPw(userPw), O, pb, id));
    for (let i = 0; i < 50; i++) key = md5(key);
    let U = rc4(key, md5(cat(PADPW, id)));
    for (let i = 1; i <= 19; i++) U = rc4(key.map(b => b ^ i), U);
    U = cat(U, new Uint8Array(16));
    return {
      id: hex(id),
      dict: `<< /Filter /Standard /V 4 /R 4 /Length 128 /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV2 /Length 16 >> >> /StmF /StdCF /StrF /StdCF /O <${hex(O)}> /U <${hex(U)}> /P ${P} >>`,
      stream: (num, data, gen = 0) => aesCbc(md5(cat(key, new Uint8Array([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]), new Uint8Array([0x73, 0x41, 0x6c, 0x54]))), data)
    };
  }

  S.buildPdf = function (imgs, opts) {
    const sheets = S.plan(imgs.map(im => ({ w: im.w, h: im.h })), opts);
    const withText = !!(opts && opts.textLayer) && imgs.some(im => im.lines && im.lines.length);
    const wm = opts && opts.watermark && String(opts.watermark.text || '').trim() ? opts.watermark : null;
    const enc = new TextEncoder();
    const parts = [];
    let pos = 0;
    const off = [];
    const put = x => { const u = typeof x === 'string' ? enc.encode(x) : x; parts.push(u); pos += u.length; };
    const num = v => v.toFixed(2);
    const pw = opts && opts.password ? String(opts.password) : '';
    const E = pw ? makeEncryption(pw) : null;
    const sdata = (n, d) => E ? E.stream(n, d) : d;

    // Números de objeto: 1 catálogo, 2 páginas, 3 fuente, luego por hoja: página + contenido + sus imágenes
    let next = 5; // 4: transparencia de la marca de agua
    const objs = sheets.map(sh => ({ page: next++, content: next++, imgs: sh.rects.map(() => next++) }));
    const encObj = E ? next++ : 0;
    const total = next - 1;

    put('%PDF-1.4\n');
    put(new Uint8Array([37, 0xe2, 0xe3, 0xcf, 0xd3, 10]));
    off[1] = pos; put('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    off[3] = pos; put('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
    const op = wm ? Math.min(0.6, Math.max(0.05, +wm.opacity || 0.15)) : 0.15;
    off[4] = pos; put(`4 0 obj\n<< /Type /ExtGState /ca ${op.toFixed(2)} /CA ${op.toFixed(2)} >>\nendobj\n`);

    sheets.forEach((sh, si) => {
      const o = objs[si];
      const xo = sh.rects.map((_, k) => `/Im${k} ${o.imgs[k]} 0 R`).join(' ');
      off[o.page] = pos;
      const font = withText || wm ? ' /Font << /F1 3 0 R >>' : '';
      const gs = wm ? ' /ExtGState << /GS1 4 0 R >>' : '';
      put(`${o.page} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(sh.pw)} ${num(sh.ph)}] /Resources << /XObject << ${xo} >>${font}${gs} >> /Contents ${o.content} 0 R >>\nendobj\n`);
      const ops = sh.rects.map((r, k) => `q ${num(r.w)} 0 0 ${num(r.h)} ${num(r.x)} ${num(r.y)} cm /Im${k} Do Q`);
      if (withText) for (const r of sh.rects) { const im = imgs[r.i]; if (im.lines && im.lines.length) ops.push(textLayer(im.lines, r)); }
      if (wm) ops.push(watermarkOps(wm, sh.pw, sh.ph));
      const content = sdata(o.content, enc.encode(ops.join('\n')));
      off[o.content] = pos;
      put(`${o.content} 0 obj\n<< /Length ${content.length} >>\nstream\n`); put(content); put('\nendstream\nendobj\n');
      sh.rects.forEach((r, k) => {
        const im = imgs[r.i];
        off[o.imgs[k]] = pos;
        const data = sdata(o.imgs[k], im.data);
        put(`${o.imgs[k]} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${im.cs} /BitsPerComponent ${im.bpc} ${im.filter ? '/Filter ' + im.filter + ' ' : ''}/Length ${data.length} >>\nstream\n`);
        put(data); put('\nendstream\nendobj\n');
      });
    });

    off[2] = pos;
    put(`2 0 obj\n<< /Type /Pages /Kids [${objs.map(o => o.page + ' 0 R').join(' ')}] /Count ${objs.length} >>\nendobj\n`);
    if (E) { off[encObj] = pos; put(`${encObj} 0 obj\n${E.dict}\nendobj\n`); }
    const xref = pos;
    let x = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= total; i++) x += String(off[i]).padStart(10, '0') + ' 00000 n \n';
    put(x);
    const tr = E ? ` /Encrypt ${encObj} 0 R /ID [<${E.id}> <${E.id}>]` : '';
    put(`trailer\n<< /Size ${total + 1} /Root 1 0 R${tr} >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
  };

  /* ---------- ZIP sin compresión (copias de seguridad) ---------- */
  const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
  function crc32(b) { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
  S.crc32 = crc32;
  /** files: [{name, data: Uint8Array}] → Blob .zip */
  S.zip = function (files) {
    const te = new TextEncoder(), parts = [], cen = [];
    let off = 0;
    const d = new Date(), dt = ((d.getFullYear() - 1980) << 25) | ((d.getMonth() + 1) << 21) | (d.getDate() << 16) | (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    for (const f of files) {
      const nm = te.encode(f.name), data = f.data, crc = crc32(data);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint32(10, dt, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
      lh.setUint16(26, nm.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, nm, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint32(12, dt, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
      cen.push(ch.buffer, nm);
      off += 30 + nm.length + data.length;
    }
    const csize = cen.reduce((s, x) => s + x.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, csize, true); end.setUint32(16, off, true);
    return new Blob([...parts, ...cen, end.buffer], { type: 'application/zip' });
  };
  /** Lee un .zip sin compresión: Map nombre → {get: () => Promise<Uint8Array>} */
  S.unzip = async function (blob) {
    const buf = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
    const tailLen = Math.min(blob.size, 65557), tail = await buf(blob.size - tailLen, blob.size);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 5 && tail[i + 3] === 6) { e = i; break; }
    if (e < 0) throw new Error('No es un archivo .zip válido');
    const ev = new DataView(tail.buffer, e);
    const n = ev.getUint16(10, true), csize = ev.getUint32(12, true), coff = ev.getUint32(16, true);
    const cd = await buf(coff, coff + csize), cv = new DataView(cd.buffer), td = new TextDecoder();
    const out = new Map();
    for (let p = 0, k = 0; k < n; k++) {
      if (cv.getUint32(p, true) !== 0x02014b50) throw new Error('Respaldo dañado');
      const method = cv.getUint16(p + 10, true), crc = cv.getUint32(p + 16, true), csz = cv.getUint32(p + 20, true), size = cv.getUint32(p + 24, true);
      const nl = cv.getUint16(p + 28, true), xl = cv.getUint16(p + 30, true), cl = cv.getUint16(p + 32, true), lo = cv.getUint32(p + 42, true);
      const name = td.decode(cd.subarray(p + 46, p + 46 + nl));
      out.set(name, {
        size, get: async () => {
          if (method !== 0 && method !== 8) throw new Error('Formato de archivo no compatible');
          const lh = new DataView((await buf(lo, lo + 30)).buffer);
          const start = lo + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
          let data = await buf(start, start + csz);
          if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
          if (crc32(data) !== crc) throw new Error('Archivo dañado: ' + name);
          return data;
        }
      });
      p += 46 + nl + xl + cl;
    }
    return out;
  };

  /* ---------- Office: Word, Excel y PowerPoint (sin librerías) ---------- */
  const xe = s => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const TE = new TextEncoder();
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  /** Agrupa las líneas del OCR ([texto,x,y,w,h] en fracciones) en párrafos, en orden de lectura. */
  S.paragraphs = function (lines) {
    if (!lines || !lines.length) return [];
    const fix = t => String(t).replace(/[\uF0B7\uF0A7\uF076\uF0D8\uF0FC\uF06E]/g, '•');
    // primero une lo que está en la misma fila (por ejemplo, etiqueta y valor)
    const raw = lines.map(l => ({ t: fix(l[0]), x: l[1], y: l[2], w: l[3], h: l[4], cy: l[2] + l[4] / 2 })).sort((a, b) => a.cy - b.cy);
    const L = [];
    for (const l of raw) {
      const r = L[L.length - 1];
      if (r && Math.abs(l.cy - r.cy) < Math.min(l.h, r.h) * 0.6) r.parts.push(l);
      else L.push({ cy: l.cy, h: l.h, parts: [l] });
    }
    for (const r of L) {
      r.parts.sort((a, b) => a.x - b.x);
      // partes separadas por un espacio grande van con tabulador; las pegadas, con espacio o juntas
      let t = r.parts[0].t;
      for (let k = 1; k < r.parts.length; k++) { const a = r.parts[k - 1], b = r.parts[k], gap = b.x - (a.x + a.w); t += gap > a.h * 1.2 ? '\t' : gap > a.h * 0.12 ? ' ' : ''; t += b.t; }
      r.t = t.replace(/•\s*\t/g, '• '); r.x = r.parts[0].x; r.y = Math.min(...r.parts.map(p => p.y)); r.h = Math.max(...r.parts.map(p => p.h));
      r.right = Math.max(...r.parts.map(p => p.x + p.w));
    }
    const hs = L.map(l => l.h).sort((a, b) => a - b), mh = hs[hs.length >> 1] || 0.02;
    const maxRight = Math.max(...L.map(l => l.right));
    const out = []; let cur = null, prev = null;
    for (const l of L) {
      const gap = prev ? l.y - (prev.y + prev.h) : 0;
      const brk = !cur || gap > mh * 0.75
        || /\t/.test(l.t) || /\t/.test(prev.t)                           // filas de tabla
        || Math.abs(l.h - prev.h) > 0.12 * Math.max(l.h, prev.h)          // cambia el tamaño: título
        || /^([•▪◦·\-–]|\(?\d{1,2}[.)]\s|[a-z][.)]\s)/.test(l.t)        // viñeta o número
        || Math.abs(l.x - prev.x) > 0.06                                  // sangría distinta
        || (prev.right < maxRight - 0.12 && /[.:;!?»”")]$/.test(prev.t))  // renglón corto que termina en punto
        || (/[.:;!?]$/.test(prev.t) && gap > mh * 0.35);
      if (brk) { cur = []; out.push(cur); }
      cur.push(l.t); prev = l;
    }
    return out.map(p => p.join(' ').replace(/ +/g, ' ').replace(/ ?\t ?/g, '\t').replace(/(\w)- (\w)/g, '$1$2').trim()).filter(Boolean);
  };
  /** Convierte las líneas del OCR en filas y columnas (para Excel). */
  S.tableRows = function (lines) {
    if (!lines || !lines.length) return [];
    const L = lines.map(l => ({ t: String(l[0]).replace(/[\uF0B7\uF0A7\uF076\uF0D8\uF0FC\uF06E]/g, '•'), x: l[1], y: l[2], w: l[3], h: l[4], cy: l[2] + l[4] / 2 })).sort((a, b) => a.cy - b.cy);
    const rows = [];
    for (const l of L) {
      const r = rows[rows.length - 1];
      if (r && Math.abs(l.cy - r.cy) < Math.min(l.h, r.h) * 0.6) { r.items.push(l); r.cy = (r.cy * (r.items.length - 1) + l.cy) / r.items.length; r.h = Math.max(r.h, l.h); }
      else rows.push({ cy: l.cy, h: l.h, items: [l] });
    }
    // columnas: bordes izquierdos que se repiten en varias filas
    const xs = L.map(l => l.x).sort((a, b) => a - b), cols = [];
    for (const x of xs) { const c = cols[cols.length - 1]; if (c && x - c.max < 0.025) { c.max = x; c.n++; } else cols.push({ min: x, max: x, n: 1 }); }
    const starts = cols.filter(c => c.n >= 2 || cols.length < 4).map(c => c.min);
    if (!starts.length) starts.push(0);
    const colOf = x => { let k = 0; for (let i = 0; i < starts.length; i++) if (x >= starts[i] - 0.02) k = i; return k; };
    return rows.map(r => {
      const cells = new Array(starts.length).fill('');
      for (const it of r.items.sort((a, b) => a.x - b.x)) { const k = colOf(it.x); cells[k] = cells[k] ? cells[k] + ' ' + it.t : it.t; }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      return cells;
    }).filter(r => r.length);
  };
  const zipOf = files => S.zip(files.map(f => ({ name: f.name, data: typeof f.data === 'string' ? TE.encode(f.data) : f.data })));
  /** pages: [{title, paras:[texto], image?:{data,w,h}}] */
  S.docx = function (pages, opts = {}) {
    const media = [], rels = [];
    let body = '';
    const para = (t, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r>${String(t).split('\t').map(s => `<w:t xml:space="preserve">${xe(s)}</w:t>`).join('<w:tab/>')}</w:r></w:p>`;
    pages.forEach((p, i) => {
      if (i) body += '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
      if (p.title) body += para(p.title, 'Heading2');
      for (const t of p.paras) body += para(t);
      if (!p.paras.length && !p.image) body += para('(Sin texto en esta página)');
      if (p.image) {
        const id = 'rIdImg' + (media.length + 1), n = media.length + 1;
        media.push({ name: `word/media/image${n}.jpeg`, data: p.image.data });
        rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${n}.jpeg"/>`);
        const maxW = 6.0 * 914400, maxH = 8.5 * 914400, s = Math.min(maxW / p.image.w, maxH / p.image.h);
        const cx = Math.round(p.image.w * s), cy = Math.round(p.image.h * s);
        body += `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Página ${i + 1}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${n}" name="image${n}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
      }
    });
    const doc = X + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
    const styles = X + `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="es-SV"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="00704A"/><w:sz w:val="28"/></w:rPr></w:style></w:styles>`;
    return zipOf([
      { name: '[Content_Types].xml', data: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>' },
      { name: '_rels/.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>' },
      { name: 'docProps/core.xml', data: X + `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xe(opts.title || '')}</dc:title><dc:creator>Documenta</dc:creator></cp:coreProperties>` },
      { name: 'word/document.xml', data: doc },
      { name: 'word/styles.xml', data: styles },
      { name: 'word/_rels/document.xml.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' + rels.join('') + '</Relationships>' },
      ...media
    ]);
  };
  /** sheets: [{name, rows: [[celda]], header, types?: ['auto'|'text'|'number'|'date'], dec?: ',' o '.'}]
      Sin types: los números se guardan como números, pero los códigos (ceros a la izquierda o 12 dígitos o más)
      quedan como texto para que Excel no les quite los ceros ni los pase a notación científica. */
  S.xlsx = function (sheets) {
    const colName = i => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = (i - m - 1) / 26; } return s; };
    const sheetXml = (rows, head, types, dec) => {
      // sin formato elegido: fechas y números por columna; los códigos, texto; lo mezclado, celda por celda
      if (!types) types = S.guessTypes(rows, head, dec).map((t, j) => t === 'date' || t === 'number' ? t : (vs => vs.length && vs.filter(S.isCode).length >= vs.length / 2)(rows.slice(head ? 1 : 0).map(r => String(r[j] ?? '').trim()).filter(Boolean)) ? 'text' : 'auto');
      const widths = [];
      rows.forEach(r => r.forEach((c, j) => { widths[j] = Math.max(widths[j] || 8, Math.min(60, String(c).length + 2)); }));
      const cols = widths.length ? '<cols>' + widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>' : '';
      const data = rows.map((r, i) => `<row r="${i + 1}">` + r.map((c, j) => {
        const ref = colName(j) + (i + 1), v = String(c).trim();
        if (!v) return '';
        if (head && i === 0) return `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${xe(v)}</t></is></c>`;
        const ty = (types && types[j]) || 'auto', txt = (st) => `<c r="${ref}" t="inlineStr"${st ? ' s="2"' : ''}><is><t xml:space="preserve">${xe(v)}</t></is></c>`;
        if (ty === 'text') return txt(true);
        if (ty === 'date') { const d = S.parseDate(v); if (d != null) return `<c r="${ref}" s="${d % 1 ? 4 : 3}"><v>${d}</v></c>`; return txt(); }
        const n = S.parseNum(v, dec);
        if (n != null && (ty === 'number' || !S.isCode(v))) return `<c r="${ref}"><v>${n}</v></c>`;
        return txt(S.isCode(v));
      }).join('') + '</row>').join('');
      const frz = head ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
      return X + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${frz}${cols}<sheetData>${data}</sheetData></worksheet>`;
    };
    const names = sheets.map((s, i) => (s.name || 'Hoja ' + (i + 1)).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
    return zipOf([
      { name: '[Content_Types].xml', data: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>' },
      { name: '_rels/.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', data: X + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + names.map((n, i) => `<sheet name="${xe(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
      { name: 'xl/styles.xml', data: X + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B6B47"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>' },
      ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows, s.header, s.types, s.dec) }))
    ]);
  };

  /* ======================= Listas, Excel y documentos ======================= */
  /** Lee .xlsx (ya descomprimido con S.unzip) → [{name, rows:[[...]]}] */
  S.readXlsx = async function (z) {
    // las entradas del zip se leen con await e.get()
    const T = {};
    const keys = z instanceof Map ? [...z.keys()] : Object.keys(z);
    for (const k of keys) if (/^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(k)) {
      const e = z instanceof Map ? z.get(k) : z[k];
      const v = e && typeof e.get === 'function' ? await e.get() : e;
      T[k] = typeof v === 'string' ? v : new TextDecoder().decode(v);
    }
    const dec = n => T[n] || '';
    const un = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&');
    const ss = [...dec('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => un([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    const wb = dec('xl/workbook.xml'), rels = dec('xl/_rels/workbook.xml.rels');
    const sheets = [...wb.matchAll(/<sheet\b[^>]*?name="([^"]*)"[^>]*?r:id="([^"]*)"/g)].map(m => {
      const t = (rels.match(new RegExp(`Id="${m[2]}"[^>]*Target="([^"]*)"`)) || rels.match(new RegExp(`Target="([^"]*)"[^>]*Id="${m[2]}"`)) || [])[1] || '';
      return { name: un(m[1]), path: t ? 'xl/' + t.replace(/^\/?xl\//, '').replace(/^\//, '') : '' };
    });
    if (!sheets.length) for (const k of keys) if (/^xl\/worksheets\/sheet\d+\.xml$/.test(k)) sheets.push({ name: k.match(/sheet(\d+)/)[1], path: k });
    const col = s => { let n = 0; for (const ch of s) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
    // estilos de fecha: las fechas se guardan como número de serie; se pasan a dd/mm/aaaa
    const sty = dec('xl/styles.xml'), fmts = {};
    for (const m of sty.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) fmts[m[1]] = un(m[2]);
    const isDateFmt = id => { id = +id; if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return true; const f = fmts[id]; return !!f && /[dy]/i.test(f.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')) && !/^[#0.,%\s]*$/.test(f); };
    const xfs = ((sty.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || '').match(/<xf\b[^>]*>/g) || [];
    const dateXf = xfs.map(x => isDateFmt((x.match(/numFmtId="(\d+)"/) || [])[1] || 0));
    return sheets.map(s => {
      const xml = dec(s.path), rows = [];
      for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
        const rn = +((rm[1].match(/r="(\d+)"/) || [])[1] || rows.length + 1) - 1, row = [];
        for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const at = cm[1], inner = cm[2] || '', ref = (at.match(/r="([A-Z]+)\d+"/) || [])[1];
          const t = (at.match(/t="(\w+)"/) || [])[1], v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1], is = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('');
          const sIdx = +((at.match(/\bs="(\d+)"/) || [])[1] || 0);
          let val = t === 's' ? ss[+v] || '' : t === 'inlineStr' ? un(is) : t === 'b' ? (v === '1' ? 'VERDADERO' : 'FALSO') : un(v || '');
          if ((!t || t === 'n') && v != null && v !== '' && isFinite(+v)) val = dateXf[sIdx] ? S.serialToDate(+v) : String(+(+v).toPrecision(15));
          row[ref ? col(ref) : row.length] = val;
        }
        rows[rn] = Array.from(row, x => x ?? '');
      }
      return { name: s.name, rows: Array.from(rows, r => r || []) };
    });
  };
  /** ¿Es un código? (ceros a la izquierda, 12 dígitos o más, o muy largo): siempre texto */
  S.isCode = v => { v = String(v).trim(); return /^0\d/.test(v) && /^\d+$/.test(v) || /^\d{12,}$/.test(v) || /^\+?\d[\d -]{7,}\d$/.test(v) && /[ -]/.test(v) && !/^\d{1,3}( \d{3})+$/.test(v); };
  /** Número según el separador decimal (',' o '.'); acepta $, % y miles. Devuelve null si no es número. */
  S.parseNum = function (v, dec) {
    let s = String(v).trim().replace(/^\$\s?|\s?\$$/g, '').replace(/^\((.*)\)$/, '-$1');
    if (!s || s.length > 20) return null;
    const pct = /%$/.test(s); if (pct) s = s.slice(0, -1).trim();
    if (!dec) dec = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^-?\d+,\d{1,2}$/.test(s) ? ',' : '.';
    const th = dec === ',' ? '.' : ',';
    if (new RegExp(`^-?\\d{1,3}(\\${th}\\d{3})+(\\${dec}\\d+)?$`).test(s)) s = s.split(th).join('');
    if (dec === ',') s = s.replace(',', '.');
    if (!/^-?\d+(\.\d+)?$/.test(s) && !/^-?\.\d+$/.test(s)) return null;
    const n = +s; if (!isFinite(n)) return null;
    return pct ? +(n / 100).toPrecision(15) : n;
  };
  /** Fecha dd/mm/aaaa (o aaaa-mm-dd), con hora opcional → número de serie de Excel; null si no es fecha */
  S.parseDate = function (v) {
    const s = String(v).trim(); let m, d, mo, y, hh = 0, mi = 0, se = 0;
    if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; hh = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0); }
    else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) { d = +m[1]; mo = +m[2]; y = +m[3]; if (y < 100) y += 2000; hh = +(m[4] || 0); mi = +(m[5] || 0); se = +(m[6] || 0); }
    else return null;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 2200 || hh > 23 || mi > 59) return null;
    const t = Date.UTC(y, mo - 1, d); if (new Date(t).getUTCDate() !== d) return null;
    return +((t - Date.UTC(1899, 11, 30)) / 864e5 + (hh * 3600 + mi * 60 + se) / 86400).toFixed(8);
  };
  /** Número de serie de Excel → texto dd/mm/aaaa (con hora si tiene) */
  S.serialToDate = function (n) {
    const ms = Math.round((+n) * 864e5) + Date.UTC(1899, 11, 30), d = new Date(ms), p = x => String(x).padStart(2, '0');
    const f = `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
    return (+n) % 1 ? `${f} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : f;
  };
  /** Texto de un archivo: UTF-8 si es válido; si no, Windows-1252 (archivos viejos de Excel o de sistemas) */
  S.decodeText = function (buf) {
    const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(u).replace(/^\ufeff/, ''); }
    catch (e) { return new TextDecoder('windows-1252').decode(u); }
  };
  /** Divide en filas respetando comillas (RFC 4180): separadores, saltos de línea y "" dentro de comillas */
  const splitRows = (text, sep, maxRows) => {
    const rows = []; let row = [], cur = '', q = false, start = true;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; continue; }
      if (ch === '"' && start) { q = true; start = false; continue; }
      if (ch === sep) { row.push(cur); cur = ''; start = true; continue; }
      if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; start = true; if (maxRows && rows.length >= maxRows) return rows; continue; }
      if (start && (ch === ' ') && sep !== ' ') { cur += ch; continue; }
      start = false; cur += ch;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
  };
  /** Separador más probable: el que da el mismo número de columnas (más de 1) en más filas */
  S.detectSep = function (text) {
    text = text.replace(/^\ufeff/, '');
    let best = null;
    for (const sep of [';', '\t', ',', '|']) {
      const rows = splitRows(text, sep, 60).filter(r => r.some(x => x.trim()));
      if (!rows.length) continue;
      const cnt = new Map(); for (const r of rows) cnt.set(r.length, (cnt.get(r.length) || 0) + 1);
      let mode = 1, mf = 0; for (const [k, v] of cnt) if (k > 1 && (v > mf || v === mf && k > mode)) { mode = k; mf = v; }
      if (mode < 2) continue;
      const score = mf / rows.length + Math.min(mode, 20) * 0.01;
      if (!best || score > best.score + 0.001) best = { sep, score, cols: mode };
    }
    if (best && best.score >= 0.6) return best.sep;
    // columnas alineadas con espacios (ancho fijo)
    const lines = text.split(/\r?\n/).filter(l => l.trim()).slice(0, 60);
    if (lines.length >= 2 && lines.filter(l => /\S\s{2,}\S/.test(l)).length >= lines.length * 0.6) return 'fixed';
    return best ? best.sep : ',';
  };
  /** Ancho fijo: las columnas se cortan donde todas las filas tienen espacio */
  const splitFixed = (text) => {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    const W = Math.max(...lines.map(l => l.length)), blank = new Array(W).fill(true);
    for (const l of lines) for (let i = 0; i < W; i++) if (i < l.length && l[i] !== ' ') blank[i] = false;
    const cuts = []; let inCol = false;
    for (let i = 0; i <= W; i++) { const b = i === W || blank[i]; if (!b && !inCol) { cuts.push([i]); inCol = true; } else if (b && inCol) { cuts[cuts.length - 1].push(i); inCol = false; } }
    // espacios simples dentro de un texto no cortan columnas: se unen tramos separados por 1 espacio
    const cols = []; for (const c of cuts) { const L = cols[cols.length - 1]; if (L && c[0] - L[1] <= 1) L[1] = c[1]; else cols.push(c.slice()); }
    return lines.map(l => cols.map(([a, b], k) => l.slice(a, k === cols.length - 1 ? undefined : cols[k + 1][0]).trim()));
  };
  /** CSV o texto → filas. sep: ';' ',' '\t' '|' 'fixed' o vacío para detectarlo */
  S.readCsv = function (text, sep) {
    text = String(text).replace(/^\ufeff/, '');
    sep = sep || S.detectSep(text);
    const rows = sep === 'fixed' ? splitFixed(text) : splitRows(text, sep);
    return rows.filter(r => r.some(c => String(c).trim())).map(r => r.map(c => String(c).replace(/\s+$/, '').replace(/^\s+/, '')));
  };
  /** Separador decimal del archivo: mira los números de todas las celdas */
  S.detectDec = function (rows, sep) {
    let com = 0, dot = 0;
    for (const r of rows.slice(0, 500)) for (const v0 of r) {
      const v = String(v0).trim().replace(/^\$\s?/, '');
      if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(v) || /^-?\d+,\d{1,2}$/.test(v) && !/^-?\d{1,3},\d{3}$/.test(v)) com++;
      else if (/^-?\d{1,3}(,\d{3})+\.\d+$/.test(v) || /^-?\d+\.\d+$/.test(v) && !/^-?\d{1,3}\.\d{3}$/.test(v)) dot++;
    }
    if (com > dot) return ','; if (dot > com) return '.';
    return sep === ';' ? ',' : '.';
  };
  /** Tipo de cada columna: 'text' (códigos y textos), 'number', 'date' o 'auto' */
  S.guessTypes = function (rows, header, dec) {
    const n = Math.max(0, ...rows.map(r => r.length)), out = [];
    for (let j = 0; j < n; j++) {
      let tot = 0, num = 0, date = 0, code = 0;
      for (const r of rows.slice(header ? 1 : 0, 2000)) { const v = String(r[j] ?? '').trim(); if (!v) continue; tot++;
        if (S.parseDate(v) != null && /[/.-]\d{2,4}(\s|$)|^\d{4}-/.test(v)) date++; else if (S.isCode(v)) code++; else if (S.parseNum(v, dec) != null) num++; }
      out.push(!tot ? 'auto' : code ? 'text' : date === tot ? 'date' : num === tot ? 'number' : (num + date) / tot > 0.95 && num > date ? 'number' : 'text');
    }
    return out;
  };
  /** Filas → texto. sep ';' ',' o '\t'. Entre comillas solo lo necesario; con BOM para que Excel lea bien las tildes. */
  S.toCsv = (rows, sep = ';', bom = true) => (bom ? '\ufeff' : '') + rows.map(r => r.map(c => {
    let s = c == null ? '' : typeof c === 'number' ? String(+c.toPrecision(15)) : String(c);
    return (sep === '\t' ? /[\t"\n\r]/ : new RegExp(`[${sep === ',' ? ',' : ';'}"\\n\\r]|^\\s|\\s$`)).test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(sep)).join('\r\n');

  /** Zona de lectura mecánica (MRZ) de DUI, carné o pasaporte (TD1 y TD3), con dígitos verificadores */
  S.parseMrz = function (text) {
    const L = String(text || '').toUpperCase().split(/\n/).map(l => l.replace(/\s+/g, '').replace(/[«‹]/g, '<').replace(/[^A-Z0-9<]/g, '')).filter(l => l.length >= 28 && /</.test(l));
    const cd = s => { const w = [7, 3, 1]; let t = 0; for (let i = 0; i < s.length; i++) { const c = s[i]; const v = c === '<' ? 0 : /\d/.test(c) ? +c : c.charCodeAt(0) - 55; t += v * w[i % 3]; } return t % 10; };
    const ok = (s, d) => /\d/.test(d) && cd(s) === +d;
    const fix = s => s.replace(/O/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');
    const date = (s, past) => { s = fix(s); if (!/^\d{6}$/.test(s)) return ''; let y = +s.slice(0, 2); const now = new Date().getFullYear() % 100; y += past ? (y > now ? 1900 : 2000) : (y < 70 ? 2000 : 1900); return `${s.slice(4, 6)}/${s.slice(2, 4)}/${y}`; };
    const names = s => { const [ap, nm] = s.split('<<'); const t = x => (x || '').split('<').filter(Boolean).map(w => w[0] + w.slice(1).toLowerCase()).join(' '); return { apellidos: t(ap), nombres: t(nm) }; };
    // TD3: pasaporte, 2 líneas de 44
    for (let i = 0; i + 1 < L.length; i++) if (L[i].length >= 40 && L[i + 1].length >= 40 && /^P/.test(L[i])) {
      const a = L[i].padEnd(44, '<').slice(0, 44), b = L[i + 1].padEnd(44, '<').slice(0, 44);
      return Object.assign({ tipo: 'Pasaporte', pais: a.slice(2, 5).replace(/</g, ''), numero: b.slice(0, 9).replace(/</g, ''), nacionalidad: b.slice(10, 13).replace(/</g, ''), nacimiento: date(b.slice(13, 19), true), sexo: { M: 'Masculino', F: 'Femenino' }[b[20]] || '', vence: date(b.slice(21, 27)), valido: ok(b.slice(0, 9), fix(b[9])) && ok(fix(b.slice(13, 19)), fix(b[19])) && ok(fix(b.slice(21, 27)), fix(b[27])) }, names(a.slice(5)));
    }
    // TD1: DUI y carnés, 3 líneas de 30
    const td1 = (a, b, c) => {
      const slv = a.slice(2, 5) === 'SLV';
      // número (ICAO 9303): si la posición 15 es '<', el número sigue en los datos opcionales y su último carácter es el control
      let numF = a.slice(5, 14), chk = a[14], numData = a.slice(5, 15);
      if (a[14] === '<') { const ext = a.slice(15, 30).split('<')[0]; if (ext.length >= 2) { numData = a.slice(5, 15) + ext.slice(0, -1); numF = a.slice(5, 14) + ext.slice(0, -1); chk = ext.slice(-1); } }
      // en el DUI todo el número son dígitos: una O leída es un 0 (antes se descartaba y corría los dígitos)
      if (slv) { numF = fix(numF); numData = fix(numData); chk = fix(chk); }
      const num = numF.replace(/</g, '');
      let dui = '';
      // DUI salvadoreño: 9 dígitos = 8 + verificador, se escribe 01234567-8
      if (slv && /^\d{9}$/.test(num)) dui = num.slice(0, 8) + '-' + num[8];
      const numOk = ok(numData, chk);
      const compOk = /\d/.test(fix(b[29])) ? ok(a.slice(5, 30).replace(/O/g, slv ? '0' : 'O') + fix(b.slice(0, 7)) + fix(b.slice(8, 15)) + b.slice(18, 29), fix(b[29])) : true;
      // si la línea de nombres llega al final sin '<', el documento los recortó
      const cl = c.padEnd(30, '<').slice(0, 30), cut = c.length >= 30 && cl[29] !== '<';
      return Object.assign({ tipo: slv && /^I/.test(a) ? 'DUI' : 'Documento de identidad', pais: a.slice(2, 5).replace(/</g, ''), numero: dui || num, nacimiento: date(b.slice(0, 6), true), sexo: { M: 'Masculino', F: 'Femenino' }[b[7]] || '', vence: date(b.slice(8, 14)), nacionalidad: b.slice(15, 18).replace(/</g, ''), recortado: cut, valido: numOk && compOk && ok(fix(b.slice(0, 6)), fix(b[6])) && ok(fix(b.slice(8, 14)), fix(b[14])) }, names(cl));
    };
    for (let i = 0; i + 2 < L.length; i++) if (L[i].length >= 28 && L[i + 1].length >= 28 && L[i + 2].length >= 20) {
      const a = L[i].padEnd(30, '<').slice(0, 30), b = L[i + 1].padEnd(30, '<').slice(0, 30);
      if (!/^[A-Z][A-Z<]/.test(a) || !/\d{6}/.test(fix(b.slice(0, 6)))) continue;
      const r = td1(a, b, L[i + 2]); if (r.valido) return r;
    }
    // lectura tolerante: líneas partidas, desordenadas o con < leídos como C, E, K o «
    const loose = S.mrzStream(text);
    if (loose) return td1(loose.a, loose.b, loose.c);
    for (let i = 0; i + 2 < L.length; i++) if (L[i].length >= 28 && L[i + 1].length >= 28 && L[i + 2].length >= 20) {
      const a = L[i].padEnd(30, '<').slice(0, 30), b = L[i + 1].padEnd(30, '<').slice(0, 30);
      if (/^[A-Z][A-Z<]/.test(a) && /\d{6}/.test(fix(b.slice(0, 6)))) return td1(a, b, L[i + 2]);
    }
    return null;
  };

  /** Reconstruye las 3 líneas TD1 aunque el lector las parta o confunda los '<' */
  S.mrzStream = function (text) {
    const lines = String(text || '').toUpperCase().split(/\n/).map(l => l.replace(/[«‹〈(\[{く≤]/g, '<').replace(/\s+/g, '').replace(/[^A-Z0-9<]/g, ''))
      .map(l => l.replace(/<[<CEKX]{4,}/g, m => '<'.repeat(m.length)))
      .filter(l => l.length >= 4 && (/</.test(l) || /\d{6}/.test(l)));
    const s = lines.join('');
    const D = '[0-9OILSBZ]';
    const m1 = s.match(/[IAC][A-Z<][A-Z]{3}[0-9A-Z<]{9}/);
    if (!m1) return null;
    const r2 = new RegExp(`${D}{6}${D}[MF<]${D}{6}${D}[A-Z]{3}`, 'g'); r2.lastIndex = m1.index + 14;
    const m2 = r2.exec(s); if (!m2) return null;
    let a = s.slice(m1.index, m2.index);
    a = a.length > 30 ? a.slice(0, 30) : a.padEnd(30, '<');
    const rest = s.slice(m2.index + 18), mt = rest.match(/^<*([0-9OILSBZ])?/);
    const b = (m2[0] + '<'.repeat(11)).slice(0, 29) + (mt && mt[1] ? mt[1] : '<');
    const c = rest.slice(mt ? mt[0].length : 0).replace(/^<+/, '').slice(0, 30);
    if (!/^[A-Z]{2}/.test(c)) return null;
    return { a, b, c };
  };

  /** Datos impresos de un DUI, carné o pasaporte (frente y reverso), completos */
  S.idFields = function (text) {
    const T = String(text || ''), lines = T.split(/\n/).map(l => l.trim()).filter(Boolean);
    const LBL = /(?:^|\s)\/(?:\s|$)|apellido|surname|nombre|given|conocido|known|g[ée]nero|gender|salvadore|fecha|date|lugar|place|firma|registro|documento|rep[úu]blica|departamento|state|municipio|city|profesi|ocupaci|estado familiar|marital|sangre|blood|nit\b|caracter[íi]sticas|special|identidad|unique/i;
    const isVal = l => !LBL.test(l) && /[A-ZÁÉÍÓÚÑÜ0-9]{2}/.test(l) && !/</.test(l);
    const after = (re, ok = isVal) => { const i = lines.findIndex(l => re.test(l)); if (i < 0) return ''; for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) if (ok(lines[j])) return lines[j]; return ''; };
    const tc = s => s.toLowerCase().replace(/(^|[\s(,-])([a-záéíóúñü])/g, (m, p, l) => p + l.toUpperCase()).replace(/\((A|O)\)/gi, m => m.toLowerCase());
    const nameVal = l => isVal(l) && /^[A-ZÁÉÍÓÚÑÜ][A-ZÁÉÍÓÚÑÜ .'-]{1,}$/.test(l);
    const DT = /\b(\d{2})\/(\d{2})\/(\d{4})\b/;
    const dates = [...T.matchAll(/\b\d{2}\/\d{2}\/\d{4}\b/g)].map(m => ({ s: m[0], i: m.index }));
    const dateAfter = re => { const k = T.search(re); if (k < 0) return ''; const d = dates.find(x => x.i > k); return d ? d.s : ''; };
    const placeDate = re => {
      const v = after(re, l => isVal(l) && (DT.test(l) || /[A-Z]{3}/.test(l)));
      const d = (v.match(DT) || [])[0] || dateAfter(re);
      const lugar = v.replace(DT, '').replace(/[\s,]+$/, '').trim();
      return { lugar: /[A-Z]{3}/.test(lugar) ? tc(lugar) : '', fecha: d };
    };
    const nac = placeDate(/fecha de nacimiento|date of birth/i), exp = placeDate(/expedici[oó]n|issuance/i);
    const vence = dateAfter(/expiraci[oó]n|expiration|vencimiento/i);
    const g = T.match(/(?:g[ée]nero|gender|sexo)[^\n]*\n(?:[^\n]*\n){0,2}?\s*([MF])\b/i);
    const sangre = after(/tipo de sangre|blood type/i, l => /^(A|B|AB|O)\s*[+-]$|^(A|B|AB|O)\s*(POSITIVO|NEGATIVO)$/i.test(l));
    const out = {
      apellidos: tc(after(/apellidos|surname/i, nameVal)), nombres: tc(after(/^nombres?\b|given names?/i, nameVal)),
      conocido: tc(after(/conocido por|known by/i, nameVal)),
      numero: (T.match(/\b\d{8}-\d\b/) || [''])[0],
      sexo: g ? { M: 'Masculino', F: 'Femenino' }[g[1].toUpperCase()] : '',
      nacimiento: nac.fecha, lugarNacimiento: nac.lugar,
      expedicion: exp.fecha !== nac.fecha ? exp.fecha : '', lugarExpedicion: exp.lugar,
      vence: vence !== exp.fecha || !exp.fecha ? vence : '',
      departamento: tc(after(/departamento|\bstate\b/i, nameVal)), municipio: tc(after(/municipio|\bcity\b/i, nameVal)),
      profesion: tc(after(/profesi[oó]n|profession|ocupaci/i, isVal)), estadoFamiliar: tc(after(/estado familiar|marital/i, isVal)),
      sangre: sangre.replace(/\s+/g, ''),
      nacionalidad: /salvador/i.test(T) ? 'SLV' : ''
    };
    // "Conocido por" vacío: el lector toma la siguiente línea con letras, que suele ser otra etiqueta o el género
    if (out.conocido && (out.conocido.length < 3 || /^nacimiento$/i.test(out.conocido))) out.conocido = '';
    return out;
  };

  /** Une lo impreso (frente y reverso) con las líneas <<<, que solo verifican o rellenan */
  S.readId = function (texts) {
    texts = [].concat(texts).filter(Boolean);
    const all = texts.join('\n');
    const f = S.idFields(all);
    let m = null;
    for (const t of texts) { m = S.parseMrz(t); if (m) break; }
    if (!m) m = S.parseMrz(all);
    const dig = s => String(s || '').replace(/\D/g, '');
    const p = Object.assign({}, f, { tipo: m ? m.tipo : (f.numero ? 'DUI' : 'Documento de identidad') });
    const difs = [];
    if (m) {
      for (const [k, name] of [['numero', 'número'], ['nacimiento', 'fecha de nacimiento'], ['vence', 'vencimiento']]) {
        if (!p[k] && m[k]) p[k] = m[k];
        else if (m.valido && m[k] && dig(p[k]) !== dig(m[k])) { difs.push(name); p[k] = m[k]; }
      }
      if (!p.sexo) p.sexo = m.sexo;
      if (!p.nacionalidad) p.nacionalidad = m.nacionalidad;
      if (!p.apellidos) p.apellidos = m.apellidos;
      if (!p.nombres) { p.nombres = m.nombres; p.recortado = m.recortado; }
    }
    p.verif = !m ? 'none' : !m.valido ? 'bad' : difs.length ? 'fixed' : 'ok';
    p.difs = difs;
    if (!(p.apellidos || p.nombres) && !p.numero) return null;
    return p;
  };

  /** Campos en el orden en que se muestran */
  S.ID_ROWS = [['apellidos', 'Apellidos'], ['nombres', 'Nombres'], ['conocido', 'Conocido por'], ['tipo', 'Tipo'], ['numero', 'Número'], ['sexo', 'Sexo'], ['nacimiento', 'Fecha de nacimiento'], ['lugarNacimiento', 'Lugar de nacimiento'], ['expedicion', 'Fecha de expedición'], ['lugarExpedicion', 'Lugar de expedición'], ['vence', 'Vence'], ['departamento', 'Departamento'], ['municipio', 'Municipio'], ['profesion', 'Profesión'], ['estadoFamiliar', 'Estado familiar'], ['sangre', 'Tipo de sangre'], ['nacionalidad', 'Nacionalidad']];

  /** Completa nombres recortados en la zona MRZ con el texto del frente: ALFRE → ALFREDO */
  S.completeNames = function (p, frontText) {
    const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    const w0 = String(frontText || '').split(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+/).filter(Boolean);
    // también palabras que el lector partió en dos: ALF REDO → ALFREDO
    const words = w0.concat(w0.slice(1).map((w, i) => w0[i] + w)).filter(w => w.length > 1);
    const done = { ...p };
    let changed = false;
    for (const k of ['nombres', 'apellidos']) {
      const parts = (p[k] || '').split(' ').filter(Boolean);
      if (!parts.length) continue;
      const last = plain(parts[parts.length - 1]);
      // la palabra del frente que empieza igual y es más larga
      const hit = words.filter(w => plain(w).startsWith(last) && w.length > last.length).sort((x, y) => y.length - x.length)[0];
      if (hit) { parts[parts.length - 1] = hit[0].toUpperCase() + hit.slice(1).toLowerCase(); done[k] = parts.join(' '); changed = true; }
    }
    if (changed) done.recortado = false;
    return changed ? done : null;
  };

  /** Datos de un recibo o factura (El Salvador y en general) */
  S.parseReceipt = function (text) {
    const lines = String(text || '').split(/\n/).map(l => l.trim()).filter(Boolean);
    const money = s => { const m = s.replace(/\s/g, '').match(/\$?(\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\d+[.,]\d{2})(?!\d)/g); if (!m) return null; const v = m[m.length - 1].replace('$', ''); const norm = /,\d{2}$/.test(v) ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, ''); return +norm; };
    let total = null;
    for (const pat of [/total\s*a\s*pagar/i, /^\s*total\b(?!.*(sin|item|art|cant))/i, /\btotal\b/i, /importe|monto/i]) {
      for (let i = lines.length - 1; i >= 0 && total == null; i--) if (pat.test(lines[i])) { total = money(lines[i]); if (total == null && lines[i + 1]) total = money(lines[i + 1]); }
      if (total != null) break;
    }
    if (total == null) { const all = lines.map(money).filter(v => v != null); if (all.length) total = Math.max(...all); }
    const dm = text.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/) || text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    let fecha = '';
    if (dm) fecha = dm[1].length === 4 ? `${dm[3]}/${dm[2]}/${dm[1]}` : `${dm[1].padStart(2, '0')}/${dm[2].padStart(2, '0')}/${dm[3].length === 2 ? '20' + dm[3] : dm[3]}`;
    const nit = (text.match(/\b\d{4}[-\s]?\d{6}[-\s]?\d{3}[-\s]?\d\b/) || [''])[0].replace(/\s/g, '-');
    const nrc = ((text.match(/N\.?\s?R\.?\s?C\.?\s*[:#]?\s*([0-9]{1,7}-?[0-9])/i) || [])[1]) || '';
    const comercio = (lines.find(l => /[A-Za-zÁÉÍÓÚÑ]{3}/.test(l) && !/factura|ticket|recibo|fecha|nit|nrc|tel|cliente/i.test(l)) || '').slice(0, 60);
    return { comercio, fecha, total, nit, nrc };
  };

  /* ======================= Mejoras del escaneo ======================= */
  /** Quita dedos que entran por los bordes: piel pegada al borde → se rellena con lo de alrededor */
  S.removeFingers = function (cv, rgb, onlyMask) {
    const W = rgb.cols, H = rgb.rows, ycc = new cv.Mat();
    cv.cvtColor(rgb, ycc, cv.COLOR_RGB2YCrCb);
    const lo = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(30, 138, 77)), hi = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(250, 178, 130));
    const skin = new cv.Mat(); cv.inRange(ycc, lo, hi, skin); lo.delete(); hi.delete(); ycc.delete();
    // solo lo que toca el borde y está en la franja exterior (12 %)
    const lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
    const n = cv.connectedComponentsWithStats(skin, lab, st, ce, 8);
    const keep = new Uint8Array(n); const bx = W * 0.12, by = H * 0.12;
    for (let i = 1; i < n; i++) {
      const x = st.intAt(i, 0), y = st.intAt(i, 1), w = st.intAt(i, 2), hh = st.intAt(i, 3), a = st.intAt(i, 4);
      const touch = x <= 2 || y <= 2 || x + w >= W - 2 || y + hh >= H - 2;
      const inBand = (x + w < bx || x > W - bx || y + hh < by || y > H - by) || (w < W * 0.3 && hh < H * 0.3);
      if (touch && inBand && a > W * H * 0.0008) keep[i] = 1;
    }
    const L = lab.data32S, m = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), md = m.data; let any = 0;
    for (let i = 0; i < W * H; i++) if (keep[L[i]]) { md[i] = 255; any++; }
    [skin, lab, st, ce].forEach(x => x.delete());
    if (!any) { m.delete(); return onlyMask ? null : false; }
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(15, 15)); cv.dilate(m, m, k); k.delete();
    if (onlyMask) return m;
    cv.inpaint(rgb, m, rgb, 9, cv.INPAINT_TELEA); m.delete();
    return true;
  };
  /** Quita reflejos del flash: manchas casi blancas y sin color más claras que el papel de alrededor */
  S.removeGlare = function (cv, rgb, onlyMask) {
    const W = rgb.cols, H = rgb.rows, hsv = new cv.Mat(); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const ch = new cv.MatVector(); cv.split(hsv, ch); const s = ch.get(1), v = ch.get(2); ch.delete(); hsv.delete();
    // nivel del papel (mediana de lo que no tiene color); el reflejo es más claro que el papel, sin color y es una mancha
    // llena (el papel blanco entre letras no cuenta: forma una zona agujereada por el texto)
    const vd = v.data, sd = s.data, hist = new Uint32Array(256); let cnt = 0;
    for (let i = 0; i < W * H; i++) if (sd[i] < 40) { hist[vd[i]]++; cnt++; }
    let P = 200; if (cnt) { let acc = 0; for (let t = 0; t < 256; t++) { acc += hist[t]; if (acc >= cnt / 2) { P = t; break; } } }
    const thr = Math.max(P + 12, 238);
    const raw = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), rd = raw.data;
    for (let i = 0; i < W * H; i++) if (vd[i] > thr && sd[i] < 40) rd[i] = 255;
    s.delete(); v.delete();
    const k5 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)); cv.morphologyEx(raw, raw, cv.MORPH_CLOSE, k5); k5.delete();
    const lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat(), n = cv.connectedComponentsWithStats(raw, lab, st, ce, 8);
    const keep = new Uint8Array(n);
    for (let i = 1; i < n; i++) { const a = st.intAt(i, 4), bw = st.intAt(i, 2), bh = st.intAt(i, 3); if (a > W * H * 0.002 && a / (bw * bh) > 0.6) keep[i] = 1; }
    const L = lab.data32S, m = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(0)), md = m.data; let any = 0;
    for (let i = 0; i < W * H; i++) if (keep[L[i]]) { md[i] = 255; any++; }
    [raw, lab, st, ce].forEach(x => x.delete());
    if (!any) { m.delete(); return onlyMask ? null : false; }
    // el borde del reflejo se va apagando poco a poco: se cubre también ese halo
    const kd = Math.max(9, Math.round(Math.min(W, H) / 40)) | 1, k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kd, kd)); cv.dilate(m, m, k); k.delete();
    if (onlyMask) return m;
    cv.inpaint(rgb, m, rgb, 7, cv.INPAINT_TELEA); m.delete();
    return true;
  };
  /** Alisa páginas de libro: las líneas de texto curvas se enderezan.
      Se mide en franjas verticales cuánto suben o bajan las líneas respecto del centro y se corrige. */
  /* ---------- Enderezar renglones ----------
     Busca los renglones de texto, ajusta a cada uno una curva y calcula un campo suave de desplazamiento
     vertical (polinomio en x,y) que los deja rectos y horizontales. Sirve para hojas dobladas, abombadas
     o un poco giradas. Si hay pocos renglones o el ajuste no es confiable, no toca la imagen. */
  const solveLS = (rows, rhs, n) => {   // mínimos cuadrados por ecuaciones normales (n pequeño)
    const M = Array.from({ length: n }, () => new Float64Array(n + 1));
    for (let r = 0; r < rows.length; r++) { const a = rows[r], y = rhs[r]; for (let i = 0; i < n; i++) { if (!a[i]) continue; for (let j = 0; j < n; j++) M[i][j] += a[i] * a[j]; M[i][n] += a[i] * y; } }
    for (let i = 0; i < n; i++) M[i][i] += 1e-9;
    for (let i = 0; i < n; i++) {
      let p = i; for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
      [M[i], M[p]] = [M[p], M[i]]; const d = M[i][i]; if (Math.abs(d) < 1e-14) return null;
      for (let k = 0; k < n; k++) if (k !== i) { const f = M[k][i] / d; if (f) for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j]; }
    }
    return Array.from({ length: n }, (_, i) => M[i][n] / M[i][i]);
  };
  const TERMS = []; for (let i = 1; i <= 3; i++) for (let j = 0; j <= 2; j++) TERMS.push([i, j]);
  S.lineField = function (cv, rgb) {
    const k = Math.min(1, 1400 / Math.max(rgb.cols, rgb.rows)), W = Math.round(rgb.cols * k), H = Math.round(rgb.rows * k);
    const s = new cv.Mat(); cv.resize(rgb, s, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
    const g = new cv.Mat(); cv.cvtColor(s, g, rgb.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY); s.delete();
    const ink = new cv.Mat(); cv.adaptiveThreshold(g, ink, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, Math.max(15, (W / 40 | 0) | 1), 15); g.delete();
    let l = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat(), n = cv.connectedComponentsWithStats(ink, l, st, ce, 8);
    const hs = []; for (let i = 1; i < n; i++) { const h = st.intAt(i, 3); if (h > 3) hs.push(h); }
    hs.sort((a, b) => a - b); const med = hs.length ? hs[hs.length >> 1] : 8;
    const keep = new Uint8Array(n); for (let i = 1; i < n; i++) { const h = st.intAt(i, 3); if (h > 2 && h < med * 3 && st.intAt(i, 2) < W * 0.3 && st.intAt(i, 4) > 4) keep[i] = 1; }
    { const L = l.data32S, d = ink.data; for (let i = 0; i < W * H; i++) d[i] = keep[L[i]] ? 255 : 0; }
    [l, st, ce].forEach(x => x.delete());
    const bl = new cv.Mat(), kk = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.max(9, Math.round(med * 2.2)), 1)); cv.morphologyEx(ink, bl, cv.MORPH_CLOSE, kk); kk.delete();
    const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 1)); cv.dilate(bl, bl, k3); k3.delete();
    l = new cv.Mat(); st = new cv.Mat(); ce = new cv.Mat(); n = cv.connectedComponentsWithStats(bl, l, st, ce, 8); bl.delete();
    const L = l.data32S, id = ink.data, X = [], Y = [], J = []; let nl = 0;
    for (let i = 1; i < n; i++) {
      const x = st.intAt(i, 0), y = st.intAt(i, 1), w = st.intAt(i, 2), h = st.intAt(i, 3);
      if (w < W * 0.12 || h > med * 4 || w / h < 5) continue;
      const xs = [], ys = [];
      for (let cx = 0; cx < w; cx += 6) {
        let lo = -1, hi = -1;
        for (let yy = 0; yy < h; yy++) for (let dx = 0; dx < 6 && cx + dx < w; dx++) { const p = (y + yy) * W + x + cx + dx; if (L[p] === i && id[p]) { if (lo < 0) lo = yy; hi = yy; break; } }
        if (lo >= 0) { xs.push(x + cx + 3); ys.push(y + (lo + hi) / 2); }
      }
      if (xs.length < 6) continue;
      // curva de 2.º grado del renglón para descartar puntos sueltos (acentos, comas, letras con colita)
      const fit = solveLS(xs.map(v => [1, v / W, (v / W) ** 2]), ys, 3); if (!fit) continue;
      const okI = []; for (let q = 0; q < xs.length; q++) { const v = xs[q] / W; if (Math.abs(ys[q] - (fit[0] + fit[1] * v + fit[2] * v * v)) < med * 0.6) okI.push(q); }
      if (okI.length < 6) continue;
      for (const q of okI) { X.push(xs[q] / W - 0.5); Y.push(ys[q] / H); J.push(nl); }
      nl++;
    }
    [ink, l, st, ce].forEach(x => x.delete());
    if (nl < 4) return null;
    // y = altura propia de cada renglón + campo común g(x,y), con g = 0 en el centro de la hoja.
    // Primero un campo suave; si la hoja tiene varias ondas o dobleces y hay renglones de sobra, uno más flexible.
    const tryFit = (TERMS) => {
    const nU = nl + TERMS.length, row = (q) => { const r = new Float64Array(nU); r[J[q]] = 1; TERMS.forEach(([a, b], t) => r[nl + t] = X[q] ** a * Y[q] ** b); return r; };
    let rows = X.map((_, q) => row(q)), sol = solveLS(rows, Y, nU); if (!sol) return null;
    const resid = q => { const r = rows[q]; let v = 0; for (let t = 0; t < nU; t++) v += r[t] * sol[t]; return Y[q] - v; };
    let rs = X.map((_, q) => Math.abs(resid(q))), srt = rs.slice().sort((a, b) => a - b), mr = srt[srt.length >> 1];
    const kept = rs.map((v, q) => v < 3 * mr + 1e-6 ? q : -1).filter(q => q >= 0);
    sol = solveLS(kept.map(q => rows[q]), kept.map(q => Y[q]), nU); if (!sol) return null;
    rs = kept.map(q => Math.abs(resid(q))); srt = rs.slice().sort((a, b) => a - b); mr = srt[srt.length >> 1];
    const coef = sol.slice(nl);
    // calidad: los renglones deben quedar casi exactos (menos de 1/4 del alto de letra)
    if (mr * H > med * 0.25) return null;
    // fuera de la zona con renglones el campo no se extrapola: se usa el valor del borde de esa zona
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (let q = 0; q < X.length; q++) { x0 = Math.min(x0, X[q]); x1 = Math.max(x1, X[q]); y0 = Math.min(y0, Y[q]); y1 = Math.max(y1, Y[q]); }
    return { coef, terms: TERMS, lines: nl, err: mr * H / med, box: [x0, x1, y0, y1] };
    };
    const T2 = []; for (let i = 1; i <= 5; i++) for (let j = 0; j <= 3; j++) T2.push([i, j]);
    const f1 = tryFit(TERMS);
    if (nl >= 12) { const f2 = tryFit(T2); if (f2 && (!f1 || f2.err < f1.err * 0.7)) return f2; }
    return f1;
  };
  /** Aplica el campo: devuelve una imagen nueva, o null si casi no cambia (renglones ya rectos) o cambia demasiado */
  S.straightenLines = function (cv, rgb, F) {
    F = F || S.lineField(cv, rgb); if (!F) return null;
    const W = rgb.cols, H = rgb.rows, mx = new cv.Mat(H, W, cv.CV_32FC1), my = new cv.Mat(H, W, cv.CV_32FC1), ax = mx.data32F, ay = my.data32F;
    const T = F.terms || TERMS, nT = T.length, px = new Float64Array(6), py = new Float64Array(4); let maxd = 0;
    for (let y = 0; y < H; y++) {
      const bx = F.box || [-0.5, 0.5, 0, 1], v = Math.min(Math.max(y / H, bx[2]), bx[3]); py[0] = 1; py[1] = v; py[2] = v * v; py[3] = py[2] * v;
      for (let x = 0; x < W; x++) {
        const u = Math.min(Math.max(x / W - 0.5, bx[0]), bx[1]); px[1] = u; px[2] = u * u; px[3] = px[2] * u; px[4] = px[3] * u; px[5] = px[4] * u;
        let d = 0; for (let t = 0; t < nT; t++) d += F.coef[t] * px[T[t][0]] * py[T[t][1]];
        d *= H; const i = y * W + x; ax[i] = x; ay[i] = y + d; const ad = Math.abs(d); if (ad > maxd) maxd = ad;
      }
    }
    if (maxd < H * 0.003 || maxd > H * 0.12) { mx.delete(); my.delete(); return null; }
    const out = new cv.Mat(); cv.remap(rgb, out, mx, my, cv.INTER_LINEAR, cv.BORDER_REPLICATE); mx.delete(); my.delete();
    return out;
  };
  S.flattenText = function (cv, rgb) {
    const W = rgb.cols, H = rgb.rows, gray = new cv.Mat(); cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
    const sc = Math.min(1, 900 / W), w = Math.round(W * sc), hh = Math.round(H * sc), sm = new cv.Mat();
    cv.resize(gray, sm, new cv.Size(w, hh), 0, 0, cv.INTER_AREA); gray.delete();
    const bin = new cv.Mat(); cv.adaptiveThreshold(sm, bin, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, 25, 15); sm.delete();
    // texto a manchas horizontales
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.max(9, w / 40 | 0), 3)); cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k); k.delete();
    const N = 16, bands = 3, sw = Math.floor(w / N), d = bin.data;
    const prof = (x0, y0, y1) => { const p = new Float32Array(y1 - y0); for (let y = y0; y < y1; y++) { let s = 0; for (let x = x0; x < x0 + sw; x++) s += d[y * w + x]; p[y - y0] = s; } return p; };
    const maxS = Math.round(hh * 0.04), shifts = [];
    for (let b = 0; b < bands; b++) {
      const y0 = Math.floor(hh * b / bands), y1 = Math.floor(hh * (b + 1) / bands);
      const ref = prof(Math.floor(N / 2) * sw, y0, y1), row = [];
      let prev = 0;
      for (let i = 0; i < N; i++) {
        const p = prof(i * sw, y0, y1); let best = 0, bv = -1;
        for (let s = -maxS; s <= maxS; s++) { let c = 0; for (let y = maxS; y < p.length - maxS; y++) c += p[y] * ref[y + s]; if (c > bv) { bv = c; best = s; } }
        row.push(best);
      }
      // curva suave (parábola por mínimos cuadrados) para no seguir el ruido
      const xs = row.map((_, i) => (i + 0.5) / N - 0.5);
      let S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, T0 = 0, T1 = 0, T2 = 0;
      xs.forEach((x, i) => { const y = row[i]; S0++; S1 += x; S2 += x * x; S3 += x ** 3; S4 += x ** 4; T0 += y; T1 += x * y; T2 += x * x * y; });
      const det = (a) => a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
      const M = [[S0, S1, S2], [S1, S2, S3], [S2, S3, S4]], D = det(M) || 1;
      const sol = [0, 1, 2].map(j => det(M.map((r, i) => r.map((v, c) => c === j ? [T0, T1, T2][i] : v))) / D);
      shifts.push(x => (sol[0] + sol[1] * x + sol[2] * x * x) / sc);
    }
    bin.delete();
    const maxShift = Math.max(...[0, 1, 2].flatMap(b => [-0.5, 0, 0.5].map(x => Math.abs(shifts[b](x) - shifts[b](0)))));
    if (maxShift < 1.5) return false;
    const mapX = new cv.Mat(H, W, cv.CV_32FC1), mapY = new cv.Mat(H, W, cv.CV_32FC1), mx = mapX.data32F, my = mapY.data32F;
    const colShift = [0, 1, 2].map(b => { const a = new Float32Array(W); const c0 = shifts[b](0); for (let x = 0; x < W; x++) a[x] = shifts[b](x / W - 0.5) - c0; return a; });
    for (let y = 0; y < H; y++) {
      const t = y / H * bands - 0.5, b0 = Math.max(0, Math.min(bands - 1, Math.floor(t))), b1 = Math.min(bands - 1, b0 + 1), f = Math.max(0, Math.min(1, t - b0));
      for (let x = 0; x < W; x++) { const i = y * W + x; mx[i] = x; my[i] = y + colShift[b0][x] * (1 - f) + colShift[b1][x] * f; }
    }
    const out = new cv.Mat(); cv.remap(rgb, out, mapX, mapY, cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    out.copyTo(rgb); [out, mapX, mapY].forEach(x => x.delete());
    return true;
  };
  /** Une fotos de un recibo largo de arriba hacia abajo buscando dónde se repiten */
  S.stitch = function (cv, mats) {
    const W = Math.min(...mats.map(m => m.cols));
    const rs = mats.map(m => { const r = new cv.Mat(); cv.resize(m, r, new cv.Size(W, Math.round(m.rows * W / m.cols)), 0, 0, cv.INTER_AREA); return r; });
    let acc = rs[0].clone();
    for (let i = 1; i < rs.length; i++) {
      const A = acc, B = rs[i];
      const th = Math.min(Math.round(A.rows * 0.12), Math.round(B.rows * 0.2), 260);
      const tpl = A.roi(new cv.Rect(0, A.rows - th, W, th));
      const zone = B.roi(new cv.Rect(0, 0, W, Math.min(B.rows, Math.round(B.rows * 0.7))));
      const g1 = new cv.Mat(), g2 = new cv.Mat(); cv.cvtColor(tpl, g1, cv.COLOR_RGBA2GRAY); cv.cvtColor(zone, g2, cv.COLOR_RGBA2GRAY);
      const res = new cv.Mat(); cv.matchTemplate(g2, g1, res, cv.TM_CCOEFF_NORMED);
      const mm = cv.minMaxLoc(res); [g1, g2, res].forEach(x => x.delete()); tpl.delete(); zone.delete();
      // si no se encuentra la parte repetida se pegan una debajo de la otra
      const cut = mm.maxVal > 0.55 ? mm.maxLoc.y + th : 0;
      const restH = B.rows - cut, out = new cv.Mat(A.rows + restH, W, A.type());
      A.copyTo(out.roi(new cv.Rect(0, 0, W, A.rows)));
      if (restH > 0) B.roi(new cv.Rect(0, cut, W, restH)).copyTo(out.roi(new cv.Rect(0, A.rows, W, restH)));
      A.delete(); acc = out;
    }
    rs.forEach(r => r.delete());
    return acc;
  };
  /** slides: [{data: jpeg, w, h}] — una página por diapositiva, centrada (16:9) */
  S.pptx = function (slides, opts = {}) {
    const SW = 12192000, SH = 6858000;
    const files = [];
    const ns = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
    const spTree = inner => `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${inner}</p:spTree></p:cSld>`;
    slides.forEach((s, i) => {
      const n = i + 1, k = Math.min(SW / s.w, SH / s.h) * 0.96, cx = Math.round(s.w * k), cy = Math.round(s.h * k);
      const pic = `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Página ${n}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${Math.round((SW - cx) / 2)}" y="${Math.round((SH - cy) / 2)}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
      files.push({ name: `ppt/slides/slide${n}.xml`, data: X + `<p:sld ${ns}>${spTree(pic)}<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>` });
      files.push({ name: `ppt/slides/_rels/slide${n}.xml.rels`, data: X + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${n}.jpeg"/></Relationships>` });
      files.push({ name: `ppt/media/image${n}.jpeg`, data: s.data });
    });
    const theme = X + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Documenta"><a:themeElements><a:clrScheme name="Documenta"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2A24"/></a:dk2><a:lt2><a:srgbClr val="EEF2EF"/></a:lt2><a:accent1><a:srgbClr val="00A862"/></a:accent1><a:accent2><a:srgbClr val="007A47"/></a:accent2><a:accent3><a:srgbClr val="FFD400"/></a:accent3><a:accent4><a:srgbClr val="1A3FB0"/></a:accent4><a:accent5><a:srgbClr val="C62828"/></a:accent5><a:accent6><a:srgbClr val="6B7A72"/></a:accent6><a:hlink><a:srgbClr val="1A3FB0"/></a:hlink><a:folHlink><a:srgbClr val="6B3FB0"/></a:folHlink></a:clrScheme><a:fontScheme name="Documenta"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Documenta"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
    const R = (id, type, target) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
    files.push(
      { name: 'ppt/slideMasters/slideMaster1.xml', data: X + `<p:sldMaster ${ns}>${spTree('')}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>` },
      { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + R('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml') + R('rId2', 'theme', '../theme/theme1.xml') + '</Relationships>' },
      { name: 'ppt/slideLayouts/slideLayout1.xml', data: X + `<p:sldLayout ${ns} type="blank" preserve="1">${spTree('')}<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
      { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + R('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml') + '</Relationships>' },
      { name: 'ppt/theme/theme1.xml', data: theme },
      { name: 'ppt/presentation.xml', data: X + `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rIdS${i + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${SW}" cy="${SH}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>` },
      { name: 'ppt/_rels/presentation.xml.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + R('rIdM', 'slideMaster', 'slideMasters/slideMaster1.xml') + R('rIdT', 'theme', 'theme/theme1.xml') + slides.map((_, i) => R('rIdS' + (i + 1), 'slide', `slides/slide${i + 1}.xml`)).join('') + '</Relationships>' },
      { name: '_rels/.rels', data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>' },
      { name: '[Content_Types].xml', data: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' + slides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('') + '</Types>' }
    );
    // el orden importa poco, pero [Content_Types].xml primero es lo habitual
    files.sort((a, b) => (a.name === '[Content_Types].xml' ? -1 : b.name === '[Content_Types].xml' ? 1 : 0));
    return zipOf(files);
  };

  if (typeof module === 'object' && module.exports) module.exports = S;
  else root.Scan = S;
})(typeof self !== 'undefined' ? self : this);
