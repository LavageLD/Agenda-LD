// SOUMISSIONS — client Jobber → services (templates Jobber) → mesure du toit → soumission dans Jobber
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
    return (j.suggestions || []).map(s => s.placePrediction).filter(Boolean).slice(0, 5).map(p => { const f = p.structuredFormat || {}; return { id: p.placeId, text: (p.text || {}).text || '', main: (f.mainText || {}).text || '', sec: (f.secondaryText || {}).text || '' }; });
  }
  const DET = (id, session) => gjson('https://places.googleapis.com/v1/places/' + encodeURIComponent(id) + '?languageCode=fr-CA' + (session ? '&sessionToken=' + encodeURIComponent(session) : ''), { headers: { 'X-Goog-FieldMask': 'location,formattedAddress,addressComponents' } });
  // « 47, 53e avenue, L'Île-Perrot » → { num: '47', name: '53e avenue' }
  const parse = s => { const m = String(s || '').match(/^\s*(\d+)(?:\s?-?[a-z]\b)?\s*,?\s*([^,]+)/i); return m && /[a-z]{2}/i.test(m[2]) ? { num: m[1], name: m[2] } : null; };
  // Adresse de Jobber → la bonne maison chez Google. « exact » seulement si numéro, rue ET ville concordent, avec un seul résultat possible.
  async function resolve({ street, city, postal, session }) {
    const p = parse(street); if (!p) return { exact: null, list: [], why: 'incomplete' };
    const list = await suggest([street, city, postal].filter(Boolean).join(', ').slice(0, 200), session);
    const same = list.filter(x => { const g = parse(x.main); return g && g.num === p.num && norm(g.name) === norm(p.name); });
    const inCity = city ? same.filter(x => norm(x.sec.split(',')[0]) === norm(city)) : [];
    return { exact: inCity.length === 1 ? inCity[0] : null, list: same.length ? same : list, why: !city ? 'city' : same.length ? 'several' : 'none' };
  }
  const tif = async url => { const r = await goog(url); if (!r.ok) throw new Error('Image Google ' + r.status); return (await require('geotiff').fromArrayBuffer(await r.arrayBuffer())).getImage(); };

  async function measure({ placeId, session, lat, lng, want }) {
    let addr = null; const extra = [];
    if (placeId) {
      const p = await DET(placeId, session);
      addr = addrOf(p); lat = p.location.latitude; lng = p.location.longitude;
      if (!comp(p, 'street_number')) return { addr, found: false, vague: true };
      const zip = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (want && want.num && want.num !== String(parseInt(addr.street))) extra.push(`Le numéro de porte diffère de Jobber (${want.num}).`);
      if (want && zip(want.postal) && zip(addr.postal) && zip(want.postal) !== zip(addr.postal)) extra.push(`Code postal différent : Jobber dit ${want.postal}, Google dit ${addr.postal}.`);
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
      const [cx, cy] = at(c.latitude, c.longitude), [tx, ty] = at(lat, lng);
      r = R.fromRaster({ mask, dsm, w, h, px, cx, cy, tx, ty });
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
    const v = R.verdict(a, r, { quality: ins.imageryQuality, year: d.year, nowYear: new Date().getFullYear(), extra });
    return {
      addr, found: true, sqft: Math.round(a.m2 * R.SQFT), sqft2: r && r.m2 ? Math.round(r.m2 * R.SQFT) : null, groundSqft: Math.round(a.groundM2 * R.SQFT),
      pitch: Math.round(a.pitch), floors: r && r.height != null ? (r.height > 4.3 ? 2 : 1) : null, height: r && r.height != null ? Math.round(r.height * 10) / 10 : null,
      segs: a.segs.map((s, i) => ({ sqft: Math.round(s.m2 * R.SQFT), pitch: Math.round(s.pitch), x: pts ? pts[i][0] : null, y: pts ? pts[i][1] : null })),
      img, box, date: d.year ? `${d.year}-${String(d.month || 1).padStart(2, '0')}` : null, quality: ins.imageryQuality || null, sure: v.sure, warn: v.warn
    };
  }

  // ---- Jobber ----
  const digits = s => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\bst(e?)\b(?=[\s.-]+[a-z])/g, 'saint$1').replace(/\b(rue|ch|chemin|av|ave|avenue|boul|boulevard|blvd|mtee|montee|pl|place|st|street|rd|road)\b\.?/g, '').replace(/[^a-z0-9]/g, '');
  const CQ = `query C($q:String!){clients(first:8,searchTerm:$q){nodes{id name firstName phones{number primary} emails{address primary} clientProperties(first:10){nodes{id address{street city province postalCode}}}}}}`;
  const top = (a, k) => { const p = (a || []).find(x => x.primary) || (a || [])[0]; return p ? p[k] : ''; };
  async function findClients(tok, q) {
    const d = await gql(tok, CQ, { q });
    return d.clients.nodes.map(c => ({ id: c.id, name: c.name, first: c.firstName || '', phone: top(c.phones, 'number'), email: top(c.emails, 'address'), allPhones: (c.phones || []).map(p => digits(p.number)), allEmails: (c.emails || []).map(e => String(e.address).toLowerCase()), props: c.clientProperties.nodes.map(p => ({ id: p.id, street: (p.address || {}).street || '', city: (p.address || {}).city || '', postal: (p.address || {}).postalCode || '' })) }));
  }
  const must = (p, what) => { if (p.userErrors && p.userErrors.length) throw new Error(what + ' : ' + p.userErrors.map(e => e.message).join(', ')); return p; };
  const jadr = a => ({ street1: a.street, city: a.city, province: a.province || 'Québec', postalCode: a.postal, country: 'Canada' });

  // ---- templates Jobber : messages, contrats et lignes toujours à jour ----
  let TPL = null;
  async function templates(fresh) {
    if (TPL && !fresh && Date.now() - TPL.at < 600000) return TPL.v;
    const tok = await jAccess(); if (!tok) bad('failed-precondition', 'Jobber pas connecté');
    const d = await gql(tok, '{quoteTemplates(first:20){nodes{id name message disclaimer jobDescription requiredDeposit{rate type} lineItems(first:15){nodes{name description quantity unitPrice optional textOnly linkedProductOrService{id}}}}}}');
    const e = await gql(tok, '{productOrServices(first:100){nodes{id name description defaultUnitCost visible}}}');
    const prods = e.productOrServices.nodes.filter(p => p.visible !== false).map(p => ({ id: p.id, name: p.name, description: p.description || '', price: +p.defaultUnitCost || 0 }));
    const pid = n => (prods.find(p => norm(p.name) === norm(n)) || {}).id || null;
    const isRoof = n => /toiture/i.test(n) && !/neige|d[ée]blay/i.test(n);
    const services = d.quoteTemplates.nodes.filter(t => t.lineItems.nodes.length).map(t => ({
      id: t.id, name: t.name, message: t.message || '', contract: t.disclaimer || '', roof: isRoof(t.name), deposit: t.requiredDeposit && t.requiredDeposit.rate > 0 ? { rate: t.requiredDeposit.rate, type: t.requiredDeposit.type } : null,
      lines: t.lineItems.nodes.map(l => ({ name: l.name, description: l.description || '', qty: +l.quantity || 1, price: +l.unitPrice || 0, optional: !!l.optional, textOnly: !!l.textOnly, prod: (l.linkedProductOrService || {}).id || pid(l.name) }))
    }));
    if (!services.some(t => t.roof)) { const p = prods.find(q => isRoof(q.name)); services.push({ id: 'toiture', name: 'Lavage de toiture', message: '', contract: '', roof: true, noTpl: true, deposit: null, lines: [{ name: 'Lavage de toiture', description: p ? p.description : '', qty: 1, price: 0, optional: false, textOnly: false, prod: p ? p.id : null }] }); }
    services.sort((a, b) => b.roof - a.roof || a.name.localeCompare(b.name, 'fr'));
    TPL = { at: Date.now(), v: { services, products: prods.filter(p => !isRoof(p.name) && !services.some(t => t.lines.some(l => l.prod === p.id))) } };
    return TPL.v;
  }

  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  // La superficie envoyée doit être celle mesurée (moins les pans enlevés), ou entrée à la main, et TOUJOURS confirmée sur la photo.
  async function checkRoof(r, street) {
    const sqft = Math.round(+r.sqft);
    if (!(sqft >= 100 && sqft <= 60000)) bad('invalid-argument', 'Superficie invalide');
    if (r.ok !== true) bad('failed-precondition', 'Confirme le toit sur la photo avant d’envoyer');
    if (r.manual === true) return { sqft, measured: null, manual: true };
    const m = (await db.collection('roofs').doc(str(r.mid, 40).replace(/[^A-Za-z0-9]/g, '') || 'x').get()).data();
    if (!m) bad('failed-precondition', 'Mesure introuvable : refais la mesure');
    const off = [...new Set(Array.isArray(r.off) ? r.off.map(Number) : [])];
    const want = m.sqft - off.reduce((t, i) => t + (m.segs[i] || 0), 0);
    if (want !== sqft) bad('failed-precondition', 'La superficie diffère de la mesure : refais la mesure');
    const a = parse(street), b = parse(m.street);
    if (!a || !b || a.num !== b.num) bad('failed-precondition', 'Le toit mesuré est pas à la même adresse que la soumission');
    return { sqft, measured: m.sqft, sure: m.sure, manual: false };
  }

  async function pushQuote(uid, x) {
    const qid = String(x.qid || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 40), a = x.addr || {}, cl = x.client || {};
    const L = (Array.isArray(x.lines) ? x.lines : []).slice(0, 60), rl = L.filter(l => l.roof);
    if (!qid || !L.length) bad('invalid-argument', 'Aucun service choisi');
    if (rl.length > 1 || (rl.length && !x.roof)) bad('invalid-argument', 'Toiture invalide');
    if (!x.propertyId && (!a.street || !a.city)) bad('invalid-argument', 'Adresse incomplète');
    if (!cl.id && (x.propertyId || !(cl.first || cl.last))) bad('invalid-argument', 'Nom du client manquant');
    for (const l of L) {
      if (!str(l.name, 200).trim()) bad('invalid-argument', 'Une ligne a pas de nom');
      if (!l.roof && !l.textOnly && !(Number.isFinite(+l.price) && +l.price >= 0 && +l.price <= 200000 && +l.qty > 0 && +l.qty <= 10000)) bad('invalid-argument', 'Prix invalide : ' + str(l.name, 60));
    }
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
      const PQ = 'query P($id:EncodedId!){client(id:$id){clientProperties(first:30){nodes{id address{street city}}}}}';
      let clientId = cl.id || prev.clientId || null, propertyId = null, street = a.street, matched = '';
      if (x.propertyId) {
        const f = (await gql(tok, PQ, { id: clientId })).client.clientProperties.nodes.find(p => p.id === x.propertyId);
        if (!f) bad('invalid-argument', 'Cette adresse appartient pas à ce client');
        propertyId = f.id; street = (f.address || {}).street;
      }
      const roof = rl.length ? await checkRoof(x.roof, street) : null;
      const cfg = (await db.doc('meta/quoteCfg').get()).data() || R.DEFAULT_CFG;
      const meta = await gql(tok, '{taxRates(first:20){nodes{id tax}}}');
      const tax = meta.taxRates.nodes.find(t => Math.abs(t.tax - 14.975) < 0.001); if (!tax) throw new Error('Taxes TPS/TVQ introuvables dans Jobber');
      const calc = roof ? R.price(cfg, roof.sqft, x.roof.choices, tax.tax, x.roof.noMin === true && L.some(l => !l.roof)) : null;
      // le prix vu à l'écran doit être celui envoyé
      if (roof && Math.abs((+x.roof.override > 0 ? R.cents(+x.roof.override) : calc.subtotal) - +rl[0].price) > 0.011) bad('failed-precondition', 'Le prix du toit a changé : ferme et rouvre l’app, puis réessaie');
      // le prix du toit est toujours refait ici
      const lines = L.map(l => {
        const o = { name: str(l.name, 200).trim(), description: str(l.description, 6000), taxable: true, saveToProductsAndServices: false };
        if (l.textOnly) return { ...o, textOnly: true };
        if (l.roof) o.description = `Superficie de la toiture : ${roof.sqft.toLocaleString('fr-CA')} pi²\n\n${o.description}`.trim();
        return { ...o, quantity: l.roof ? 1 : +l.qty, unitPrice: l.roof ? (+x.roof.override > 0 ? R.cents(+x.roof.override) : calc.subtotal) : R.cents(+l.price), ...(l.optional ? { optional: true, recommended: false } : {}), ...(l.prod ? { productOrServiceId: str(l.prod, 200) } : {}) };
      });
      if (!lines.some(l => l.unitPrice > 0)) bad('invalid-argument', 'La soumission est à 0 $');
      const sub = R.cents(lines.filter(l => !l.optional && !l.textOnly).reduce((t, l) => t + R.cents(l.quantity * l.unitPrice), 0));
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
        const f = (await gql(tok, PQ, { id: clientId })).client.clientProperties.nodes.find(q => norm((q.address || {}).street) === norm(a.street) && (!(q.address || {}).city || norm(q.address.city) === norm(a.city)));
        propertyId = f ? f.id : must((await gql(tok, 'mutation P($c:EncodedId!,$i:PropertyCreateInput!){propertyCreate(clientId:$c,input:$i){properties{id} userErrors{message}}}', { c: clientId, i: { properties: [{ address: jadr(a) }] } })).propertyCreate, 'Adresse').properties[0].id;
      }
      const title = str(x.title, 200).trim() || lines[0].name, F = 'id quoteNumber jobberWebUri amounts{subtotal total}';
      let q = null;
      // dernier essai coupé en plein envoi : la soumission existe peut-être déjà
      if (prev.tried) {
        const d = await gql(tok, `query D($s:ISO8601DateTime!,$e:ISO8601DateTime!){quotes(first:20,filter:{createdAt:{after:$s,before:$e}}){nodes{${F} title client{id}}}}`, { s: new Date(prev.tried - 5000).toISOString(), e: new Date(Date.now() + 60000).toISOString() });
        q = d.quotes.nodes.find(n => n.client && n.client.id === clientId && n.title === title) || null;
      }
      if (!q) {
        // même vendeur que tes soumissions faites dans Jobber (compte patron)
        let seller = null; try { seller = ((await gql(tok, '{users(first:30){nodes{id isAccountOwner}}}')).users.nodes.find(u => u.isAccountOwner) || {}).id; } catch (e) { console.error('vendeur', e.message); }
        const dep = x.deposit && +x.deposit.rate > 0 && ['Percent', 'Unit'].includes(x.deposit.type) ? { rate: +x.deposit.rate, type: x.deposit.type } : null;
        await ref.set({ tried: Date.now() }, { merge: true });
        q = must((await gql(tok, `mutation Q($a:QuoteCreateAttributes!){quoteCreate(attributes:$a){quote{${F}} userErrors{message}}}`, { a: {
          clientId, propertyId, title, taxRateId: tax.id, lineItems: lines,
          ...(x.message ? { message: str(x.message, 10000) } : {}), ...(x.contract ? { contractDisclaimer: str(x.contract, 40000) } : {}), ...(dep ? { deposit: dep } : {}), ...(seller ? { salespersonId: seller } : {})
        } })).quoteCreate, 'Soumission').quote;
      }
      const done = { state: 'done', url: q.jobberWebUri, number: q.quoteNumber, jobberId: q.id, subtotal: +q.amounts.subtotal, total: +q.amounts.total, title, lines: lines.map(l => ({ name: l.name, qty: l.quantity || 0, price: l.unitPrice || 0, optional: !!l.optional })), roof: roof ? { ...roof, choices: x.roof.choices || {}, override: +x.roof.override || null, calc } : null, name: matched || cl.name || [cl.first, cl.last].filter(Boolean).join(' '), street: street || '', by: uid, at: Date.now() };
      await ref.set(done, { merge: true });
      return { url: done.url, number: done.number, total: done.total, matched, mismatch: Math.abs(done.subtotal - sub) > 0.02 };
    } catch (e) {
      await ref.set({ state: 'error', err: String(e.message).slice(0, 400) }, { merge: true });
      if (e instanceof HttpsError) throw e;
      if (/permission|scope|not authorized|hidden/i.test(e.message)) bad('failed-precondition', 'Jobber refuse l’écriture : ajoute Clients et Quotes en « Write », puis Reconnecter.');
      bad('internal', String(e.message).slice(0, 250));
    }
  }

  async function roofCall(d) {
    const s = (v, n) => v ? str(v, n) : '';
    const want = { num: (parse(d.street) || {}).num, postal: s(d.postal, 12) };
    const m = await measure({ placeId: d.placeId ? s(d.placeId, 300) : null, session: s(d.session, 36), lat: +d.lat, lng: +d.lng, want });
    if (!m.found) return m;
    let street = (m.addr || {}).street || '';
    if (!d.placeId && d.prev) street = ((await db.collection('roofs').doc(s(d.prev, 40).replace(/[^A-Za-z0-9]/g, '') || 'x').get()).data() || {}).street || '';
    const mid = require('crypto').randomBytes(12).toString('hex');
    await db.collection('roofs').doc(mid).set({ sqft: m.sqft, sqft2: m.sqft2, segs: m.segs.map(g => g.sqft), sure: m.sure, warn: m.warn, street, at: Date.now() });
    return { ...m, mid };
  }

  // Test complet, lancé par un patron dans l'app. Lecture seule : rien n'est créé dans Jobber.
  async function selfTest() {
    const out = [], t = async (name, f) => { try { out.push({ name, ok: true, info: await f() }); } catch (e) { out.push({ name, ok: false, info: String(e.message).slice(0, 250) }); } };
    let tok = null;
    await t('Connexion Jobber', async () => { tok = await jAccess(); if (!tok) throw new Error('Pas connecté. Touche « Reconnecter Jobber ».'); await gql(tok, '{clients(first:1){nodes{id}}}'); return 'Connecté'; });
    if (tok) {
      await t('Recherche de clients', async () => { await findClients(tok, 'jean'); return 'Ça marche'; });
      await t('Templates et contrats', async () => { const x = await templates(true); return `${x.services.length} services, ${x.services.filter(s => s.contract).length} contrats`; });
      await t('Taxes', async () => { const d = await gql(tok, '{taxRates(first:20){nodes{tax}}}'); if (!d.taxRates.nodes.some(x => Math.abs(x.tax - 14.975) < 0.001)) throw new Error('TPS/TVQ introuvables : mets « Tax Rates » à ON'); return '14,975 %'; });
      await t('Vendeur', async () => { const d = await gql(tok, '{users(first:30){nodes{isAccountOwner}}}'); return d.users.nodes.some(u => u.isAccountOwner) ? 'Trouvé' : 'Aucun compte principal trouvé'; });
    }
    let hit = null; // lieu public
    await t('Adresses Google', async () => { const x = await resolve({ street: '431 avenue Saint-Charles', city: 'Vaudreuil-Dorion' }); hit = x.exact || x.list[0]; if (!hit) throw new Error('Aucun résultat'); return x.exact ? 'Trouvée automatiquement' : 'Trouvée, choix à confirmer'; });
    if (hit) await t('Mesure de toit Google', async () => { const m = await measure({ placeId: hit.id }); if (!m.found) throw new Error('Pas de mesure pour l’adresse de test'); if (!m.img) throw new Error(`Mesure ${m.sqft} pi², mais la photo marche pas`); return `${m.sqft} et ${m.sqft2} pi², avec photo`; });
    return { list: out, ok: out.every(x => x.ok) };
  }

  const call = (opt, fn) => onCall({ maxInstances: 3, timeoutSeconds: 60, ...opt }, async req => {
    const uid = await owner(req);
    try { return await fn(req.data || {}, uid); } catch (e) { if (e instanceof HttpsError) throw e; console.error(e); bad('internal', String(e.message).slice(0, 250)); }
  });
  return {
    quoteTest: call({ memory: '1GiB', timeoutSeconds: 120 }, selfTest),
    _test: selfTest, _measure: measure, _push: pushQuote, _resolve: resolve, _tpl: templates, _roof: roofCall,
    quoteAddr: call({ memory: '256MiB' }, async d => { const q = String(d.q || '').trim().slice(0, 120); return { list: q.length < 3 ? [] : await suggest(q, String(d.session || '').slice(0, 36)) }; }),
    quoteRoof: call({ memory: '1GiB' }, roofCall),
    quoteTpl: call({ memory: '256MiB' }, d => templates(!!d.fresh)),
    quoteFind: call({ memory: '256MiB' }, async d => { const ses = String(d.session || '').slice(0, 36); if (d.placeId) { const p = await DET(String(d.placeId).slice(0, 300), ses); return { addr: addrOf(p) }; } return resolve({ street: str(d.street, 160), city: str(d.city, 80), postal: str(d.postal, 12), session: ses }); }),
    quoteClients: call({ memory: '256MiB' }, async d => { const q = String(d.q || '').trim().slice(0, 80); if (q.length < 2) return { list: [] }; const t = await jAccess(); if (!t) bad('failed-precondition', 'Jobber pas connecté'); return { list: (await findClients(t, q)).map(({ allPhones, allEmails, ...c }) => c) }; }),
    quotePush: call({ memory: '512MiB', timeoutSeconds: 120 }, (d, uid) => pushQuote(uid, d))
  };
};
