// POST /api/cid  { action, session, ... }
import { work, WORK_TABLES, WORK_READS, WORK_QUIET } from '../../lib/cid-work.js';
import { court, COURT_TABLES, COURT_READS } from '../../lib/cid-court.js';
import { record, sheet, cleanDesc, recNo, fromRec, wantedSql, faceSql, RECORD_TABLES, RECORD_READS, byPrint, printKey } from '../../lib/cid-record.js';
// Who someone is comes from the MDT sign-in and the CID roster, never from what the browser claims.
const STATUSES = ['Open', 'Active Investigation', 'Pending Warrant', 'Pending DA Review', 'Ready to close', 'Cold Case', 'Closed'];
const PRIS = ['Low', 'Medium', 'High', 'Critical'], UNITS = ['Major Crimes', 'Gang Task Force'];
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
class Stop extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const text = (v, max, what) => { const t = String(v ?? '').trim(); if (!t && what) throw new Stop(what); if (t.length > max) throw new Stop('That is too long. The limit is ' + max + ' characters.'); return t; };
const key = (n) => String(n).toUpperCase().replace(/[^A-Z0-9]/g, ''), uid = () => crypto.randomUUID();
const postal = (v) => { if (v === '' || v == null) return null; const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 946) throw new Stop('Postals go from 1 to 946.'); return n; };

// CID roster title -> what they can do. Anyone not on the CID roster is patrol.
export function roleFor(title) {
  const t = String(title || '').split('\u00b7').pop().trim().toLowerCase();
  if (!/CID/i.test(title || '')) return /VCAT - Roster/i.test(title || '') ? 'vcat' : 'officer';   // a VCAT roster, once there is one, gives its members the CID pages
  if (t === 'director' || t === 'deputy director') return 'command';
  if (t === 'honorary detective') return 'high';
  if (t === 'lead detective') return 'sup';
  if (t === 'detective' || t === 'probationary detective') return 'det';
  return 'officer';
}
// "View the MDT as..." sessions start with PV once decoded. The portal has already checked the signature.
export function isPreview(session) { try { return atob(session.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')).startsWith('PV|'); } catch (_) { return true; } }
// Callsigns get handed to someone else after promotions, so cases are tied to the person's account ID.
let rosterAt = 0, rosterNow = null;
async function roster(env, request) {
  if (rosterNow && rosterAt > Date.now() - 60000) return rosterNow;
  const d = await (await env.ASSETS.fetch(new URL('/data/portal.json', request.url))).json(), byId = new Map(), byCs = new Map();
  for (const x of d.config.roster) { const [cs, ...n] = String(x.name || '').split('|'), o = { id: String(x.id || ''), cs: n.length ? cs.trim().toUpperCase() : '', name: (n.length ? n.join('|') : cs).trim(), extra: x.extra || '' }; if (!o.id) continue; byId.set(o.id, o); if (o.cs) byCs.set(o.cs, o); }
  // The longest list of charges on any form is the penal code.
  let best = []; const walk = (x) => { if (Array.isArray(x)) { const l = x.filter((o) => typeof o === 'string' && /\d+\s*Months?|\$\s*[\d,]+\s*Fine/i.test(o)); if (l.length > best.length) best = l; x.forEach(walk); } else if (x && typeof x === 'object') Object.values(x).forEach(walk); }; walk(d.config.forms); charges = [...new Set(best.map((x) => x.trim()))].sort();
  rosterAt = Date.now(); return (rosterNow = { byId, byCs });
}
let charges = [];
const tag = (o) => (o.cs + ' ' + o.name).trim();
const shown = (me, id) => { const o = id && me.R.byId.get(id); return o ? tag(o) : id ? 'Former member' : ''; };
const crewOf = (me, cs) => me.R.byCs.get(String(cs).trim().toUpperCase());
function leadId(me, v) { const cs = text(v, 12).toUpperCase(); if (!cs) return ''; const o = crewOf(me, cs); if (!o || ['officer', 'vcat'].includes(roleFor(o.extra))) throw new Stop(cs + ' is not on the CID roster.'); return o.id; }
const FLAGS = { Vehicle: ['Stolen', 'BOLO', 'Impounded'], Weapon: ['Stolen', 'Used in a crime', 'In evidence'] };
const plate = (v) => { const t = text(v, 20, 'Type the plate or serial.').toUpperCase().replace(/\s+/g, ''), k = key(t); if (k.length < 3) throw new Stop('Type the whole plate or serial.'); return { t, k }; };
const photo = (v) => { const url = text(v, 300); if (!url) return ''; let u; try { u = new URL(url); } catch (_) { throw new Stop('That photo link does not look right.'); } if (u.protocol !== 'https:') throw new Stop('Photo links have to start with https.'); if (/(^|\.)discord(app)?\.(com|net)$/.test(u.hostname)) throw new Stop('Discord photo links stop working after a day. Use Imgur or Medal.'); return url; };
const live = (c) => !['Closed', 'Cold Case'].includes(c.status);
// Statements that put a name on file (if needed), so it can be linked in the same save.
const putPerson = (db, name, now) => db.prepare('INSERT OR IGNORE INTO people (id, name, name_key, updated_at) VALUES (?,?,?,?)').bind(uid(), name, key(name), now);
const putFile = (db, tagNo, kind, name, now) => db.prepare('INSERT OR IGNORE INTO files (id, tag, tag_key, kind, name, updated_at) VALUES (?,?,?,?,?,?)').bind(uid(), tagNo.t, tagNo.k, kind, name, now);
const putLog = (db, k, body, who, post, locked, now) => db.prepare('INSERT INTO file_log SELECT ?, id, ?, ?, ?, ?, ? FROM files WHERE tag_key = ?').bind(uid(), body, who, post, locked, now, k);
const seen = new Map();
async function whoIs(env, request, session) {
  if (!session || typeof session !== 'string' || session.length > 2000) throw new Stop('Sign on again.', 401);
  const hit = seen.get(session); if (hit && hit.until > Date.now()) return hit.me;
  const r = await fetch(env.PORTAL_ENDPOINT, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ action: 'acctMe', session }) });
  const a = await r.json().catch(() => null); if (!a || !a.ok || !a.profile || !a.profile.discordId) throw new Stop('Sign on again.', 401);
  const p = a.profile, R = await roster(env, request), row = R.byId.get(String(p.discordId));
  const me = { id: String(p.discordId), cs: (row && row.cs) || p.callsign || '', name: (row && row.name) || p.name || '', R, role: roleFor(row && row.extra), readOnly: !!p.preview || isPreview(session) };
  if (!me.cs) throw new Stop('Your account has no callsign on the roster yet.', 403);
  // While testing, only the callsigns in CID_TESTERS get in. If it is empty, nobody does. Set it to "everyone" to open up.
  const list = String(env.CID_TESTERS || '').toUpperCase().split(/[\s,]+/).filter(Boolean); if (!list.includes('EVERYONE') && !list.includes(me.cs.toUpperCase())) throw new Stop('The new CID pages are still being tested.', 403);
  me.tag = tag(me);
  if (seen.size > 500) seen.clear(); seen.set(session, { me, until: Date.now() + 60000 }); return me;
}
const isCid = (me) => me.role !== 'officer', isSup = (me) => ['sup', 'command', 'high'].includes(me.role);
const needCid = (me) => { if (!isCid(me)) throw new Stop('This is for CID only.', 403); }, needSup = (me) => { if (!isSup(me)) throw new Stop('A Lead Detective or CID command has to do this.', 403); };
const all = async (q) => (await q.all()).results;

const pics = async (db, me, id) => ({ photos: (await all(db.prepare('SELECT id, url, cap, who, who_id, locked, at FROM photos WHERE ref = ?' + (isCid(me) ? '' : ' AND locked = 0') + ' ORDER BY at DESC').bind(id))).map(({ who_id, ...p }) => ({ ...p, can: who_id === me.id || isSup(me) })) });

const newDesc = async (db, id, kind, set) => { const o = await db.prepare('SELECT data FROM descs WHERE ref = ?').bind(id).first(); return db.prepare('INSERT INTO descs VALUES (?,?) ON CONFLICT (ref) DO UPDATE SET data = excluded.data').bind(id, JSON.stringify(cleanDesc({ text }, kind, o ? JSON.parse(o.data) : {}, set))); };

export const api = {
  async me(db, me) { return { me: { cs: me.cs, name: me.name, role: me.role } }; },
  async referSend(db, me, d, now) {
    const body = text(d.text, 20000, 'Paste the whole report first.'); if (body.length < 40) throw new Stop('Paste the whole report first.');
    const id = uid(), n = await db.prepare('SELECT COUNT(*) c FROM referrals WHERE by_id = ? AND at > ?').bind(me.id, now - 3600e3).first(); if (n.c >= 15) throw new Stop('That is a lot of reports in an hour. Try again later.', 429);
    await db.prepare('INSERT INTO referrals (id, title, type, why, body, note, by_id, by_cs, at) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, text(d.title, 120, 'Add a title.'), text(d.type, 60, 'Pick a type.'), text(d.why, 120, 'Pick a reason.'), body, text(d.note, 1000), me.id, me.tag, now).run();
    return { id };
  },
  async referMine(db, me) { return { list: await all(db.prepare('SELECT id, title, type, why, body, note, status, reply, no, at FROM referrals WHERE by_id = ? ORDER BY at DESC LIMIT 50').bind(me.id)) }; },
  async referInbox(db, me) { needSup(me); return { list: await all(db.prepare("SELECT id, title, type, why, body, note, by_cs, status, reply, no, at FROM referrals ORDER BY status = 'Waiting' DESC, at DESC LIMIT 100")) }; },
  async referReturn(db, me, d) {
    needSup(me); const r = await db.prepare("UPDATE referrals SET status = 'Sent back', reply = ? WHERE id = ? AND status = 'Waiting'").bind(me.tag + ': ' + text(d.reason, 500, 'Tell the officer what is missing.'), text(d.id, 60)).run();
    if (!r.meta.changes) throw new Stop('Someone already handled that report.', 409); return {};
  },
  // Claiming the report first means two supervisors can never open it twice.
  async referAccept(db, me, d, now) {
    needSup(me); const id = text(d.id, 60), r = await db.prepare('SELECT * FROM referrals WHERE id = ?').bind(id).first(); if (!r) throw new Stop('That report is gone.', 404);
    let no = text(d.no, 20); const join = !!no; if (join) { const c = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(); if (!c) throw new Stop('That case is not on file.', 404); if (c.status === 'Closed') throw new Stop('That case is closed.'); }
    else no = await newNo(db, now);
    const unit = UNITS.includes(d.unit) ? d.unit : 'Major Crimes', place = join ? null : postal(d.postal), names = [...new Set((Array.isArray(d.people) ? d.people : []).map((n) => text(n, 80)).filter((n) => key(n)))].slice(0, 20);
    (Array.isArray(d.files) ? d.files : []).slice(0, 12).forEach((f) => plate(f && f.tag)); postal(d.postal);
    const took = await db.prepare("UPDATE referrals SET status = 'Accepted', no = ?, reply = ? WHERE id = ? AND status = 'Waiting'").bind(no, (join ? 'Added to ' : 'Opened as ') + no + '.', id).run();
    if (!took.meta.changes) throw new Stop('Someone already handled that report.', 409);
    const q = [], crew = [...new Set([r.by_id, ...(Array.isArray(d.officers) ? d.officers : []).slice(0, 12).map((x) => (crewOf(me, x) || {}).id).filter(Boolean)])];
    crew.forEach((x) => q.push(db.prepare('INSERT OR IGNORE INTO case_crew VALUES (?,?)').bind(no, x)));
    if (!join) q.push(db.prepare('INSERT INTO cases (no, title, type, unit, postal, summary, opened_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(no, r.title, r.type, unit, place, r.why + '.', now, now));
    else q.push(db.prepare('UPDATE cases SET updated_at = ?, ver = ver + 1 WHERE no = ?').bind(now, no));
    q.push(db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,1,?)').bind(uid(), no, r.by_cs, r.body, now));
    names.forEach((n) => { const k = key(n); q.push(db.prepare('INSERT OR IGNORE INTO people (id, name, name_key, updated_at) VALUES (?,?,?,?)').bind(uid(), n, k, now), db.prepare('INSERT OR IGNORE INTO case_people (no, person_id) SELECT ?, id FROM people WHERE name_key = ?').bind(no, k), db.prepare("INSERT INTO person_log SELECT ?, id, 'Report', ?, ?, 0, ? FROM people WHERE name_key = ?").bind(uid(), 'Named in a patrol report: ' + r.type.toLowerCase(), r.by_cs, now, k)); });
    for (const f of (Array.isArray(d.files) ? d.files : []).slice(0, 12)) { const t = plate(f && f.tag), kind = f.kind === 'Weapon' ? 'Weapon' : 'Vehicle'; q.push(putFile(db, t, kind, kind + ' from a patrol report', now), putLog(db, t.k, 'In a patrol report: ' + r.type.toLowerCase(), r.by_cs, postal(d.postal), 0, now), db.prepare('INSERT OR IGNORE INTO case_files SELECT ?, id FROM files WHERE tag_key = ?').bind(no, t.k)); }
    try { await db.batch(q); } catch (e) { await db.prepare("UPDATE referrals SET status = 'Waiting', no = '', reply = '' WHERE id = ?").bind(id).run(); throw e; }
    return { no };
  },
  async cases(db, me) {
    if (isCid(me)) return { list: (await all(db.prepare('SELECT no, title, type, unit, lead, status, pri, postal, opened_at, updated_at, ver FROM cases ORDER BY updated_at DESC LIMIT 500'))).map((c) => ({ ...c, lead: shown(me, c.lead) })) };
    return { list: (await all(db.prepare('SELECT c.no, c.title, c.type, c.unit, c.lead, c.status, c.updated_at FROM cases c JOIN case_crew o ON o.no = c.no WHERE o.officer_id = ? ORDER BY c.updated_at DESC LIMIT 200').bind(me.id))).map((c) => ({ ...c, lead: shown(me, c.lead) })) };
  },
  async caseOpen(db, me, d) {
    const no = text(d.no, 20, 'Pick a case.'), c = await db.prepare('SELECT * FROM cases WHERE no = ?').bind(no).first(), on = await db.prepare('SELECT 1 x FROM case_crew WHERE no = ? AND officer_id = ?').bind(no, me.id).first();
    if (!c || (!isCid(me) && !on)) throw new Stop('That case is not on file.', 404);
    c.lead_cs = ((c.lead && me.R.byId.get(c.lead)) || {}).cs || ''; c.lead = shown(me, c.lead);
    if (!isCid(me)) return { kase: { no: c.no, title: c.title, type: c.type, unit: c.unit, lead: c.lead, status: c.status }, notes: await all(db.prepare('SELECT who, body, at FROM case_notes WHERE no = ? AND open = 1 ORDER BY at DESC').bind(no)) };
    return { kase: c, officers: (await all(db.prepare('SELECT officer_id FROM case_crew WHERE no = ?').bind(no))).map((o) => shown(me, o.officer_id)).sort(), warrants: (await all(db.prepare('SELECT id, type, who, stage, judge FROM warrants WHERE no = ? ORDER BY at').bind(no))), people: await all(db.prepare('SELECT p.id, p.name, x.role FROM case_people x JOIN people p ON p.id = x.person_id WHERE x.no = ?').bind(no)), files: await all(db.prepare('SELECT f.id, f.tag, f.name FROM case_files x JOIN files f ON f.id = x.file_id WHERE x.no = ?').bind(no)), notes: await all(db.prepare('SELECT who, body, open, at FROM case_notes WHERE no = ? ORDER BY at DESC').bind(no)) };
  },
  async caseNew(db, me, d, now) {
    needCid(me); const no = await newNo(db, now);
    await db.batch([db.prepare('INSERT INTO cases (no, title, type, unit, lead, pri, postal, summary, opened_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(no, text(d.title, 120, 'Give the case a title.'), text(d.type, 60, 'Pick a type.'), UNITS.includes(d.unit) ? d.unit : 'Major Crimes', isSup(me) ? leadId(me, d.lead) : me.id, PRIS.includes(d.pri) ? d.pri : 'Medium', postal(d.postal), text(d.summary, 4000), now, now), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Opened the case.', now)]);
    return { no };
  },
  // ver is the version the detective was looking at. If someone saved since then, nothing is overwritten.
  async caseEdit(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), set = {}, p = d.set || {};
    if ('status' in p) { if (!STATUSES.includes(p.status)) throw new Stop('Pick a status from the list.'); if (p.status === 'Closed') needSup(me); set.status = p.status; }
    if ('lead' in p) { needSup(me); set.lead = leadId(me, p.lead); } if ('title' in p) set.title = text(p.title, 120, 'Give the case a title.'); if ('summary' in p) set.summary = text(p.summary, 4000);
    if ('pri' in p) { if (!PRIS.includes(p.pri)) throw new Stop('Pick a priority from the list.'); set.pri = p.pri; } if ('postal' in p) set.postal = postal(p.postal); if ('unit' in p) { if (!UNITS.includes(p.unit)) throw new Stop('Pick a unit from the list.'); set.unit = p.unit; } if ('type' in p) set.type = text(p.type, 60, 'Pick a type.');
    const k = Object.keys(set); if (!k.length) throw new Stop('Nothing to change.');
    const now1 = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(); if (!now1) throw new Stop('That case is not on file.', 404); if (now1.status === 'Closed') needSup(me);
    const r = await db.prepare('UPDATE cases SET ' + k.map((x) => x + ' = ?').join(', ') + ', updated_at = ?, ver = ver + 1 WHERE no = ? AND ver = ?').bind(...k.map((x) => set[x]), now, no, Number(d.ver)).run();
    if (!r.meta.changes) throw new Stop('Someone else just changed this case. Look at the new version, then try again.', 409);
    await db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, k.map((x) => 'Changed ' + (x === 'pri' ? 'priority' : x) + (['status', 'lead', 'pri', 'unit'].includes(x) ? ' to ' + ((x === 'lead' ? shown(me, set.lead) : set[x]) || 'nobody') : '')).join('. ') + '.', now).run(); return { ver: Number(d.ver) + 1 };
  },
  async caseNote(db, me, d, now) {
    const no = text(d.no, 20, 'Pick a case.'), c = await db.prepare('SELECT status FROM cases WHERE no = ?').bind(no).first(), on = isCid(me) || await db.prepare('SELECT 1 x FROM case_crew WHERE no = ? AND officer_id = ?').bind(no, me.id).first(); if (!c || !on) throw new Stop('That case is not on file.', 404);
    await db.batch([db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,?,?)').bind(uid(), no, me.tag, text(d.text, 4000, 'Write something first.'), !isCid(me) || d.open ? 1 : 0, now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  async casePerson(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), name = text(d.name, 80, 'Type a name first.'), k = key(name); if (!k) throw new Stop('Type a name first.'); if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) throw new Stop('That case is not on file.', 404);
    await db.batch([db.prepare('INSERT OR IGNORE INTO people (id, name, name_key, updated_at) VALUES (?,?,?,?)').bind(uid(), name, k, now), db.prepare('INSERT INTO case_people (no, person_id, role) SELECT ?, id, ? FROM people WHERE name_key = ? ON CONFLICT (no, person_id) DO UPDATE SET role = excluded.role').bind(no, text(d.role, 60), k), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Added ' + name + ' to the case.', now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  // Names already on file that appear in a report. CID also gets the open cases those people are in.
  async match(db, me, d) {
    const t = ' ' + text(d.text, 20000).toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ', found = (await all(db.prepare('SELECT id, name FROM people LIMIT 5000'))).filter((p) => { const n = p.name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); return n.length > 3 && t.includes(' ' + n + ' '); }).slice(0, 20);
    const cases = []; if (isCid(me)) for (const p of found) for (const c of await all(db.prepare("SELECT c.no, c.title FROM case_people x JOIN cases c ON c.no = x.no WHERE x.person_id = ? AND c.status NOT IN ('Closed', 'Cold Case')").bind(p.id))) { const o = cases.find((y) => y.no === c.no); if (o) o.who.push(p.name); else cases.push({ ...c, who: [p.name] }); }
    const officers = {}; for (const cs of new Set(String(d.text).toUpperCase().match(/\bL-\d{3}\b/g) || [])) { const o = crewOf(me, cs); officers[cs] = o ? o.name : ''; }
    // A plate can be written 47KRT208, 47 KRT 208 or 47-KRT-208, so up to three words in a row are joined before comparing.
    const w = t.trim().split(' '), bits = new Set(); w.forEach((x, i) => { bits.add(x); if (i + 1 < w.length) bits.add(x + w[i + 1]); if (i + 2 < w.length) bits.add(x + w[i + 1] + w[i + 2]); });
    const cars = {}; for (const f of (await all(db.prepare('SELECT id, tag, tag_key, name FROM files ORDER BY updated_at DESC LIMIT 5000'))).filter((x) => bits.has(x.tag_key)).slice(0, 20)) { cars[f.tag] = f.name; if (isCid(me)) for (const c of await all(db.prepare("SELECT c.no, c.title FROM case_files x JOIN cases c ON c.no = x.no WHERE x.file_id = ? AND c.status NOT IN ('Closed', 'Cold Case')").bind(f.id))) { const o = cases.find((y) => y.no === c.no); if (o) o.who.push(f.tag); else cases.push({ ...c, who: [f.tag] }); } }
    return { files: cars, officers, names: found.map((p) => p.name), ...(isCid(me) ? { cases } : {}) };
  },
  async caseFile(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), t = plate(d.tag), kind = d.kind === 'Weapon' ? 'Weapon' : 'Vehicle'; if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) throw new Stop('That case is not on file.', 404);
    await db.batch([putFile(db, t, kind, kind, now), db.prepare('INSERT OR IGNORE INTO case_files SELECT ?, id FROM files WHERE tag_key = ?').bind(no, t.k), putLog(db, t.k, 'Linked to ' + no, me.tag, null, 1, now), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Added ' + t.t + ' to the case.', now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  async mapData(db, me, d, now) {
    const a = await all(db.prepare("SELECT * FROM areas WHERE owner_id = ? OR (scope = 'lspd' AND (expires IS NULL OR expires > ?))" + (isCid(me) ? " OR scope = 'cid'" : '') + ' ORDER BY at LIMIT 300').bind(me.id, now));
    const areas = a.map((x) => { const mine = x.owner_id === me.id, over = x.scope === 'lspd' && x.expires && x.expires <= now; return { id: x.id, name: x.name, note: x.note, color: x.color, pts: JSON.parse(x.pts), scope: over ? '' : x.scope, expires: over ? null : x.expires, by: shown(me, x.owner_id), mine, can: mine || isSup(me) }; });
    // A BOLO sits at its latest sighting that everyone is allowed to see.
    const bolos = (await all(db.prepare("SELECT f.id, f.tag, f.name, (SELECT postal FROM file_log l WHERE l.file_id = f.id AND l.locked = 0 AND l.postal IS NOT NULL ORDER BY l.at DESC LIMIT 1) postal FROM files f WHERE f.flags LIKE '%\"BOLO\"%' LIMIT 200"))).filter((b) => b.postal);
    if (!isCid(me)) return { areas, bolos };
    return { areas, bolos, cases: await all(db.prepare("SELECT no, title, postal FROM cases WHERE status NOT IN ('Closed', 'Cold Case') ORDER BY updated_at DESC LIMIT 300")), pins: await all(db.prepare("SELECT p.id, p.no, p.title, p.url, p.postal FROM case_pins p JOIN cases c ON c.no = p.no WHERE c.status NOT IN ('Closed', 'Cold Case') ORDER BY p.at LIMIT 1000")), turf: (await all(db.prepare('SELECT t.id, t.gang, t.pts, g.name, g.color FROM gang_turf t JOIN gangs g ON g.id = t.gang ORDER BY t.at LIMIT 500'))).map((t) => ({ ...t, pts: JSON.parse(t.pts) })) };
  },
  async areaSave(db, me, d, now) {
    const color = /^#[0-9a-f]{6}$/i.test(d.color || '') ? d.color : '#ff5d6c', name = text(d.name, 80, 'Name the area.'), note = text(d.note, 300);
    if (d.id) { const q = await db.prepare('UPDATE areas SET name = ?, note = ?, color = ? WHERE id = ? AND owner_id = ?').bind(name, note, color, text(d.id, 60), me.id).run(); if (!q.meta.changes) throw new Stop('Only the officer who made it can change it.', 403); return { id: d.id }; }
    const pts = d.pts; if (!Array.isArray(pts) || pts.length < 3 || pts.length > 100 || !pts.every((p) => Array.isArray(p) && p.length === 2 && p[0] >= 0 && p[0] <= 8192 && p[1] >= 0 && p[1] <= 12288)) throw new Stop('Draw at least 3 corners on the map.');
    const n = await db.prepare('SELECT COUNT(*) c FROM areas WHERE owner_id = ?').bind(me.id).first(); if (n.c >= 40) throw new Stop('You have 40 areas already. Delete one first.');
    const id = uid(); await db.prepare("INSERT INTO areas (id, owner_id, name, note, color, pts, scope, expires, at) VALUES (?,?,?,?,?,?,'',NULL,?)").bind(id, me.id, name, note, color, JSON.stringify(pts.map((p) => p.map(Math.round))), now).run(); return { id };
  },
  async areaShare(db, me, d, now) {
    const a = await db.prepare('SELECT * FROM areas WHERE id = ?').bind(text(d.id, 60)).first(), mine = a && a.owner_id === me.id, seesIt = a && (mine || (a.scope && isSup(me))); if (!seesIt) throw new Stop('That area is not on the map.', 404);
    const scope = ['lspd', 'cid'].includes(d.scope) ? d.scope : ''; if (scope === 'cid') needCid(me); if (!mine && scope && !(scope === a.scope && d.keep)) throw new Stop('Only the officer who made it can share it.', 403);
    await db.prepare('UPDATE areas SET scope = ?, expires = ? WHERE id = ?').bind(scope, scope === 'lspd' && !d.keep ? now + 7 * 86400e3 : null, a.id).run(); return {};
  },
  async areaRemove(db, me, d) { const q = await db.prepare('DELETE FROM areas WHERE id = ? AND owner_id = ?').bind(text(d.id, 60), me.id).run(); if (!q.meta.changes) throw new Stop('Only the officer who made it can delete it.', 403); return {}; },
  async pinAdd(db, me, d, now) {
    needCid(me); const no = text(d.no, 20, 'Pick a case.'), title = text(d.title, 80, 'Say what is here.'), p = postal(d.postal), url = photo(d.url); if (p === null) throw new Stop('Pick a spot on the map.'); if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) throw new Stop('That case is not on file.', 404);
    await db.batch([db.prepare('INSERT INTO case_pins VALUES (?,?,?,?,?,?,?)').bind(uid(), no, title, url, p, me.tag, now), db.prepare('INSERT INTO case_notes VALUES (?,?,?,?,0,?)').bind(uid(), no, me.tag, 'Pinned postal ' + p + ' on the map: ' + title, now), db.prepare('UPDATE cases SET updated_at = ? WHERE no = ?').bind(now, no)]); return {};
  },
  async pinRemove(db, me, d) { needCid(me); await db.prepare('DELETE FROM case_pins WHERE id = ?').bind(text(d.id, 60)).run(); return {}; },
  async files(db, me, d) { const q = text(d.q, 60), k = key(q), kind = FLAGS[d.kind] ? d.kind : ''; return { list: await all(db.prepare('SELECT f.id, f.tag, f.kind, f.name, f.flags FROM files f LEFT JOIN rec_no r ON r.ref = f.id WHERE (f.tag_key LIKE ? OR UPPER(f.name) LIKE ? OR r.n = ?) AND (? = \'\' OR f.kind = ?) ORDER BY f.updated_at DESC LIMIT 100').bind('%' + k + '%', '%' + q.toUpperCase().replace(/[%_]/g, '') + '%', fromRec(q) || -1, kind, kind)) }; },
  async file(db, me, d) {
    const id = text(d.id, 60, 'Pick a file.'), f = await db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first(); if (!f) throw new Stop('That file is not on record.', 404); delete f.tag_key;
    const o = f.owner && await db.prepare('SELECT id, name FROM people WHERE id = ?').bind(f.owner).first(), cs = await all(db.prepare('SELECT c.no, c.title, c.lead, c.status FROM case_files x JOIN cases c ON c.no = x.no WHERE x.file_id = ?').bind(id)), on = cs.filter(live);
    return { ...(await pics(db, me, id)), ...(await sheet({ all, isCid, isSup }, db, me, id, f.kind)), file: { ...f, owner: o || null }, flagList: FLAGS[f.kind], log: await all(db.prepare('SELECT body, who, postal, locked, at FROM file_log WHERE file_id = ?' + (isCid(me) ? '' : ' AND locked = 0') + ' ORDER BY at DESC LIMIT 300').bind(id)), ...(isCid(me) ? { cases: cs.map((c) => ({ ...c, lead: shown(me, c.lead) })) } : { interest: on.length > 0, contact: shown(me, (on.find((c) => c.lead) || {}).lead) || 'CID' }) };
  },
  async fileNew(db, me, d, now) {
    const t = plate(d.tag), kind = d.kind === 'Weapon' ? 'Weapon' : 'Vehicle', old = await db.prepare('SELECT id FROM files WHERE tag_key = ?').bind(t.k).first(); if (old) return { id: old.id, already: true };
    const name = text(d.name, 120, 'Say what it is.'), owner = text(d.owner, 80), q = [putFile(db, t, kind, name, now), putLog(db, t.k, 'File created', me.tag, null, 0, now)]; if (owner && key(owner)) q.push(putPerson(db, owner, now), db.prepare('UPDATE files SET owner = (SELECT id FROM people WHERE name_key = ?) WHERE tag_key = ?').bind(key(owner), t.k));
    await db.batch(q); return { id: (await db.prepare('SELECT id FROM files WHERE tag_key = ?').bind(t.k).first()).id };
  },
  async fileEdit(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a file.'), f = await db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first(), p = d.set || {}, set = {}, pre = [], did = []; if (!f) throw new Stop('That file is not on record.', 404);
    if ('name' in p) { set.name = text(p.name, 120, 'Say what it is.'); did.push('Now described as: ' + set.name); }
    if ('flags' in p) { if (!Array.isArray(p.flags)) throw new Stop('Bad request.'); const l = p.flags.filter((x) => FLAGS[f.kind].includes(x)); set.flags = JSON.stringify(l); did.push('Flags are now: ' + (l.join(', ') || 'none')); }
    if ('owner' in p) { const n = text(p.owner, 80); if (n && key(n)) { await putPerson(db, n, now).run(); set.owner = (await db.prepare('SELECT id FROM people WHERE name_key = ?').bind(key(n)).first()).id; } else set.owner = ''; did.push('Owner is now: ' + (n || 'nobody')); }
    const desc = p.desc && typeof p.desc === 'object' ? await newDesc(db, id, f.kind, p.desc) : null; if (desc) did.push('Updated the description');
    const k = Object.keys(set); if (!k.length && !desc) throw new Stop('Nothing to change.');
    const r = await db.prepare('UPDATE files SET ' + k.map((x) => x + ' = ?, ').join('') + 'updated_at = ?, ver = ver + 1 WHERE id = ? AND ver = ?').bind(...k.map((x) => set[x]), now, id, Number(d.ver)).run(); if (!r.meta.changes) throw new Stop('Someone else just changed this file. Look at the new version, then try again.', 409);
    if (desc) await desc.run(); await putLog(db, f.tag_key, did.join('. '), me.tag, null, 0, now).run(); return {};
  },
  async fileSight(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a file.'), f = await db.prepare('SELECT tag_key FROM files WHERE id = ?').bind(id).first(), body = text(d.text, 1000, 'Say what you saw.'), p = postal(d.postal); if (!f) throw new Stop('That file is not on record.', 404); if (p === null) throw new Stop('Add the postal where you saw it.');
    await db.batch([putLog(db, f.tag_key, body, me.tag, p, isCid(me) && d.locked ? 1 : 0, now), db.prepare('UPDATE files SET updated_at = ? WHERE id = ?').bind(now, id)]); return {};
  },
  async personNew(db, me, d, now) {
    const name = text(d.name, 80, 'Add a name or description.'), k = key(name), id = uid(); if (!k) throw new Stop('Add a name or description.');
    const old = await db.prepare('SELECT id, name FROM people WHERE name_key = ?').bind(k).first(); if (old) return { id: old.id, already: true };
    await db.batch([db.prepare('INSERT INTO people (id, name, name_key, aka, dob, phone, gang, updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, name, k, text(d.aka, 120), text(d.dob, 40), text(d.phone, 40), text(d.gang, 80), now), db.prepare("INSERT INTO person_log VALUES (?,?,'Note','Profile created',?,0,?)").bind(uid(), id, me.tag, now)]); return { id };
  },
  async personEdit(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a profile.'), p = d.set || {}, set = {}; for (const [k, m] of [['aka', 120], ['dob', 40], ['phone', 40], ['gang', 80]]) if (k in p) set[k] = text(p[k], m);
    if ('name' in p) { const n = text(p.name, 80, 'Add a name or description.'), nk = key(n); if (!nk) throw new Stop('Add a name or description.'); const o = await db.prepare('SELECT id FROM people WHERE name_key = ? AND id <> ?').bind(nk, id).first(); if (o) throw new Stop(n + ' already has a profile.'); set.name = n; set.name_key = nk; }
    if ('flags' in p) { if (!Array.isArray(p.flags)) throw new Stop('Bad request.'); set.flags = JSON.stringify(p.flags.filter((f) => ['Armed', 'Violent', 'Resists arrest', 'Flight risk'].includes(f))); }
    const k = Object.keys(set), desc = p.desc && typeof p.desc === 'object' ? await newDesc(db, id, 'Person', p.desc) : null; if (!k.length && !desc) throw new Stop('Nothing to change.');
    const r = await db.prepare('UPDATE people SET ' + k.map((x) => x + ' = ?, ').join('') + 'updated_at = ?, ver = ver + 1 WHERE id = ? AND ver = ?').bind(...k.map((x) => set[x]), now, id, Number(d.ver)).run(); if (!r.meta.changes) throw new Stop('Someone else just changed this profile. Look at the new version, then try again.', 409);
    if (desc) await desc.run(); if (set.name) await db.batch([db.prepare("UPDATE board_cards SET title = ? WHERE kind = 'person' AND ref = ?").bind(set.name, id), db.prepare('UPDATE warrants SET who = ? WHERE person_id = ? AND stage < 3').bind(set.name, id)]);
    await db.prepare("INSERT INTO person_log VALUES (?,?,'Note',?,?,0,?)").bind(uid(), id, 'flags' in set ? 'Flags are now: ' + (JSON.parse(set.flags).join(', ') || 'none') : ('name' in set ? 'Now known as ' + set.name : 'Updated the details'), me.tag, now).run(); return {};
  },
  async people(db, me, d) { const q = key(text(d.q, 60)); return { list: await all(db.prepare('SELECT p.id, p.name, p.aka, p.gang, p.flags, ' + faceSql(isCid(me)) + ', ' + wantedSql(isCid(me)) + ' wanted FROM people p LEFT JOIN rec_no r ON r.ref = p.id WHERE p.name_key LIKE ? OR UPPER(p.aka) LIKE ? OR r.n = ? OR ' + byPrint + ' ORDER BY p.updated_at DESC LIMIT 100').bind('%' + q + '%', q ? '%' + text(d.q, 60).toUpperCase().replace(/[%_]/g, '') + '%' : '-', fromRec(d.q) || -1, ...printKey(d.q))) }; },
  async person(db, me, d) {
    const id = text(d.id, 60, 'Pick a profile.'), p = await db.prepare('SELECT * FROM people WHERE id = ?').bind(id).first(); if (!p) throw new Stop('That profile is not on file.', 404); delete p.name_key;
    const cs = await all(db.prepare("SELECT c.no, c.title, c.lead, c.status FROM case_people x JOIN cases c ON c.no = x.no WHERE x.person_id = ?").bind(id)), live = cs.filter((c) => !['Closed', 'Cold Case'].includes(c.status));
    return { ...(await pics(db, me, id)), ...(await sheet({ all, isCid, isSup }, db, me, id, 'Person')), warrants: (await all(db.prepare('SELECT id, no, why, judge, stage, pub, signed_at FROM warrants WHERE person_id = ? AND ' + (isCid(me) ? 'stage < 3' : 'stage = 2 AND pub = 1') + ' ORDER BY at').bind(id))).map((w) => isCid(me) ? { ...w, why: JSON.parse(w.why) } : { why: JSON.parse(w.why), judge: w.judge, stage: 2, signed_at: w.signed_at }), ...(isCid(me) ? { target: await db.prepare('SELECT why, who FROM vcat_targets WHERE person_id = ?').bind(id).first() } : {}), files: await all(db.prepare('SELECT id, tag, kind, name, flags FROM files WHERE owner = ?').bind(id)), person: p, log: await all(db.prepare('SELECT l.kind, l.body, l.who, l.locked, l.at, s.postal FROM person_log l LEFT JOIN log_spots s ON s.log_id = l.id WHERE l.person_id = ?' + (isCid(me) ? '' : ' AND l.locked = 0') + ' ORDER BY at DESC LIMIT 300').bind(id)), ...(isCid(me) ? { cases: cs, gangs: await all(db.prepare('SELECT g.id, g.name, m.rank, m.why FROM gang_members m JOIN gangs g ON g.id = m.gang WHERE m.person_id = ?').bind(id)) } : { interest: live.length > 0, contact: shown(me, (live.find((c) => c.lead) || {}).lead) || 'CID' }) };
  },
  async personNote(db, me, d, now) {
    const id = text(d.id, 60, 'Pick a profile.'), body = text(d.text, 2000, 'Type something first.'); if (!await db.prepare('SELECT 1 x FROM people WHERE id = ?').bind(id).first()) throw new Stop('That profile is not on file.', 404);
    const lid = uid(), po = postal(d.postal); await db.batch([...(po ? [db.prepare('INSERT INTO log_spots VALUES (?,?)').bind(lid, po)] : []), db.prepare("INSERT INTO person_log VALUES (?,?,'Note',?,?,?,?)").bind(lid, id, body, me.tag, isCid(me) && d.locked ? 1 : 0, now), db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').bind(now, id)]); return {};
  }
};
Object.assign(api, work({ Stop, text, key, uid, postal, all, needCid, needSup, shown, crewOf, putPerson, putFile, putLog, plate, photo }), court({ Stop, text, key, uid, postal, all, needCid, needSup, isCid, isSup, shown, crewOf, putPerson, putFile, putLog, plate, photo, chargeList: async () => charges }), record({ Stop, text, key, uid, all, isCid, isSup, putPerson, putFile, putLog, plate }));
async function newNo(db, now) { const y = String(new Date(now).getUTCFullYear()).slice(2); for (let i = 0; i < 20; i++) { const no = 'CID-' + y + '-' + String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0'); if (!await db.prepare('SELECT 1 x FROM cases WHERE no = ?').bind(no).first()) return no; } throw new Stop('Could not make a case number. Try again.', 503); }
const READS = new Set([...WORK_READS, ...COURT_READS, ...RECORD_READS, 'mapData', 'files', 'file', 'me', 'referMine', 'referInbox', 'cases', 'caseOpen', 'people', 'person', 'match']);

export async function run(env, me, d, now = Date.now()) {
  if (!Object.hasOwn(api, d.action)) throw new Stop('Unknown action.', 404); const read = READS.has(d.action);
  if (!read && me.readOnly) throw new Stop('Preview mode is read only.', 403);
  const out = await api[d.action](env.CID_DB, me, d, now, env);
  if (!read && !WORK_QUIET.includes(d.action)) await env.CID_DB.prepare('INSERT INTO audit (who, action, target, at) VALUES (?,?,?,?)').bind(me.cs + ' ' + me.id, d.action, String(d.no || out.no || d.id || out.id || '').slice(0, 60), now).run();
  return { ok: true, ...out };
}
// Tables added since the first setup. The page makes them by itself, so nothing has to be pasted in.
const FILE_TABLES = [
  "CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, tag TEXT NOT NULL, tag_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, ver INTEGER NOT NULL DEFAULT 1)",
  "CREATE INDEX IF NOT EXISTS files_owner ON files (owner)",
  "CREATE TABLE IF NOT EXISTS file_log (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, body TEXT NOT NULL, who TEXT NOT NULL, postal INTEGER, locked INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS file_log_f ON file_log (file_id, at)",
  "CREATE TABLE IF NOT EXISTS case_files (no TEXT NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY (no, file_id))",
  "CREATE INDEX IF NOT EXISTS case_files_f ON case_files (file_id)",
  "CREATE TABLE IF NOT EXISTS areas (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', color TEXT NOT NULL, pts TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', expires INTEGER, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS areas_owner ON areas (owner_id)",
  "CREATE INDEX IF NOT EXISTS areas_scope ON areas (scope)",
  "CREATE TABLE IF NOT EXISTS case_pins (id TEXT PRIMARY KEY, no TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', postal INTEGER NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS case_pins_no ON case_pins (no)"
];
let ready = false;
export async function onRequestPost({ request, env }) {
  try {
    if (Number(request.headers.get('content-length') || 0) > 700000) throw new Stop('That is too big.', 413);
    const o = request.headers.get('origin'); if (o && new URL(o).host !== new URL(request.url).host) throw new Stop('Not allowed.', 403);
    const d = await request.json().catch(() => null); if (!d || typeof d !== 'object') throw new Stop('Bad request.');
    const me = await whoIs(env, request, d.session);
    if (!ready) { await env.CID_DB.batch([env.CID_DB.prepare('CREATE TABLE IF NOT EXISTS case_crew (no TEXT NOT NULL, officer_id TEXT NOT NULL, PRIMARY KEY (no, officer_id))'), env.CID_DB.prepare('CREATE INDEX IF NOT EXISTS case_crew_o ON case_crew (officer_id)'), ...FILE_TABLES.concat(WORK_TABLES, COURT_TABLES, RECORD_TABLES).map((q) => env.CID_DB.prepare(q))]); ready = true; }
    return json(await run(env, me, d));
  } catch (e) { if (e instanceof Stop) return json({ ok: false, error: e.message }, e.status); console.error(e); return json({ ok: false, error: 'Something went wrong. Nothing was lost, try again.' }, 500); }
}
