// Serveur Agenda LD : envoie les notifs push sur les cells
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

admin.initializeApp();
setGlobalOptions({ region: 'northamerica-northeast1', maxInstances: 3 });
const db = admin.firestore();
const APP = 'https://lavageld.github.io/Agenda-LD/';
const TZ = 'America/Toronto';

// pause de notifs de chaque personne (22 h à 6 h par défaut)
const hm = t => { const [h, m] = String(t || '').split(':').map(Number); return h * 60 + (m || 0); };
function quiet(prefs) {
  const p = prefs || {};
  if (p.quietOn === false) return false;
  const a = hm(p.quietStart || '22:00'), b = hm(p.quietEnd || '06:00'), m = local().min;
  return a === b ? false : a > b ? (m >= a || m < b) : (m >= a && m < b);
}
// Envoie une notif — ou la garde pour la fin de la pause (une seule par sujet)
async function push(uid, title, body, link) {
  const u = (await db.collection('users').doc(uid).get()).data() || {};
  if (quiet(u.prefs)) {
    const key = uid + '_' + require('crypto').createHash('sha1').update(title).digest('hex').slice(0, 16);
    await db.collection('pushQueue').doc(key).set({ uid, title, body, at: Date.now(), ...(link ? { link } : {}) });
    return;
  }
  return pushNow(uid, title, body, link);
}
async function pushNow(uid, title, body, link) {
  const snap = await db.collection('users').doc(uid).collection('tokens').get();
  if (snap.empty) return;
  const tokens = snap.docs.map(d => d.data().token);
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    webpush: { fcmOptions: { link: link || APP }, notification: { icon: APP + 'icon-192.png' } }
  });
  // on oublie les cells qui n'existent plus
  const dead = [];
  res.responses.forEach((r, i) => {
    const c = r.error && r.error.code;
    if (!r.success && ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(c)) dead.push(snap.docs[i].ref.delete());
  });
  await Promise.all(dead);
}

// 1) Quelqu'un t'assigne une tâche / coche une tâche → notif
exports.pushNotif = onDocumentCreated('notifs/{id}', async ev => {
  const n = ev.data && ev.data.data();
  if (!n || !n.to) return;
  await push(n.to, n.text || 'Agenda LD', n.sub || '');
});

// --- heure de Montréal ---
function local() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const abs = (ymd, min) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) / 60000 + min;
const toMin = t => { if (!t) return null; const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// Moment du rappel (une tâche pas cochée suit la journée d'aujourd'hui)
function fireAt(it, today) {
  const r = it.reminder;
  if (!r || r === 'none') return null;
  const ds = it.type === 'task' && it.date < today ? today : it.date;
  if (r === 'eve') return abs(ds, -5 * 60); // la veille à 19 h
  const m = toMin(it.start);
  if (r === 'morning' || m == null) return abs(ds, 7 * 60);
  return abs(ds, m - Number(r));
}
const when = it => (it.start ? it.start.replace(':', ' h ') : 'aujourd’hui');

// 2) Rappels — vérifie aux 5 minutes (la pause de chacun est gérée dans push)
exports.reminders = onSchedule({ schedule: 'every 5 minutes', timeZone: TZ }, async () => {
  const { ymd, min } = local();
  const now = abs(ymd, min), nowMs = Date.now(), lookback = 15;
  // notifs en attente : on les envoie à ceux dont la pause est finie
  const q = await db.collection('pushQueue').get();
  if (!q.empty) {
    const us = new Map((await db.collection('users').get()).docs.map(d => [d.id, d.data()]));
    await Promise.all(q.docs.map(async d => { const x = d.data(); if (quiet((us.get(x.uid) || {}).prefs)) return; await pushNow(x.uid, x.title, x.body, x.link); await d.ref.delete(); }));
  }
  const day = n => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + n)).toISOString().slice(0, 10);
  const col = db.collection('items');
  const [near, late] = await Promise.all([
    col.where('done', '==', false).where('date', '>=', day(0)).where('date', '<=', day(1)).get(),
    col.where('done', '==', false).where('type', '==', 'task').where('date', '<', day(0)).get()
  ]);
  const docs = [...near.docs, ...late.docs];
  if (!docs.length) return;
  const users = await db.collection('users').get();
  const U = new Map(users.docs.map(d => [d.id, d.data()]));
  const jobs = [];
  const send = (it, title, body) => (it.assignees || []).forEach(uid => {
    const p = (U.get(uid) || {}).prefs || {};
    if (p.remind === false) return;
    jobs.push(push(uid, title, body));
  });
  docs.forEach(d => {
    const it = d.data(), upd = {};
    // a) rappel ponctuel (avant l'heure, la veille, le matin)
    const t = fireAt(it, ymd);
    if (t != null && t <= now && t > now - lookback && it.remindedAt !== String(t)) {
      const startAbs = it.start ? abs(it.date, toMin(it.start)) : null;
      if (it.type === 'task' || startAbs == null || startAbs >= now) send(it, 'Rappel · ' + it.title, it.type === 'task' ? 'Tâche à faire' : 'À ' + when(it) + (it.loc ? ' · ' + it.loc : ''));
      upd.remindedAt = String(t);
    }
    // b) tâche pas cochée : on relance aux X heures (2 h par défaut) à partir de sa création
    if (it.type === 'task' && it.date <= ymd) {
      const every = it.repeat == null ? (it.source && it.source !== 'app' ? 0 : 2) : +it.repeat;
      if (every > 0) {
        const since = it.lastNag || it.createdAt || it.updatedAt || nowMs;
        if (nowMs - since >= every * 3600e3 - 2 * 60e3) {
          send(it, 'À faire · ' + it.title, `Pas encore cochée — rappel aux ${every} h`);
          upd.lastNag = nowMs;
        }
      }
    }
    if (Object.keys(upd).length) jobs.push(d.ref.update(upd));
  });
  await Promise.all(jobs);
});

// 3) Résumé du matin à 7 h
exports.morning = onSchedule({ schedule: '0 7 * * *', timeZone: TZ }, async () => {
  const { ymd } = local();
  const [items, users] = await Promise.all([db.collection('items').where('done', '==', false).get(), db.collection('users').get()]);
  const all = items.docs.map(d => d.data());
  for (const u of users.docs) {
    const p = u.data().prefs || {};
    if (p.morning === false) continue;
    const mine = all.filter(it => (it.assignees || []).includes(u.id));
    const tasks = mine.filter(it => it.type === 'task' && it.date <= ymd);
    const evs = mine.filter(it => it.type !== 'task' && it.date === ymd);
    if (!tasks.length && !evs.length) continue;
    const late = tasks.filter(t => t.date < ymd).length;
    const parts = [];
    if (tasks.length) parts.push(`${tasks.length} tâche${tasks.length > 1 ? 's' : ''} à faire${late ? ` (${late} reportée${late > 1 ? 's' : ''})` : ''}`);
    if (evs.length) parts.push(`${evs.length} événement${evs.length > 1 ? 's' : ''}`);
    await push(u.id, 'Bon matin ' + (u.data().name || ''), parts.join(' · '));
  }
});

// =====================================================================
// JOBBER — les visites céduleées arrivent dans l'agenda
// =====================================================================
const { onRequest } = require('firebase-functions/v2/https');
const JA = require('./jauth'), JCB = JA.JCB;
const JV = '2026-12-17';
const jStatus = o => db.doc('meta/jobber').set({ ...o, at: Date.now() }, { merge: true });

async function jToken(form) {
  const r = await fetch('https://api.getjobber.com/api/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.JOBBER_CLIENT_ID, client_secret: process.env.JOBBER_CLIENT_SECRET, ...form })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Jobber token ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  const t = { access: j.access_token, refresh: j.refresh_token || form.refresh_token, exp: Date.now() + 50 * 60000 };
  await db.doc('private/jobberTokens').set(t);
  return t;
}
// Jobber change le jeton à chaque renouvellement : un seul renouvellement à la fois, sinon la connexion meurt
let jBusy = null;
const jAccess = () => jBusy || (jBusy = jRenew().finally(() => { jBusy = null; }));
async function jRenew() {
  const ref = db.doc('private/jobberTokens');
  for (let k = 0; k < 40; k++) {
    const t = await db.runTransaction(async x => {
      const d = (await x.get(ref)).data();
      if (!d || d.exp > Date.now()) return d || null;
      if (d.lock > Date.now()) return { wait: true };
      x.set(ref, { lock: Date.now() + 20000 }, { merge: true });
      return { ...d, go: true };
    });
    if (!t) return null;
    if (t.wait) { await sleep(500); continue; }
    if (!t.go) return t.access;
    try { return (await jToken({ grant_type: 'refresh_token', refresh_token: t.refresh })).access; }
    catch (e) {
      const now = (await ref.get()).data() || {};
      if (now.refresh !== t.refresh) continue; // reconnecté entre-temps
      await ref.set({ lock: 0 }, { merge: true });
      if (/token 40[01]/.test(e.message)) throw new Error('La connexion à Jobber est expirée. Touche « Reconnecter Jobber ».');
      throw e;
    }
  }
  throw new Error('Jobber répond pas, réessaie dans une minute');
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function gql(token, query, variables) {
  for (let k = 0; k < 6; k++) {
    try { return await gql1(token, query, variables); }
    catch (e) { if (!/THROTTLED/.test(e.message) || k === 5) throw e; await sleep(4000 * (k + 1)); }
  }
}
async function gql1(token, query, variables) {
  const r = await fetch('https://api.getjobber.com/api/graphql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-JOBBER-GRAPHQL-VERSION': JV },
    body: JSON.stringify({ query, variables })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error('GraphQL ' + r.status + ' ' + JSON.stringify(j.errors || j).slice(0, 400));
  return j.data;
}

// heure de Montréal pour une date ISO
function tz(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

const VFULL = `query V($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){visits(first:15,after:$after,filter:{startAt:{after:$s,before:$e}}){
  nodes{id title startAt endAt allDay isComplete
    assignedUsers(first:5){nodes{id name{full first} email{raw}}}
    job{id jobberWebUri title jobNumber client{name phones{number primary} emails{address primary}} property{address{street city province postalCode}}}}
  pageInfo{hasNextPage endCursor}}}`;
const VMID = VFULL.replace('job{id jobberWebUri ', 'job{id ');
const VMIN = `query V($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){visits(first:15,after:$after,filter:{startAt:{after:$s,before:$e}}){
  nodes{id title startAt endAt allDay isComplete assignedUsers(first:5){nodes{id name{full first}}} job{id}}
  pageInfo{hasNextPage endCursor}}}`;

async function fetchVisits(token, s, e) {
  for (const [q, mode] of [[VFULL, 'complet'], [VMID, 'sans-lien'], [VMIN, 'minimal']]) {
    try {
      const out = []; let after = null;
      for (let i = 0; i < 60; i++) {
        const d = await gql(token, q, { after, s, e });
        out.push(...d.visits.nodes);
        if (!d.visits.pageInfo.hasNextPage) break;
        after = d.visits.pageInfo.endCursor;
      }
      return { visits: out, mode };
    } catch (err) {
      if (mode === 'minimal' || /THROTTLED/.test(err.message)) throw err;
      await jStatus({ warn: String(err.message).slice(0, 400) });
    }
  }
}

// « Anastasia Nakis - Installation de lumières » → « Installation de lumières »
const svcName = (t, name) => {
  let x = String(t || '').trim();
  if (name) { const i = x.toLowerCase().indexOf(name.toLowerCase()); if (i >= 0) x = (x.slice(0, i) + x.slice(i + name.length)).trim(); }
  return x.replace(/^[\s\-—–:|·]+|[\s\-—–:|·]+$/g, '').trim();
};
const jobUrl = job => {
  if (job.jobberWebUri) return job.jobberWebUri;
  try { const n = Buffer.from(String(job.id || ''), 'base64').toString().match(/(\d+)$/); return n ? 'https://secure.getjobber.com/work_orders/' + n[1] : ''; } catch (e) { return ''; }
};
const pick = (arr, k) => { arr = arr || []; const p = arr.find(x => x.primary) || arr[0]; return p ? p[k] : ''; };

async function syncJobber() {
  if (!process.env.JOBBER_CLIENT_ID) return;
  const token = await jAccess();
  if (!token) return;
  const now = Date.now();
  const s = new Date(now - 14 * 864e5).toISOString(), e = new Date(now + 120 * 864e5).toISOString();
  const { visits, mode } = await fetchVisits(token, s, e);
  const hash = require('crypto').createHash('sha1').update('v3' + JSON.stringify(visits)).digest('hex');
  const st = (await db.doc('meta/jobber').get()).data() || {};
  if (st.hash === hash && !st.err) return;

  const users = (await db.collection('users').get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const bosses = users.filter(u => u.role === 'admin').map(u => u.id);
  const match = ju => {
    const em = ((ju.email && ju.email.raw) || '').toLowerCase();
    const fn = ((ju.name && (ju.name.first || ju.name.full)) || '').toLowerCase().split(' ')[0];
    return users.find(u => em && (u.email || '').toLowerCase() === em) || users.find(u => fn && (u.name || '').toLowerCase().split(' ')[0] === fn);
  };

  const existing = await db.collection('items').where('source', '==', 'jobber').get();
  const have = new Map(existing.docs.map(d => [d.id, d]));
  const seen = new Set();
  const batch = db.batch(); let n = 0, created = 0;
  for (const v of visits) {
    if (!v.startAt) continue;
    const id = 'jobber_' + String(v.id).replace(/[^A-Za-z0-9]/g, '_');
    seen.add(id);
    const a = tz(v.startAt), b = v.endAt ? tz(v.endAt) : null;
    const techs = ((v.assignedUsers && v.assignedUsers.nodes) || []).map(match).filter(u => u && u.role === 'tech').map(u => u.id);
    const assignees = [...new Set([...bosses, ...techs])];
    const job = v.job || {}, c = job.client || {}, ad = (job.property && job.property.address) || {};
    const data = {
      type: 'event', source: 'jobber', jobberId: v.id,
      title: c.name || v.title || job.title || 'Job Jobber',
      svc: svcName(v.title || job.title || '', c.name),
      date: a.ymd, start: v.allDay ? '' : a.hm, end: v.allDay || !b || b.ymd !== a.ymd ? '' : b.hm,
      assignees, hasTech: techs.length > 0,
      loc: [ad.street, ad.city, ad.province, ad.postalCode].filter(Boolean).join(', '),
      phone: pick(c.phones, 'number'), email: pick(c.emails, 'address'),
      jobUrl: jobUrl(job), done: !!v.isComplete, updatedAt: now
    };
    const old = have.get(id);
    if (!old) {
      batch.set(db.collection('items').doc(id), { ...data, reminder: '60', notes: job.jobNumber ? 'Job #' + job.jobNumber : '', doneOn: null, createdBy: 'jobber' });
      created++;
      assignees.forEach(uid => {
        const u = users.find(x => x.id === uid);
        if (u && (u.prefs || {}).jobber !== false) batch.set(db.collection('notifs').doc(), { to: uid, from: 'jobber', text: data.title, sub: 'Nouvelle job Jobber · ' + data.date + (data.start ? ' · ' + data.start : ''), at: now, read: false });
      });
    } else {
      const o = old.data();
      const changed = ['title', 'svc', 'jobUrl', 'date', 'start', 'end', 'loc', 'phone', 'email', 'done', 'hasTech'].some(k => o[k] !== data[k]) || o.assignees.join() !== assignees.join();
      if (changed) batch.set(old.ref, data, { merge: true });
    }
    if (++n > 400) break;
  }
  // visites supprimées / déplacées hors de la fenêtre dans Jobber
  existing.docs.forEach(d => { const x = d.data(); if (!seen.has(d.id) && x.date >= s.slice(0, 10) && x.date <= e.slice(0, 10)) batch.delete(d.ref); });
  await batch.commit();
  await jStatus({ ok: true, err: null, count: visits.length, created, mode, hash });
}

// Connexion à Jobber (OAuth)
const jPage = (res, code, title, detail) => {
  const h = v => String(v || '').slice(0, 400).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  res.status(code).send(`<!doctype html><html lang=fr><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Jobber</title><body style="font:17px/1.5 system-ui;margin:0;padding:32px 22px;color:#122"><h1 style="font-size:24px">${h(title)}</h1><p style="background:#fbf0cf;border-radius:12px;padding:12px 14px;overflow-wrap:anywhere">${h(detail)}</p><a href="${APP}" style="display:block;text-align:center;background:#2e9e5b;color:#fff;font-weight:700;text-decoration:none;border-radius:14px;padding:16px">Retour à l’app</a></body></html>`);
};
exports.jobberAuth = onRequest({ timeoutSeconds: 300 }, async (req, res) => {
  try {
    const st = (await db.doc('meta/jobberState').get()).data() || {};
    if (req.query.error) {
      const d = [req.query.error, req.query.error_description].filter(Boolean).join(' : ');
      await jStatus({ err: 'Jobber refuse la connexion : ' + d.slice(0, 300) });
      return jPage(res, 400, 'Jobber a refusé la connexion', d);
    }
    if (!req.query.code) {
      if (!st.v || req.query.state !== st.v) return res.status(403).send('Lien expiré — recommence depuis l’app.');
      // jamais de boucle : si Jobber nous renvoie ici sans code, on montre ce qu'il a envoyé
      const extra = Object.keys(req.query).filter(k => k !== 'state');
      if (extra.length || (st.go || 0) >= 3) return jPage(res, 400, 'Jobber a pas donné l’accès', extra.length ? extra.map(k => k + ' = ' + req.query[k]).join(' · ') : 'Jobber nous renvoie ici sans réponse. Recommence depuis l’app.');
      await db.doc('meta/jobberState').set({ go: (st.go || 0) + 1 }, { merge: true });
      const cv = JA.verifier();
      await db.doc('private/jobberAuth').set({ v: st.v, cv });
      return res.redirect(JA.authUrl(process.env.JOBBER_CLIENT_ID, st.v, cv));
    }
    if (req.query.state !== st.v) return res.status(403).send('Lien expiré — recommence depuis l’app.');
    const pk = (await db.doc('private/jobberAuth').get()).data() || {};
    await jToken({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: JCB, ...(pk.v === st.v && pk.cv ? { code_verifier: pk.cv } : {}) });
    await db.doc('meta/jobberState').delete();
    await jStatus({ connected: true, err: null });
    res.redirect(APP + '#jobber-ok'); // l'agenda se resynchronise tout seul dans les 5 minutes
  } catch (e) {
    await jStatus({ err: String(e.message).slice(0, 400) });
    jPage(res, 500, 'Erreur Jobber', e.message);
  }
});

// =====================================================================
// GOOGLE CALENDAR — lien privé iCal (soumissions)
// =====================================================================
const gStatus = o => db.doc('meta/gcalStatus').set({ ...o, at: Date.now() }, { merge: true });
const strip = t => String(t || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function syncGoogle() {
  const cfg = (await db.doc('meta/gcal').get()).data() || {};
  const url = (cfg.url || '').trim();
  if (!url) return;
  const r = await fetch(url.replace(/^webcal:/, 'https:'));
  if (!r.ok) throw new Error('Lien Google refusé (' + r.status + '). Recopie l’adresse secrète iCal.');
  const text = await r.text();
  const st = (await db.doc('meta/gcalStatus').get()).data() || {};
  const hash = require('crypto').createHash('sha1').update('g1' + text).digest('hex');
  if (st.hash === hash && !st.err) return;

  const ical = require('node-ical');
  const data = ical.sync.parseICS(text);
  const now = Date.now(), from = new Date(now - 14 * 864e5), to = new Date(now + 120 * 864e5);
  const users = (await db.collection('users').get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const bosses = users.filter(u => u.role === 'admin').map(u => u.id);
  const out = [];
  for (const k in data) {
    const e = data[k];
    if (e.type !== 'VEVENT' || !e.start || e.status === 'CANCELLED') continue;
    const allDay = e.datetype === 'date' || (e.start && e.start.dateOnly);
    const dur = (e.end ? +e.end : +e.start) - +e.start;
    let starts = [e.start];
    if (e.rrule) {
      const ex = Object.keys(e.exdate || {});
      starts = e.rrule.between(from, to, true).filter(d => !ex.includes(d.toISOString().slice(0, 10)));
    }
    for (const sd of starts) {
      if (+sd + dur < +from || +sd > +to) continue;
      let date, start = '', end = '';
      if (allDay) date = e.rrule ? sd.toISOString().slice(0, 10) : ymdLocal(sd);
      else {
        const a = tz(e.rrule ? new Date(sd.toISOString().slice(0, 10) + 'T' + tz(e.start).hm + ':00') : sd);
        date = e.rrule ? sd.toISOString().slice(0, 10) : a.ymd; start = e.rrule ? tz(e.start).hm : a.hm;
        if (e.end) { const b = tz(new Date(+sd + dur)); if (e.rrule || b.ymd === date) end = e.rrule ? tz(e.end).hm : b.hm; }
      }
      const desc = strip(e.description);
      const phone = (desc.match(/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/) || [''])[0];
      const email = (desc.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [''])[0];
      const id = 'gcal_' + require('crypto').createHash('sha1').update(String(e.uid) + (e.rrule ? date : '')).digest('hex').slice(0, 24);
      out.push({ id, data: { type: 'event', source: 'google', title: strip(e.summary) || 'Événement Google', date, start, end, assignees: bosses, hasTech: false, loc: strip(e.location), phone, email, gnotes: desc.slice(0, 800), done: false, updatedAt: now } });
    }
  }

  const existing = await db.collection('items').where('source', '==', 'google').get();
  const have = new Map(existing.docs.map(d => [d.id, d]));
  const first = !st.hash, seen = new Set();
  let batch = db.batch(), n = 0, created = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = db.batch(); n = 0; } };
  for (const { id, data: dt } of out) {
    seen.add(id);
    const old = have.get(id);
    if (!old) {
      batch.set(db.collection('items').doc(id), { ...dt, reminder: '60', notes: dt.gnotes, doneOn: null, createdBy: 'google' }); n++; created++;
      if (!first && dt.date >= tz(new Date()).ymd) dt.assignees.forEach(uid => {
        const u = users.find(x => x.id === uid);
        if (u && (u.prefs || {}).google !== false) { batch.set(db.collection('notifs').doc(), { to: uid, from: 'google', text: dt.title, sub: 'Nouvelle soumission · ' + dt.date + (dt.start ? ' · ' + dt.start : ''), at: now, read: false }); n++; }
      });
    } else {
      const o = old.data();
      if (['title', 'date', 'start', 'end', 'loc', 'phone', 'email', 'gnotes'].some(k => o[k] !== dt[k]) || (o.assignees || []).join() !== dt.assignees.join()) { batch.set(old.ref, dt, { merge: true }); n++; }
    }
    if (n > 400) await flush();
  }
  const lo = from.toISOString().slice(0, 10), hi = to.toISOString().slice(0, 10);
  existing.docs.forEach(d => { const x = d.data(); if (!seen.has(d.id) && x.date >= lo && x.date <= hi && !(x.createdBy === 'textos' && Date.now() - (x.createdAt || 0) < 12 * 3600e3)) { batch.delete(d.ref); n++; } });
  await flush();
  await gStatus({ ok: true, err: null, count: out.length, created, hash });
}

// Synchro Jobber + Google aux 5 minutes
exports.jobberSync = onSchedule({ schedule: 'every 5 minutes', timeZone: TZ, timeoutSeconds: 540 }, async () => {
  try { await syncJobber(); } catch (e) { await jStatus({ err: String(e.message).slice(0, 400) }); }
  try { await syncGoogle(); } catch (e) { await gStatus({ err: String(e.message).slice(0, 400) }); }
  // chiffres : aux 30 minutes environ (même cédule, pour rester dans le gratuit)
  // pendant le rattrapage de l'historique : à chaque ronde
  const sst = (await db.doc('meta/statsStatus').get()).data() || {};
  if (local().min % 30 < 5 || !sst.backfilled) {
    try { await syncStats(); }
    catch (e) { await sStatus({ err: String(e.message).slice(0, 400), running: false }); }
  }
});

// Synchro Google immédiate quand on enregistre le lien dans l'app
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
exports.gcalSaved = onDocumentWritten({ document: 'meta/gcal', timeoutSeconds: 300 }, async () => {
  await gStatus({ hash: null });
  try { await syncGoogle(); } catch (e) { await gStatus({ err: String(e.message).slice(0, 400) }); }
});

// =====================================================================
// CHIFFRES — ventes (jobs créées), vendeurs, services, closing rate
// =====================================================================
const sStatus = o => db.doc('meta/statsStatus').set({ ...o, at: Date.now() }, { merge: true });
const JOBQ = [
  ['complet', `query J($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){jobs(first:20,after:$after,filter:{createdAt:{after:$s,before:$e}}){nodes{id title createdAt total salesperson{name{full}} lineItems(first:15){nodes{name totalPrice}} invoices(first:5){nodes{invoiceStatus amounts{total invoiceBalance}}}} pageInfo{hasNextPage endCursor}}}`],
  ['sans-factures', `query J($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){jobs(first:20,after:$after,filter:{createdAt:{after:$s,before:$e}}){nodes{id title createdAt total salesperson{name{full}} lineItems(first:15){nodes{name totalPrice}}} pageInfo{hasNextPage endCursor}}}`],
  ['minimal', `query J($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){jobs(first:25,after:$after,filter:{createdAt:{after:$s,before:$e}}){nodes{id title createdAt total} pageInfo{hasNextPage endCursor}}}`]
];
const QUOTEQ = `query Q($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){quotes(first:40,after:$after,filter:{createdAt:{after:$s,before:$e}}){nodes{id quoteStatus} pageInfo{hasNextPage endCursor}}}`;

async function pages(token, q, vars, key, max = 80) {
  const out = []; let after = null;
  for (let i = 0; i < max; i++) {
    const d = await gql(token, q, { ...vars, after });
    out.push(...d[key].nodes);
    if (!d[key].pageInfo.hasNextPage) break;
    after = d[key].pageInfo.endCursor;
  }
  return out;
}
// regroupe les noms de lignes en grandes familles de services
// une job de lumières : le titre ou une des lignes parle de lumières/décor
const LIGHTS = /no[eë]l|lumi[eè]re|light|c9|roof ?line|garage|tree|arbre|sapin|pine|colon|column|warm white|guirlande|c[eè]dre|haie|buisson|wreath|couronne|d[eé]cor|entr[ée]e|c[oô]t[eé] maison|arri[eè]re du b[aâ]timent/i;
const WASH = /lavage|wash|nettoy|pav[eé]|sable|vitre|fen[eê]tre|goutti|soffite|rev[eê]tement|softwash/i;
const isLight = x => LIGHTS.test(x || '') && !WASH.test(x || '');
const isLightsJob = (j, li) => isLight(j.title) || li.some(l => isLight(l.name));
function family(n) {
  const x = String(n || '').toLowerCase();
  if (/no[eë]l|c9|lumi[eè]re/.test(x)) return 'Lumières de Noël';
  if (/vitre|fen[eê]tre|window/.test(x)) return 'Lavage de vitres';
  if (/soffite|fascia|goutti/.test(x)) return 'Soffites, fascias et gouttières';
  if (/sable|polym/.test(x)) return 'Sable polymère';
  if (/pav[eé]|interlock|uni/.test(x)) return 'Pavé uni';
  if (/rev[eê]tement|soft|siding|bois|cladding/.test(x)) return 'Softwash revêtement';
  // pas reconnu : on garde le vrai nom de la ligne Jobber
  const raw = String(n || '').trim().replace(/\s+/g, ' ');
  return raw ? raw.slice(0, 40) : 'Autres';
}

// ---- ventes = soumissions approuvées (total avec taxes, date d'approbation) ----
let QF = null; // champs disponibles chez Jobber, découverts une fois
async function quoteFields(token) {
  if (QF) return QF;
  let names = [];
  try { const d = await gql(token, '{t:__type(name:"Quote"){fields{name}}}'); names = ((d.t && d.t.fields) || []).map(f => f.name); } catch (e) { }
  const appr = ['approvedAt', 'approvedDate', 'acceptedAt', 'clientApprovedAt', 'transitionedAt', 'convertedAt'].find(f => names.includes(f)) || null;
  QF = { appr, names: names.length };
  return QF;
}
function quoteQueries(appr) {
  const head = `query Q($after:String,$s:ISO8601DateTime!,$e:ISO8601DateTime!){quotes(first:20,after:$after,filter:{createdAt:{after:$s,before:$e}}){nodes{id title quoteStatus createdAt updatedAt ${appr || ''} amounts{total} salesperson{name{full}}`;
  const tail = `} pageInfo{hasNextPage endCursor}}}`;
  return [
    ['complet', head + ` lineItems(first:15){nodes{name totalPrice}} jobs(first:2){nodes{createdAt invoices(first:3){nodes{amounts{total invoiceBalance}}}}}` + tail],
    ['sans-factures', head + ` lineItems(first:15){nodes{name totalPrice}} jobs(first:2){nodes{createdAt}}` + tail],
    ['minimal', head + ` lineItems(first:15){nodes{name totalPrice}}` + tail],
    ['base', head + tail]
  ];
}
const WON = ['approved', 'converted'];

// lit les soumissions créées entre 2 dates; enregistre celles qui sont approuvées dans « sales »
async function salesWindow(token, start, end) {
  const qf = await quoteFields(token);
  const vars = { s: start.toISOString(), e: end.toISOString() };
  let quotes = null, mode = '', warn = null;
  for (const [m, q] of quoteQueries(qf.appr)) {
    try { quotes = await pages(token, q, vars, 'quotes'); mode = m; break; }
    catch (e) { if (/THROTTLED/.test(e.message)) throw e; warn = String(e.message).slice(0, 300); }
  }
  if (!quotes) throw new Error(warn || 'Soumissions introuvables');
  const lo = tz(start.toISOString()).ymd, hi = tz(end.toISOString()).ymd;
  const touched = new Set();
  const old = await db.collection('sales').where('created', '>=', lo).where('created', '<=', hi).get();
  const oldMap = new Map(old.docs.map(d => [d.id, d.data()]));
  let batch = db.batch(), n = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = db.batch(); n = 0; } };
  const keep = new Set();
  for (const q of quotes) {
    if (!WON.includes(String(q.quoteStatus || '').toLowerCase())) continue;
    const jobs = (q.jobs && q.jobs.nodes) || [];
    const firstJob = jobs.map(x => x.createdAt).filter(Boolean).sort()[0];
    const when = (qf.appr && q[qf.appr]) || firstJob || q.updatedAt || q.createdAt;
    const date = tz(when).ymd, total = +(q.amounts && q.amounts.total) || 0;
    const li = (q.lineItems && q.lineItems.nodes) || [];
    const svcs = {};
    if (isLightsJob(q, li)) svcs['Lumières de Noël'] = total;
    else if (li.length) {
      const sumL = li.reduce((a, l) => a + (+l.totalPrice || 0), 0) || 1;
      li.forEach(l => { const f = family(l.name); svcs[f] = (svcs[f] || 0) + total * (+l.totalPrice || 0) / sumL; });
    } else svcs[family(q.title)] = total;
    let pay = 'none', cashed = 0, owed = total;
    const inv = jobs.flatMap(x => (x.invoices && x.invoices.nodes) || []);
    if (inv.length) {
      const it = inv.reduce((a, i) => a + (+(i.amounts && i.amounts.total) || 0), 0), bal = inv.reduce((a, i) => a + (+(i.amounts && i.amounts.invoiceBalance) || 0), 0);
      cashed = Math.max(0, it - bal); owed = Math.max(0, total - cashed);
      pay = bal <= 0.01 && it >= total - 1 ? 'paid' : cashed > 0 ? 'partial' : 'none';
    }
    const id = String(q.id).replace(/[^A-Za-z0-9]/g, '_');
    const doc = { date, created: tz(q.createdAt).ymd, total, seller: (q.salesperson && q.salesperson.name && q.salesperson.name.full) || 'Sans vendeur', svcs, pay, cashed: Math.round(cashed), owed: Math.round(owed) };
    keep.add(id); touched.add(date);
    const o = oldMap.get(id); if (o && o.date !== date) touched.add(o.date);
    if (!o || JSON.stringify(o) !== JSON.stringify(doc)) { batch.set(db.collection('sales').doc(id), doc); if (++n > 400) await flush(); }
  }
  old.docs.forEach(d => { if (!keep.has(d.id)) { touched.add(d.data().date); batch.delete(d.ref); n++; } });
  await flush();
  return { count: quotes.length, mode, warn, touched, appr: qf.appr };
}

// reconstruit les journées touchées à partir des ventes enregistrées
async function rebuildDays(dates) {
  const list = [...dates].filter(Boolean).sort();
  if (!list.length) return;
  const sales = (await db.collection('sales').where('date', '>=', list[0]).where('date', '<=', list[list.length - 1]).get()).docs.map(d => d.data());
  let batch = db.batch(), n = 0;
  for (const d of list) {
    const xs = sales.filter(x => x.date === d);
    const ref = db.collection('statsDays').doc(d);
    if (!xs.length) { batch.delete(ref); n++; continue; }
    const o = { date: d, total: 0, count: 0, paid: 0, partial: 0, cashed: 0, owed: 0, sellers: {}, svcs: {} };
    xs.forEach(x => {
      o.total += x.total; o.count++; o.cashed += x.cashed || 0; o.owed += x.owed || 0;
      if (x.pay === 'paid') o.paid++; else if (x.pay === 'partial') o.partial++;
      (o.sellers[x.seller] = o.sellers[x.seller] || { t: 0, n: 0 }).t += x.total; o.sellers[x.seller].n++;
      for (const k in x.svcs) o.svcs[k] = (o.svcs[k] || 0) + x.svcs[k];
    });
    o.total = Math.round(o.total * 100) / 100;
    for (const k in o.svcs) o.svcs[k] = Math.round(o.svcs[k]);
    batch.set(ref, o); if (++n > 400) { await batch.commit(); batch = db.batch(); n = 0; }
  }
  if (n) await batch.commit();
}

let statsBusy = false;
async function syncStats() {
  if (!process.env.JOBBER_CLIENT_ID || statsBusy) return;
  const token = await jAccess();
  if (!token) return;
  statsBusy = true;
  try {
    const now = new Date(), { ymd } = local();
    let st = (await db.doc('meta/statsStatus').get()).data() || {};
    if (st.ver !== 4) { st = {}; await db.doc('meta/statsStatus').set({ ver: 4, backfilled: false, backfillTo: null }, { merge: true });
      const olds = await db.collection('statsDays').get(); let b = db.batch(), k = 0;
      for (const d of olds.docs) { b.delete(d.ref); if (++k > 400) { await b.commit(); b = db.batch(); k = 0; } }
      if (k) await b.commit(); }
    await sStatus({ running: true });
    // 1) soumissions créées dans les 120 derniers jours (une approbation arrive rarement plus tard)
    const recentStart = new Date(+now - 120 * 864e5);
    const r = await salesWindow(token, recentStart, new Date(+now + 864e5));
    let warn = r.warn, touched = r.touched;
    // 2) l'historique, un morceau de 2 mois par ronde (du 1er janvier de l'an passé jusqu'à il y a 45 jours)
    let cursor = st.backfillTo ? new Date(st.backfillTo + 'T12:00:00Z') : new Date(Date.UTC(now.getFullYear() - 1, 0, 1, 5));
    let done = !!st.backfilled;
    if (!done) {
      const stop = new Date(Math.min(+cursor + 60 * 864e5, +recentStart));
      if (+cursor < +recentStart) { const b = await salesWindow(token, cursor, stop); b.touched.forEach(d => touched.add(d)); }
      cursor = stop;
      done = +cursor >= +recentStart;
    }
    await rebuildDays(touched);
    // 3) closing rate du mois
    const m0 = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1, 5));
    let close = null, qSent = 0, qWon = 0;
    try {
      const qs = await pages(token, QUOTEQ, { s: m0.toISOString(), e: new Date(+now + 864e5).toISOString() }, 'quotes', 30);
      const stt = q => String(q.quoteStatus || '').toLowerCase();
      const sent = qs.filter(q => stt(q) !== 'draft');
      qSent = sent.length; qWon = sent.filter(q => ['approved', 'converted'].includes(stt(q))).length;
      close = qSent ? Math.round(qWon / qSent * 100) : null;
    } catch (e) { warn = 'Soumissions : ' + String(e.message).slice(0, 250); }
    // 4) résumé du mois (pour le widget)
    const ym = ymd.slice(0, 7);
    const month = (await db.collection('statsDays').where('date', '>=', ym + '-01').where('date', '<=', ym + '-31').get()).docs.map(d => d.data());
    const mt = month.reduce((a, x) => a + (x.total || 0), 0), mc = month.reduce((a, x) => a + (x.count || 0), 0);
    const goals = (await db.doc('meta/goals').get()).data() || {};
    await db.doc('stats/summary').set({ month: ym, sales: Math.round(mt), count: mc, avg: mc ? Math.round(mt / mc) : 0, close, qSent, qWon, goal: goals[ym] || 0, at: Date.now() });
    await sStatus({ ok: true, err: null, running: false, warn: warn || null, mode: r.mode, quotes: r.count, appr: r.appr || 'aucun (date de la job ou mise à jour)', backfillTo: cursor.toISOString().slice(0, 10), backfilled: done });
  } finally { statsBusy = false; }
}

// Recalcul tout de suite quand on change l'objectif ou qu'on le demande depuis l'app
exports.statsNow = onDocumentWritten({ document: 'meta/statsPing', timeoutSeconds: 540 }, async () => {
  try { await syncStats(); }
  catch (e) { await sStatus({ err: String(e.message).slice(0, 400), running: false }); }
});

// =====================================================================
// SITE — visites, formulaire et réservations de lavageld.com
// Le site envoie : vue, etape1, etape2, reservation. On garde des totaux
// par jour dans « siteDays » (aucun cookie, aucune donnée personnelle),
// et les réservations dans « siteLeads » pour relier plus tard la source
// d'un client aux ventes Jobber (lu seulement par Danick et Louka).
// =====================================================================
const SITE_OK = /^https:\/\/(www\.)?lavageld\.com$|^https:\/\/([a-z0-9-]+\.)?site-lavageld\.pages\.dev$|^http:\/\/localhost(:\d+)?$/;
const BOT = /bot|crawl|spider|slurp|preview|lighthouse|headless|pingdom|uptime/i;
const TYPES = ['vue', 'etape1', 'etape2', 'reservation'];
const clean = (v, n = 60) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

exports.track = onRequest({ maxInstances: 5, memory: '256MiB', timeoutSeconds: 20 }, async (req, res) => {
  const origin = req.get('origin') || '';
  if (SITE_OK.test(origin)) { res.set('Access-Control-Allow-Origin', origin); res.set('Vary', 'Origin'); }
  if (req.method === 'OPTIONS') { res.set('Access-Control-Allow-Methods', 'POST'); res.set('Access-Control-Allow-Headers', 'Content-Type'); return res.status(204).end(); }
  if (req.method !== 'POST' || !SITE_OK.test(origin) || BOT.test(req.get('user-agent') || '')) return res.status(204).end();
  let b = {};
  try { b = typeof req.body === 'object' && req.body && !Buffer.isBuffer(req.body) && Object.keys(req.body).length ? req.body : JSON.parse(String(req.rawBody || '{}')); } catch (e) { return res.status(204).end(); }
  const t = TYPES.includes(b.t) ? b.t : null;
  if (!t) return res.status(204).end();
  const page = (clean(b.p, 120).replace(/\.html$/, '').replace(/[?#].*$/, '').replace(/\/$/, '') || '/');
  const canal = clean(b.c, 30) || 'Direct';
  const lang = b.l === 'en' ? 'en' : 'fr';
  const dev = /Mobi|Android|iPhone/i.test(req.get('user-agent') || '') ? 'cell' : /iPad|Tablet/i.test(req.get('user-agent') || '') ? 'tablette' : 'ordi';
  const day = local().ymd;
  const inc = admin.firestore.FieldValue.increment(1);
  const o = { date: day, tot: { [t]: inc }, pages: { [page]: { [t]: inc } }, canaux: { [canal]: { [t]: inc } }, langues: { [lang]: { [t]: inc } }, appareils: { [dev]: { [t]: inc } } };
  if (t === 'vue' && b.n === 1) { o.tot.sessions = inc; o.canaux[canal].sessions = inc; o.appareils[dev].sessions = inc; o.pagesEntree = { [page]: inc }; }
  try {
    await db.collection('siteDays').doc(day).set(o, { merge: true });
    if (t === 'reservation' || t === 'etape1') {
      const id = clean(b.sid, 40).replace(/[^A-Za-z0-9_-]/g, '');
      const base = { date: day, at: Date.now(), page, canal, lang, dev, courriel: clean(b.e, 120).toLowerCase() };
      if (id) await db.collection('siteLeads').doc(id).set(t === 'reservation'
        ? { ...base, reserve: true, services: clean(b.s, 120), budget: clean(b.b, 40), ville: clean(b.v, 60), rdv: clean(b.r, 40) }
        : { ...base, etape1: true }, { merge: true });
    }
  } catch (e) { console.error(e); }
  res.status(204).end();
});

// =====================================================================
// TEXTOS — messagerie clients sur le Twilio 438-701-1416
// Twilio → smsIn (webhook) → convs/{tel} + convs/{tel}/msgs/{sid}
// L'app répond par smsSend; smsRemind relance à 4 h, 8 h et 24 h.
// Accès : Danick + Louka (meta/admins) et ceux qui ont textos: true.
// =====================================================================
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const TW_SID = process.env.TWILIO_ACCOUNT_SID;
const TW_FROM = '+14387011416';
const SMS_URL = 'https://northamerica-northeast1-agenda-ld-bfbd3.cloudfunctions.net/smsIn';
const STOPW = /^(stop|stopall|unsubscribe|cancel|end|quit|arret|arrêt)$/i;
const SMS_APP = 'https://lavageld.github.io/Textos-LD/';

// Notif sur l'app Textos (ses propres jetons : users/{uid}/smsTokens)
async function smsPush(u, title, body, id) {
  const snap = await db.collection('users').doc(u.id).collection('smsTokens').get();
  if (snap.empty) return;
  const res = await admin.messaging().sendEachForMulticast({
    tokens: snap.docs.map(d => d.data().token),
    notification: { title, body },
    data: { conv: id || '' },
    webpush: { fcmOptions: { link: SMS_APP + (id ? '#c-' + id : '') }, notification: { icon: SMS_APP + 'icon-192.png', tag: 'sms-' + (id || '') } }
  });
  await Promise.all(res.responses.map((r, i) => !r.success && ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(r.error && r.error.code) ? snap.docs[i].ref.delete() : null));
}

const e164 = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? '+1' + d : d.length === 11 && d[0] === '1' ? '+' + d : d ? '+' + d : ''; };
const convId = p => e164(p).replace(/\D/g, '');
const fmtTel = p => { const d = e164(p).replace(/^\+1/, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : p; };

async function smsTeam() {
  const [a, us] = await Promise.all([db.doc('meta/admins').get(), db.collection('users').get()]);
  const owners = (a.exists && a.data().uids) || [];
  return us.docs.filter(d => owners.includes(d.id) || d.data().textos === true).map(d => ({ id: d.id, ...d.data() }));
}
async function canSms(uid) {
  const [a, u] = await Promise.all([db.doc('meta/admins').get(), db.collection('users').doc(uid).get()]);
  return ((a.exists && a.data().uids) || []).includes(uid) || (u.exists && u.data().textos === true);
}

// Signature Twilio (HMAC-SHA1 de l'URL + paramètres triés)
function twilioOk(req) {
  const tok = process.env.TWILIO_AUTH_TOKEN, sig = req.get('x-twilio-signature') || '';
  if (!tok || !sig) return false;
  const b = req.body || {};
  const data = SMS_URL + Object.keys(b).sort().map(k => k + b[k]).join('');
  const exp = require('crypto').createHmac('sha1', tok).update(Buffer.from(data, 'utf-8')).digest('base64');
  const A = Buffer.from(exp), B = Buffer.from(sig);
  return A.length === B.length && require('crypto').timingSafeEqual(A, B);
}

async function twilioSend(to, body) {
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TW_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(TW_SID + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ From: TW_FROM, To: to, Body: body })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Twilio ' + r.status + ' ' + (j.message || ''));
  return j;
}

// Fiche client Jobber à partir du numéro (nom, courriel, adresse)
async function jobberByPhone(tel) {
  const token = await jAccess();
  if (!token) return null;
  const ten = e164(tel).replace(/^\+1/, '');
  const d = await gql(token, `query C($q:String!){clients(first:5,searchTerm:$q){nodes{id name jobberWebUri
    emails{address primary} phones{number primary} billingAddress{street city}}}}`, { q: ten });
  const list = ((d && d.clients && d.clients.nodes) || []);
  const c = list.find(x => (x.phones || []).some(p => String(p.number).replace(/\D/g, '').endsWith(ten))) || null;
  if (!c) return null;
  const em = (c.emails || []).find(e => e.primary) || (c.emails || [])[0];
  const a = c.billingAddress || {};
  return { name: c.name || '', email: em ? em.address : '', addr: [a.street, a.city].filter(Boolean).join(', '), jobberUrl: c.jobberWebUri || '' };
}

// 3 réponses proposées par Claude (si la clé est là)
async function suggest(conv, msgs) {
  let last;
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5']) {
    try { return await suggest1(conv, msgs, model); }
    catch (e) { last = e; if (!/ 404 | 400 : .*model/i.test(e.message + ' ')) throw e; }
  }
  throw last;
}
async function suggest1(conv, msgs, model) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('Clé Claude manquante sur le serveur');
  const mail = conv.ch === 'mail';
  const hist = msgs.slice(-12).map(m => (m.f === 'them' ? 'CLIENT: ' : 'LAVAGE LD: ') + (mail && m.subj ? '[Objet : ' + m.subj + '] ' : '') + (String(m.x || '').slice(0, 1500) || ((m.media || []).length ? '[pièce jointe]' : ''))).join('\n');
  const sys = mail ? `Tu rédiges des réponses courriel pour Lavage LD, entreprise d'entretien extérieur résidentiel et commercial à Vaudreuil-Soulanges et dans l'Ouest-de-l'Île (vitres, gouttières, revêtement / soft wash, lavage à pression, pavé uni, toiture, déneigement de toiture, protège-gouttières, lumières de Noël C9).
Écris 3 réponses différentes au dernier courriel du client : r1 courte et directe, r2 chaleureuse et un peu plus complète, r3 qui propose un appel ou une visite.
Règles : langue du client (français québécois naturel avec vouvoiement, ou anglais si le client écrit en anglais). Commence par « Bonjour » (avec le prénom si on le connaît) puis une ligne vide. Max 600 caractères chacune. N'invente jamais de prix, de date, d'heure ni de promesse : dis qu'on vérifie et qu'on revient vite, ou propose un appel. Pas de signature (elle est ajoutée automatiquement). Pas d'emojis.` : `Tu rédiges des réponses texto pour Lavage LD, entreprise d'entretien extérieur résidentiel et commercial à Vaudreuil-Soulanges et dans l'Ouest-de-l'Île (vitres, gouttières, revêtement / soft wash, lavage à pression, pavé uni, toiture, déneigement de toiture, protège-gouttières, lumières de Noël C9).
Écris 3 réponses différentes au dernier message du client : r1 courte et directe, r2 chaleureuse et un peu plus complète, r3 qui propose un appel ou une visite.
Règles : langue du client (français québécois naturel avec vouvoiement, ou anglais si le client écrit en anglais). Max 300 caractères chacune. N'invente jamais de prix, de date, d'heure ni de promesse : dis qu'on vérifie et qu'on revient vite, ou propose un appel. Pas de signature. Pas d'emojis sauf si le client en met.`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: mail ? 900 : 500, system: sys,
      tools: [{ name: 'reponses', description: 'Les 3 réponses texto proposées', input_schema: { type: 'object', properties: { r1: { type: 'string' }, r2: { type: 'string' }, r3: { type: 'string' } }, required: ['r1', 'r2', 'r3'] } }],
      tool_choice: { type: 'tool', name: 'reponses' },
      messages: [{ role: 'user', content: `Client : ${conv.name || 'inconnu'}${mail ? ' <' + (conv.email || '') + '>' : ''}\n\nConversation :\n${hist}\n\nDonne les 3 réponses.` }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Claude ' + r.status + ' : ' + ((j.error && j.error.message) || JSON.stringify(j).slice(0, 160)));
  const out = parseSugg(j);
  if (!out.length) throw new Error('Format inattendu : ' + JSON.stringify(j.content || j).slice(0, 150));
  return out;
}
// Lit les 3 réponses peu importe la forme renvoyée
function parseSugg(j) {
  const ok = a => a.map(x => String(x || '').trim()).filter(Boolean).slice(0, 3);
  for (const c of (j.content || [])) {
    if (c.type === 'tool_use' && c.input) { const a = ok([c.input.r1, c.input.r2, c.input.r3]); if (a.length) return a; const v = ok(Object.values(c.input).flat()); if (v.length) return v; }
  }
  const t = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
  if (!t) return [];
  const m = t.match(/\[[\s\S]*\]/);
  if (m) { try { const a = ok(JSON.parse(m[0]).filter(x => typeof x === 'string')); if (a.length) return a; } catch (e) {} }
  const o = t.match(/\{[\s\S]*\}/);
  if (o) { try { const a = ok(Object.values(JSON.parse(o[0])).flat().filter(x => typeof x === 'string')); if (a.length) return a; } catch (e) {} }
  return ok(t.split(/\n+/).map(l => l.replace(/^\s*(?:[-*•]|\d+[).:-]|r\d\s*[:-])\s*/i, '').replace(/^["«]|["»]$/g, '').trim()).filter(l => l.length > 8));
}
exports._parseSugg = parseSugg;

async function lastMsgs(ref) {
  const s = await ref.collection('msgs').orderBy('t', 'desc').limit(12).get();
  return s.docs.map(d => d.data()).reverse();
}
async function refreshSugg(ref, known) {
  try {
    const [conv, msgs] = await Promise.all([known ? Promise.resolve(known) : ref.get().then(d => d.data() || {}), lastMsgs(ref)]);
    const sugg = await suggest(conv, msgs);
    if (!sugg.length) throw new Error('Réponse vide de Claude');
    await ref.update({ sugg, suggErr: '' });
  } catch (e) { console.error('sugg', e.message); await ref.update({ suggErr: String(e.message).slice(0, 200) }).catch(() => {}); }
}

// Texto entrant (webhook Twilio)
exports.smsIn = onRequest({ maxInstances: 5, minInstances: 1, memory: '256MiB', timeoutSeconds: 60 }, async (req, res) => {
  const xml = () => res.set('Content-Type', 'text/xml').send('<Response></Response>');
  if (req.method !== 'POST' || !twilioOk(req)) return res.status(403).send('no');
  const b = req.body || {};
  const from = e164(b.From), sid = String(b.MessageSid || '').replace(/[^A-Za-z0-9]/g, '');
  if (!from || !sid) return xml();
  const id = convId(from), ref = db.collection('convs').doc(id);
  const body = String(b.Body || '').trim().slice(0, 1600);
  const n = Math.min(+b.NumMedia || 0, 10), media = [];
  for (let i = 0; i < n; i++) if (/^https:\/\//.test(b['MediaUrl' + i] || '')) media.push({ url: b['MediaUrl' + i], type: String(b['MediaContentType' + i] || '') });
  const mLabel = media.some(m => /^video/.test(m.type)) ? '🎥 Vidéo' : media.length ? '📷 Photo' : '';
  const t = Date.now(), stop = STOPW.test(body);
  try {
    await ref.collection('msgs').doc(sid).set({ f: 'them', x: body, media, t, sid });
    const snap = await ref.get(), c = snap.data() || {};
    const upd = { phone: from, last: { f: 'them', x: body || mLabel, t }, updatedAt: t };
    if (!snap.exists) Object.assign(upd, { name: '', email: '', addr: '', jobberUrl: '', seen: {}, sugg: [] });
    if (stop) Object.assign(upd, { waitingSince: null, remindLevel: 0, optOut: true });
    else if (!c.waitingSince) Object.assign(upd, { waitingSince: t, remindLevel: 0, optOut: false });
    await ref.set(upd, { merge: true });
    const jobs = [];
    if (!stop) jobs.push(smsTeam().then(team => Promise.all(team.filter(u => (u.prefs || {}).sms !== false && !quiet(u.prefs))
      .map(u => smsPush(u, '💬 ' + (c.name || fmtTel(from)), (body || mLabel).slice(0, 140), id)))));
    // fiche Jobber (1re fois, puis aux 7 jours) — en même temps que les suggestions
    if (!c.jobberAt || t - c.jobberAt > 7 * 864e5) jobs.push(jobberByPhone(from).then(j => ref.set({ ...(j || {}), jobberAt: t }, { merge: true }))
      .catch(e => { console.error('jobber', e.message); return ref.set({ jobberAt: t }, { merge: true }); }));
    if (!stop) jobs.push(refreshSugg(ref, { ...c, ...upd }));
    await Promise.all(jobs);
  } catch (e) { console.error('smsIn', e); }
  xml();
});

// Photos et vidéos des clients : le serveur va les chercher chez Twilio avec la clé
// ?c=conversation&m=message&i=numéro&t=jeton de connexion de l'app
exports.smsMedia = onRequest({ maxInstances: 5, memory: '512MiB', timeoutSeconds: 60 }, async (req, res) => {
  try {
    const { c, m, i, t } = req.query;
    const tok = await admin.auth().verifyIdToken(String(t || ''));
    if (!(await canSms(tok.uid))) return res.status(403).send('Pas accès');
    const d = await db.collection('convs').doc(String(c).replace(/\D/g, '')).collection('msgs').doc(String(m).replace(/[^A-Za-z0-9]/g, '')).get();
    const x = ((d.data() || {}).media || [])[+i || 0];
    const url = typeof x === 'string' ? x : x && x.url;
    if (!url || !/^https:\/\/api\.twilio\.com\//.test(url)) return res.status(404).send('Introuvable');
    const h = { Authorization: 'Basic ' + Buffer.from(TW_SID + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64') };
    if (req.get('range')) h.Range = req.get('range');
    const r = await fetch(url, { headers: h, redirect: 'follow' });
    if (!r.ok && r.status !== 206) return res.status(502).send('Twilio ' + r.status);
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(k); if (v) res.set(k, v); }
    if (!r.headers.get('accept-ranges')) res.set('accept-ranges', 'bytes');
    res.set('Cache-Control', 'private, max-age=86400');
    res.status(r.status).send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error('media', e.message); res.status(401).send('Connexion requise'); }
});

// Envoyer une réponse depuis l'app
exports.smsSend = onCall({ maxInstances: 5, minInstances: 1, memory: '256MiB', timeoutSeconds: 30 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès aux textos');
  const text = String((req.data || {}).text || '').trim().slice(0, 1600);
  const to = e164((req.data || {}).to || (req.data || {}).conv);
  if (!text || !/^\+1\d{10}$/.test(to)) throw new HttpsError('invalid-argument', 'Message ou numéro manquant');
  const id = convId(to), ref = db.collection('convs').doc(id);
  const [cs, ms] = await Promise.all([ref.get(), db.collection('users').doc(uid).get()]);
  const c = cs.data() || {}, me = ms.data() || {};
  if (c.optOut) throw new HttpsError('failed-precondition', 'Ce client a répondu STOP');
  let sent;
  try { sent = await twilioSend(to, text); } catch (e) { throw new HttpsError('unavailable', e.message); }
  const t = Date.now();
  await ref.collection('msgs').doc(sent.sid).set({ f: 'us', x: text, t, sid: sent.sid, by: uid, byName: me.name || '' });
  const base = { phone: to, last: { f: 'us', x: text, t, byName: me.name || '' }, updatedAt: t, waitingSince: null, remindLevel: 0, sugg: [], [`seen.${uid}`]: t };
  if (cs.exists) await ref.update(base);
  else {
    await ref.set({ phone: to, name: '', email: '', addr: '', jobberUrl: '', seen: { [uid]: t }, sugg: [], last: base.last, updatedAt: t, waitingSince: null, remindLevel: 0 });
    try { const j = await jobberByPhone(to); await ref.set({ ...(j || {}), jobberAt: t }, { merge: true }); } catch (e) { console.error('jobber', e.message); }
  }
  return { ok: true, id };
});

// Refaire les 3 suggestions à la demande
exports.smsSugg = onCall({ maxInstances: 3, timeoutSeconds: 60 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès aux textos');
  const id = String((req.data || {}).id || '').replace(/[^a-z0-9]/gi, '');
  if (!id) throw new HttpsError('invalid-argument', 'Conversation manquante');
  await refreshSugg(db.collection('convs').doc(id));
  return { ok: true };
});

// Rappels : pas répondu depuis 4 h, 8 h, 24 h
const LEVELS = [4, 8, 24];
exports.smsRemind = onSchedule({ schedule: 'every 10 minutes', timeZone: TZ }, async () => {
  const q = await db.collection('convs').where('waitingSince', '>', 0).get();
  if (q.empty) return;
  const team = (await smsTeam()).filter(u => (u.prefs || {}).sms !== false);
  // pendant la pause de nuit de tout le monde, on attend : le rappel part au réveil
  if (team.length && team.every(u => quiet(u.prefs))) return;
  const awake = team.filter(u => !quiet(u.prefs));
  const now = Date.now(), jobs = [];
  q.docs.forEach(d => {
    const c = d.data(), h = (now - c.waitingSince) / 3600e3;
    let lvl = c.remindLevel || 0;
    while (lvl < LEVELS.length && h >= LEVELS[lvl]) lvl++;
    if (lvl === (c.remindLevel || 0)) return;
    const name = c.name || fmtTel(c.phone);
    awake.forEach(u => jobs.push(smsPush(u, `⏰ Pas répondu depuis ${LEVELS[lvl - 1]} h`, name + ' · ' + String((c.last || {}).x || '').slice(0, 100), d.id)));
    jobs.push(d.ref.update({ remindLevel: lvl }));
  });
  await Promise.all(jobs);
});


// =====================================================================
// PLANIFIER depuis Textos LD → Google Calendar + Agenda LD
// gcalStart (bouton « Connecter ») → Google → gcalAuth (retour) → jetons gardés
// smsBook crée l'événement dans Google Calendar ET dans Agenda LD avec le même
// identifiant que l'import iCal, donc jamais de doublon.
// =====================================================================
const GCB = 'https://northamerica-northeast1-agenda-ld-bfbd3.cloudfunctions.net/gcalAuth';
async function gAccess() {
  const d = await db.doc('private/gcalTokens').get();
  if (!d.exists) return null;
  const t = d.data();
  if (t.access && t.exp > Date.now()) return t.access;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: t.refresh, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google ' + r.status + ' ' + (j.error_description || j.error || ''));
  await d.ref.set({ access: j.access_token, exp: Date.now() + 50 * 60000 }, { merge: true });
  return j.access_token;
}
exports.gcalStart = onCall({ maxInstances: 2 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès');
  const connected = (await db.doc('private/gcalTokens').get()).exists;
  if (!process.env.GOOGLE_CLIENT_ID) return { connected, ready: false };
  const st = require('crypto').randomBytes(16).toString('hex');
  await db.doc('private/gcalState').set({ v: st, at: Date.now(), kind: 'gcal' });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: GCB,
    response_type: 'code', scope: 'https://www.googleapis.com/auth/calendar.events', access_type: 'offline', prompt: 'consent', state: st });
  return { connected, ready: true, url };
});
exports.gcalAuth = onRequest({ maxInstances: 2 }, async (req, res) => {
  try {
    const st = (await db.doc('private/gcalState').get()).data() || {};
    if (!req.query.code || !st.v || req.query.state !== st.v || Date.now() - st.at > 15 * 60000) return res.status(400).send('Lien expiré, recommence depuis Textos LD.');
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: String(req.query.code), client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: GCB, grant_type: 'authorization_code' }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.refresh_token) throw new Error((j.error_description || j.error || r.status) + '');
    if (st.kind === 'gmail') return res.redirect(await gmailSaved(j));
    await db.doc('private/gcalTokens').set({ refresh: j.refresh_token, access: j.access_token, exp: Date.now() + 50 * 60000 });
    await db.doc('private/gcalState').delete();
    res.redirect(SMS_APP + '#gcal-ok');
  } catch (e) { res.status(500).send('Erreur Google : ' + String(e.message).slice(0, 200)); }
});

exports.smsBook = onCall({ maxInstances: 3, timeoutSeconds: 30 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès');
  const d = req.data || {}, clean = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const title = clean(d.title, 120), date = clean(d.date, 10), start = clean(d.start, 5), end = clean(d.end, 5), notes = clean(d.notes, 800);
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || (start && !/^\d{2}:\d{2}$/.test(start)) || (end && !/^\d{2}:\d{2}$/.test(end))) throw new HttpsError('invalid-argument', 'Titre, date ou heure invalide');
  const cid = String(d.conv || '').replace(/[^a-z0-9]/gi, '');
  const c = cid ? ((await db.collection('convs').doc(cid).get()).data() || {}) : {};
  const phone = c.phone ? fmtTel(c.phone) : '', email = c.email || '', loc = c.addr || '';
  const desc = [phone && 'Tél : ' + phone, email && 'Courriel : ' + email, notes].filter(Boolean).join('\n');
  const a = await db.doc('meta/admins').get();
  const bosses = (a.exists && a.data().uids) || [uid];
  let id = null, gcal = false, gErr = '';
  try {
    const tok = await gAccess();
    if (tok) {
      const add = (hm, h) => { const [H, M] = hm.split(':').map(Number), m = H * 60 + M + h * 60; return String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
      const ev = start ? { start: { dateTime: `${date}T${start}:00`, timeZone: TZ }, end: { dateTime: `${date}T${end || add(start, 1)}:00`, timeZone: TZ } }
        : { start: { date }, end: { date: new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + 1)).toISOString().slice(0, 10) } };
      const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', { method: 'POST',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ summary: title, location: loc, description: desc, ...ev }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('Google ' + r.status + ' ' + ((j.error && j.error.message) || ''));
      id = 'gcal_' + require('crypto').createHash('sha1').update(String(j.iCalUID)).digest('hex').slice(0, 24);
      gcal = true;
    }
  } catch (e) { console.error('gcal', e.message); gErr = String(e.message).slice(0, 160); }
  const now = Date.now();
  const item = { type: 'event', source: gcal ? 'google' : 'app', title, date, start, end: start ? end : '', assignees: bosses, hasTech: false, loc, phone, email,
    notes: desc, gnotes: desc, reminder: '60', done: false, doneOn: null, createdBy: 'textos', bookedBy: uid, createdAt: now, updatedAt: now };
  const ref = id ? db.collection('items').doc(id) : db.collection('items').doc();
  await ref.set(item);
  return { ok: true, agenda: true, gcal, gErr };
});

// =====================================================================
// COURRIELS — la boîte Gmail de Lavage LD dans Textos LD (adresse prise du compte connecté)
// gmailStart (bouton dans le profil) → Google → gcalAuth → private/gmailTokens
// mailPoll (chaque minute) lit les nouveaux courriels de la boîte Principale
// → convs/m… (ch: 'mail') ; mailSend répond dans le même fil Gmail.
// =====================================================================
const GAPI = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const SIGN = '\n\nL’équipe Lavage LD\n438-701-1416';
const mailId = e => 'm' + require('crypto').createHash('sha1').update(String(e).toLowerCase().trim()).digest('hex').slice(0, 20);

async function gmAccess() {
  const d = await db.doc('private/gmailTokens').get();
  if (!d.exists) return null;
  const t = d.data();
  if (t.access && t.exp > Date.now()) return t.access;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: t.refresh, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google ' + r.status + ' ' + (j.error_description || j.error || ''));
  await d.ref.set({ access: j.access_token, exp: Date.now() + 50 * 60000 }, { merge: true });
  return j.access_token;
}
async function gm(tok, path, opt = {}) {
  const r = await fetch(GAPI + path, { ...opt, headers: { Authorization: 'Bearer ' + tok, ...(opt.body ? { 'Content-Type': 'application/json' } : {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('Gmail ' + r.status + ' ' + ((j.error && j.error.message) || '')); e.status = r.status; throw e; }
  return j;
}
// retour de Google après « Connecter Gmail »
async function gmailSaved(j) {
  const prof = await gm(j.access_token, 'profile');
  await db.doc('private/gmailTokens').set({ refresh: j.refresh_token, access: j.access_token, exp: Date.now() + 50 * 60000 });
  await db.doc('private/gmailState').set({ historyId: prof.historyId, addr: String(prof.emailAddress).toLowerCase(), err: '', at: Date.now() });
  await db.doc('private/gcalState').delete();
  return SMS_APP + '#gmail-ok';
}
exports.gmailStart = onCall({ maxInstances: 2 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès');
  const [tk, gs] = await Promise.all([db.doc('private/gmailTokens').get(), db.doc('private/gmailState').get()]);
  const { err = '', addr: box = '' } = gs.data() || {};
  if (!process.env.GOOGLE_CLIENT_ID) return { connected: tk.exists, ready: false, err, box };
  const st = require('crypto').randomBytes(16).toString('hex');
  await db.doc('private/gcalState').set({ v: st, at: Date.now(), kind: 'gmail' });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: GCB, response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send', access_type: 'offline', prompt: 'select_account consent', state: st });
  return { connected: tk.exists, ready: true, url, err, box };
});

// --- lire un courriel ---
const b64d = s => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
const hdr = (m, n) => { const h = ((m.payload || {}).headers || []).find(x => x.name.toLowerCase() === n.toLowerCase()); return h ? h.value : ''; };
function addr(v) {
  const s = String(v || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)[0] || '';
  const m = s.match(/<([^>]+)>/), email = (m ? m[1] : s).trim().toLowerCase();
  const name = (m ? s.slice(0, s.indexOf('<')) : '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? { email, name: name.includes('@') ? '' : name } : null;
}
function parts(p, out = []) { if (!p) return out; out.push(p); (p.parts || []).forEach(x => parts(x, out)); return out; }
function htmlText(h) {
  return String(h).replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '').replace(/<blockquote[\s\S]*$/i, '').replace(/<div class="gmail_quote[\s\S]*$/i, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}
function stripQuote(t) {
  t = String(t).replace(/\r/g, '');
  const cut = t.search(/\n[^\n]*(?:Le |On )[^\n]*(?:\n[^\n]*){0,2}?(?:a\s+écrit|wrote)\s*:|\n-{2,}\s*(?:Original Message|Message d'origine)|\n_{8,}\n|\n(?:De|From)\s*:.*\n(?:(?:Envoyé|Sent|Date)\s*:)/i);
  if (cut > 0) t = t.slice(0, cut);
  return t.split('\n').filter(l => !/^\s*>/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function bodyOf(m) {
  const ps = parts(m.payload);
  const plain = ps.find(p => p.mimeType === 'text/plain' && p.body && p.body.data && !p.filename);
  const html = ps.find(p => p.mimeType === 'text/html' && p.body && p.body.data && !p.filename);
  const raw = plain ? b64d(plain.body.data) : html ? htmlText(b64d(html.body.data)) : (m.snippet || '');
  return stripQuote(raw).slice(0, 5000);
}
// pièces jointes (on saute les petits logos de signature)
const files = m => parts(m.payload).filter(p => p.filename && p.body && p.body.attachmentId && !(/^image\//.test(p.mimeType) && (p.body.size || 0) < 15000));
const BULK = /(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?@|bounce)/i;
const SKIPL = ['SPAM', 'TRASH', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

async function jobberByEmail(email) {
  const token = await jAccess();
  if (!token) return null;
  const d = await gql(token, `query C($q:String!){clients(first:5,searchTerm:$q){nodes{id name jobberWebUri
    emails{address primary} phones{number primary} billingAddress{street city}}}}`, { q: email });
  const c = ((d && d.clients && d.clients.nodes) || []).find(x => (x.emails || []).some(e => String(e.address).toLowerCase() === email)) || null;
  if (!c) return null;
  const ph = (c.phones || []).find(p => p.primary) || (c.phones || [])[0];
  const a = c.billingAddress || {};
  return { name: c.name || '', phone: ph ? e164(ph.number) : '', addr: [a.street, a.city].filter(Boolean).join(', '), jobberUrl: c.jobberWebUri || '' };
}

async function mailIngest(tok, gid, own) {
  const m = await gm(tok, 'messages/' + gid + '?format=full');
  const labels = m.labelIds || [];
  const t = +m.internalDate || Date.now(), subj = hdr(m, 'Subject').slice(0, 200), x = bodyOf(m);
  const media = files(m).map(p => ({ type: p.mimeType || '', name: String(p.filename).slice(0, 100) }));
  const mLabel = media.length ? '📎 ' + media.length + (media.length > 1 ? ' pièces jointes' : ' pièce jointe') : '';
  if (labels.includes('SENT')) {
    // envoyé depuis Gmail directement : on l'ajoute seulement à une conversation qui existe
    const to = addr(hdr(m, 'To'));
    if (!to || to.email === own) return;
    const ref = db.collection('convs').doc(mailId(to.email)), mref = ref.collection('msgs').doc(gid);
    const [c, old] = await Promise.all([ref.get(), mref.get()]);
    if (!c.exists || old.exists) return;
    await mref.set({ f: 'us', x, subj, media, t, sid: gid, byName: 'Gmail' });
    await ref.update({ last: { f: 'us', x: (x || mLabel).slice(0, 200), t, byName: 'Gmail' }, updatedAt: t, waitingSince: null, remindLevel: 0, sugg: [] });
    return;
  }
  if (!labels.includes('INBOX') || labels.some(l => SKIPL.includes(l))) return;
  if (hdr(m, 'List-Unsubscribe') || /bulk|list|junk/i.test(hdr(m, 'Precedence')) || /auto-(replied|generated)/i.test(hdr(m, 'Auto-Submitted'))) return;
  const from = addr(hdr(m, 'From')), rt = addr(hdr(m, 'Reply-To'));
  const who = rt && rt.email !== own && !BULK.test(rt.email) ? { email: rt.email, name: rt.name || (from && from.email === rt.email ? from.name : '') } : from;
  if (!who || who.email === own || BULK.test(who.email)) return;
  const id = mailId(who.email), ref = db.collection('convs').doc(id), mref = ref.collection('msgs').doc(gid);
  if ((await mref.get()).exists) return;
  await mref.set({ f: 'them', x, subj, media, t, sid: gid });
  const snap = await ref.get(), c = snap.data() || {};
  const upd = { ch: 'mail', box: own || '', email: who.email, last: { f: 'them', x: (x || mLabel).slice(0, 200), t }, updatedAt: t, subj, gthread: m.threadId, gmsgid: hdr(m, 'Message-ID') || hdr(m, 'Message-Id') };
  if (!snap.exists) Object.assign(upd, { name: who.name || '', phone: '', addr: '', jobberUrl: '', seen: {}, sugg: [] });
  if (!c.waitingSince) Object.assign(upd, { waitingSince: t, remindLevel: 0 });
  await ref.set(upd, { merge: true });
  const jobs = [smsTeam().then(team => Promise.all(team.filter(u => (u.prefs || {}).sms !== false && !quiet(u.prefs))
    .map(u => smsPush(u, '✉️ ' + (c.name || who.name || who.email), ((subj ? subj + ' · ' : '') + (x || mLabel)).slice(0, 140), id))))];
  if (!c.jobberAt || t - c.jobberAt > 7 * 864e5) jobs.push(jobberByEmail(who.email).then(j => ref.set({ ...(j && j.name ? j : {}), jobberAt: t }, { merge: true }))
    .catch(e => { console.error('jobber', e.message); return ref.set({ jobberAt: t }, { merge: true }); }));
  jobs.push(refreshSugg(ref, { ...c, ...upd }));
  await Promise.all(jobs);
}

exports.mailPoll = onSchedule({ schedule: 'every 1 minutes', timeZone: TZ, timeoutSeconds: 120, maxInstances: 1 }, async () => {
  const sref = db.doc('private/gmailState');
  let tok;
  try { tok = await gmAccess(); } catch (e) { await sref.set({ err: 'Connexion Gmail expirée : reconnecte Gmail dans ton profil (' + e.message.slice(0, 80) + ')' }, { merge: true }); return; }
  if (!tok) return;
  const st = (await sref.get()).data() || {};
  try {
    if (!st.historyId || !st.addr) { const p = await gm(tok, 'profile'); await sref.set({ historyId: st.historyId || p.historyId, addr: String(p.emailAddress).toLowerCase(), err: '' }, { merge: true }); return; }
    const ids = []; let page = '', newest = st.historyId;
    do {
      const j = await gm(tok, 'history?' + new URLSearchParams({ startHistoryId: st.historyId, historyTypes: 'messageAdded', maxResults: '200', ...(page ? { pageToken: page } : {}) }));
      (j.history || []).forEach(h => (h.messagesAdded || []).forEach(a => { if (a.message && !ids.includes(a.message.id)) ids.push(a.message.id); }));
      newest = j.historyId || newest; page = j.nextPageToken || '';
    } while (page && ids.length < 300);
    for (const gid of ids) { try { await mailIngest(tok, gid, st.addr); } catch (e) { if (e.status !== 404) console.error('mail', gid, e.message); } }
    await sref.set({ historyId: newest, err: '', at: Date.now() }, { merge: true });
  } catch (e) {
    if (e.status === 404) { const p = await gm(tok, 'profile'); await sref.set({ historyId: p.historyId }, { merge: true }); return; }
    console.error('mailPoll', e.message); await sref.set({ err: String(e.message).slice(0, 160) }, { merge: true });
  }
});

// --- répondre ---
const encH = v => /[^\x20-\x7e]/.test(v) ? '=?UTF-8?B?' + Buffer.from(v, 'utf-8').toString('base64') + '?=' : v;
function rawMail({ from, to, subj, text, replyTo }) {
  const h = [`From: ${encH('Lavage LD')} <${from}>`, `To: ${to}`, `Subject: ${encH(subj)}`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64'];
  if (replyTo) h.push('In-Reply-To: ' + replyTo, 'References: ' + replyTo);
  const b = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf-8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from(h.join('\r\n') + '\r\n\r\n' + b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
exports._rawMail = rawMail; exports._stripQuote = stripQuote; exports._addr = addr; exports._htmlText = htmlText;
exports.mailSend = onCall({ maxInstances: 5, timeoutSeconds: 30 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !(await canSms(uid))) throw new HttpsError('permission-denied', 'Pas accès');
  const id = String((req.data || {}).id || '').replace(/[^a-z0-9]/gi, ''), text = String((req.data || {}).text || '').trim().slice(0, 5000);
  if (!/^m[0-9a-f]{20}$/.test(id) || !text) throw new HttpsError('invalid-argument', 'Message ou conversation manquant');
  const ref = db.collection('convs').doc(id);
  const [cs, ms] = await Promise.all([ref.get(), db.collection('users').doc(uid).get()]);
  const c = cs.data() || {}, me = ms.data() || {};
  if (!cs.exists || c.ch !== 'mail' || !c.email) throw new HttpsError('not-found', 'Conversation introuvable');
  let tok; try { tok = await gmAccess(); } catch (e) { throw new HttpsError('unavailable', 'Reconnecte Gmail dans ton profil'); }
  if (!tok) throw new HttpsError('failed-precondition', 'Gmail pas connecté : va dans ton profil');
  const own = ((await db.doc('private/gmailState').get()).data() || {}).addr;
  if (!own) throw new HttpsError('failed-precondition', 'Gmail pas encore prêt, réessaie dans une minute');
  const subj = c.subj ? (/^(re|tr|fw|fwd)\s*:/i.test(c.subj) ? c.subj : 'Re: ' + c.subj) : 'Lavage LD';
  let sent;
  try { sent = await gm(tok, 'messages/send', { method: 'POST', body: JSON.stringify({ raw: rawMail({ from: own, to: c.email, subj, text: text + SIGN, replyTo: c.gmsgid }), ...(c.gthread ? { threadId: c.gthread } : {}) }) }); }
  catch (e) { throw new HttpsError('unavailable', e.message); }
  const t = Date.now();
  await ref.collection('msgs').doc(sent.id).set({ f: 'us', x: text, subj, t, sid: sent.id, by: uid, byName: me.name || '' });
  await ref.update({ last: { f: 'us', x: text.slice(0, 200), t, byName: me.name || '' }, updatedAt: t, waitingSince: null, remindLevel: 0, sugg: [], gthread: sent.threadId || c.gthread || '', [`seen.${uid}`]: t });
  return { ok: true };
});

// --- pièces jointes : le serveur les va chercher dans Gmail ---
exports.mailMedia = onRequest({ maxInstances: 5, memory: '512MiB', timeoutSeconds: 60 }, async (req, res) => {
  try {
    const { c, m, i, t } = req.query;
    const tk = await admin.auth().verifyIdToken(String(t || ''));
    if (!(await canSms(tk.uid))) return res.status(403).send('Pas accès');
    const d = await db.collection('convs').doc(String(c).replace(/[^a-z0-9]/gi, '')).collection('msgs').doc(String(m).replace(/[^A-Za-z0-9]/g, '')).get();
    if (!d.exists) return res.status(404).send('Introuvable');
    const tok = await gmAccess();
    const msg = await gm(tok, 'messages/' + d.id + '?format=full');
    const p = files(msg)[+i || 0];
    if (!p) return res.status(404).send('Introuvable');
    const a = await gm(tok, 'messages/' + d.id + '/attachments/' + p.body.attachmentId);
    const buf = Buffer.from(String(a.data).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    res.set('Content-Type', p.mimeType || 'application/octet-stream');
    res.set('Content-Disposition', 'inline; filename="' + String(p.filename).replace(/[^\w.\- ]/g, '_') + '"');
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) { console.error('mailMedia', e.message); res.status(401).send('Connexion requise'); }
});

// =====================================================================
// SOUMISSIONS — créateur de soumissions (roofwash) → Jobber
// =====================================================================
const Q = require('./quotes')({ db, admin, gql, jAccess });
for (const k of ['quoteTest', 'quoteAddr', 'quoteFind', 'quoteTpl', 'quoteRoof', 'quoteClients', 'quotePush']) exports[k] = Q[k];
