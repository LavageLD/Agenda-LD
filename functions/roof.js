// Mesure de toiture + prix roofwash (fonctions pures, testables sans réseau)

// ---- prix ----
const DEFAULT_CFG = {
  rate: 0.35, min: 999,
  groups: [
    { id: 'pente', name: 'Pente', auto: 'pitch', options: [{ id: 'plat', label: 'Plat', pct: 0, max: 15 }, { id: 'moyen', label: 'Moyen', pct: 10, max: 33 }, { id: 'apic', label: 'À pic', pct: 20 }] },
    { id: 'etages', name: 'Étages', auto: 'floors', options: [{ id: 'e1', label: '1 étage', pct: 0 }, { id: 'e2', label: '2 étages', pct: 20 }] },
    { id: 'etat', name: 'État du toit', options: [{ id: 'leger', label: 'Traces noires', pct: 0 }, { id: 'mousse', label: 'Mousse légère', pct: 10 }, { id: 'epais', label: 'Mousse ou lichen épais', pct: 25 }] }
  ]
};
const cents = n => Math.round((n + Number.EPSILON) * 100) / 100;
// les % s'additionnent entre eux, puis s'appliquent sur pi² × taux; le minimum s'applique à la fin
function price(cfg, sqft, choices, taxPct, noMin) {
  const base = cents((+sqft || 0) * (+cfg.rate || 0));
  const lines = []; let pct = 0;
  for (const g of cfg.groups || []) {
    const o = (g.options || []).find(x => x.id === (choices || {})[g.id]) || (g.options || [])[0];
    if (!o) continue;
    pct += +o.pct || 0; lines.push({ group: g.name, label: o.label, pct: +o.pct || 0, amount: cents(base * (+o.pct || 0) / 100) });
  }
  const raw = cents(base * (1 + pct / 100)), min = noMin ? 0 : +cfg.min || 0; // minimum : seulement si la toiture est le seul service
  const subtotal = Math.max(raw, min), tax = cents(subtotal * (taxPct == null ? 14.975 : taxPct) / 100);
  return { base, pct, lines, raw, minApplied: raw < min, subtotal, tax, total: cents(subtotal + tax) };
}

// ---- mesure ----
const SQFT = 10.7639104;
function utm(lat, lng, zone) { // WGS84 → mètres UTM
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996, e2 = f * (2 - f), ep = e2 / (1 - e2), r = Math.PI / 180;
  const p = lat * r, l = (lng - (zone * 6 - 183)) * r, N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2), T = Math.tan(p) ** 2, C = ep * Math.cos(p) ** 2, A = l * Math.cos(p);
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * p - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p) + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p) - 35 * e2 ** 3 / 3072 * Math.sin(6 * p));
  return [500000 + k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep) * A ** 5 / 120),
    k0 * (M + N * Math.tan(p) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep) * A ** 6 / 720))];
}
// 1re mesure : les pans de toit de Google, ramenés au bâtiment complet
function fromInsights(j) {
  const sp = j.solarPotential || {}, w = sp.wholeRoofStats || {}, b = sp.buildingStats || {};
  const segs = (sp.roofSegmentStats || []).map(s => ({ m2: +(s.stats || {}).areaMeters2 || 0, pitch: +s.pitchDegrees || 0, az: +s.azimuthDegrees || 0, lat: (s.center || {}).latitude, lng: (s.center || {}).longitude })).filter(s => s.m2 > 0);
  const sumM2 = segs.reduce((a, s) => a + s.m2, 0);
  const ratio = w.groundAreaMeters2 && b.groundAreaMeters2 ? Math.max(1, b.groundAreaMeters2 / w.groundAreaMeters2) : 1;
  const m2 = (w.areaMeters2 || sumM2) * ratio;
  const pitch = sumM2 ? segs.reduce((a, s) => a + s.pitch * s.m2, 0) / sumM2 : 0;
  return { m2, ratio, pitch, groundM2: b.groundAreaMeters2 || w.groundAreaMeters2 || 0, segs: segs.map(s => ({ ...s, m2: sumM2 ? s.m2 / sumM2 * m2 : 0 })) };
}
// 2e mesure, indépendante : on additionne la surface inclinée pixel par pixel (masque + hauteurs)
function fromRaster({ mask, dsm, w, h, px, cx, cy, tx, ty }) {
  // bâtiment = morceau du masque le plus proche du centre
  let seed = -1, best = Infinity;
  for (let i = 0; i < w * h; i++) if (mask[i] > 0) { const d = (i % w - cx) ** 2 + ((i / w | 0) - cy) ** 2; if (d < best) { best = d; seed = i; } }
  const own = new Uint8Array(w * h);
  if (seed < 0) return { own, m2: 0, groundM2: 0, height: null, cut: false, dist: null };
  const q = [seed]; own[seed] = 1; let cut = false;
  for (let k = 0; k < q.length; k++) {
    const i = q[k], x = i % w, y = i / w | 0;
    if (!x || !y || x === w - 1 || y === h - 1) cut = true;
    if (x && mask[i - 1] > 0 && !own[i - 1]) { own[i - 1] = 1; q.push(i - 1); }
    if (x < w - 1 && mask[i + 1] > 0 && !own[i + 1]) { own[i + 1] = 1; q.push(i + 1); }
    if (y && mask[i - w] > 0 && !own[i - w]) { own[i - w] = 1; q.push(i - w); }
    if (y < h - 1 && mask[i + w] > 0 && !own[i + w]) { own[i + w] = 1; q.push(i + w); }
  }
  // distance entre le point de l'adresse et le bâtiment mesuré
  let dist = null;
  if (tx != null) { let b = Infinity; for (const i of q) { const d = (i % w - tx) ** 2 + ((i / w | 0) - ty) ** 2; if (d < b) b = d; } dist = Math.max(0, Math.sqrt(b) - 1) * px; }
  const ok = v => Number.isFinite(v) && v > -1000, s = Math.max(1, Math.round(0.4 / px));
  let fs = 0, fn = 0; const roof = [], ground = [];
  for (const i of q) {
    const x = i % w, y = i / w | 0; if (ok(dsm[i])) roof.push(dsm[i]);
    if (x < s || y < s || x >= w - s || y >= h - s || !own[i - s] || !own[i + s] || !own[i - s * w] || !own[i + s * w]) continue;
    const a = dsm[i - s], b = dsm[i + s], c = dsm[i - s * w], d = dsm[i + s * w]; if (![a, b, c, d].every(ok)) continue;
    const g2 = ((b - a) / (2 * s * px)) ** 2 + ((d - c) / (2 * s * px)) ** 2;
    if (g2 > 2) continue; // mur, cheminée ou marche entre 2 toits (> 55°)
    fs += Math.sqrt(1 + g2); fn++;
  }
  for (let i = 0; i < w * h; i += 3) if (!(mask[i] > 0) && ok(dsm[i])) ground.push(dsm[i]);
  const pc = (arr, p) => arr.length ? arr.sort((a, b) => a - b)[Math.floor((arr.length - 1) * p)] : null;
  const groundM2 = q.length * px * px, lo = pc(roof, 0.1), g = pc(ground, 0.15);
  return { own, groundM2, m2: groundM2 * (fn ? fs / fn : 1), height: lo != null && g != null ? lo - g : null, cut, dist };
}
// verdict : est-ce qu'on peut se fier au chiffre?
function verdict(a, r, meta) {
  const warn = []; const diff = r && r.m2 ? Math.abs(a.m2 - r.m2) / Math.max(a.m2, r.m2) : null;
  if (!r || !r.m2) warn.push('Une seule mesure disponible : valide avec la photo.');
  else if (diff > 0.05) warn.push(`Les 2 mesures diffèrent de ${Math.round(diff * 100)} % : valide avec la photo.`);
  if (a.ratio > 1.15) warn.push('Une partie du toit est mal définie sur la photo de Google.');
  if (r && r.cut) warn.push('Le bâtiment dépasse de la photo (jumelé ou rangée?).');
  if (r && r.dist > 4) warn.push(`Le toit mesuré est à ${Math.round(r.dist)} m du point de l’adresse : assure-toi que c’est la bonne maison.`);
  if (a.m2 > 420) warn.push('Très grand toit : vérifie que le contour prend pas aussi le voisin (jumelé, rangée).');
  for (const m of meta.extra || []) warn.push(m);
  if (meta.quality && meta.quality !== 'HIGH') warn.push('Photo aérienne de qualité moyenne.');
  if (meta.year && meta.nowYear - meta.year > 6) warn.push(`Photo de ${meta.year} : vérifie qu'il n'y a pas eu d'agrandissement.`);
  if (a.m2 && a.m2 < 40) warn.push('Toit très petit : c’est peut-être un cabanon. Touche la maison sur la photo.');
  return { warn, diff, sure: !warn.length };
}
module.exports = { DEFAULT_CFG, price, cents, SQFT, utm, fromInsights, fromRaster, verdict };
