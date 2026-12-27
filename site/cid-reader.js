/* Reads a pasted patrol report: people, plates, serials, postals and officers. */
'use strict';
const clean = (t) => t.replace(/\r/g, '').replace(/<@[!&]?\d+>\s*/g, '').replace(/^.*<t:\d+(:\w)?>.*\n?/gm, '').replace(/^(> ?|-# |#{1,3} )+/gm, '').replace(/\*\*|`/g, '').replace(/\n{3,}/g, '\n\n').trim();
const cutOff = (t) => /^\s*(\.\.\.|\u2026)\s*$/m.test(clean(t));
const caps = (n) => n.trim().toLowerCase().replace(/(^|[\s'-])[a-z]/g, (x) => x.toUpperCase()).replace(/\S*\d\S*/g, (x) => x.toUpperCase());
// A first guess at the two menus. The officer can always change them.
function guess(t) {
  const U = clean(t).toUpperCase(), has = (r) => r.test(U), p = {};
  p.type = has(/HOMICIDE|MURDER|DECEASED/) ? 'Homicide' : has(/SHOTS FIRED|SHOOTING|GUNSHOT/) ? 'Shooting' : has(/KIDNAP|HOSTAGE/) ? 'Kidnapping' : has(/ROBBERY|ROBBED/) ? 'Robbery' : has(/COCAINE|NARCOTIC|HAND TO HAND/) ? 'Drug sales' : has(/BURGLAR|STOLEN VEHICLE|STOLEN CAR/) ? 'Burglary or stolen cars' : has(/FRAUD/) ? 'Fraud' : has(/PURSUIT|FAILED TO YIELD/) ? 'Vehicle pursuit' : 'Something else';
  if (has(/REPORT TYPE:\s*ARREST|TAGS:\s*ARREST|\| ARREST \|/)) p.why = 'Suspect was arrested, more to look into';
  return p;
}
// Reads the pasted report for things the MDT can link. Works on any layout.
function scan(t, known = [], crew = {}, onFile = {}) {
  const C = clean(t), U = C.toUpperCase(), out = [], seen = new Set(), add = (kind, v, note, hot) => { if (!seen.has(v)) { seen.add(v); out.push({ kind, v, note, hot }); } };
  known.forEach((n) => add('person', n, 'Has a profile', 1));
  const vs = /\bLSPD\s+VS\.?\s+([A-Za-z][A-Za-z.' -]{2,40}?)\s*(?:-\s*\d{4}|\||\n|$)/i.exec(C); if (vs && !known.some((n) => n.toUpperCase() === vs[1].trim().toUpperCase())) add('person', caps(vs[1]), 'No profile yet, one gets made', 0);
  const flat = (x) => x.replace(/[^A-Z0-9]/g, ''), file = (kind, raw) => { const v = Object.keys(onFile).find((x) => flat(x) === flat(raw)) || raw; add(kind, v, v in onFile ? onFile[v] + ', on file' : 'New, a file gets made', v in onFile); };
  (U.match(/\bLS-?\d{5}\b/g) || []).forEach((v) => file('weapon', v, 'New serial'));
  Object.keys(onFile).filter((v) => !/^LS-?\d/.test(v)).forEach((v) => file('vehicle', v));
  const plates = [...U.matchAll(/PLATE[^:\n]*[:#]?\s*([A-Z0-9]{4,8})\b/g)].map((m) => m[1]).concat(U.match(/\b\d{2}[A-Z]{3}\d{3}\b/g) || []);
  plates.filter((v) => /\d/.test(v)).forEach((v) => file('vehicle', v, 'New plate'));
  const car = !plates.length && /(?:OPERATING|DRIVING) AN? ([A-Z0-9' -]{3,40}?)(?= RECKLESS| AND | AT | NEAR | WITH | WEST| EAST| NORTH| SOUTH|[,.])/.exec(U); if (car) add('car', caps(car[1]), 'No plate in this report', 0);
  const main = /^\s*POSTAL\s*[:#]\s*(\d{1,3})\b/m.exec(U), posts = [...(main ? [main[1]] : []), ...[...U.matchAll(/POSTALS?\s*[:#]?\s*(\d{1,3})\b/g)].map((m) => m[1])].map(Number).filter((n) => n >= 1 && n <= 946);
  [...new Set(posts)].forEach((n, i) => add('postal', 'Postal ' + n, i ? 'Also mentioned' : 'Where it happened', 0));
  [...new Set(U.match(/\bL-\d{3}\b/g) || [])].forEach((v) => add('officer', v, crew[v] || (v in crew ? 'Not on the roster now' : 'Officer on the report'), 0));
  const num = /\bCASE #(\d+)/.exec(U); if (num) add('num', 'Report #' + num[1], 'Report number', 0);
  return out;
}
