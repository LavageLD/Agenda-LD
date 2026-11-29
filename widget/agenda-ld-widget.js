// Agenda LD — widget « Chiffres du mois » pour Scriptable
// 1re fois : lance le script dans Scriptable pour te connecter (même compte que l'app).
// Ensuite : ajoute un widget Scriptable sur ton écran d'accueil et choisis ce script.
const API_KEY = "AIzaSyDG4T5XCNj6UHz008k1Q49GQfDw3M99PWw";
const PROJECT = "agenda-ld-bfbd3";
const APP = "https://lavageld.github.io/Agenda-LD/#stats";
const MOIS = ["janvier","février","mars","avril","mai","juin","juillet","août","septembre","octobre","novembre","décembre"];
const C = { bg: new Color("#0b3a4a"), ink: Color.white(), mute: new Color("#9fd8ea"), acc: new Color("#22b8e0"), ok: new Color("#2e9e5b"), track: new Color("#ffffff", 0.18) };

async function creds(reset) {
  if (!reset && Keychain.contains("ald_email") && Keychain.contains("ald_pass")) return { email: Keychain.get("ald_email"), password: Keychain.get("ald_pass") };
  if (config.runsInWidget) return null;
  const a = new Alert();
  a.title = "Agenda LD"; a.message = "Connecte-toi une fois avec ton compte de l'app.";
  a.addTextField("Courriel"); a.addSecureTextField("Mot de passe"); a.addAction("Connexion"); a.addCancelAction("Annuler");
  if (await a.present() === -1) return null;
  const c = { email: a.textFieldValue(0).trim().toLowerCase(), password: a.textFieldValue(1) };
  Keychain.set("ald_email", c.email); Keychain.set("ald_pass", c.password);
  return c;
}
async function token(c) {
  const r = new Request("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + API_KEY);
  r.method = "POST"; r.headers = { "Content-Type": "application/json" };
  r.body = JSON.stringify({ ...c, returnSecureToken: true });
  const j = await r.loadJSON();
  if (!j.idToken) throw new Error("Connexion refusée");
  return j.idToken;
}
const val = f => !f ? null : f.integerValue != null ? +f.integerValue : f.doubleValue != null ? +f.doubleValue : f.stringValue != null ? f.stringValue : null;
async function summary(t) {
  const r = new Request(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/stats/summary`);
  r.headers = { Authorization: "Bearer " + t };
  const j = await r.loadJSON();
  if (!j.fields) throw new Error("Pas accès aux chiffres");
  const o = {}; for (const k in j.fields) o[k] = val(j.fields[k]); return o;
}
const money = n => Math.round(n || 0).toLocaleString("fr-CA").replace(/ | /g, " ") + " $";

function txt(st, s, size, color, bold) { const t = st.addText(s); t.font = bold ? Font.heavySystemFont(size) : Font.semiboldSystemFont(size); t.textColor = color; t.minimumScaleFactor = 0.6; t.lineLimit = 1; return t; }
function stat(row, label, value) { const s = row.addStack(); s.layoutVertically(); txt(s, label, 11, C.mute); txt(s, value, 17, C.ink, true); return s; }
function bar(w, pct, width) {
  const ctx = new DrawContext(); ctx.size = new Size(width, 8); ctx.opaque = false; ctx.respectScreenScale = true;
  const p = new Path(); p.addRoundedRect(new Rect(0, 0, width, 8), 4, 4); ctx.addPath(p); ctx.setFillColor(C.track); ctx.fillPath();
  const q = new Path(); q.addRoundedRect(new Rect(0, 0, Math.max(8, width * Math.min(1, pct)), 8), 4, 4); ctx.addPath(q); ctx.setFillColor(pct >= 1 ? C.ok : C.acc); ctx.fillPath();
  w.addImage(ctx.getImage()).imageSize = new Size(width, 8);
}

async function build() {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.url = APP; w.setPadding(14, 16, 14, 16);
  w.refreshAfterDate = new Date(Date.now() + 15 * 60000);
  let d;
  try { const c = await creds(); if (!c) { txt(w, "Ouvre le script dans Scriptable pour te connecter", 13, C.ink); return w; } d = await summary(await token(c)); }
  catch (e) { txt(w, "Agenda LD", 13, C.mute); w.addSpacer(4); txt(w, String(e.message || e), 13, C.ink); return w; }
  const m = MOIS[+String(d.month || "").slice(5, 7) - 1] || "Ce mois";
  const small = config.widgetFamily === "small";
  txt(w, "Ventes · " + m, 12, C.mute);
  txt(w, money(d.sales), small ? 26 : 32, C.ink, true);
  if (d.goal) { w.addSpacer(6); bar(w, d.sales / d.goal, small ? 125 : 290); w.addSpacer(3); txt(w, Math.round(d.sales / d.goal * 100) + " % de " + money(d.goal), 11, C.mute); }
  w.addSpacer();
  const row = w.addStack(); row.centerAlignContent();
  stat(row, "Closing", d.close != null ? d.close + " %" : "—"); row.addSpacer();
  stat(row, small ? "Ticket" : "Ticket moyen", money(d.avg));
  if (!small) { row.addSpacer(); stat(row, "Jobs", String(d.count || 0)); }
  return w;
}

if (!config.runsInWidget && args.queryParameters.reset) await creds(true);
const widget = await build();
if (config.runsInWidget) Script.setWidget(widget); else await widget.presentMedium();
Script.complete();
