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

// Envoie une notif à tous les cells d'une personne
async function push(uid, title, body) {
  const snap = await db.collection('users').doc(uid).collection('tokens').get();
  if (snap.empty) return;
  const tokens = snap.docs.map(d => d.data().token);
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    webpush: { fcmOptions: { link: APP }, notification: { icon: APP + 'icon-192.png' } }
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

// 2) Rappels — vérifie aux 5 minutes
exports.reminders = onSchedule({ schedule: 'every 5 minutes', timeZone: TZ }, async () => {
  const { ymd, min } = local();
  const now = abs(ymd, min);
  const [items, users] = await Promise.all([db.collection('items').where('done', '==', false).get(), db.collection('users').get()]);
  const U = new Map(users.docs.map(d => [d.id, d.data()]));
  const jobs = [];
  items.docs.forEach(d => {
    const it = d.data();
    const t = fireAt(it, ymd);
    if (t == null || t > now || t <= now - 15) return;
    const key = String(t);
    if (it.remindedAt === key) return;
    jobs.push(d.ref.update({ remindedAt: key }));
    (it.assignees || []).forEach(uid => {
      const p = (U.get(uid) || {}).prefs || {};
      if (p.remind === false) return;
      jobs.push(push(uid, 'Rappel · ' + it.title, it.type === 'task' ? 'Tâche à faire' : 'À ' + when(it) + (it.loc ? ' · ' + it.loc : '')));
    });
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
