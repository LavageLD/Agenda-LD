// SOUMISSIONS — adresse → mesure du toit → prix → soumission dans Jobber
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const R = require('./roof');
const PROJECT = process.env.GCLOUD_PROJECT || 'agenda-ld-bfbd3';

module.exports = ({ db, admin, gql, jAccess }) => {
  const bad = (c, m) => { throw new HttpsError(c, m); };
  async function owner(req) {
    const uid = req.auth && req.auth.uid;
    const a = (await db.doc('meta/admins').get()).data() || {};
    if (!uid || !(a.uids || []).includes(uid)) bad('permission-denied', 'Réservé aux patrons');
    return uid;
  }
  async function goog(url, opt = {}) {
    const t = (await admin.app().options.credential?.getAccessToken?.() || await admin.credential.applicationDefault().getAccessToken()).access_token;
    return fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + t, 'X-Goog-User-Project': PROJECT, ...(opt.headers || {}) } });
  }
  async function gjson(url, opt) {
    const r = await goog(url, opt), j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error('Google ' + r.status + ' ' + String((j.error || {}).message || '').slice(0, 300)); e.status = r.status; throw e; }
    return j;
  }
  const comp = (p, t, k = 'longText') => ((p.addressComponents || []).find(c => (c.types || []).includes(t)) || {})[k] || '';
  const addrOf = p => ({
    street: [comp(p, 'street_number'), comp(p, 'route')].filter(Boolean).join(' '), city: comp(p, 'locality') || comp(p, 'sublocality') || comp(p, 'administrative_area_level_3'),
    province: comp(p, 'administrative_area_level_1'), postal: comp(p, 'postal_code'), country: 'Canada', full: p.formattedAddress || ''
  });

  async function suggest(q, session) {
    const j = await gjson('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: q, languageCode: 'fr-CA', regionCode: 'ca', includedRegionCodes: ['ca'], sessionToken: session, locationBias: { circle: { center: { latitude: 45.4, longitude: -74.03 }, radius: 50000 } } })
    });
    return (j.suggestions || []).map(s => s.placePrediction).filter(Boolean).slice(0, 5).map(p => ({ id: p.placeId, text: (p.text || {}).text || '' }));
  }
  const tif = async url => { const r = await goog(url); if (!r.ok) throw new Error('Image Google ' + r.status); return (await require('geotiff').fromArrayBuffer(await r.arrayBuffer())).getImage(); };

  async function measure({ placeId, session, lat, lng }) {
    let addr = null;
    if (placeId) {
      const p = await gjson('https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId) + '?languageCode=fr-CA' + (session ? '&sessionToken=' + encodeURIComponent(session) : ''), { headers: { 'X-Goog-FieldMask': 'location,formattedAddress,addressComponents' } });
      addr = addrOf(p); lat = p.location.latitude; lng = p.location.longitude;
    }
    let ins = null;
    for (const q of ['MEDIUM', 'BASE']) {
      try { ins = await gjson(`https://solar.googleapis.com/v1/buildingInsights:findClosest?location.latitude=${lat}&location.longitude=${lng}&requiredQuality=${q}`); break; }
      catch (e) { if (e.status !== 404 && !(q === 'BASE' && e.status === 400)) throw e; }
    }
    if (!ins) return { addr, found: false };
    const a = R.fromInsights(ins), c = ins.center, d = ins.imageryDate || {};
    let r = null, img = null, pts = null, box = null;
    try {
      const bb = ins.boundingBox || {}, mLat = 111320, mLng = mLat * Math.cos(c.latitude * Math.PI / 180);
      const half = bb.ne ? Math.hypot((bb.ne.latitude - bb.sw.latitude) * mLat, (bb.ne.longitude - bb.sw.longitude) * mLng) / 2 : 15;
      const rad = Math.round(Math.min(70, Math.max(20, half + 9)));
      const L = await gjson(`https://solar.googleapis.com/v1/dataLayers:get?location.latitude=${c.latitude}&location.longitude=${c.longitude}&radiusMeters=${rad}&view=IMAGERY_LAYERS&requiredQuality=${ins.imageryQuality || 'MEDIUM'}&pixelSizeMeters=${rad > 45 ? 0.25 : 0.1}`);
      const [im, id, ic] = await Promise.all([tif(L.maskUrl), tif(L.dsmUrl), tif(L.rgbUrl)]);
      const w = id.getWidth(), h = id.getHeight(), [x0, y0, x1, y1] = id.getBoundingBox(), px = (x1 - x0) / w;
      const [mask] = await im.readRasters({ width: w, height: h }), [dsm] = await id.readRasters(), rgb = await ic.readRasters({ width: w, height: h });
      const epsg = id.getGeoKeys().ProjectedCSTypeGeoKey, zone = epsg % 100;
      const at = (la, ln) => { const [e, n] = R.utm(la, ln, zone); return [(e - x0) / px, (y1 - n) / px]; };
      const [cx, cy] = at(c.latitude, c.longitude);
      r = R.fromRaster({ mask, dsm, w, h, px, cx, cy });
      // photo + contour du toit
      const buf = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        const x = i % w, y = i / w | 0, t = Math.max(1, Math.round(w / 260));
        const edge = r.own[i] && (x < t || y < t || x >= w - t || y >= h - t || !r.own[i - t] || !r.own[i + t] || !r.own[i - t * w] || !r.own[i + t * w]);
        buf[i * 4] = edge ? 34 : rgb[0][i]; buf[i * 4 + 1] = edge ? 224 : rgb[1][i]; buf[i * 4 + 2] = edge ? 255 : rgb[2][i]; buf[i * 4 + 3] = 255;
      }
      img = 'data:image/jpeg;base64,' + require('jpeg-js').encode({ data: buf, width: w, height: h }, 82).data.toString('base64');
      pts = a.segs.map(s => { const [x, y] = at(s.lat, s.lng); return [x / w, y / h]; });
      box = { lat: c.latitude, lng: c.longitude, cx: cx / w, cy: cy / h, m: w * px };
    } catch (e) { console.error('roof raster', e.message); r = null; }
    const v = R.verdict(a, r, { quality: ins.imageryQuality, year: d.year, nowYear: new Date().getFullYear() });
    return {
      addr, found: true, sqft: Math.round(a.m2 * R.SQFT), sqft2: r && r.m2 ? Math.round(r.m2 * R.SQFT) : null, groundSqft: Math.round(a.groundM2 * R.SQFT),
      pitch: Math.round(a.pitch), floors: r && r.height != null ? (r.height > 4.3 ? 2 : 1) : null, height: r && r.height != null ? Math.round(r.height * 10) / 10 : null,
      segs: a.segs.map((s, i) => ({ sqft: Math.round(s.m2 * R.SQFT), pitch: Math.round(s.pitch), x: pts ? pts[i][0] : null, y: pts ? pts[i][1] : null })),
      img, box, date: d.year ? `${d.year}-${String(d.month || 1).padStart(2, '0')}` : null, quality: ins.imageryQuality || null, sure: v.sure, warn: v.warn
    };
  }

  // ---- Jobber ----
  const digits = s => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b(rue|ch|chemin|av|ave|avenue|boul|boulevard|blvd|mtee|montee|pl|place|st|street|rd|road)\b\.?/g, '').replace(/[^a-z0-9]/g, '');
  const CQ = `query C($q:String!){clients(first:8,searchTerm:$q){nodes{id name phones{number primary} emails{address primary} clientProperties(first:10){nodes{id address{street city province postalCode}}}}}}`;
  const top = (a, k) => { const p = (a || []).find(x => x.primary) || (a || [])[0]; return p ? p[k] : ''; };
  async function findClients(tok, q) {
    const d = await gql(tok, CQ, { q });
    return d.clients.nodes.map(c => ({ id: c.id, name: c.name, phone: top(c.phones, 'number'), email: top(c.emails, 'address'), allPhones: (c.phones || []).map(p => digits(p.number)), allEmails: (c.emails || []).map(e => String(e.address).toLowerCase()), props: c.clientProperties.nodes.map(p => ({ id: p.id, street: (p.address || {}).street || '', city: (p.address || {}).city || '', postal: (p.address || {}).postalCode || '' })) }));
  }
  const must = (p, what) => { if (p.userErrors && p.userErrors.length) throw new Error(what + ' : ' + p.userErrors.map(e => e.message).join(', ')); return p; };
  const jadr = a => ({ street1: a.street, city: a.city, province: a.province || 'Québec', postalCode: a.postal, country: 'Canada' });

  async function pushQuote(uid, x) {
    const qid = String(x.qid || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    const sqft = Math.round(+x.sqft), a = x.addr || {}, cl = x.client || {};
    if (!qid || !(sqft >= 100 && sqft <= 60000)) bad('invalid-argument', 'Superficie invalide');
    if (!a.street || !a.city) bad('invalid-argument', 'Adresse incomplète');
    if (!cl.id && !(cl.first || cl.last)) bad('invalid-argument', 'Nom du client manquant');
    const ref = db.collection('quotes').doc(qid);
    // un double-clic ne doit jamais créer 2 soumissions
    const prev = await db.runTransaction(async t => {
      const s = await t.get(ref), o = s.data() || {};
      if (o.state === 'done') return o;
      if (o.state === 'sending' && Date.now() - o.at < 90000) bad('already-exists', 'Envoi déjà en cours');
      t.set(ref, { state: 'sending', at: Date.now(), by: uid }, { merge: true }); return { ...o, state: 'go' };
    });
    if (prev.state === 'done') return { url: prev.url, number: prev.number, total: prev.total, again: true };
    try {
      const tok = await jAccess(); if (!tok) throw new Error('Jobber pas connecté');
      const cfg = (await db.doc('meta/quoteCfg').get()).data() || R.DEFAULT_CFG;
      const meta = await gql(tok, '{taxRates(first:20){nodes{id tax}} productOrServices(first:100){nodes{id name description}}}');
      const tax = meta.taxRates.nodes.find(t => Math.abs(t.tax - 14.975) < 0.001); if (!tax) throw new Error('Taxes TPS/TVQ introuvables dans Jobber');
      const prod = meta.productOrServices.nodes.find(p => norm(p.name) === norm('Lavage de toiture'));
      const p = R.price(cfg, sqft, x.choices, tax.tax);
      const sub = +x.override > 0 ? R.cents(+x.override) : p.subtotal;
      let clientId = prev.clientId || cl.id || null, propertyId = prev.propertyId || null, matched = '';
      if (!clientId) {
        const ph = digits(cl.phone), em = String(cl.email || '').trim().toLowerCase();
        for (const q of [ph, em].filter(Boolean)) {
          const f = (await findClients(tok, q)).find(c => (ph && c.allPhones.includes(ph)) || (em && c.allEmails.includes(em)));
          if (f) { clientId = f.id; matched = f.name; break; }
        }
      }
      if (!clientId) {
        const d = must((await gql(tok, 'mutation C($i:ClientCreateInput!){clientCreate(input:$i){client{id} userErrors{message}}}', { i: {
          firstName: cl.first || '', lastName: cl.last || '', ...(cl.phone ? { phones: [{ number: cl.phone, primary: true, description: 'MAIN' }] } : {}), ...(cl.email ? { emails: [{ address: cl.email.trim(), primary: true, description: 'MAIN' }] } : {})
        } })).clientCreate, 'Client');
        clientId = d.client.id;
      }
      await ref.set({ clientId }, { merge: true });
      if (!propertyId) {
        const d = await gql(tok, 'query P($id:EncodedId!){client(id:$id){clientProperties(first:30){nodes{id address{street city}}}}}', { id: clientId });
        const f = d.client.clientProperties.nodes.find(q => norm((q.address || {}).street) === norm(a.street));
        propertyId = f ? f.id : must((await gql(tok, 'mutation P($c:EncodedId!,$i:PropertyCreateInput!){propertyCreate(clientId:$c,input:$i){properties{id} userErrors{message}}}', { c: clientId, i: { properties: [{ address: jadr(a) }] } })).propertyCreate, 'Adresse').properties[0].id;
        await ref.set({ propertyId }, { merge: true });
      }
      const desc = `Superficie de la toiture : ${sqft.toLocaleString('fr-CA')} pi²\n\n${(prod && prod.description) || ''}`.trim();
      const q = must((await gql(tok, 'mutation Q($a:QuoteCreateAttributes!){quoteCreate(attributes:$a){quote{id quoteNumber jobberWebUri amounts{subtotal total}} userErrors{message}}}', { a: {
        clientId, propertyId, title: 'Lavage de toiture', taxRateId: tax.id,
        lineItems: [{ name: 'Lavage de toiture', description: desc, quantity: 1, unitPrice: sub, taxable: true, saveToProductsAndServices: false, ...(prod ? { productOrServiceId: prod.id } : {}) }]
      } })).quoteCreate, 'Soumission').quote;
      const done = { state: 'done', url: q.jobberWebUri, number: q.quoteNumber, jobberId: q.id, subtotal: +q.amounts.subtotal, total: +q.amounts.total, sqft, measured: +x.measured || null, choices: x.choices || {}, override: +x.override || null, calc: p, name: matched || cl.name || [cl.first, cl.last].filter(Boolean).join(' '), addr: a, by: uid, at: Date.now() };
      await ref.set(done, { merge: true });
      return { url: done.url, number: done.number, total: done.total, matched, mismatch: Math.abs(done.subtotal - sub) > 0.02 };
    } catch (e) {
      await ref.set({ state: 'error', err: String(e.message).slice(0, 400) }, { merge: true });
      if (/permission|scope|not authorized|hidden/i.test(e.message)) bad('failed-precondition', 'Jobber refuse l’écriture : ajoute Clients et Quotes en « Write », puis Reconnecter.');
      bad('internal', String(e.message).slice(0, 250));
    }
  }

  const call = (opt, fn) => onCall({ maxInstances: 3, timeoutSeconds: 60, ...opt }, async req => {
    const uid = await owner(req);
    try { return await fn(req.data || {}, uid); } catch (e) { if (e instanceof HttpsError) throw e; console.error(e); bad('internal', String(e.message).slice(0, 250)); }
  });
  return {
    _measure: measure, _push: pushQuote,
    quoteAddr: call({ memory: '256MiB' }, async d => { const q = String(d.q || '').trim().slice(0, 120); return { list: q.length < 3 ? [] : await suggest(q, String(d.session || '').slice(0, 36)) }; }),
    quoteRoof: call({ memory: '1GiB' }, d => measure({ placeId: d.placeId ? String(d.placeId).slice(0, 300) : null, session: d.session ? String(d.session).slice(0, 36) : '', lat: +d.lat, lng: +d.lng })),
    quoteClients: call({ memory: '256MiB' }, async d => { const q = String(d.q || '').trim().slice(0, 80); if (q.length < 2) return { list: [] }; const t = await jAccess(); if (!t) bad('failed-precondition', 'Jobber pas connecté'); return { list: (await findClients(t, q)).map(({ allPhones, allEmails, ...c }) => c) }; }),
    quotePush: call({ memory: '512MiB', timeoutSeconds: 120 }, (d, uid) => pushQuote(uid, d))
  };
};
