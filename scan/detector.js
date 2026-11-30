'use strict';
/* =====================================================================
   Détection du document (OpenCV.js) — version renforcée
   1. Le texte est effacé (fermeture morphologique) : la feuille devient une zone uniforme.
   2. Plusieurs méthodes sont essayées et le meilleur quadrilatère est retenu :
        - contours (Canny, deux sensibilités)
        - luminosité (seuillage automatique Otsu)
        - couleur (le papier est peu saturé, le fond souvent plus coloré)
   3. Chaque contour est simplifié via son enveloppe convexe ; si les coins sont abîmés
      ou arrondis, on retombe sur le rectangle minimal qui l'entoure.
   Renvoie 4 points normalisés (0–1) [haut-gauche, haut-droit, bas-droit, bas-gauche] ou null.
   ===================================================================== */
const Detector = (() => {
  const MIN_AREA = 0.10;   // le document occupe au moins 10 % de l'image
  const MAX_AREA = 0.96;   // … et pas tout le cadre (sinon c'est le bord de l'image)

  function findQuad(canvas) {
    const src = cv.imread(canvas);
    const w = src.cols, h = src.rows;
    const mats = [];
    const M = () => { const m = new cv.Mat(); mats.push(m); return m; };
    const candidates = [];
    let edgeMap = null;
    try {
      const gray = M(), clean = M(), bin = M(), rgb = M(), hsv = M();
      edgeMap = M();
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

      // Effacer le texte et les lignes : la feuille devient uniforme.
      const kSize = Math.max(5, Math.round(Math.min(w, h) / 45)) | 1;
      const kClose = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kSize, kSize));
      cv.morphologyEx(gray, clean, cv.MORPH_CLOSE, kClose);
      kClose.delete();
      cv.GaussianBlur(clean, clean, new cv.Size(5, 5), 0);

      const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));

      // A0. Contours sur l'image simplement lissée (sans effacer le texte)
      const blur = M();
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
      cv.Canny(blur, bin, 40, 120);
      cv.dilate(bin, bin, k3);
      collect(bin, w, h, candidates, 'canny0');
      // Carte des bords (avec tolérance de ±2 px) pour vérifier les côtés des candidats.
      cv.Canny(blur, edgeMap, 20, 70);
      const k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
      cv.dilate(edgeMap, edgeMap, k5);
      k5.delete();

      // A. Contours sur l'image sans texte, deux sensibilités
      for (const [lo, hi] of [[25, 75], [60, 160]]) {
        cv.Canny(clean, bin, lo, hi);
        cv.dilate(bin, bin, k3);
        collect(bin, w, h, candidates, 'canny');
      }

      // A2. Contours très sensibles (feuille blanche sur bureau clair)
      cv.Canny(clean, bin, 12, 36);
      cv.dilate(bin, bin, k3);
      collect(bin, w, h, candidates, 'canny-faible');

      // P. « Papier » : la zone la plus claire de l'image. Les images sombres et le texte
      //    sont à l'intérieur de la feuille : on ne garde que le contour extérieur.
      const t2 = brightThreshold(clean.data);
      if (t2 > 0) {
        cv.threshold(clean, bin, t2, 255, cv.THRESH_BINARY);
        const kBig = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kSize, kSize));
        cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, kBig);
        cv.morphologyEx(bin, bin, cv.MORPH_OPEN, kBig);
        kBig.delete();
        collect(bin, w, h, candidates, 'papier', cv.RETR_EXTERNAL);
      }

      // B. Luminosité (feuille claire / fond sombre, ou l'inverse)
      cv.threshold(clean, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k3);
      collect(bin, w, h, candidates, 'otsu');

      // C. Couleur : saturation (papier blanc ≈ non saturé)
      cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      const ch = new cv.MatVector();
      cv.split(hsv, ch);
      const sat = ch.get(1);
      const satClean = M();
      const kSat = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kSize, kSize));
      cv.morphologyEx(sat, satClean, cv.MORPH_OPEN, kSat);
      kSat.delete();
      cv.GaussianBlur(satClean, satClean, new cv.Size(5, 5), 0);
      cv.threshold(satClean, bin, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      collect(bin, w, h, candidates, 'sat');
      sat.delete();
      for (let i = 0; i < ch.size(); i++) ch.get(i).delete();
      ch.delete();
      k3.delete();
      // Chaque côté du cadre doit reposer sur un vrai bord de la feuille.
      const ed = edgeMap.data;
      for (const c of candidates) {
        const sides = [0, 1, 2, 3].map((i) => sideSupport(c.quad[i], c.quad[(i + 1) % 4], ed, w, h));
        c.support = sides.reduce((a, b) => a + b, 0) / 4;
        c.minSide = Math.min(...sides);
      }
    } finally {
      src.delete();
      mats.forEach((m) => m.delete());
    }

    const good = candidates.filter((c) => c.minSide >= 0.45 && c.support >= 0.7);
    api._last = candidates;
    if (!good.length) return null;
    for (const c of good) {
      c.votes = good.filter((o) => o !== c && quadDistance(o.quad, c.quad) < 0.03).length;
      c.final = Math.sqrt(c.score) * Math.pow(c.support, 4) * (1 + 0.1 * Math.min(c.votes, 3));
    }
    good.sort((a, b) => b.final - a.final);
    // Feuille d'imagerie : le bloc d'images forme un rectangle net À L'INTÉRIEUR de la feuille.
    // On préfère le cadre extérieur s'il est lui aussi bien appuyé sur des bords.
    const top = good[0];
    const outer = good
      .filter((c) => c.area > top.area * 1.08 && c.support >= 0.8 && c.final >= 0.45 * top.final && contains(c.quad, top.quad))
      .sort((a, b) => b.area - a.area)[0];
    return (outer || top).quad;
  }

  function contains(outerQ, innerQ) {
    return innerQ.every((p) => inside(outerQ, p, 0.01));
  }

  function inside(q, [x, y], tol) {
    // point dans le quadrilatère convexe (avec tolérance)
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4];
      const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      const len = Math.hypot(bx - ax, by - ay) || 1;
      const d = cross / len;
      if (Math.abs(d) <= tol) continue;
      const sg = Math.sign(d);
      if (sign && sg !== sign) return false;
      sign = sg;
    }
    return true;
  }

  function sideSupport(a, b, ed, w, h) {
    const N = 40;
    let hit = 0, n = 0;
    for (let k = 2; k < N - 2; k++) {          // on ignore les extrémités (coins)
      const t = k / (N - 1);
      const x = Math.round((a[0] + (b[0] - a[0]) * t) * (w - 1));
      const y = Math.round((a[1] + (b[1] - a[1]) * t) * (h - 1));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      n++;
      if (ed[y * w + x]) hit++;
    }
    return n ? hit / n : 0;
  }

  /* Seuil « deux fois Otsu » : sépare d'abord le sombre (images, texte, fond foncé) du clair,
     puis, parmi les pixels clairs, le papier (le plus blanc) du reste. */
  function brightThreshold(data) {
    const hist = new Float64Array(256);
    for (let i = 0; i < data.length; i++) hist[data[i]]++;
    const t1 = otsu(hist, 0, 255);
    const t2 = otsu(hist, t1 + 1, 255);
    return t2 > t1 ? t2 : 0;
  }

  function otsu(hist, lo, hi) {
    let total = 0, sum = 0;
    for (let i = lo; i <= hi; i++) { total += hist[i]; sum += i * hist[i]; }
    if (!total) return lo;
    let wB = 0, sumB = 0, best = -1, thr = lo;
    for (let t = lo; t <= hi; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  function collect(bin, w, h, out, method, mode) {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, mode === undefined ? cv.RETR_LIST : mode, cv.CHAIN_APPROX_SIMPLE);
    const total = w * h;
    // On ne garde que les plus grands contours (rapidité).
    const list = [];
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = Math.abs(cv.contourArea(c));
      if (a > total * MIN_AREA * 0.6) list.push({ c, a }); else c.delete();
    }
    list.sort((x, y) => y.a - x.a);
    list.forEach(({ c }, idx) => {
      if (idx < 6) {
        const q = quadFromContour(c, total, w, h);
        if (q) {
          const area = polyArea(q);
          if (area > total * MIN_AREA && area < total * MAX_AREA && anglesOk(q) && !touchesBorderBadly(q, w, h)) {
            const fill = q.hullArea / area;            // 1 = contour vraiment rectangulaire
            const score = (area / total) * Math.pow(Math.min(fill, 1 / fill), 3);
            out.push({ quad: orderPoints(q.pts).map(([x, y]) => [x / w, y / h]), score, method, area: area / total });
          }
        }
      }
      c.delete();
    });
    contours.delete(); hier.delete();
  }

  function quadFromContour(c, total, w, h) {
    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    const hullArea = Math.abs(cv.contourArea(hull));
    if (hullArea < total * MIN_AREA) { hull.delete(); return null; }
    const peri = cv.arcLength(hull, true);
    let pts = null, poly = null;
    for (const eps of [0.01, 0.02, 0.03, 0.045, 0.06]) {
      const approx = new cv.Mat();
      cv.approxPolyDP(hull, approx, eps * peri, true);
      const n = approx.rows, d = approx.data32S;
      const vs = [];
      for (let i = 0; i < n; i++) vs.push([d[2 * i], d[2 * i + 1]]);
      approx.delete();
      if (n === 4) { pts = vs; break; }
      if (n >= 5 && n <= 8 && !poly) poly = vs;
      if (n < 4) break;
    }
    if (!pts && poly) pts = fromLongestSides(poly, w, h);
    hull.delete();
    return pts ? { pts, hullArea } : null;
  }

  /* Coin caché (doigt, pli) : on prolonge les 4 plus longs côtés et on les croise. */
  function fromLongestSides(poly, w, h) {
    const n = poly.length;
    const edges = poly.map((a, i) => { const b = poly[(i + 1) % n]; return { i, a, b, len: Math.hypot(b[0] - a[0], b[1] - a[1]) }; });
    const four = edges.slice().sort((x, y) => y.len - x.len).slice(0, 4).sort((x, y) => x.i - y.i);
    const perim = edges.reduce((s, e) => s + e.len, 0);
    if (four.reduce((s, e) => s + e.len, 0) < 0.8 * perim) return null;   // forme trop irrégulière
    const pts = [];
    for (let k = 0; k < 4; k++) {
      const p = intersect(four[k], four[(k + 1) % 4]);
      if (!p || p[0] < -0.03 * w || p[0] > 1.03 * w || p[1] < -0.03 * h || p[1] > 1.03 * h) return null;
      pts.push([Math.min(w - 1, Math.max(0, p[0])), Math.min(h - 1, Math.max(0, p[1]))]);
    }
    return pts;
  }

  function intersect(e1, e2) {
    const [x1, y1] = e1.a, [x2, y2] = e1.b, [x3, y3] = e2.a, [x4, y4] = e2.b;
    const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(den) < 1e-6) return null;
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
    return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
  }

  function touchesBorderBadly(q, w, h) {
    // Rejette les « quadrilatères » formés par 3 ou 4 bords de l'image.
    const m = 3;
    let n = 0;
    for (const [x, y] of q.pts) if (x <= m || y <= m || x >= w - 1 - m || y >= h - 1 - m) n++;
    return n >= 3;
  }

  function polyArea(q) {
    const p = q.pts || q;
    let s = 0;
    for (let i = 0; i < 4; i++) { const a = p[i], b = p[(i + 1) % 4]; s += a[0] * b[1] - b[0] * a[1]; }
    return Math.abs(s) / 2;
  }

  function anglesOk(q) {
    const pts = orderPoints(q.pts || q);
    for (let i = 0; i < 4; i++) {
      const a = pts[(i + 3) % 4], b = pts[i], c = pts[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) + 1e-9);
      const deg = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
      if (deg < 50 || deg > 130) return false;
    }
    return true;
  }

  /** Ordonne : haut-gauche, haut-droit, bas-droit, bas-gauche. */
  function orderPoints(pts) {
    const cx = pts.reduce((s, p) => s + p[0], 0) / 4, cy = pts.reduce((s, p) => s + p[1], 0) / 4;
    const sorted = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let start = 0, min = Infinity;
    sorted.forEach((p, i) => { if (p[0] + p[1] < min) { min = p[0] + p[1]; start = i; } });
    return [0, 1, 2, 3].map((k) => sorted[(start + k) % 4]);
  }

  function quadDistance(a, b) {
    return Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
  }

  const api = { findQuad, orderPoints, quadDistance };
  return api;
})();
