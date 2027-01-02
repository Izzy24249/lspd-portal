/**
 * LSPD Forms Portal - Apps Script backend (Web App)
 * ==================================================
 * This ONE file is the whole backend. Delete any old code in the project, paste this in,
 * then Deploy > Manage deployments > Edit > Version: New version > Deploy.
 * (First time only: Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.)
 *
 * What lives where:
 *   - Form definitions + portal settings  -> hidden "Portal Config" tab (edited from admin.html)
 *   - Discord webhook URLs (secrets)       -> Script Properties (edited from admin.html)
 *   - Admin accounts (salted hashes only)  -> hidden "Portal Admins" tab
 *   - Every admin change                   -> "Admin Log" tab
 *   - Submissions                          -> one tab per form (name set in the form builder)
 *   - Leaderboard counts                   -> "Leaderboard Log" tab
 *   - Hours from reports (start -> end)    -> "Hours Log" tab
 *   - SGT promotion task credits           -> "Promotion Log" tab
 *   - Duty sessions from the On Duty role  -> "Duty Log" tab (sign-ins for it: Script Properties)
 *
 * FIRST ADMIN: open the Google Sheet, menu "🚔 LSPD Portal" > "Create / reset admin account".
 * Webhook URLs never belong in this file (it is stored on GitHub).
 */

// Bump when the website needs something new from this file. admin.html warns if this is behind.
const BACKEND_VERSION = 245;

const PROPS_ = PropertiesService.getScriptProperties();
const CONFIG_SHEET_ = "Portal Config";
const ADMINS_SHEET_ = "Portal Admins";
const LOG_SHEET_    = "Admin Log";
const LB_SHEET_     = "Leaderboard Log";
const HOURS_SHEET_  = "Hours Log";
const PROMO_SHEET_  = "Promotion Log";
const SESSION_SECONDS_ = 6 * 60 * 60;   // admin login lasts 6 hours of inactivity
const MAX_LOGIN_FAILS_ = 5;             // then locked for 15 minutes

// =====================================================================
// ENTRY POINTS
// =====================================================================
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || "";
    if (action === "config") return json_({ ok: true, config: publicConfig_() });
    if (action === "signon") return json_({ ok: true, signon: signonCfg_() });
    if (action === "builderRoster") return json_(PROPS_.getProperty("BUILDER_ON") === "1" ? { ok: true, people: builderPeople_().map(p => ({ n: p.n, cs: p.cs })) } : { ok: false });   // tiny: is the sign-on screen the front door?
    if (action === "promo") return json_({ ok: true, promo: promoView_(false, e.parameter.p) });
    if (action === "traineeCheck") return json_(traineeCheck_(e.parameter.id, e.parameter.name));
    if (action === "wake") { try { getAdmins_(); getConfig_(); readLog_(1); } catch (x) {} return json_({ ok: true }); }   // admin sign-in page: get Google ready while they type
    return json_({ ok: true, service: "LSPD Forms Portal" });
  } catch (err) {
    return json_({ ok: false, error: errMsg_(err) });
  }
}

// Only actions that change saved data wait in line; reading, logging in and Discord posting run side by side.
const WRITE_ACTIONS_ = { saveConfig: 1, webhookSave: 1, webhookDelete: 1, adminAdd: 1, adminReset: 1, adminRole: 1, adminRemove: 1, changePassword: 1, leaderboardRefresh: 1, leaderboardArchive: 1, hoursRefresh: 1, promoCredit: 1, promoRemove: 1, promoExcuse: 1, promoSince: 1, promoReqImport: 1, promoReqSave: 1, promoReqSource: 1, cidSetPassword: 1 };

// request timing: slow requests (over 8 s) are written to the "Slow Requests" tab with where the time went
var T0_ = 0, MARKS_ = [];
function mark_(label) { if (T0_) MARKS_.push(label + " " + (Date.now() - T0_) + "ms"); }
function slowLog_(action, ms) {
  if (ms < 8000) return;
  try { const ss = ss_(); let sh = ss.getSheetByName("Slow Requests"); if (!sh) { sh = ss.insertSheet("Slow Requests"); sh.appendRow(["When", "Action", "Seconds", "Steps"]); sh.setFrozenRows(1); }
    if (sh.getLastRow() > 400) sh.deleteRows(2, 100);
    sh.appendRow([new Date(), action, Math.round(ms / 100) / 10, MARKS_.join(" · ")]); } catch (e) {}
}
function doPost(e) {
  ACCT_MEMO_ = null; ACT_MEMO_ = null; T0_ = Date.now(); MARKS_ = [];
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: "Bad request." }); }
  try {
    if (d.session && (!d.action || !PV_READ_[d.action]) && previewOf_(d.session)) return json_({ ok: false, error: "Preview mode is view-only, so nothing was saved or sent." });
    if (d.action) {
      const out = WRITE_ACTIONS_[d.action] ? withLock_(() => handleAdmin_(d)) : handleAdmin_(d);
      if (out && out.ok && /^promo(Credit|Remove|Excuse|Since)$/.test(d.action)) snapshotSoon_();
      const ms = Date.now() - T0_; slowLog_(d.action, ms);
      if (out && /^acct|officerHome/.test(d.action)) { out._ms = ms; if (MARKS_.length) out._steps = MARKS_; }
      return json_(out);
    }
    const res = handleSubmit_(d);
    if (res && res.ok) snapshotSoon_();                     // progression may have moved
    return json_(res);
  } catch (err) {
    return json_({ ok: false, error: errMsg_(err) });
  }
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  mark_("lock?"); if (!lock.tryLock(45000)) return { ok: false, error: "Server busy, please try again in a few seconds." }; mark_("lock");
  ACCT_MEMO_ = null; ACT_MEMO_ = null;
  try { try { flushDeferred_(); } catch (e) {} return fn(); } finally { ACCT_MEMO_ = null; ACT_MEMO_ = null; lock.releaseLock(); }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function errMsg_(err) { return String((err && err.message) || err); }
// the portal's own spreadsheet. A roster-change trigger runs with the ROSTER as its "active" spreadsheet, so the
// portal sheet's ID is remembered and used whenever the active one is a different file.
var SS_MEMO_ = null;
function ss_() {
  if (SS_MEMO_) return SS_MEMO_;
  const a = SpreadsheetApp.getActiveSpreadsheet(), want = PROPS_.getProperty("PORTAL_SS_ID");
  if (want && (!a || a.getId() !== want)) return (SS_MEMO_ = SpreadsheetApp.openById(want));
  if (!want && a && a.getSheetByName(CONFIG_SHEET_)) PROPS_.setProperty("PORTAL_SS_ID", a.getId());
  return (SS_MEMO_ = a);
}
function isDate_(v) { return Object.prototype.toString.call(v) === "[object Date]" && !isNaN(v); }
function str_(v) { return String(v == null ? "" : v).trim(); }
function clip_(s, n) { s = String(s == null ? "" : s); return s.length > n ? s.substring(0, n - 3) + "..." : s; }
function cellSafe_(v) { // stop "=..." text from turning into a formula in the sheet
  const s = String(v == null ? "" : v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// =====================================================================
// CONFIG STORAGE (hidden "Portal Config" tab, JSON split into chunks)
// =====================================================================
// Academy Evaluation: required SOP Certified role check (added to saved setups once; if it's removed in the form editor it stays removed)
const SOP_CHECK_TEXT_ = { type: "text", style: "warning", text: "Check the trainee has the SOP Certified role in Discord before you begin.\n  - if they don't have it, do not start training. Have them read the LSPD SOP and get SOP Certified & verified in the Department Discord first." };
const SOP_CHECK_BLOCK_ = { type: "fields", fields: [{ id: "sopCheck", label: "SOP Certified Role - Trainee Check:", type: "select", required: true, options: ["✅ Verified - Has SOP Certified role", "❌ Not SOP Certified - Sent to read the SOP (training not started)"] }] };
function cfgPatch_(cfg) {
  let changed = false;
  if (!PROPS_.getProperty("PATCH_SOPCHECK")) {
    const f = (cfg.forms || []).find(x => x.id === "academy");
    if (f) {
      const has = (f.blocks || []).some(b => (b.fields || []).some(x => x.id === "sopCheck"));
      if (!has) { const i = (f.blocks || []).findIndex(b => (b.fields || []).some(x => x.id === "cadCheck"));
        f.blocks.splice(i === -1 ? Math.min(3, f.blocks.length) : i + 1, 0, JSON.parse(JSON.stringify(SOP_CHECK_TEXT_)), JSON.parse(JSON.stringify(SOP_CHECK_BLOCK_))); changed = true; }
      PROPS_.setProperty("PATCH_SOPCHECK", "1");
    }
  }
  if (!PROPS_.getProperty("PATCH_TEN71")) {   // add the 10-71 Response Log form once (auto-credits the CPL 10-71 requirement)
    if (Array.isArray(cfg.forms) && !cfg.forms.some(x => x.id === TEN71_FORM_)) { cfg.forms.push(JSON.parse(JSON.stringify(TEN71_FORM_DEFAULT_))); changed = true; }
    PROPS_.setProperty("PATCH_TEN71", "1");
  }
  return changed;
}
function getConfig_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get("portal_cfg");
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }

  const sh = ss_().getSheetByName(CONFIG_SHEET_);
  let cfg = null;
  if (sh && sh.getLastRow() >= 2) {
    const raw = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(r => String(r[0]).replace(/^\|/, "")).join("");
    try { cfg = JSON.parse(raw); } catch (e) { cfg = null; }
  }
  if (!cfg && !sh && PROPS_.getProperty("PORTAL_SS_ID") && ss_().getId() !== PROPS_.getProperty("PORTAL_SS_ID")) throw new Error("Portal sheet not found.");
  if (!cfg) {
    cfg = defaultConfig_();
    cfg.version = 1;
    migrateLegacy_();
    writeConfig_(cfg, "system");
  } else { try { if (cfgPatch_(cfg)) writeConfig_(cfg, "system"); } catch (e) {} }
  cacheConfig_(cfg);
  return cfg;
}

function writeConfig_(cfg, user) {
  const ss = ss_();
  let sh = ss.getSheetByName(CONFIG_SHEET_);
  if (!sh) { sh = ss.insertSheet(CONFIG_SHEET_); sh.hideSheet(); }
  cfg.updatedAt = new Date().toISOString();
  cfg.updatedBy = user;
  const s = JSON.stringify(cfg);
  const rows = [];
  for (let i = 0; i < s.length; i += 40000) rows.push(["|" + s.substring(i, i + 40000)]); // "|" keeps Sheets from parsing it
  sh.clear();
  sh.getRange(1, 1, 1, 3).setValues([["DO NOT EDIT - managed by admin.html", "version " + cfg.version, cfg.updatedAt]]);
  sh.getRange(2, 1, rows.length, 1).setNumberFormat("@").setValues(rows);
  cacheConfig_(cfg);
}

function cacheConfig_(cfg) {
  const s = JSON.stringify(cfg), cache = CacheService.getScriptCache();
  if (s.length < 95000) cache.put("portal_cfg", s, 600); else cache.remove("portal_cfg");
}

// What the public website is allowed to see (everything except internal stamps).
// =====================================================================
// FAST LOADING: a copy of the public data saved ON THE WEBSITE (site/data/portal.json via GitHub)
// Visitors load that file straight from the site (instant); Google only handles submissions
// and keeps the copy up to date. A new copy is published only when something actually changed.
// =====================================================================
const SNAP_REPO_DEFAULT_ = "Izzy24249/lspd-portal", SNAP_PATH_ = "site/data/portal.json";
function snapshotData_() {
  const cfg = getConfig_(), promo = {};
  programs_(cfg).forEach(p => { try { if (p.on) promo[p.id] = promoView_(false, p.id); } catch (e) {} });
  return { config: publicConfig_(), promo: promo };
}
function snapshotStatus_() {
  return { on: !!PROPS_.getProperty("GITHUB_TOKEN"), repo: PROPS_.getProperty("SNAP_REPO") || SNAP_REPO_DEFAULT_,
    last: PROPS_.getProperty("SNAP_LAST") || "", checked: PROPS_.getProperty("SNAP_CHECKED") || "", error: PROPS_.getProperty("SNAP_ERROR") || "" };
}
// after a save / submission: publish in the background (a one-off trigger), so nobody waits for GitHub
function snapshotSoon_() {
  try {
    if (!PROPS_.getProperty("GITHUB_TOKEN")) return;
    const c = CacheService.getScriptCache();
    if (c.get("snap_soon")) return;
    c.put("snap_soon", "1", 90);
    ScriptApp.newTrigger("publishSnapshot").timeBased().after(20 * 1000).create();
  } catch (e) {}
}
function publishSnapshot() {                                   // trigger entry point
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "publishSnapshot").forEach(t => { try { ScriptApp.deleteTrigger(t); } catch (e) {} });
  CacheService.getScriptCache().remove("snap_soon");
  publishSnapshot_();
}
function publishSnapshot_(force) {
  const token = PROPS_.getProperty("GITHUB_TOKEN");
  if (!token) return { ok: false, error: "Fast loading isn't set up (no GitHub token)." };
  const repo = PROPS_.getProperty("SNAP_REPO") || SNAP_REPO_DEFAULT_;
  const data = snapshotData_(), body = JSON.stringify(data, (k, v) => k === "updated" ? undefined : v);   // "updated" stamps change every run
  const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body, Utilities.Charset.UTF_8));
  PROPS_.setProperty("SNAP_CHECKED", new Date().toISOString());
  if (!force && hash === PROPS_.getProperty("SNAP_HASH")) return { ok: true, unchanged: true };
  const file = JSON.stringify(Object.assign({ published: new Date().toISOString() }, data));
  const api = "https://api.github.com/repos/" + repo + "/contents/" + SNAP_PATH_;
  const head = { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const getSha = () => {
    const r = UrlFetchApp.fetch(api + "?ref=main", { method: "get", headers: head, muteHttpExceptions: true });
    if (r.getResponseCode() === 404) return "";
    if (r.getResponseCode() !== 200) throw new Error(ghError_(r));
    return JSON.parse(r.getContentText()).sha || "";
  };
  const put = sha => UrlFetchApp.fetch(api, { method: "put", headers: head, contentType: "application/json", muteHttpExceptions: true,
    payload: JSON.stringify(Object.assign({ message: "Portal data update (automatic)", branch: "main",
      content: Utilities.base64Encode(file, Utilities.Charset.UTF_8) }, sha ? { sha: sha } : {})) });
  try {
    let sha = PROPS_.getProperty("SNAP_SHA");
    if (sha == null) sha = getSha();
    let r = put(sha);
    if (r.getResponseCode() === 409 || r.getResponseCode() === 422) r = put(getSha());   // the file changed on GitHub: get its id and retry
    if (r.getResponseCode() !== 200 && r.getResponseCode() !== 201) throw new Error(ghError_(r));
    PROPS_.setProperty("SNAP_SHA", JSON.parse(r.getContentText()).content.sha);
    PROPS_.setProperty("SNAP_HASH", hash);
    PROPS_.setProperty("SNAP_LAST", new Date().toISOString());
    PROPS_.deleteProperty("SNAP_ERROR");
    return { ok: true };
  } catch (e) {
    PROPS_.setProperty("SNAP_ERROR", clip_(errMsg_(e), 300));
    return { ok: false, error: errMsg_(e) };
  }
}
function ghError_(r) {
  const code = r.getResponseCode(); let msg = "";
  try { msg = JSON.parse(r.getContentText()).message || ""; } catch (e) {}
  if (code === 401) return "GitHub said the token is wrong or expired (401). Make a new one and paste it again.";
  if (code === 403 || code === 404) return "GitHub refused (" + code + "): the token needs \"Contents: Read and write\" on the repository. " + msg;
  return "GitHub error " + code + ": " + msg;
}

function publicConfig_() {
  const cfg = getConfig_();
  return {
    version: cfg.version,
    backend: BACKEND_VERSION,
    settings: Object.assign({}, cfg.settings, { promo: promoCfg_(cfg, "cpl"), programs: programs_(cfg).slice(1) }),   // progression on by default, even before its setup is first saved
    rosters: rostersFor_(cfg.forms.filter(f => f.status !== "hidden")),
    roster: (() => { try { return usesOldRoster_(cfg.forms) ? rosterForPickers_().map(p => ({ name: p.name, id: p.id, extra: p.extra, division: p.division })) : []; } catch (e) { return []; } })(),
    forms: cfg.forms.filter(f => f.status !== "hidden"),
    signon: signonCfg_()
  };
}
// officers see the MDT sign-on screen before the portal (only once Discord sign-in is set up)
function signonCfg_() {
  const d = discordStatus_(), ready = !!(d.clientId && d.hasSecret && d.redirect);
  return { required: ready && PROPS_.getProperty("SIGNON_REQUIRED") === "1", pinEvery: PROPS_.getProperty("SIGNON_PIN_EVERY") === "1", ready: ready };
}

// =====================================================================
// ROSTER (names + Discord IDs from a Google Sheet tab, for the name pickers)
// Default: a tab called "Roster" in this spreadsheet. Column headers are found by name:
//   a column with "Discord" + "ID" in the header, a column with "Name" or "Callsign",
//   and optionally "Rank" / "Division" / "Unit" / "Badge" (shown as extra info).
// =====================================================================
// people shown in the pickers (hides anyone without a Discord ID unless that setting is turned off)
function rosterForPickers_() {
  const cfg = getConfig_(), r = (cfg.settings && cfg.settings.roster) || {};
  const people = getRoster_().people;
  return r.requireId === false ? people : people.filter(p => /^\d{15,21}$/.test(p.id || ""));
}

// ---- One roster tab -> people (each form field picks its own tab) ----
let ROSTER_BOOK_ = null;            // opened once per request (opening another spreadsheet is slow)
function rosterBook_() {
  const r = ((getConfig_().settings || {}).roster) || {}, url = str_(r.url);
  if (ROSTER_BOOK_ && ROSTER_BOOK_.url === url) return ROSTER_BOOK_.book;
  ROSTER_BOOK_ = { url: url, book: url ? SpreadsheetApp.openByUrl(url) : ss_() };
  return ROSTER_BOOK_.book;
}
const ROSTER_CACHE_SECONDS_ = 3600;  // kept warm every 10 minutes by warmRosters() so nobody waits on the sheet
function getRosterTab_(tabId, fresh, cols, cacheOnly, noExclude) {
  cols = (cols || []).filter(c => colIndex_(c) >= 0);
  const key = "roster_tab6_" + tabId + (cols.length ? "_" + cols.join("") : "") + (noExclude ? "_all" : ""), cache = CacheService.getScriptCache();
  if (!fresh) { const hit = cache.get(key); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  if (cacheOnly) return null;
  const r = ((getConfig_().settings || {}).roster) || {};
  const out = { tab: "", people: [], warnings: [], error: "", left: 0, noId: 0 };
  try {
    const sh = rosterBook_().getSheets().find(x => x.getSheetId() === Number(tabId));
    if (!sh) out.error = "That roster tab no longer exists in the roster sheet.";
    else {
      out.tab = sh.getName();
      const EXCL = str_(r.exclude === undefined ? ROSTER_EXCLUDE_DEFAULT : r.exclude).toLowerCase().split(",").map(w => w.trim()).filter(Boolean);
      const isOut = noExclude ? () => false : t => { t = String(t || "").toLowerCase(); return EXCL.some(w => t.indexOf(w) !== -1); };   // onboarding tab: keep everyone
      const info = { tab: out.tab, people: 0, noId: 0, skipped: "", left: 0 };
      const rows = readRosterTab_(sh, isOut, info, out.warnings, { moreCols: cols });
      if (info.skipped) out.error = "Tab \"" + out.tab + "\": " + info.skipped + ".";
      out.left = info.left; out.noId = info.noId;
      const seen = {}, calls = callsignMap_();
      out.withCallsign = 0;
      // one Discord ID typed on two rows: the main roster says whose it is, the other row is a ghost (wrong ID copied in)
      const own = p => nameKey_(String(p.name).split("|").pop()), idRows = {};
      rows.forEach(p => { if (p.id) (idRows[p.id] = idRows[p.id] || []).push(p); });
      out.ghosts = [];
      rows.forEach(p => {
        if (r.requireId !== false && !p.id) return;                    // only people with a Discord ID
        const same = p.id ? idRows[p.id] : null;
        if (same && same.length > 1) { const owner = calls && calls.nameId ? same.find(x => calls.nameId[own(x)] === p.id) : null;
          if (owner && owner !== p) { out.ghosts.push({ name: p.name, owner: owner.name }); return; } }
        const k = p.id ? p.id + (same && same.length > 1 ? "|" + own(p) : "") : p.name.toLowerCase(); if (seen[k]) return; seen[k] = 1;
        const shownName = withCallsign_(p, calls);
        if (shownName !== p.name) out.withCallsign++;
        const person = { name: clip_(cleanName_(shownName), 80), id: p.id, extra: clip_(p.extra, 80) };
        if (p.more) person.more = p.more;                                  // extra columns a form asked for (e.g. K9 name in J)
        if (p.sec) person.sec = p.sec;                                     // the roster's section heading above them (e.g. HIGH COMMAND)
        if (p.bil) person.bil = clip_(p.bil, 60);                          // the roster's own rank/billet column (K9 Officer II…), used for grouping
        out.people.push(person);
      });
    }
  } catch (e) { out.error = "Couldn't open the roster sheet: " + errMsg_(e); }
  const js = JSON.stringify(out);
  if (js.length < 95000) cache.put(key, js, ROSTER_CACHE_SECONDS_);
  return out;
}
// Callsigns from the main roster (Portal Settings → Roster → Callsigns): { byId: {discordId: "L-104"}, byName: {"f duzen": "L-104"} }
function callsignMap_(fresh) {
  const r = ((getConfig_().settings || {}).roster) || {}, c = r.callsigns || {};
  if (!c.on || c.tabId == null) return null;
  const cache = CacheService.getScriptCache();
  if (!fresh) { const hit = cache.get("roster_calls2"); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const out = { byId: {}, byName: {}, nameId: {}, count: 0, tab: "", error: "" };
  try {
    const sh = rosterBook_().getSheets().find(x => x.getSheetId() === Number(c.tabId));
    if (!sh) out.error = "The main roster tab for callsigns no longer exists.";
    else {
      out.tab = sh.getName();
      const info = { tab: out.tab, people: 0, noId: 0, skipped: "", left: 0 };
      const rows = readRosterTab_(sh, () => false, info, [], { callCol: c.col || "D", idCol: c.idCol || "" });
      if (info.skipped) out.error = "Main roster: " + info.skipped + ".";
      const nameCount = {};
      rows.forEach(m => { if (m.nm) nameCount[m.nm] = (nameCount[m.nm] || 0) + 1; });
      rows.forEach(m => {
        const cs = str_(m.cs); if (!cs) return;
        if (m.id) out.byId[m.id] = cs;
        if (m.nm && nameCount[m.nm] === 1) { out.byName[m.nm] = cs; if (m.id) out.nameId[m.nm] = m.id; }
        out.count++;
      });
    }
  } catch (e) { out.error = "Couldn't read callsigns: " + errMsg_(e); }
  const js = JSON.stringify(out); if (js.length < 95000) cache.put("roster_calls2", js, ROSTER_CACHE_SECONDS_);
  return out;
}
// "F. Duzen" + "L-104" -> "L-104 | F. Duzen" (replaces any other callsign already in front)
function withCallsign_(p, calls) {
  if (!calls) return p.name;
  // by Discord ID first; by name only when that can't be a different person (both rows have an ID and they differ:
  // e.g. a trainee "J. Smith" must not get the callsign of the J. Smith already on the Personnel roster)
  const nk = nameKey_(p.name), other = (calls.nameId || {})[nk];
  const cs = (p.id && calls.byId[p.id]) || (p.id && other && other !== p.id ? "" : calls.byName[nk]);
  if (!cs || p.name.indexOf(cs) === 0) return p.name;
  return cs + " | " + p.name.replace(/^\s*[A-Za-z]{1,4}\s*-?\s*\d{1,5}\s*[|·\-–]\s*/, "").trim();
}

// every roster tab used by a field on these forms -> { tabId: [people] }
function rostersFor_(forms, opts) {
  opts = opts || {};
  const ids = {};
  forms.forEach(f => (f.blocks || []).forEach(b => (b.fields || []).concat((b.columns || []).filter(c => c.type === "officer")).forEach(fd => {
    if (fd.rosterTabId == null || fd.rosterTabId === "") return;
    const set = ids[fd.rosterTabId] || (ids[fd.rosterTabId] = {});
    if (fd.pairCol && fd.pairFill) set[String(fd.pairCol).toUpperCase()] = 1;
    if (fd.callCol) set[String(fd.callCol).toUpperCase()] = 1;            // this tab's own callsign column (for people not on the main roster)
    if (fd.onlyCol) set[String(fd.onlyCol).toUpperCase()] = 1;            // "only show people whose column C is L-5##"
  })));
  const out = {};
  Object.keys(ids).forEach(id => {
    try {
      const r = getRosterTab_(id, !!opts.fresh, Object.keys(ids[id]).sort(), !!opts.cacheOnly);
      if (r) out[id] = r.people; else if (opts.missing) opts.missing.push(id);
    } catch (e) { out[id] = []; }
  });
  // forms with a badge box that fills itself ("autoCall"): the division callsigns by Discord ID, under "calls:<form id>"
  forms.forEach(f => { if (!allFields_(f).some(x => x.autoCall)) return;
    try { const c = unitCalls_(f.id, opts); if (c) out["calls:" + f.id] = c; else if (opts.missing) opts.missing.push("calls:" + f.id); } catch (e) {} });
  return out;
}
// [{ id: Discord ID, cs: "1T-03" | "H-04" }] from the roster tab of the division this form belongs to. null = not cached yet (cacheOnly)
function unitCalls_(formId, opts) {
  opts = opts || {};
  const dv = (((getConfig_().settings || {}).divisions) || []).find(d => d.rosterTabId != null && (d.forms || []).some(x => x.id === formId)); if (!dv) return [];
  const UC = divUnitCol_(dv), t = getRosterTab_(dv.rosterTabId, !!opts.fresh, [UC, dv.positionCol].filter(Boolean), !!opts.cacheOnly, false); if (!t) return null;
  return (t.people || []).filter(p => p.id).map(p => ({ id: p.id, cs: ((UC ? str_((p.more || {})[UC]) : "") || rosterName_(p.name).unit || "").toUpperCase() })).filter(x => /\d/.test(x.cs) && x.cs.length <= 12);
}
// Runs every 10 minutes (time trigger) so the website and admin never wait on reading the roster sheet.
// Every 10 minutes (and after roster edits): load the rosters and pages officers need, so nobody waits on the sheet.
// Runs in steps, most important first, and stops itself before Google's 6-minute limit. Each step's time is
// printed to the run's log (Apps Script -> Executions) and saved, so a slow step is easy to spot.
const WARM_BUDGET_MS_ = 4.5 * 60000;
function warmRosters(opts) {
  opts = opts || {};
  const t0 = Date.now(), done = [], budget = opts.budget || WARM_BUDGET_MS_;
  let cfg = null, stopped = "";
  const step = (name, fn) => {
    if (stopped) return;
    if (Date.now() - t0 > budget) { stopped = name; console.log("warm: out of time before " + name); return; }
    const a = Date.now(); console.log("warm: " + name + " ...");
    let err = ""; try { fn(); } catch (e) { err = errMsg_(e); }
    const ms = Date.now() - a; done.push(name + " " + Math.round(ms / 100) / 10 + "s" + (err ? " (error: " + clip_(err, 80) + ")" : ""));
    console.log("warm: " + name + " " + ms + "ms" + (err ? " ERROR " + err : ""));
    try { PROPS_.setProperty("WARM_LAST", JSON.stringify({ at: t0, running: true, steps: done })); } catch (e) {}
  };
  step("settings", () => { flushDeferred_(); cfg = getConfig_(); });
  if (!cfg) return;
  step("callsigns", () => callsignMap_(true));
  // sign-in: the Personnel / Onboarding tabs (with the rank column) are ready before anyone signs on
  step("sign-in rosters", () => [PERSONNEL_TAB_, ONBOARD_TAB_].forEach(t => { const tid = rosterTabByName_(t); if (tid != null) getRosterTab_(tid, true, [RANK_COL_], false, true); }));
  // division-only reports: who's on each division roster (sign-in and the report list check this)
  step("division access", () => { const accTabs = {}; cfg.forms.forEach(f => (f.accessTabs || []).forEach(t => accTabs[t.id] = 1)); Object.keys(accTabs).forEach(id => tabIds_(Number(id), true)); });
  // division race on the MDT home: division rosters + standings
  const divs = (cfg.settings || {}).divisions || [];
  if (divs.length) step("division tabs", () => divs.forEach(dv => divHealTab_(dv, true)));
  if (divs.length) {
    step("division rosters", () => divs.forEach(dv => { if (dv.rosterTabId != null) getRosterTab_(dv.rosterTabId, true, [], false, false); }));
    step("race standings", () => { const ck = "div_hq_" + divs.map(x => x.id).join(",").slice(0, 200); CacheService.getScriptCache().remove(ck + "_n"); divOverview_(null, { username: "", role: "officer", key: "warm" }, true); });
  }
  if (divs.length) step("auto certifications", () => divs.forEach(dv => { if (dv.rosterTabId != null) divAutoCertSync_(dv); }));
  if (divs.length) step("my division pages", () => divs.forEach(dv => { if (dv.rosterTabId != null) myDivData_(dv, true); }));
  step("monthly leaderboard results", () => lbArchiveDue_());
  step("form rosters", () => rostersFor_(cfg.forms, { fresh: true }));
  // promotion tracker: rank + time-in-grade columns, everyone's report counts
  step("promotion roster", () => { [PERSONNEL_TAB_, ONBOARD_TAB_].forEach(t => { const tid = rosterTabByName_(t); if (tid != null) getRosterTab_(tid, true, [RANK_COL_, TIG_COL_], false, true); }); promoPeople_(true); });
  step("report builder", () => { CacheService.getScriptCache().remove("builder_people"); builderPeople_(); });
  step("old roster", () => { if (usesOldRoster_(cfg.forms)) getRoster_(true); });
  if (!opts.quick) {
    step("progression", () => { programs_(cfg).forEach(p => { if (p.on) promoCandidates_(true, p.id); }); promoSync_(); promoClearCache_(); programs_(cfg).forEach(p => { if (p.on) promoView_(false, p.id); }); });
    step("website copy", () => publishSnapshot_());
    step("ribbons", () => ribbonStats_(true));
    step("duty timer", () => { if (dutyCfg_().on) dutyTrigger_(true); });
    step("temp roles", () => { if (PROPS_.getProperty("BOT_TOKEN")) trSweep_(); });
    step("promotion discord retry", () => { pbDiscordAuto_(null); });
    step("punishments", () => { if (PROPS_.getProperty("BOT_TOKEN")) punAll_(false); });           // copy on the website itself (only when something changed)
  }
  const total = Date.now() - t0;
  console.log("warm: finished in " + total + "ms" + (stopped ? ", stopped before " + stopped : ""));
  try { PROPS_.setProperty("WARM_LAST", JSON.stringify({ at: t0, ms: total, stopped: stopped, steps: done })); } catch (e) {}
}
// RUN THIS ONCE FROM THE APPS SCRIPT EDITOR after pasting a new version (pick "authorizeAll" next to Run, press Run, Allow).
// Google asks for any permission the new code needs, then the background timers are (re)installed:
// roster warm-up every 10 minutes, roster edits, and the On Duty check every 10 minutes when it's turned on.
function authorizeAll() {
  // Google's permission screen has a checkbox per permission: this asks for ALL of them (tick "Select all" and Allow)
  try { ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL); } catch (e) {}
  const a = SpreadsheetApp.getActiveSpreadsheet(); if (a && a.getSheetByName(CONFIG_SHEET_)) PROPS_.setProperty("PORTAL_SS_ID", a.getId());
  ScriptApp.getProjectTriggers(); UrlFetchApp.getRequest("https://discord.com/api/v10/gateway"); ss_().getName(); rosterBook_().getName();
  const doc = promoDocId_(promoDocUrl_()); if (doc) DocumentApp.openById(doc).getName();     // Promotion Guidelines doc (Docs permission)
  try { promoReqParse_(true); } catch (e) {}                                                  // reload the promotion requirements now
  CacheService.getScriptCache().remove("warm_trigger_ok"); ensureWarmTrigger_();
  try { dutyTrigger_(dutyCfg_().on); } catch (e) {}
  try { warmRosters({ budget: 3 * 60000 }); } catch (e) {}
  const t = ScriptApp.getProjectTriggers().map(x => x.getHandlerFunction());
  Logger.log("Permissions OK. Background timers: " + t.join(", "));
  return t;
}
function ensureWarmTrigger_() {
  const cache = CacheService.getScriptCache();
  if (cache.get("warm_trigger_ok")) return;
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "warmRosters")) ScriptApp.newTrigger("warmRosters").timeBased().everyMinutes(10).create();
  try { ensureRosterChangeTrigger_(); } catch (e) {}
  cache.put("warm_trigger_ok", "1", 21600);
}
// Roster edits show up within seconds: a change in the roster spreadsheet re-reads the rosters straight away.
function rosterSheetId_() {
  const r = ((getConfig_().settings || {}).roster) || {};
  if (str_(r.url)) { const m = /\/d\/([\w-]+)/.exec(str_(r.url)); return m ? m[1] : ""; }
  return ss_().getId();
}
function ensureRosterChangeTrigger_() {
  const id = rosterSheetId_();
  if (!id) return;
  const mine = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "onRosterChange");
  if (mine.length === 1 && mine[0].getTriggerSourceId() === id) return;
  mine.forEach(t => ScriptApp.deleteTrigger(t));                // roster sheet link changed: move the trigger
  ScriptApp.newTrigger("onRosterChange").forSpreadsheet(id).onChange().create();
}
function onRosterChange(e) {
  if (!PROPS_.getProperty("PORTAL_SS_ID")) return;                // never touch the roster file as if it were the portal sheet
  const c = CacheService.getScriptCache();
  if (c.get("roster_busy")) { c.put("roster_pending", "1", 300); return; }   // a refresh is already running: run once more after it
  c.put("roster_busy", "1", 300);
  try {
    for (let i = 0; i < 2; i++) { c.remove("roster_pending"); warmRosters({ quick: true, budget: 2 * 60000 }); if (!c.get("roster_pending")) break; }
    promoClearCache_();
  } finally { c.remove("roster_busy"); }
}
function usesOldRoster_(forms) {
  return forms.some(f => (f.blocks || []).some(b => (b.fields || []).some(fd => (fd.roster || fd.type === "officers" || fd.type === "officer") && (fd.rosterTabId == null || fd.rosterTabId === ""))));
}

const ROSTER_EXCLUDE_DEFAULT = "former, removed, inactive, resigned, terminated, fired, retired, archive, onboarding, pending, applicant, blacklist, dismissed";

// Reads one roster tab -> [{ name, nm, call, id, extra }]. Applies the "not a current member" rules.
function colIndex_(letter) {          // "D" -> 3, "AA" -> 26; "" -> -1
  const t = String(letter || "").trim().toUpperCase(); if (!/^[A-Z]{1,2}$/.test(t)) return -1;
  return t.split("").reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}
function readRosterTab_(sh, isOut, info, warnings, opts) {
  opts = opts || {};
  const rows = [];
  if (sh.getLastRow() < 2) { info.skipped = "empty"; return rows; }
  const tabName = sh.getName();
  const range = sh.getRange(1, 1, Math.min(sh.getLastRow(), 2000), Math.min(sh.getLastColumn(), 30));
  const raw = range.getValues(), shown = range.getDisplayValues();
  let lines = null; try { lines = range.getFontLines(); } catch (e) {}
  // find the header row in the first 15 rows (allows title rows above it)
  let hr = -1, idCol = -1, nameCol = -1, callCol = -1;
  for (let i = 0; i < Math.min(15, shown.length) && hr < 0; i++) {
    const head = shown[i].map(h => String(h).toLowerCase().trim());
    let ic = head.findIndex(h => /discord/.test(h) && /\bid\b|identifier|snowflake/.test(h));
    if (ic < 0) ic = head.findIndex(h => /^(discord )?id$/.test(h) || h === "discord");
    const cc = head.findIndex((h, j) => j !== ic && /call ?sign|unit ?#|badge ?#/.test(h));
    const nc = head.findIndex((h, j) => j !== ic && j !== cc && /name|officer|member|detective|agent|player|character|personnel|trooper|deputy|employee|staff|instructor|fto|recruit|cadet/.test(h) && !/\bid\b|discord|email|rank|status|date|joined/.test(h));
    if ((nc >= 0 || cc >= 0) && head.filter(Boolean).length >= 2) { hr = i; idCol = ic; nameCol = nc >= 0 ? nc : cc; callCol = nc >= 0 ? cc : -1; }   // a title row has only one cell
  }
  if (hr < 0) {
    // no recognisable header: find the row above a run of Discord IDs, and use the text column beside them as the name
    const isId = v => /^\s*\d{17,20}\s*$/.test(String(v || ""));
    for (let i = 0; i < Math.min(15, shown.length - 1) && hr < 0; i++) {
      const below = shown.slice(i + 1, i + 21);
      for (let c = 0; c < shown[i].length && hr < 0; c++) {
        if (below.filter(r => isId(r[c])).length >= Math.max(1, Math.min(3, below.length))) {
          let best = -1, bestN = 0;
          for (let k = 0; k < shown[i].length; k++) { if (k === c) continue; const n = below.filter(r => /[A-Za-z]{2,}/.test(String(r[k] || ""))).length; if (n > bestN) { best = k; bestN = n; } }
          if (best >= 0) { hr = i; idCol = c; nameCol = best; }
        }
      }
    }
  }
  if (hr < 0) { info.skipped = "no header row with a Name/Callsign column"; return rows; }
  // Discord ID column found by its contents (17-20 digit numbers), whatever the header says ("Email ID", "UID", …)
  {
    const data = shown.slice(hr + 1, hr + 301), rawData = raw.slice(hr + 1, hr + 301);
    const filled = data.filter(r => r.some(c => str_(c))).length || 1;
    const score = c => data.filter((r, i) => /^\s*\d{17,20}\s*$/.test(String(r[c] || "")) || (typeof rawData[i][c] === "number" && rawData[i][c] > 1e15)).length;
    let best = -1, bestN = 0;
    for (let c = 0; c < shown[hr].length; c++) { if (c === nameCol) continue; const n = score(c); if (n > bestN) { best = c; bestN = n; } }
    if (best >= 0 && bestN >= Math.max(1, filled * 0.2) && (idCol < 0 || score(idCol) < bestN * 0.6)) idCol = best;
  }
  if (colIndex_(opts.idCol) >= 0) idCol = colIndex_(opts.idCol);
  if (colIndex_(opts.callCol) >= 0) { callCol = colIndex_(opts.callCol); if (callCol === nameCol) nameCol = -1; }
  if (nameCol < 0) { info.skipped = "no Name column"; return rows; }
  const head = shown[hr].map(h => String(h).toLowerCase());
  const extraCols = head.map((h, i) => /rank|title|position|role/.test(h) ? i : -1).filter(i => i >= 0 && i !== idCol && i !== nameCol && i !== callCol);
  // a dedicated rank column ("Billet" / "Rank" / "Position") filled on every row: the real rank bands, used for grouping
  let posCol = head.findIndex((h, i) => /^\s*billet\s*$/.test(h) && i !== idCol && i !== nameCol && i !== callCol);
  if (posCol < 0) posCol = head.findIndex((h, i) => /^\s*(rank|position)\s*$/.test(h) && i !== idCol && i !== nameCol && i !== callCol);
  const statusCols = head.map((h, i) => /status|state|active|standing/.test(h) ? i : -1).filter(i => i >= 0 && i !== idCol && i !== nameCol);
  let inOutSection = false, section = "", afterHeading = false;
  const checkHidden = shown.length - hr <= 400;      // hidden rows = left the department (skipped on very long tabs)
  const hiddenRows = checkHidden ? hiddenRowsOf_(sh, shown.length) : {};
  for (let i = hr + 1; i < shown.length; i++) {
    const filled = shown[i].filter(c => str_(c)).length;
    const noId = !(idCol >= 0 && str_(shown[i][idCol])), noCall = !(callCol >= 0 && callKey_(shown[i][callCol]));
    if (filled === 2 && noId && noCall && !str_(shown[i][nameCol])) {   // "Detective" + "Major Crimes Unit": a heading over two cells
      const two = shown[i].map(c => str_(c).trim()).filter(Boolean);
      if (two.every(t => !/\d/.test(t) && t.length <= 40 && !/[:.|]/.test(t))) { const t = two.join(" · ");
        afterHeading = true; inOutSection = isOut(t); if (!inOutSection) section = clip_(t, 60); continue; }
    }
    if (filled === 1 && noId && noCall) {           // section heading row ("COMMANDING PILOTS", "Senior Pilots (4)", "Trainees")
      const t = str_(shown[i].find(c => str_(c)));
      const loud = /[A-Z]/.test(t) && t === t.toUpperCase() && !/\d/.test(t);
      const heading = isOut(t) || loud || /member|roster|division|section|command|staff|personnel|active/i.test(t) ||
        (filled === 1 && !str_(shown[i][nameCol]) && /[A-Za-z]{3}/.test(t) && !/\|/.test(t)) ||   // a lone banner row ("Supervisory Pilots") with nothing in the name column
        (filled === 1 && !str_(shown[i][nameCol]) && (t.match(/\|/g) || []).length === 1 && t.length <= 50 && !afterHeading);   // "Detective | Major Crimes Unit (MCU)"
      // the line under a heading that describes the rank ("Advanced Handler: Elite tactical operator…") isn't a new section
      if (heading && !isOut(t) && (t.length > 45 || /[:.;]/.test(t))) continue;
      if (heading) { afterHeading = true; inOutSection = isOut(t); if (!inOutSection) section = clip_(t.replace(/\s*\|\s*/g, " · ").replace(/\s*[([]\s*\d+\s*[)\]]\s*$/, "").replace(/\s*[-–:]\s*\d+\s*$/, ""), 60); continue; }
    }
    if (!filled) continue;
    afterHeading = false;
    const why = inOutSection || statusCols.some(c => isOut(shown[i][c])) ||
      (lines && lines[i] && (lines[i][nameCol] === "line-through" || (callCol >= 0 && lines[i][callCol] === "line-through"))) ||
      !!hiddenRows[i];
    if (why) { info.left++; continue; }
    const nm = str_(shown[i][nameCol]), cs = callCol >= 0 ? str_(shown[i][callCol]) : "";
    const name = cs && nm ? (nm.indexOf(cs) === -1 ? cs + " | " + nm : nm) : (nm || cs);   // "L-104 | Duzen"
    if (!name) continue;
    let id = idCol >= 0 ? str_(shown[i][idCol]).replace(/[^0-9]/g, "") : "";
    if (idCol >= 0 && typeof raw[i][idCol] === "number" && raw[i][idCol] > 1e14) {
      warnings.push(tabName + " row " + (i + 1) + " (" + name + "): Discord ID is stored as a number, so Google Sheets rounded it. Format that column as Plain text and paste the ID again.");
      id = "";
    } else if (id && !/^\d{15,21}$/.test(id)) id = "";
    const more = {};
    (opts.moreCols || []).forEach(L => { const c = colIndex_(L), v = c >= 0 && c < shown[i].length ? str_(shown[i][c]) : ""; if (v) more[L] = clip_(v, 60); });
    rows.push({ more: Object.keys(more).length ? more : undefined, name: name, id: id, cs: cs, extra: extraCols.map(c => str_(shown[i][c])).filter(Boolean).join(" · "), call: callKey_(cs || name), nm: nameKey_(name), sec: section || undefined, bil: posCol >= 0 ? (str_(shown[i][posCol]).trim() || undefined) : undefined });
    if (!id) info.noId++;
  }
  return rows;
}
// which rows of a tab are hidden ({ rowIndex0: 1 }). One request to the Sheets API for the whole tab; asking
// SpreadsheetApp row by row took two calls per row (minutes on a big roster). Falls back to row-by-row, capped at 20 s.
function hiddenRowsOf_(sh, n) {
  const out = {};
  try {
    const id = sh.getParent().getId(), rng = "'" + sh.getName().replace(/'/g, "''") + "'!A1:A" + n;
    const r = UrlFetchApp.fetch("https://sheets.googleapis.com/v4/spreadsheets/" + id + "?ranges=" + encodeURIComponent(rng) + "&fields=" + encodeURIComponent("sheets(data(rowMetadata(hiddenByUser,hiddenByFilter)))"),
      { headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
    if (r.getResponseCode() === 200) {
      const md = ((((JSON.parse(r.getContentText()).sheets || [])[0] || {}).data || [])[0] || {}).rowMetadata || [];
      md.forEach((m, i) => { if (m && (m.hiddenByUser || m.hiddenByFilter)) out[i] = 1; });
      return out;
    }
    console.log("hidden rows: Sheets API answered " + r.getResponseCode() + " " + clip_(r.getContentText(), 200));
  } catch (e) { console.log("hidden rows: " + errMsg_(e)); }
  const t0 = Date.now(); let filter = true; try { filter = !!sh.getFilter(); } catch (e) {}
  for (let i = 1; i < n; i++) { if (Date.now() - t0 > 20000) { console.log("hidden rows: row-by-row check stopped at row " + i + " of " + sh.getName()); break; }
    if (sh.isRowHiddenByUser(i + 1) || (filter && sh.isRowHiddenByFilter(i + 1))) out[i] = 1; }
  return out;
}
// "L-104 | Duzen" -> "L104";  "Duzen" -> ""
function callKey_(t) { const m = /\b([A-Za-z]{1,4})\s*-?\s*(\d{1,5})\b/.exec(String(t || "")); return m ? (m[1] + m[2]).toUpperCase() : ""; }
// "L-104 | J. Duzen" -> "j duzen"
function nameKey_(t) {
  return String(t || "").replace(/\b[A-Za-z]{1,4}\s*-?\s*\d{1,5}\b/g, " ").replace(/[^A-Za-z\s']/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function getRoster_(fresh) {
  const cache = CacheService.getScriptCache();
  if (!fresh) { const hit = cache.get("portal_roster"); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const cfg = getConfig_(), r = (cfg.settings && cfg.settings.roster) || {};
  const out = { people: [], warnings: [], tabs: [], source: "", error: "", verify: null };
  try {
    const linked = !!str_(r.url);
    const book = linked ? SpreadsheetApp.openByUrl(str_(r.url)) : ss_();
    const masterTab = r.verify && r.verify.on ? (String(r.verify.tab || "") || (r.verify.tabId != null ? "#" + r.verify.tabId : "")) : "";
    const masterId = r.verify && r.verify.on && r.verify.tabId != null && isFinite(Number(r.verify.tabId)) ? Number(r.verify.tabId) : null;
    // which tabs: ticked list, or blank = every tab (linked sheet) / "Roster" (this spreadsheet)
    // The tab checklist decides. (The old "Tabs to read" text is only used by settings saved before the checklist existed.)
    // Tabs are remembered by their permanent sheet ID (two tabs can look identical but differ by a space).
    const ids = Array.isArray(r.tabIds) ? r.tabIds.map(Number).filter(n => isFinite(n)) : [];
    const useList = Array.isArray(r.tabs) || ids.length;
    const want = useList ? "" : str_(r.tab);
    const picked = ids.length ? [] : (Array.isArray(r.tabs) ? r.tabs.map(t => String(t == null ? "" : t)).filter(t => t.trim()) : []);
    const all = !ids.length && !picked.length && (want === "*" || want.toLowerCase() === "all" || (!want && linked));
    let sheets = book.getSheets();
    if (ids.length) {
      const found = ids.map(id => sheets.find(sh => sh.getSheetId() === id)).filter(Boolean);
      if (found.length < ids.length) out.warnings.push((ids.length - found.length) + " ticked tab(s) no longer exist in the sheet. Reload tabs and tick again.");
      sheets = found;
    } else if (!all) {
      const names = picked.length ? picked : (want || "Roster").split(",").map(x => x.trim()).filter(Boolean);
      const byName = n => sheets.find(sh => sh.getName() === n) || sheets.find(sh => sh.getName().trim() === String(n).trim());
      const missing = names.filter(n => !byName(n));
      if (missing.length) out.warnings.push("Tab(s) not found: " + missing.join(", "));
      sheets = names.map(byName).filter(Boolean);
    }
    out.source = (linked ? "linked sheet \"" + book.getName() + "\"" : "this spreadsheet") + " → " + (all ? "all tabs" : sheets.map(x => "\"" + x.getName() + "\"").join(", "));
    const EXCL = str_(r.exclude === undefined ? ROSTER_EXCLUDE_DEFAULT : r.exclude).toLowerCase().split(",").map(w => w.trim()).filter(Boolean);
    const isOut = t => { t = String(t || "").toLowerCase(); return EXCL.some(w => t.indexOf(w) !== -1); };

    // ---- main roster (two-way check): people must also be listed here ----
    let master = null;
    if (masterTab) {
      const mBook = str_(r.verify.url) ? SpreadsheetApp.openByUrl(str_(r.verify.url)) : book;
      const msheets = mBook.getSheets();
      const msh = (masterId != null && msheets.find(sh => sh.getSheetId() === masterId)) || msheets.find(sh => sh.getName() === masterTab) || msheets.find(sh => sh.getName().trim() === masterTab.trim());
      out.verify = { tab: masterTab, count: 0, dropped: 0, droppedNames: [], error: "" };
      if (!msh) out.verify.error = "Main roster tab \"" + masterTab + "\" was not found.";
      else {
        const mi = { tab: masterTab, people: 0, noId: 0, skipped: "", left: 0 };
        const rows = readRosterTab_(msh, isOut, mi, out.warnings);
        if (mi.skipped) out.verify.error = "Main roster tab \"" + masterTab + "\": " + mi.skipped + ".";
        else {
          master = { ids: {}, calls: {}, names: {}, last: {} };
          const add = (map, k, m) => { if (k) (map[k] = map[k] || []).push(m); };
          rows.forEach(m => {
            if (m.id) master.ids[m.id] = m;
            add(master.calls, m.call, m); add(master.names, m.nm, m); add(master.last, m.nm.split(" ").pop(), m);
            m.hasCall = !!m.call;
          });
          out.verify.count = rows.length;
          out.verify.byId = 0; out.verify.byName = 0; out.verify.synced = 0; out.verify.idsAdded = 0;
        }
      }
      if (out.verify.error) out.error = out.verify.error + " Nobody is shown until this is fixed (so old members can't slip through).";
    }
    // Find this person on the main roster. Returns the main-roster row, or null.
    // 1) same Discord ID  2) same callsign + surname  3) same full name  4) same surname + first initial (only if exactly one)
    const findOnMaster = p => {
      if (!master) return null;
      if (p.id && master.ids[p.id]) { out.verify.byId++; return master.ids[p.id]; }
      const ok = m => !(p.id && m.id && p.id !== m.id);                  // two different Discord IDs = two different people
      const sur = p.nm.split(" ").pop(), first = p.nm.split(" ")[0] || "";
      const one = list => { list = (list || []).filter(ok); return list.length === 1 ? list[0] : null; };
      const hit = (p.call && one((master.calls[p.call] || []).filter(m => !p.nm || !m.nm || m.nm.split(" ").pop() === sur))) ||
        (p.nm && one(master.names[p.nm])) ||
        (sur && one((master.last[sur] || []).filter(m => { const f = m.nm.split(" ")[0] || ""; return m.nm.split(" ").length < 2 || p.nm.split(" ").length < 2 || !f || !first || f[0] === first[0]; })));
      if (hit) out.verify.byName++;
      return hit || null;
    };

    const byKey = {};
    sheets.forEach(sh => {
      const tabName = sh.getName(), info = { tab: tabName, id: sh.getSheetId(), people: 0, noId: 0, skipped: "", left: 0, unverified: 0, hidden: sh.isSheetHidden() };
      out.tabs.push(info);
      if (masterTab && !str_(r.verify.url) && (masterId != null ? sh.getSheetId() === masterId : tabName === masterTab)) { info.skipped = "main roster (used for the check only)"; return; }
      if (all && info.hidden) { info.skipped = "hidden tab"; return; }
      if (all && isOut(tabName)) { info.skipped = "tab name marks former/onboarding members"; return; }
      readRosterTab_(sh, isOut, info, out.warnings).forEach(p => {
        if (masterTab) {
          const m = findOnMaster(p);
          if (!m) {
            info.unverified++;
            if (out.verify) { out.verify.dropped++; if (out.verify.droppedNames.length < 25) out.verify.droppedNames.push(p.name + " (" + tabName + ")"); }
            return;
          }
          // main roster is the source of truth: its callsign + name, and its Discord ID if the division tab has none
          if (m.hasCall && m.name !== p.name) { p.name = m.name; out.verify.synced++; }
          if (!p.id && m.id) { p.id = m.id; out.verify.idsAdded++; }
          if (m.extra && !p.extra) p.extra = m.extra;
        }
        const key = p.id || p.name.toLowerCase();
        if (byKey[key]) { if (byKey[key].divisions.indexOf(tabName) === -1) byKey[key].divisions.push(tabName); }
        else { byKey[key] = { name: clip_(p.name, 80), id: p.id, rank: clip_(p.extra, 60), divisions: [tabName] }; out.people.push(byKey[key]); }
        info.people++;
      });
    });
    // a plain "Roster" tab isn't a division
    out.people.forEach(p => { p.division = p.divisions.filter(d => !/^roster$/i.test(d)).join(", "); p.extra = clip_([p.division, p.rank].filter(Boolean).join(" · "), 100); delete p.divisions; });
    try { const calls = callsignMap_(); if (calls) out.people.forEach(p => { p.name = clip_(withCallsign_(p, calls), 80); }); } catch (e) {}   // same "L-104 | Name" as the per-tab pickers
    if (!out.people.length && !out.error) out.error = "No officers found. Each tab needs a header row with a Name (or Callsign) column, and ideally a Discord ID column.";
  } catch (e) {
    out.error = "Couldn't open the roster sheet: " + errMsg_(e) + " (check the link, and that the Google account running the script can open that sheet).";
  }
  const js = JSON.stringify(out);
  if (js.length < 95000) cache.put("portal_roster", js, 900);   // 15 min; "Test / refresh roster" reloads it straight away
  return out;
}

// =====================================================================
// WEBHOOKS (Script Properties, never sent to the website)
// =====================================================================
const LEGACY_WEBHOOK_KEYS_ = { "academy-forum": "FORUM_WEBHOOK_URL", "leaderboard": "LEADERBOARD_WEBHOOK_URL", "cid-forum": "CID_WEBHOOK_URL" };
// image links: https URLs, or files on the site like img/cid-logo.png
const IMG_RE = /^(https:\/\/[^\s"'()<>\\]+|(?!.*\.\.)[A-Za-z0-9_\-\/.]+\.(png|jpe?g|webp|gif|svg))$/i;
const WEBHOOK_RE_ = /^https:\/\/(ptb\.|canary\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

function getWebhooks_() {
  let list = [];
  try { list = JSON.parse(PROPS_.getProperty("WEBHOOKS") || "[]"); } catch (e) {}
  return list;
}
function saveWebhooks_(list) { PROPS_.setProperty("WEBHOOKS", JSON.stringify(list)); }
function webhookById_(id) {
  const w = getWebhooks_().find(x => x.id === id);
  if (w) return w;
  const legacy = LEGACY_WEBHOOK_KEYS_[id] && PROPS_.getProperty(LEGACY_WEBHOOK_KEYS_[id]);
  return legacy ? { id: id, name: id, kind: id === "leaderboard" ? "text" : "forum", url: legacy } : null;
}

// One-time import of the old setup (old webhook properties + old Archive tab for the leaderboard).
function migrateLegacy_() {
  const list = getWebhooks_();
  const add = (id, name, kind) => {
    const url = PROPS_.getProperty(LEGACY_WEBHOOK_KEYS_[id]);
    if (url && !list.some(w => w.id === id)) list.push({ id: id, name: name, kind: kind, url: url });
  };
  add("academy-forum", "Academy Forum", "forum");
  add("leaderboard", "FTO Leaderboard", "text");
  add("cid-forum", "CID Forum", "forum");
  saveWebhooks_(list);

  const ss = ss_(), old = ss.getSheetByName("Archive");
  if (old && !ss.getSheetByName(LB_SHEET_)) {
    const lb = lbSheet_();
    const rows = old.getDataRange().getValues()
      .filter(r => isDate_(r[0]) && str_(r[2]))
      .map(r => [r[0], "academy", "'" + str_(r[2])]);
    if (rows.length) lb.getRange(2, 1, rows.length, 3).setValues(rows);
  }
}

// =====================================================================
// PUBLIC FORM SUBMISSION (schema-driven, works for every form)
// =====================================================================
function whenOn_(b, values) { return !b || !b.when || !b.when.field || (b.when.is || []).map(str_).indexOf(str_(values[b.when.field])) !== -1; }
function handleSubmit_(d) {
  const cfg = getConfig_();
  const m = cfg.settings && cfg.settings.maintenance;
  if (m && m.on) return { ok: false, error: m.message || "The portal is in maintenance. Try again later." };

  let form = cfg.forms.find(f => f.id === (d.form || "academy"));
  if (!form || form.status !== "live") return { ok: false, error: "This form is not accepting submissions right now." };
  if (form.minLevel || (form.accessTabs || []).length) {   // restricted forms: the officer's sign-on decides
    const acct = officerSession_(d.session), lv = acct ? acctProfile_(acct).level : "";
    if (!acct) return { ok: false, error: "Sign on to the MDT to file this report." };
    if (form.minLevel && LEVELS_.indexOf(lv) < LEVELS_.indexOf(form.minLevel)) return { ok: false, error: "This report is for " + LEVEL_NAMES_[form.minLevel] + " and up." };
    if (!formAllowed_(form, acct, acctProfile_(acct))) return { ok: false, error: "This report is only for " + form.accessTabs.map(t => t.name).join(" / ") + " members." };
  }

  // My reports → Edit: the officer re-sends their own filed report; the original Discord post is updated in place
  let EDIT = null;
  if (str_(d.edit)) {
    const x = myReportRec_(d); if (x.error) return { ok: false, error: x.error };
    if (x.rec.form !== form.id) return { ok: false, error: "That report belongs to a different form." };
    EDIT = x.rec;
  }

  const values = d.values || d;                 // (d itself = old-style flat payload)
  const checklists = d.checklists || {};
  const repeaters = d.repeaters || {};
  // sections that only apply to some report types ("when": { field, is: [...] }): leave out the ones that don't apply
  if ((form.blocks || []).some(b => b.when && b.when.field)) form = Object.assign({}, form, { blocks: form.blocks.filter(b => whenOn_(b, values)) });

  // an "officer" pick carries its Discord ID: copy it into the linked Discord ID field (tags, leaderboards, required checks)
  allFields_(form).forEach(f => {
    if (f.type === "officer" && f.fillId && !str_(values[f.fillId])) {
      const m = /\((\d{15,21})\)\s*$/.exec(str_(values[f.id])); if (m) values[f.fillId] = m[1];
    }
  });

  // ---- validate against the server's copy of the form (never trust the page) ----
  const fields = allFields_(form);
  fields.forEach(f => {
    if (f.fixed) values[f.id] = str_(f.fixed);                                    // a permanent answer (Dept: LSPD)
    if (f.autoCall) { try {                                                       // the badge follows the officer's Discord ID on the division roster
      const m = /\((\d{15,21})\)/.exec(str_(values[f.autoCall])), hit = m && (unitCalls_(form.id) || []).find(x => x.id === m[1]); if (hit) values[f.id] = hit.cs;
    } catch (e) {} }
  });
  const PX = picPrep_(fields, values, d, !!EDIT); if (PX.error) return { ok: false, error: PX.error };
  for (const f of fields) {
    const v = str_(values[f.id]);
    const nice = String(f.label || f.id).replace(/[:(].*$/, "").trim() || f.id;
    if (f.required && !v) return { ok: false, error: nice + " is required." };
    if (v && f.type === "discord_id" && !/^\d{15,21}$/.test(v)) return { ok: false, error: nice + " must be a Discord user ID (17-20 digits)." };
    if (v && f.type === "link" && !(f.upload && PIC_MARK_.test(v))) { const u = /^https?:\/\//i.test(v) ? v : "https://" + v;   // a web link: bodycam clip, screenshot, document…
      if (!/^https?:\/\/[^\s/$.?#][^\s<>"]*$/i.test(u) || u.length > 500) return { ok: false, error: nice + " must be a web link (https://…)." }; values[f.id] = u; }
  }

  const webhook = webhookById_(form.webhookId);
  if (!webhook) return { ok: false, error: "No Discord webhook is set for this form. An admin needs to pick one in admin.html." };

  // ---- build Discord content (report layout) ----
  const embedFields = [], followTexts = [], archiveCols = [], detailBlocks = [], repFields = {};
  form.blocks.forEach(b => {
    if (b.type === "fields" || b.type === "strip") {
      (b.fields || []).forEach(f => {
        if (f.type === "static") return;
        const v = str_(values[f.id]);
        archiveCols.push({ id: f.id, label: f.label || f.id, value: v });
        const label = cleanLabel_(f.label || f.id);
        const prev = detailBlocks[detailBlocks.length - 1];
        // a Discord ID box that belongs to the person before it is folded into that person
        if (f.type === "discord_id" && prev && (v && prev.raw.indexOf(v) !== -1)) return;            // officer pick already has it
        if (f.type === "discord_id" && prev && !prev.mention && prev.type !== "discord_id" && sameSubject_(prev.label, label)) {
          prev.mention = v; prev.person = true;
          const short = prev.label.replace(/\s*call\s*sign\s*$/i, "").trim();       // "Trainee callsign" -> "Trainee"
          if (short) prev.label = short.charAt(0).toUpperCase() + short.slice(1);
          return;
        }
        detailBlocks.push({ f: f, label: label, raw: v, value: v ? displayValue_(f, v).replace(/^[-–•]\s+/, "") : "", type: f.type,
          person: f.type === "officer" || f.type === "officers" || f.type === "discord_id" || !!f.roster });
      });
    } else if (b.type === "checklist") {
      const st = checklists[b.id] || {};
      const items = b.items || [];
      const done = items.filter(it => st[it.topic] === true).length;
      if (items.length && b.display === "selected") {             // e.g. Equipment Used: just list what was ticked
        const picked = items.filter(it => st[it.topic] === true).map(it => it.topic);
        embedFields.push({ name: sectionIcon_(b.title) + " " + clip_(String(b.title || "Checklist").toUpperCase(), 240), value: clip_(picked.length ? picked.join(" · ") : "*None*", 1024), inline: false });
      } else if (items.length) {
        const doneList = items.filter(it => st[it.topic] === true).map(it => it.topic);
        const todo = items.filter(it => st[it.topic] !== true).map(it => it.topic);
        const bar = "▰".repeat(Math.round(10 * done / items.length)) + "▱".repeat(10 - Math.round(10 * done / items.length));
        const body = ["`" + bar + "`  **" + done + "/" + items.length + "**" + (done === items.length ? "  ·  all complete" : "")];
        if (doneList.length && todo.length) body.push("✅ " + doneList.join(" · "));
        if (todo.length) body.push("⬜ **Not done:** " + todo.join(" · "));
        embedFields.push({ name: "☑️ " + clip_(String(b.title || "Checklist").toUpperCase(), 240), value: clip_(body.join("\n"), 1024), inline: false });
      }
      if (b.display === "selected") archiveCols.push({ id: b.id, label: b.title || b.id, value: items.filter(it => st[it.topic] === true).map(it => it.topic).join(", ") });
      else archiveCols.push({ id: b.id, label: b.title || b.id, value: done + "/" + items.length + " done" +
        (done < items.length ? " | missing: " + items.filter(it => st[it.topic] !== true).map(it => it.topic).join(", ") : "") });
    } else if (b.type === "repeater") {
      const cols = b.columns || [];
      const rows = (repeaters[b.id] || []).filter(r => cols.some(c => ((c.type !== "select" && c.type !== "link") || c.blank) && str_(r[c.id])));
      const tick = r => (b.check && b.check.id && r[b.check.id] ? "  ✅ " + (b.check.label || "") : "") + (str_(r._tags) ? "  🔗 " + str_(r._tags) : "");   // people this item is linked to
      const totalsOn = b.totals && b.totals.on;
      const fmtCell = (c, v) => totalsOn && c.id === b.totals.col ? chargeText_(v) : c.type === "officer" ? v.replace(/\s*\((\d{15,21})\)\s*$/, " (<@$1>)") : v;
      let lines = [];
      if (b.groupBy && cols.some(c => c.id === b.groupBy)) {
        const groups = {}, order = [];
        rows.forEach(r => { const g = str_(r[b.groupBy]) || "Unassigned"; if (!groups[g]) { groups[g] = []; order.push(g); } groups[g].push(r); });
        order.forEach((g, gi) => {
          let head = "👤 **" + g + "**";
          if (totalsOn) {
            const t = groups[g].reduce((a, r) => { const x = sentence_(r[b.totals.col], r[b.totals.countCol]); a.m += x.months; a.f += x.fine; return a; }, { m: 0, f: 0 });
            head += "  —  `" + t.m + " months · $" + t.f.toLocaleString("en-US") + "`";
          }
          if (gi) lines.push("");
          lines.push(head);
          groups[g].forEach(r => {
            const cnt = totalsOn ? parseInt(r[b.totals.countCol], 10) || 1 : 1;
            const parts = cols.filter(c => c.id !== b.groupBy && !(totalsOn && c.id === b.totals.countCol)).map(c => fmtCell(c, str_(r[c.id]))).filter(Boolean);
            lines.push(clip_("› " + (cnt > 1 ? "**" + cnt + "×** " : "") + (parts.join(" · ") || "—") + tick(r), 1000));
          });
        });
      } else {
        lines = rows.map((r, ri) => clip_("`" + (ri + 1) + "` " + cols.map((c, ci) => { const v = fmtCell(c, str_(r[c.id])); return !v ? "" : ci === 0 ? "**" + v + "**" : v; }).filter(Boolean).join(" · ") + tick(r), 1000));
        if (totalsOn && rows.length) {
          const t = rows.reduce((a, r) => { const x = sentence_(r[b.totals.col], r[b.totals.countCol]); a.m += x.months; a.f += x.fine; return a; }, { m: 0, f: 0 });
          lines.push("**Total:** `" + t.m + " months · $" + t.f.toLocaleString("en-US") + "`");
        }
      }
      const repStart = embedFields.length;
      addListFields_(embedFields, sectionIcon_(b.title) + " " + clip_(String(b.title || "List").toUpperCase(), 230), lines.length ? lines : ["*None recorded.*"]);
      repFields[b.id] = embedFields.slice(repStart);
      archiveCols.push({ id: b.id, label: b.title || b.id, value: rows.map(r => cols.map(c => str_(r[c.id])).filter(Boolean).join(" / ") + (b.check && r[b.check.id] ? " [" + b.check.label + "]" : "") + (str_(r._tags) ? " (linked: " + str_(r._tags) + ")" : "")).join("; ") });
    } else if (b.type === "longtext") {
      const v = str_(values[b.id]).substring(0, b.maxLength || 8000);
      if (b.followUp) {
        if (v) followTexts.push({ title: String(b.title || "Notes").toUpperCase(), text: v });
      } else if (v) {
        embedFields.push({ name: "📝 " + clip_(String(b.title || "Notes").toUpperCase(), 240), value: clip_("> " + clip_(v, 1000).split("\n").join("\n> "), 1024), inline: false });
      }
      archiveCols.push({ id: b.id, label: b.title || b.id, value: v });
    }
  });

  // ---- tags ----
  let tags = (form.tags && form.tags.base || []).slice();
  ((form.tags && form.tags.rules) || []).forEach(r => {
    if (!r.tag) return;
    if (ruleMatches_(r, values, repeaters)) tags.push(r.tag);
  });
  const cidX = d.cid && isCidApp_(form) ? cidPrep_(form, d.cid) : null;            // the stand-alone CID case builder page
  if (cidX && cidX.error) return { ok: false, error: cidX.error };
  if (cidX) tags = tags.concat(cidX.tags);
  tags = tags.map(str_).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 5);

  // ---- "Classic" Discord layout (per form): people + date across the top, then each section as a ticked list ----
  const record = form.discordStyle === "record";
  const classic = form.discordStyle === "classic" || record;
  let recColor = null;
  if (record) {
    const c = recordFields_(form, values, checklists, repeaters);
    embedFields.length = 0; embedFields.push(...c.fields);
    followTexts.length = 0; followTexts.push(...c.follow);
    recColor = c.color;
  } else if (classic) {
    const c = classicFields_(form, values, checklists, repFields);
    embedFields.length = 0; embedFields.push(...c.fields);
    followTexts.length = 0; followTexts.push(...c.follow);
  }

  // ---- post ----
  const color = recColor != null ? recColor : parseInt(String(form.color || "#3498db").replace("#", ""), 16) || 3447003;
  const title = clip_(fillTemplate_(form.embedTitle || form.title, values), 256);
  // ---- details grid: three columns, grouped so related things sit together ----
  //   row(s) 1: case identity (case #, CAD #, status) · row(s) 2: incident details · row(s) 3: people
  const PEOPLE_RE = /detective|officer|instructor|trainee|supervisor|fto|lead|assist|unit|deputy|trooper|agent|member|reporting|arresting|filed by|handler|partner|pilot|crew|commander|supported/i;
  const groups = { id: [], info: [], people: [] }, statusItems = [];
  const emoji = !!form.discordEmoji, dateVal = (detailBlocks.find(d => d.type === "date") || {}).raw || "";
  const linkLines = [];
  detailBlocks.forEach(d => {
    const L = d.label;
    // web links (bodycam, evidence…) go in their own card after the narrative
    if (d.type === "link") { if (d.raw && !PIC_MARK_.test(d.raw)) linkLines.push("**" + L.replace(/^label\s*:\s*/i, "") + "**\n" + d.raw); return; }
    let val = d.value || "—";
    if (d.type === "officer") val = (officersText_(d.raw) || "—").replace(" · ", "\n");                  // L-104 | Duzen / @Duzen
    else if (d.type === "officers") val = String(d.raw || "").split(";").map(e => e.trim()).filter(Boolean).map(e => {   // one per line: L-122 @Smith
      const m = /^(.*?)\s*\((\d{15,21})\)$/.exec(e); if (!m) return e;
      const cs = m[1].indexOf("|") !== -1 ? m[1].split("|")[0].trim() : "";
      return (cs ? cs + " " : m[1] && !cs ? m[1] + " · " : "") + "<@" + m[2] + ">";
    }).join("\n") || "—";
    else if (d.mention) val = (d.value || "—") + "\n<@" + d.mention + ">";
    else if (d.type === "discord_id" && d.raw) val = "<@" + d.raw + ">";
    let name = L;
    if (emoji) {
      if (d.type === "time" && d.raw) val = discordTime_(dateVal, d.raw) || val;
      if (d.type === "date" && d.raw) { const p = d.raw.split("-"); if (p.length === 3) val = p[1] + "/" + p[2] + "/" + p[0].slice(2); }
      if (/duration|minutes|mins/i.test(L) && /^\d+(\.\d+)?$/.test(d.raw || "")) val = d.raw + " mins";
      if (/complete|result|status|outcome/i.test(L) && /^(yes|no|pass|passed|fail|failed)$/i.test(d.raw || "")) {
        const good = /^(yes|pass)/i.test(d.raw); val = (good ? "✅ " : "❌ ") + "**" + d.raw + "**";
        if (recColor == null) recColor = good ? 0x2ECC71 : 0xE74C3C;
        if (/^completed .{12,}/i.test(name)) name = "Completed?";
      }
      name = (fieldIcon_(L) ? fieldIcon_(L) + " " : "") + name;
    }
    const item = { name: clip_(name, 256), value: clip_(val, 1024), inline: true };
    const notPerson = /check|type|date|time|status|result|location|postal|#|number|area|aircraft|takeoff|landing/i.test(L);
    if (d.person || (PEOPLE_RE.test(L) && !notPerson)) groups.people.push(item);
    else if (/status|result|outcome|verdict/i.test(L)) statusItems.push(item);
    else if (d.type === "case_number" || (/case|cad|report|incident|ticket|file|reference|#/i.test(L) && !/type|date|time|status|location|check/i.test(L))) groups.id.push(item);
    else groups.info.push(item);
  });
  (groups.id.length ? groups.id : groups.info).push(...statusItems);
  const grid = [];
  [groups.id, groups.info, groups.people].forEach(g => {
    if (!g.length) return;
    g.forEach(x => grid.push(x));
    while (g.length % 3) { g.push(0); grid.push({ name: "\u200b", value: "\u200b", inline: true }); }   // keep each group on its own row(s)
  });
  if (!classic) embedFields.unshift(...grid);
  if (emoji && !classic) embedFields.forEach(f => {          // list titles: "📋 TRAINEES" → "👥 Trainees (2)"
    if (f.inline || !/^\S+\s[A-Z0-9 &/()'-]+(\(cont\.\))?$/.test(f.name)) return;
    const t = f.name.replace(/^\S+\s/, ""), ic = fieldIcon_(t), b = (form.blocks || []).find(x => x.type === "repeater" && String(x.title || "").toUpperCase() === t.replace(/ \(cont\.\)$/, ""));
    const n = b ? (repeaters[b.id] || []).filter(r => (b.columns || []).some(c => str_(r[c.id]))).length : null;
    f.name = clip_((ic || f.name.split(" ")[0]) + " " + titleWord_(t) + (n != null && !/cont\./.test(t) ? " (" + n + ")" : ""), 256);
  });
  const embedColor = recColor != null ? recColor : color;

  const extras = record ? { footer: { text: "Sent from the LSPD Records Portal" } } : { footer: { text: "LSPD Records Portal  •  " + clip_(form.title, 80) }, timestamp: new Date().toISOString() };
  if (/^https:\/\/[^\s"'<>]+$/.test(str_(form.discordThumb))) extras.thumbnail = { url: str_(form.discordThumb) };
  const embeds = packEmbeds_(embedFields, title, embedColor, "", extras);
  const isForum = webhook.kind !== "text";

  // ---- ONE post when it fits; otherwise post 1 = full case report, then the narrative on its own ----
  // (Discord: max 10 cards and ~6000 characters per post, 4096 per card description)
  const LIMIT = 5900;
  const sizeOf = e => (e.title || "").length + (e.description || "").length + ((e.footer && e.footer.text) || "").length + (e.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
  const total = list => list.reduce((n, e) => n + sizeOf(e), 0);
  const logStyle = form.discordStyle === "log" || (!form.discordStyle && form.textStyle === "standard");
  if (linkLines.length) followTexts.push({ title: "ATTACHED LINKS", text: linkLines.join("\n\n"), icon: "🔗" });
  const textCards = followTexts.map(t => ({ title: clip_((t.icon || "📝") + " " + t.title, 256), description: t.text, color: embedColor }));
  const allCards = embeds.concat(textCards);
  const messages = [];
  if (logStyle) messages.push(...logMessages_(form, values, checklists, repeaters, title, embedColor, extras));
  else if (allCards.length <= 10 && total(allCards) <= LIMIT && textCards.every(c => c.description.length <= 4096)) {
    messages.push(allCards);                                   // everything fits: a single post
  } else {
    // group the report cards into as few posts as possible
    let cur = [];
    embeds.forEach(e => { if (cur.length && (cur.length >= 10 || total(cur) + sizeOf(e) > LIMIT)) { messages.push(cur); cur = []; } cur.push(e); });
    if (cur.length) messages.push(cur);
    // then each narrative as its own post(s), split at paragraph/sentence breaks
    followTexts.forEach(t => {
      // pack the text into as few posts as possible (a post can stack cards up to the size limit)
      const posts = [];
      let cur = [], size = 0;
      chunk_(t.text, 4000).forEach(part => {
        if (cur.length && size + part.length + 40 > LIMIT) { posts.push(cur); cur = []; size = 0; }
        cur.push(part); size += part.length + 40;
      });
      if (cur.length) posts.push(cur);
      posts.forEach((parts, pi) => messages.push(parts.map((part, ci) => {
        const card = { description: part, color: embedColor };
        if (ci === 0) card.title = clip_((t.icon || "📝") + " " + t.title + (posts.length > 1 ? " (" + (pi + 1) + "/" + posts.length + ")" : ""), 256);
        return card;
      })));
    });
  }

  const first = { embeds: messages[0], allowed_mentions: { parse: [] } };
  if (isForum) {
    // {count:listId} → "3 Trainees" (the list's title, singular when 1)
    const tt = String(form.threadTitle || form.title).replace(/\{count:(\w+)\}/g, (m, id) => {
      const b = (form.blocks || []).find(x => x.id === id && x.type === "repeater"); if (!b) return "";
      const n = (repeaters[id] || []).filter(r => (b.columns || []).some(c => str_(r[c.id]))).length;
      const noun = titleWord_(b.title || "Entries");
      return n + " " + (n === 1 ? noun.replace(/ies$/, "y").replace(/s$/, "") : noun);
    });
    first.thread_name = clip_(fillTemplate_(tt, values) || form.title, 100);
    if (tags.length) first.applied_tags = tags;
  }
  if (cidX) {
    first.content = cidX.content; first.allowed_mentions = { parse: [], users: cidX.mentions };
    if (cidX.file) messages[0][0].image = { url: "attachment://case-file.png" };
    if (cidX.rec) return cidUpdate_(form, webhook, cidX, first, d);                // "Save to Discord": edit the earlier post
  }
  if (EDIT && !cidX) {
    let px = { warning: "", sent: [] }, had = []; try { had = JSON.parse(EDIT.data || "{}").pics || []; } catch (e) {}
    if (PX.pics.length) px = postPics_((webhookById_(EDIT.webhookId) || webhook).url, EDIT.threadId, PX.pics, embedColor, "✏️ **Pictures added** to " + title);
    const res = myReportSave_(form, webhook, EDIT, messages, first, values, repeaters, checklists, archiveCols, had.concat(px.sent));
    if (res.ok && px.warning) res.warning = res.warning || px.warning;
    return res;
  }
  const r1 = discordPost_(webhook.url, first, null, cidX ? cidX.file : null);
  if (!r1.ok) return { ok: false, error: r1.error };
  const threadId = isForum && r1.body ? r1.body.channel_id : null;
  let warning = "";
  for (let i = 1; i < messages.length; i++) {
    Utilities.sleep(350); // stay under Discord's webhook rate limit
    const r = discordPost_(webhook.url, { embeds: messages[i], allowed_mentions: { parse: [] } }, threadId);
    if (!r.ok) { warning = "the case report posted, but part " + (i + 1) + " failed: " + r.error; break; }
  }

  let picPosts = [];   // which Discord messages hold this report's pictures, so the grading page can show them
  if (PX.pics.length) { const px = postPics_(webhook.url, threadId, PX.pics, embedColor, ""); picPosts = px.sent; if (px.warning) warning = warning || px.warning; }

  // ---- archive + leaderboard (after Discord so a failed post isn't logged as filed; only this part waits in line) ----
  let logId = "";
  const saved = withLock_(() => {
    archiveRow_(form, archiveCols);
    try { logId = actLog_(form, values, repeaters, archiveCols, { webhookId: webhook.id, threadId: threadId, messageId: r1.body && r1.body.id, content: first.content || "", title: first.thread_name || fillTemplate_(form.embedTitle || form.title, values) || form.title, report: cidX ? cidX.report : "", data: Object.assign({ values: values, repeaters: repeaters, checklists: checklists }, picPosts.length ? { pics: picPosts } : {}) }); } catch (e) {}
    const lb = form.leaderboard;
    if (lb && lb.enabled && lb.countField && str_(values[lb.countField])) {
      lbSheet_().appendRow([new Date(), form.id, "'" + str_(values[lb.countField])]);
      try { updateLeaderboard_(form); } catch (e) { warning = warning || "leaderboard not updated: " + errMsg_(e); }
    }
    try { const n = promoFromReport_(cfg, form, values, repeaters); if (n.problem) warning = warning || n.problem; } catch (e) { warning = warning || "promotion tracker not updated: " + errMsg_(e); }
    if (form.hours && form.hours.on) {
      try {
        const h = logHours_(form, values);
        if (h.problem) warning = warning || h.problem;
        else if (h.rows && cfg.settings.hours && cfg.settings.hours.board) updateHoursBoard_(cfg);
      } catch (e) { warning = warning || "hours not logged: " + errMsg_(e); }
    }
    return { ok: true };
  });
  if (!saved.ok) warning = warning || "posted to Discord, but the sheet was busy and the record wasn't logged";
  if (cidX) {
    let id = "";
    try { id = cidRecord_(form, webhook, cidX, first, threadId, r1.body && r1.body.id, values); } catch (e) { warning = warning || "posted, but Command review couldn't save it: " + errMsg_(e); }
    return warning ? { ok: true, id: id, logId: logId, warning: warning } : { ok: true, id: id, logId: logId };
  }
  return warning ? { ok: true, logId: logId, warning: warning } : { ok: true, logId: logId };
}

// Reads "(Felony, 18 Months - $9,000 Fine)" style charges; count multiplies it.
function sentence_(text, count) {
  const m = /(\d+)\s*Months?/i.exec(String(text || "")), f = /\$\s*([\d,]+)\s*Fine/i.exec(String(text || ""));
  const n = Math.max(1, parseInt(count, 10) || 1);
  return { months: m ? +m[1] * n : 0, fine: f ? +f[1].replace(/,/g, "") * n : 0 };
}

function allFields_(form) {
  const out = [];
  (form.blocks || []).forEach(b => {
    if (b.type === "fields" || b.type === "strip") (b.fields || []).forEach(f => { if (f.type !== "static") out.push(f); });
    if (b.type === "longtext") out.push({ id: b.id, label: b.title, required: b.required, type: "longtext" });
  });
  return out;
}

// "Lead Detective: ( L-XXX | J. Doe )" -> "Lead Detective"
function cleanLabel_(l) { return String(l || "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim().replace(/[:：]$/, "").trim(); }
// "Lead Detective Discord ID" belongs to "Lead Detective"; "Instructor Discord ID" to "Instructor Callsign"
function sameSubject_(a, b) {
  const base = s => s.toLowerCase().replace(/discord|user|\bid\b|callsign|name|#/g, " ").replace(/\s+/g, " ").trim();
  const x = base(a), y = base(b);
  return !!x && !!y && (x === y || x.indexOf(y) === 0 || y.indexOf(x) === 0);
}
function sectionIcon_(t) {
  t = String(t || "").toLowerCase();
  return /person|people|suspect|witness/.test(t) ? "👥" : /evidence|finding/.test(t) ? "🧪" : /vehicle|car|target/.test(t) ? "🚗" : /charge/.test(t) ? "⚖️" : /weapon|firearm/.test(t) ? "🔫" :
    /equipment|gear/.test(t) ? "🧰" : /event|activity|log/.test(t) ? "🕒" : /deploy/.test(t) ? "🐕" : "📋";
}
// "Armed Robbery (Felony, 18 Months - $9,000 Fine)" -> "Armed Robbery `Felony · 18 mo · $9,000`"
function chargeText_(v) {
  const m = /^(.*?)\s*\(((?:Felony|Misdemeanor|Infraction))[^)]*\)\s*$/i.exec(v || "");
  if (!m) return v;
  const x = sentence_(v, 1), bits = [m[2]];
  if (x.months) bits.push(x.months + " mo");
  if (x.fine) bits.push("$" + x.fine.toLocaleString("en-US"));
  return m[1] + "  `" + bits.join(" · ") + "`";
}
// officers field value "L-122 | Smith (123…); L-423 | Doe" -> "L-122 | Smith · <@123…>, L-423 | Doe"
function officersText_(v) {
  return String(v || "").split(";").map(e => e.trim()).filter(Boolean).map(e => {
    const m = /^(.*?)\s*\((\d{15,21})\)$/.exec(e);
    return m ? (m[1] ? m[1] + " · <@" + m[2] + ">" : "<@" + m[2] + ">") : e;
  }).join("\n");
}

function displayValue_(f, v) {
  if (!v) return "—";
  if (f.type === "officer") return officersText_(v).split("\n")[0];
  if (f.type === "officers") { const t = officersText_(v); return t.indexOf("\n") !== -1 ? "\n" + t.split("\n").map(x => "　› " + x).join("\n") : t; }
  if (f.type === "discord_id") return "<@" + v + ">";
  if (f.type === "case_number") return "`" + v + "`";
  if (f.type === "date") {
    const p = v.split("-");
    if (p.length === 3) return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString("en-US");
  }
  if (f.type === "time") { const t = /^(\d{1,2}):(\d{2})/.exec(v); if (t) { let h = +t[1]; const ap = h < 12 ? "AM" : "PM"; h = h % 12 || 12; return h + ":" + t[2] + " " + ap; } }
  return v;
}

function fillTemplate_(tpl, values) {
  // dates in titles read like 10/22/26 or 1/5/26 (month/day/2-digit year, no leading zeros)
  // and times like 8:00 PM
  const val = k => {
    const v = str_(values[k]), d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v), t = /^(\d{1,2}):(\d{2})$/.exec(v);
    if (d) return (+d[2]) + "/" + (+d[3]) + "/" + d[1].slice(2);
    if (t && +t[1] < 24) return ((+t[1] % 12) || 12) + ":" + t[2] + " " + (+t[1] < 12 ? "AM" : "PM");
    return v;
  };
  return String(tpl || "").replace(/\{(\w+)\}/g, (m, k) => val(k).replace(/\s*\(\d{15,21}\)/g, "")).replace(/\s*\|\s*(\|\s*)+/g, " | ").replace(/^\s*\|\s*|\s*\|\s*$/g, "").trim();
}

function ruleMatches_(r, values, repeaters) {
  if (r.op === "hasRows") { // a list (e.g. Vehicles) has at least one filled-in row
    return (repeaters[r.field] || []).some(row => Object.keys(row).some(k => typeof row[k] === "string" && str_(row[k])));
  }
  if (r.op === "anyChecked") {
    return (repeaters[r.field] || []).some(row => Object.keys(row).some(k => row[k] === true));
  }
  const v = str_(values[r.field]).toLowerCase(), t = str_(r.value).toLowerCase();
  if (r.op === "equals") return v === t;
  if (r.op === "filled") return !!v;
  return !!t && v.indexOf(t) !== -1; // contains (default)
}

// One tab per form. Columns are matched by the field ID stored in each header's note,
// so renaming a label in the builder doesn't create a new column.
function archiveRow_(form, cols) {
  const name = clip_(str_(form.archiveSheet) || form.title || form.id, 90);
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1).setValue("Submitted").setNote("_ts");
    sh.setFrozenRows(1);
  }
  const lastCol = Math.max(1, sh.getLastColumn());
  const notes = sh.getRange(1, 1, 1, lastCol).getNotes()[0];
  const row = new Array(lastCol).fill("");
  row[0] = new Date();
  cols.forEach(c => {
    let idx = notes.indexOf(c.id);
    if (idx === -1) {
      idx = notes.length;
      notes.push(c.id);
      sh.getRange(1, idx + 1).setValue(c.label).setNote(c.id).setFontWeight("bold");
      row.push("");
    } else if (sh.getRange(1, idx + 1).getValue() !== c.label) {
      sh.getRange(1, idx + 1).setValue(c.label); // keep header text in sync with renamed labels
    }
    row[idx] = /^\d{15,21}$/.test(c.value) ? "'" + c.value : cellSafe_(clip_(c.value, 49000));
  });
  sh.getRange(1, 1, 1, notes.length).setFontWeight("bold");
  sh.appendRow(row);
}

// =====================================================================
// LEADERBOARD (per form, monthly, edits one Discord message)
// =====================================================================
function lbSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(LB_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(LB_SHEET_);
    sh.appendRow(["Submitted", "Form", "Discord ID"]);
    sh.setFrozenRows(1);
    sh.getRange("C:C").setNumberFormat("@");
  }
  return sh;
}

// how many reports each person was the "check-off" person (supervising FTO who signed off) in one month
function lbChecks_(form, y, m) {
  const lb = form.leaderboard || {}, fields = Array.isArray(lb.checkFields) ? lb.checkFields : [], counts = {};
  if (!fields.length) return counts;
  const inM = ts => ts.getMonth() === m && ts.getFullYear() === y;
  const keys = fields.slice(); try { allFields_(form).forEach(f => { if (f.fillId && fields.indexOf(f.fillId) !== -1) keys.push(f.id); }); } catch (e) {}
  try { actRows_().forEach(r => { if (r.form !== form.id || !r.at || !inM(new Date(r.at))) return;
    const ids = {}; (r.people || []).forEach(x => { if (x.i && keys.indexOf(x.f) !== -1) ids[x.i] = 1; });
    Object.keys(ids).forEach(id => counts[id] = (counts[id] || 0) + 1); }); } catch (e) {}
  return counts;
}
// how many submissions of a form each person (the leaderboard's counted field) has in one month (y, m = 0-11)
function lbCounts_(form, y, m) {
  const lb = form.leaderboard || {}, counts = {}, inM = ts => ts.getMonth() === m && ts.getFullYear() === y;
  // every submission from the MDT's report log (so reports filed before the leaderboard was turned on count too)
  let found = 0; const keys = [lb.countField]; try { allFields_(form).forEach(f => { if (f.fillId && f.fillId === lb.countField) keys.push(f.id); }); } catch (e) {}
  try { actRows_().forEach(r => { if (r.form !== form.id || !r.at || !inM(new Date(r.at))) return; found++;
    const p = (r.people || []).find(x => keys.indexOf(x.f) !== -1 && x.i); if (p) counts[p.i] = (counts[p.i] || 0) + 1; }); } catch (e) {}
  if (!found) {   // older setup: the leaderboard's own log
    const data = lbSheet_().getDataRange().getValues();
    for (let i = 1; i < data.length; i++) { const ts = new Date(data[i][0]), id = str_(data[i][2]).replace(/^'/, "");
      if (data[i][1] !== form.id || !id || isNaN(ts)) continue; if (inM(ts)) counts[id] = (counts[id] || 0) + 1; } }
  return counts;
}
// the month's final standings, posted once to a separate channel (text or forum) before the board starts over:
// a results card with the full ranking, totals and a bar chart picture (the "screenshot")
function lbArchive_(form, y, m) {
  const lb = form.leaderboard || {}, hook = webhookById_(lb.archiveWebhookId); if (!hook) throw new Error("Pick the channel for the monthly results first.");
  const counts = lbCounts_(form, y, m), ids = Object.keys(counts).sort((a, b) => counts[b] - counts[a]), total = ids.reduce((n, k) => n + counts[k], 0);
  const month = Utilities.formatDate(new Date(y, m, 15), Session.getScriptTimeZone(), "MMMM yyyy");
  const who = id => { const r = lbNameOf_(id); return (r.former ? "Former FTO " : "") + (r.cs ? r.cs + " " : "") + r.n; };
  let desc = "**Final standings for " + month + "** · " + total + " submission" + (total === 1 ? "" : "s") + " by " + ids.length + " " + (ids.length === 1 ? "person" : "people") + "\n\n";
  if (!ids.length) desc += "_No submissions this month._";
  const checks = lbChecks_(form, y, m);
  ids.forEach((id, j) => { const medal = j === 0 ? "🥇" : j === 1 ? "🥈" : j === 2 ? "🥉" : "**" + (j + 1) + ".**"; const ck = checks[id] || 0;
    const r = lbNameOf_(id); desc += medal + " " + (r.former ? "Former FTO " + r.n : (/^\d+$/.test(id) ? "<@" + id + ">" : id)) + " — " + counts[id] + " submission" + (counts[id] === 1 ? "" : "s") + (ck ? " · " + ck + " check-off" + (ck === 1 ? "" : "s") : "") + "\n"; });
  const embed = { title: clip_((lb.title || form.title + " Leaderboard") + " — " + month + " results", 256), description: clip_(desc, 4000), color: parseInt(String(form.color || "#3498db").replace("#", ""), 16) || 3447003,
    footer: { text: "Archived " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "MM/dd/yyyy h:mm a") + " · the live leaderboard starts over for the new month" } };
  if (ids.length) { const top = ids.slice(0, 12), chart = { type: "horizontalBar", data: { labels: top.map(id => clip_(who(id), 26)), datasets: [{ label: "Submissions", data: top.map(id => counts[id]), backgroundColor: String(form.color || "#3498db") }] },
      options: { legend: { display: false }, title: { display: true, text: clip_(form.title, 60) + " · " + month, fontColor: "#ffffff" }, scales: { xAxes: [{ ticks: { beginAtZero: true, precision: 0, fontColor: "#cbd5e1" } }], yAxes: [{ ticks: { fontColor: "#e2e8f0" } }] } } };
    embed.image = { url: "https://quickchart.io/chart?bkg=%23111827&w=700&h=" + (120 + top.length * 34) + "&c=" + encodeURIComponent(JSON.stringify(chart)) }; }
  const payload = { content: "", allowed_mentions: { parse: [] }, embeds: [embed] };
  if (hook.kind === "forum") payload.thread_name = clip_(form.title + " — " + month + " results", 100);
  const r = discordPost_(hook.url, payload, null); if (!r.ok) throw new Error(r.error);
  return { ok: true, month: month, total: total, people: ids.length };
}
// ---- MDT → FTO leaderboards: this month, last month and every month before, for each form that keeps a leaderboard ----
// open to FTOs: Corporal (FTO in training) and up, plus admins / command
function lbCanView_(acct) {
  const lvl = (acctProfile_(acct) || {}).level; if (/^(owner|admin|command)$/i.test(str_(lvl))) return true;
  const o = promoPeople_().find(x => x.id === acct.id); return !!(o && !o.trainee && o.idx >= 3);
}
var LOGNAME_MEMO_ = null;
function logIdNames_() {   // Discord ID -> most recent name/callsign seen in the report log (for people no longer on the roster)
  if (LOGNAME_MEMO_) return LOGNAME_MEMO_;
  const m = {};
  actRows_().forEach(r => (r.people || []).forEach(p => { if (!p.i || !p.n) return; const cur = m[p.i]; if (cur && cur.at >= r.at) return;
    const rn = rosterName_(p.n); m[p.i] = { n: cleanName_(rn.n || p.n), cs: rn.cs || "", at: r.at }; }));
  return (LOGNAME_MEMO_ = m);
}
function lbNameOf_(id) {   // { n, cs, former } for a leaderboard id; former = left the roster but known from past reports
  if (!/^\d+$/.test(id)) return { n: id, cs: "", former: false };
  try { const p = rosterPerson_(id); if (p) return { n: p.name, cs: p.callsign || "", former: false }; } catch (e) {}
  const g = logIdNames_()[id]; if (g && g.n) return { n: g.n, cs: g.cs, former: true };
  return { n: id, cs: "", former: false };
}
function lbView_(acct) {
  if (!lbCanView_(acct)) return { ok: false, error: "The FTO leaderboards are for FTOs (Corporal and up)." };
  const cache = CacheService.getScriptCache(), ck = "lb_view_v3"; let out = null; const hit = bigGet_(ck); if (hit) { try { out = JSON.parse(hit); } catch (e) {} }
  if (!out) {
    const forms = (getConfig_().forms || []).filter(f => f.leaderboard && f.leaderboard.enabled), now = new Date(), names = {};
    const who = id => names[id] || (names[id] = lbNameOf_(id));
    out = { ok: true, at: Date.now(), forms: forms.map(f => { const months = [];
      for (let k = 0; k < 13; k++) { const d = new Date(now.getFullYear(), now.getMonth() - k, 1), c = lbCounts_(f, d.getFullYear(), d.getMonth()), ch = lbChecks_(f, d.getFullYear(), d.getMonth());
        const ids = Object.keys(Object.assign({}, c, ch)).filter(i => (c[i] || 0) || (ch[i] || 0)).sort((a, b) => (c[b] || 0) - (c[a] || 0) || (ch[b] || 0) - (ch[a] || 0));
        if (k > 1 && !ids.length) continue;
        months.push({ y: d.getFullYear(), m: d.getMonth(), total: ids.reduce((n, i) => n + (c[i] || 0), 0), checks: ids.reduce((n, i) => n + (ch[i] || 0), 0), rows: ids.map(i => Object.assign({ id: i, c: c[i] || 0, chk: ch[i] || 0 }, who(i))) }); }
      return { id: f.id, title: f.title, icon: f.icon || "📋", color: f.color || "#3498db", lbTitle: (f.leaderboard.title || f.title + " Leaderboard"), months: months }; }) };
    try { bigPut_(ck, JSON.stringify(out), 300); } catch (e) {}
  }
  return Object.assign({}, out, { me: acct.id });
}
// runs in the background: on the first check of a new month, post last month's results (once per month per form)
function lbArchiveDue_() {
  const now = new Date(), py = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear(), pm = (now.getMonth() + 11) % 12, tag = py + "-" + (pm + 1);
  (getConfig_().forms || []).forEach(f => { const lb = f.leaderboard; if (!lb || !lb.enabled || !lb.archiveWebhookId) return;
    const k = "LB_ARCH_" + f.id, last = PROPS_.getProperty(k);
    if (last === tag) return;
    if (!last) { PROPS_.setProperty(k, tag); return; }   // first time it's set up: start with the month that's running now
    try { lbArchive_(f, py, pm); PROPS_.setProperty(k, tag); try { updateLeaderboard_(f); } catch (e) {} } catch (e) {} });
}
function updateLeaderboard_(form) {
  const lb = form.leaderboard;
  const hook = webhookById_(lb.webhookId);
  if (!hook) throw new Error("leaderboard webhook not set");
  const now = new Date(), counts = lbCounts_(form, now.getFullYear(), now.getMonth()), checks = lbChecks_(form, now.getFullYear(), now.getMonth());
  const stamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "MM/dd/yyyy 'at' h:mm a");
  let desc = (lb.heading ? lb.heading + "\n" : "") + "*Last updated: " + stamp + "*\n\n";
  const sorted = Object.keys(Object.assign({}, counts, checks)).filter(i => (counts[i] || 0) || (checks[i] || 0)).sort((a, b) => (counts[b] || 0) - (counts[a] || 0) || (checks[b] || 0) - (checks[a] || 0));
  if (!sorted.length) desc += "_No submissions recorded for this month yet._";
  sorted.forEach((id, j) => {
    const medal = j === 0 ? "🥇" : j === 1 ? "🥈" : j === 2 ? "🥉" : "🔹";
    const r = lbNameOf_(id), name = r.former ? "Former FTO " + r.n : (/^\d+$/.test(id) ? "<@" + id + ">" : id), c = counts[id] || 0, ck = checks[id] || 0;
    desc += medal + " **" + name + "** — " + c + " submission" + (c === 1 ? "" : "s") + (ck ? " · " + ck + " check-off" + (ck === 1 ? "" : "s") : "") + "\n";
  });
  const payload = { content: "", allowed_mentions: { parse: [] },
    embeds: [{ title: clip_("📅 " + Utilities.formatDate(now, Session.getScriptTimeZone(), "MMMM yyyy") + " — " + (lb.title || form.title + " Leaderboard"), 256), description: clip_(desc, 4000), color: parseInt(String(form.color || "#3498db").replace("#", ""), 16) || 3447003 }] };

  const propKey = "LB_MSG_" + form.id;
  const msgId = str_(lb.messageId) || PROPS_.getProperty(propKey) || "";
  if (msgId) {
    const res = UrlFetchApp.fetch(hook.url + "/messages/" + msgId, { method: "patch", contentType: "application/json", payload: JSON.stringify(payload), muteHttpExceptions: true });
    if (res.getResponseCode() === 200) return;
    if (res.getResponseCode() !== 404) throw new Error("Discord (" + res.getResponseCode() + ")");
    // 404 = message deleted: fall through and post a fresh one
  }
  const r = discordPost_(hook.url, payload, null);
  if (!r.ok) throw new Error(r.error);
  if (r.body && r.body.id) PROPS_.setProperty(propKey, r.body.id);
  if (str_(lb.messageId)) { // the configured ID was stale: point the config at the new message
    const cfg = getConfig_();
    const f = cfg.forms.find(x => x.id === form.id);
    if (f && f.leaderboard) { f.leaderboard.messageId = r.body.id; writeConfig_(cfg, "system"); }
  }
}

// =====================================================================
// HOURS (worked out from each report's date + start/end times; nobody has to clock in)
// =====================================================================
function hoursSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(HOURS_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(HOURS_SHEET_);
    sh.appendRow(["Logged", "Week Of", "Division", "Form", "Report #", "Officer", "Discord ID", "Role", "Date", "Start", "End", "Minutes", "Hours", "Note"]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, 14).setFontWeight("bold");
    sh.getRange("G:G").setNumberFormat("@");
    sh.getRange("B:B").setNumberFormat("@");
    sh.getRange("I:K").setNumberFormat("@");
  }
  return sh;
}
function hhmm_(v) { const m = /^(\d{1,2}):?(\d{2})/.exec(str_(v)); if (!m) return null; const h = +m[1], mi = +m[2]; return h < 24 && mi < 60 ? h * 60 + mi : null; }
function ymd_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd"); }
function parseYmd_(v) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str_(v)); return m ? new Date(+m[1], +m[2] - 1, +m[3], 12) : null; }
// first day (Sunday or Monday) of the week a date falls in, as yyyy-MM-dd
function weekOf_(date, weekStart) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  d.setDate(d.getDate() - ((d.getDay() - (weekStart || 0) + 7) % 7));
  return ymd_(d);
}
function hoursFmt_(min) { const h = Math.floor(min / 60), m = Math.round(min % 60); return !h ? m + "m" : h + "h" + (m ? " " + (m < 10 ? "0" : "") + m + "m" : ""); }
// "L-104 | Duzen (1234...)" ; "Smith (5678...)" -> [{name, id}]
function peopleIn_(v) {
  return str_(v).split(";").map(x => x.trim()).filter(Boolean).map(x => {
    const m = /^(.*?)\s*\((\d{15,21})\)\s*$/.exec(x);
    if (m) return { name: m[1].trim(), id: m[2] };
    if (/^\d{15,21}$/.test(x)) return { name: "", id: x };
    return { name: x, id: "" };
  });
}
function logHours_(form, values) {
  const h = form.hours, cfg = getConfig_();
  const ws = cfg.settings.hours ? cfg.settings.hours.weekStart : 1;
  const start = hhmm_(values[h.startField]), end = hhmm_(values[h.endField]);
  if (start == null || end == null) return { problem: "hours not counted: the " + (start == null ? "start" : "end") + " time is missing" };
  let minutes = end - start;
  if (minutes < 0) minutes += 24 * 60;        // shift ran past midnight
  if (!minutes) return { problem: "hours not counted: start and end time are the same" };
  const day = parseYmd_(values[h.dateField]) || new Date();
  const week = weekOf_(day, ws);
  const caseF = allFields_(form).find(f => f.type === "case_number");
  const reportNo = caseF ? str_(values[caseF.id]) : "";
  const seen = {}, rows = [];
  (h.people || []).forEach(fid => {
    const fd = allFields_(form).find(f => f.id === fid);
    peopleIn_(values[fid]).forEach(p => {
      const key = p.id || p.name.toLowerCase();
      if (!key || seen[key]) return;
      seen[key] = 1;
      rows.push([new Date(), "'" + week, form.title, form.id, cellSafe_(reportNo), cellSafe_(p.name), p.id ? "'" + p.id : "", fd ? cleanLabel_(fd.label) : fid,
        "'" + ymd_(day), "'" + str_(values[h.startField]), "'" + str_(values[h.endField]), minutes, Math.round(minutes / 6) / 10, minutes > 12 * 60 ? "Long shift - check times" : ""]);
    });
  });
  if (!rows.length) return { problem: "hours not counted: nobody was picked in the officer boxes" };
  const sh = hoursSheet_();
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  return { rows: rows.length };
}
// Totals for one week: { week, weeks:[...], divisions:[{form, title, officers:[{name,id,minutes,reports}]}] }
function hoursSummary_(week) {
  const cfg = getConfig_(), ws = cfg.settings.hours ? cfg.settings.hours.weekStart : 1;
  const data = hoursSheet_().getDataRange().getValues();
  const weeks = {}, div = {};
  week = week || weekOf_(new Date(), ws);
  for (let i = 1; i < data.length; i++) {
    const r = data[i], wk = str_(r[1]).replace(/^'/, "");
    if (!wk) continue;
    weeks[wk] = 1;
    if (wk !== week) continue;
    const fid = str_(r[3]), id = str_(r[6]).replace(/^'/, ""), name = str_(r[5]);
    const key = id || name.toLowerCase();
    const d = div[fid] || (div[fid] = { form: fid, title: str_(r[2]), officers: {} });
    const o = d.officers[key] || (d.officers[key] = { name: name, id: id, minutes: 0, reports: 0 });
    o.minutes += Number(r[11]) || 0; o.reports++;
    if (name) o.name = name;
  }
  weeks[weekOf_(new Date(), ws)] = 1;
  const order = cfg.forms.map(f => f.id);
  return { week: week, weekStart: ws, weeks: Object.keys(weeks).sort().reverse(),
    divisions: Object.keys(div).sort((a, b) => order.indexOf(a) - order.indexOf(b)).map(k => {
      const d = div[k]; const f = cfg.forms.find(x => x.id === k);
      return { form: k, title: f ? f.title : d.title, icon: f ? f.icon || "" : "", officers: Object.keys(d.officers).map(x => d.officers[x]).sort((a, b) => b.minutes - a.minutes) };
    }) };
}
// One Discord message per week, edited as reports come in; a new week starts a new message.
function updateHoursBoard_(cfg) {
  const hs = cfg.settings.hours || {};
  const hook = webhookById_(hs.webhookId);
  if (!hook) throw new Error("hours board webhook not set");
  const sum = hoursSummary_();
  const wk = parseYmd_(sum.week), endD = new Date(wk.getTime()); endD.setDate(endD.getDate() + 6);
  const tz = Session.getScriptTimeZone(), fmt = d => Utilities.formatDate(d, tz, "MMM d");
  const fields = [];
  let grand = 0;
  sum.divisions.forEach(d => {
    const mins = d.officers.reduce((n, o) => n + o.minutes, 0); grand += mins;
    const lines = d.officers.map((o, j) => {
      const medal = j === 0 ? "🥇" : j === 1 ? "🥈" : j === 2 ? "🥉" : "▫️";
      const cs = o.name.indexOf("|") !== -1 ? "`" + o.name.split("|")[0].trim() + "` " : "";
      const who = o.id ? cs + "<@" + o.id + ">" : "**" + o.name + "**";
      return medal + " " + who + " — **" + hoursFmt_(o.minutes) + "** · " + o.reports + " report" + (o.reports === 1 ? "" : "s");
    });
    addListFields_(fields, (d.icon ? d.icon + " " : "") + (d.title.replace(/\s*(flight|incident)?\s*report\s*$/i, "").trim() || d.title).toUpperCase() + "  ·  " + hoursFmt_(mins), lines);
  });
  const stamp = Utilities.formatDate(new Date(), tz, "MM/dd/yyyy 'at' h:mm a");
  const embed = { title: clip_(hs.title || "LSPD Weekly Hours", 200) + "  ·  " + fmt(wk) + " – " + fmt(endD), color: 0x22d3ee,
    description: "Hours from filed reports (start → end time).\nTotal this week: **" + hoursFmt_(grand) + "**\n*Last updated: " + stamp + "*",
    fields: fields.slice(0, 25) };
  if (!fields.length) embed.description += "\n\n_No hours logged this week yet._";
  const payload = { content: "", allowed_mentions: { parse: [] }, embeds: [embed] };
  const msgId = PROPS_.getProperty("HOURS_MSG") || "", msgWeek = PROPS_.getProperty("HOURS_WEEK") || "";
  if (msgId && msgWeek === sum.week) {
    const th = PROPS_.getProperty("HOURS_THREAD") || "";
    const res = UrlFetchApp.fetch(hook.url + "/messages/" + msgId + (th ? "?thread_id=" + th : ""), { method: "patch", contentType: "application/json", payload: JSON.stringify(payload), muteHttpExceptions: true });
    if (res.getResponseCode() === 200) return;
    if (res.getResponseCode() !== 404) throw new Error("Discord (" + res.getResponseCode() + ")");
  }
  if (hook.kind !== "text") payload.thread_name = clip_(embed.title, 100);    // forum: a new thread each week
  const r = discordPost_(hook.url, payload, null);
  if (!r.ok) throw new Error(r.error);
  if (r.body && r.body.id) { PROPS_.setProperty("HOURS_MSG", r.body.id); PROPS_.setProperty("HOURS_WEEK", sum.week); PROPS_.setProperty("HOURS_THREAD", hook.kind !== "text" && r.body.channel_id ? r.body.channel_id : ""); }
}

// =====================================================================
// TRAINING PROGRESSION (one or more programs: people from a roster tab; requirements credited by reports or by an admin)
//   "cpl"     = CPL → SGT (settings.promo, kept for older setups)
//   others    = settings.programs[]  (e.g. "onboard" = Onboarding)
// =====================================================================
const PROMO_DEFAULT_ = {
  id: "cpl", noun: "Corporal", on: true, title: "CPL → SGT", subtitle: "Corporal requirements for promotion to Sergeant. Progress updates automatically when a report is filed.",
  rosterTabId: null, rosterTabName: "FTO - Roster", col: "C", match: "L-5##", allRows: false, tigDays: 14, tigCol: "G", tigTabId: null, tigTabName: "LSPD Personnel Roster",
  tasks: [
    { id: "gomWitness", title: "Witness a Global Operation Manual Training", need: 1, desc: "Sit in on a GOM training hosted by a SGT+.", sources: [{ form: "suptask", person: "stCpl", field: "stTask", value: "Witness a Global Operation Manual Training" }, { form: "gomtraining", person: "gtWitness", field: "", value: "" }] },
    { id: "gomLead", title: "Lead a GOM Training with a SGT+ hosting", need: 1, desc: "Run the training while a SGT+ hosts and observes.", sources: [{ form: "suptask", person: "stCpl", field: "stTask", value: "Lead a GOM Training with a SGT+ hosting" }, { form: "gomtraining", person: "gtInstructor", field: "gtSupervisor", value: "" }] },
    { id: "gomSolo", title: "Complete GOM Trainings on their own", need: 2, freshDays: 21, desc: "Host and complete the training without a SGT+. Only the last 21 days count.", sources: [{ form: "suptask", person: "stCpl", field: "stTask", value: "Complete a GOM Training on their own" }, { form: "gomtraining", person: "gtInstructor", field: "gtSupervisor", value: "", op: "empty" }] },
    { id: "witness71", title: "Witness a SGT+ handle a 10-71 request", need: 3, freshDays: 21, desc: "Observe a SGT+ respond to a supervisor (71) request. Only the last 21 days count.", sources: [{ form: "suptask", person: "stCpl", field: "stTask", value: "Witness a SGT+ handle a 71 request" }] },
    { id: "supervisorRa", title: "Supervisor Ride-Along with a SGM+", need: 1, desc: "Final step: only after the 14-day time in grade and every other requirement.", final: true, sources: [{ form: "suptask", person: "stCpl", field: "stTask", value: "Supervisor Ride-Along with a SGM+" }] }
  ]
};
const ONBOARD_DEFAULT_ = {
  id: "onboard", noun: "Officer", on: true, title: "Onboarding", subtitle: "New officers' first steps. Boxes tick themselves when the Basic Training log or the Academy Evaluation is filed.",
  rosterTabId: null, rosterTabName: "Onboarding", col: "A", match: "L-8##", allRows: true, tigDays: 0, tigCol: "G", tigTabId: null, tigTabName: "",
  deadlineDays: 14, warnDays: 4, ext: { task: "bpa", window: 4, days: 5 },   // 14 days from joining; Basic Training done in the last 4 days -> 5 more days
  tasks: [
    { id: "bpa", title: "Basic Training - BPA", need: 1, desc: "Complete Basic Training (BPA): the Global Operation Manual training.", sources: [{ form: "bpalog", person: "bpTrainee", field: "bpResult", value: "Passed" }, { form: "gomtraining", person: "gtTrainees.trainee", field: "gtCompleted", value: "Yes" }] },
    { id: "academyRa", title: "Academy in-depth RA", need: 1, desc: "Ride-along covered by the Academy Evaluation.", sources: [{ form: "academy", person: "traineeCallsign", field: "", value: "" }, { form: "academy", person: "traineeDiscordId", field: "", value: "" }] }
  ]
};
function cleanPromo_(p, dflt, id) {
  dflt = dflt || PROMO_DEFAULT_;
  if (!p) return JSON.parse(JSON.stringify(dflt));
  const out = {
    id: id || dflt.id, noun: clip_(str_(p.noun) || dflt.noun || "Person", 30),
    on: p.on !== false, title: clip_(str_(p.title) && str_(p.title) !== "SGT Promotion Tracker" ? str_(p.title) : dflt.title, 80), subtitle: clip_(str_(p.subtitle), 300),
    rosterTabId: p.rosterTabId != null && p.rosterTabId !== "" && isFinite(Number(p.rosterTabId)) ? Number(p.rosterTabId) : null,
    rosterTabName: String(p.rosterTabName || "").substring(0, 100),
    col: /^[A-Za-z]{1,2}$/.test(str_(p.col)) ? str_(p.col).toUpperCase() : "",
    match: clip_(str_(p.match), 40), allRows: !!p.allRows, tigDays: Math.max(0, Math.min(365, parseInt(p.tigDays, 10) || 0)),
    tigCol: /^[A-Za-z]{1,2}$/.test(str_(p.tigCol)) ? str_(p.tigCol).toUpperCase() : "",
    tigTabId: p.tigTabId != null && p.tigTabId !== "" && isFinite(Number(p.tigTabId)) ? Number(p.tigTabId) : null,
    tigTabName: String(p.tigTabName == null ? (dflt.tigTabName || "") : p.tigTabName).substring(0, 100),
    deadlineDays: Math.max(0, Math.min(365, parseInt(p.deadlineDays == null ? dflt.deadlineDays : p.deadlineDays, 10) || 0)),
    warnDays: Math.max(0, Math.min(60, parseInt(p.warnDays == null ? (dflt.warnDays == null ? 4 : dflt.warnDays) : p.warnDays, 10) || 0)),
    ext: (() => { const e = p.ext === undefined ? dflt.ext : p.ext; return e && str_(e.task) ? { task: str_(e.task), window: Math.max(0, Math.min(60, parseInt(e.window, 10) || 0)), days: Math.max(0, Math.min(60, parseInt(e.days, 10) || 0)) } : null; })(),
    tasks: []
  };
  const ids = {};
  (p.tasks || []).slice(0, 12).forEach(t => {
    const tid = str_(t.id);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(tid) || ids[tid]) throw new Error(out.title + ": every requirement needs its own ID (letters/numbers).");
    ids[tid] = 1;
    if (!str_(t.title)) throw new Error(out.title + ": a requirement has no title.");
    const fd = t.freshDays == null ? ((dflt.tasks || []).find(x => x.id === tid) || {}).freshDays : t.freshDays;   // "only the last N days count"
    out.tasks.push({ id: tid, title: clip_(str_(t.title), 120), desc: clip_(str_(t.desc), 300), need: Math.max(1, Math.min(50, parseInt(t.need, 10) || 1)), final: !!t.final,
      freshDays: Math.max(0, Math.min(365, parseInt(fd, 10) || 0)),
      sources: (t.sources || []).slice(0, 6).map(x => ({ form: str_(x.form), person: str_(x.person), field: str_(x.field), value: clip_(str_(x.value), 120), op: x.op === "empty" ? "empty" : "" })).filter(x => x.form && x.person) });
  });
  return out;
}
function onboardFix_(p) {          // Onboarding: callsigns in A, join date in G, only L-8##, 14-day deadline (unless set otherwise)
  if (p && p.id === "onboard") {
    if (!p.col) p.col = "A"; if (!p.match) p.match = "L-8##"; if (!p.tigCol) p.tigCol = "G";
    if (p.deadlineDays == null) p.deadlineDays = 14; if (p.warnDays == null) p.warnDays = 4; if (p.ext === undefined) p.ext = { task: "bpa", window: 4, days: 5 };
  }
  return p;
}
function cleanPrograms_(list) {
  const out = [], seen = { cpl: 1 };
  list = Array.isArray(list) ? list.slice() : [ONBOARD_DEFAULT_];
  if (!list.some(p => p && str_(p.id).toLowerCase() === "onboard")) list.unshift(ONBOARD_DEFAULT_);   // Onboarding is always there (turn it off instead of deleting)
  (Array.isArray(list) ? list : [ONBOARD_DEFAULT_]).slice(0, 8).forEach(p => {
    const id = str_(p && p.id).toLowerCase();
    if (!/^[a-z][a-z0-9-]{1,20}$/.test(id) || seen[id]) throw new Error("Training Progression: each program needs its own short ID (letters, numbers, dashes).");
    seen[id] = 1;
    out.push(onboardFix_(cleanPromo_(p, id === "onboard" ? ONBOARD_DEFAULT_ : Object.assign({}, ONBOARD_DEFAULT_, { title: "New program", tasks: [] }), id)));
  });
  return out;
}
// every program, CPL first
// saved setups made before the GOM Training form get its sources added (once a source for that form exists it's left alone)
function addDefaultSources_(p, dflt) {
  (p.tasks || []).forEach(t => {
    const d = (dflt.tasks || []).find(x => x.id === t.id); if (!d) return;
    (d.sources || []).forEach(ds => { if (!(t.sources || []).some(x => x.form === ds.form)) t.sources = (t.sources || []).concat([Object.assign({}, ds)]); });
  });
  return p;
}
function programs_(cfg) {
  const s = (cfg || getConfig_()).settings || {};
  const cpl = Object.assign({}, PROMO_DEFAULT_, s.promo || {}, { id: "cpl" });
  if (cpl.title === "SGT Promotion Tracker") cpl.title = PROMO_DEFAULT_.title;
  if (!cpl.noun) cpl.noun = "Corporal";
  cpl.tasks = (cpl.tasks || []).map(t => t.freshDays == null && (PROMO_DEFAULT_.tasks.find(x => x.id === t.id) || {}).freshDays ? Object.assign({}, t, { freshDays: PROMO_DEFAULT_.tasks.find(x => x.id === t.id).freshDays }) : t);
  if (s.promo && !s.promo.col && s.promo.match) cpl.col = "C";
  const more = (Array.isArray(s.programs) ? s.programs : []).map(p => Object.assign({}, p));
  if (!more.some(p => p.id === "onboard")) more.unshift(JSON.parse(JSON.stringify(ONBOARD_DEFAULT_)));
  if (more.length && more[0].id === "onboard" && !(more[0].tasks || []).length) more[0].tasks = JSON.parse(JSON.stringify(ONBOARD_DEFAULT_.tasks));
  addDefaultSources_(cpl, PROMO_DEFAULT_);
  return [cpl].concat(more.map(onboardFix_).map(p => p.id === "onboard" ? addDefaultSources_(p, ONBOARD_DEFAULT_) : p));
}
function promoCfg_(cfg, pid) {
  const all = programs_(cfg);
  return all.find(p => p.id === (pid || "cpl")) || all[0];
}
const progId_ = pid => (pid && pid !== "cpl" ? pid : "cpl");
const taskKey_ = (pid, tid) => progId_(pid) === "cpl" ? tid : pid + ":" + tid;          // CPL keeps plain IDs (older sheets)
const metaType_ = (pid, type) => progId_(pid) === "cpl" ? type : type + ":" + pid;      // "since" / "seen" per program
function promoSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(PROMO_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(PROMO_SHEET_);
    sh.appendRow(["Entry", "Logged", "Type", "Key", "Callsign", "Name", "Task", "Count", "Form", "Report #", "Date", "Note", "By", "Removed"]);
    sh.setFrozenRows(1); sh.getRange(1, 1, 1, 14).setFontWeight("bold"); sh.getRange("D:D").setNumberFormat("@"); sh.getRange("K:K").setNumberFormat("@");
  }
  return sh;
}
function promoClearCache_() {
  try { CacheService.getScriptCache().removeAll(programs_().map(p => "promo_view_" + p.id).concat(["promo_view"])); } catch (e) {}
}
function promoRebuild_() { programs_().forEach(p => { try { if (p.on) promoView_(false, p.id); } catch (e) {} }); }
function promoAppend_(list) {
  const rows = list.map(e => [Utilities.getUuid().slice(0, 8), new Date(), e.type, "'" + e.c.key, e.c.callsign, cellSafe_(e.c.name), e.task, e.count || 0, e.form || "", cellSafe_(e.report || ""), e.date ? "'" + e.date : "", cellSafe_(e.note || ""), e.by || "", ""]);
  if (!rows.length) return;
  const sh = promoSheet_();
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  promoClearCache_();
}
// "L-5##" -> /^L5\d\d$/ (letters/digits only, so "L-501", "L501" and "l 501" all match)
// "L-5##" (any 5xx), or a list: "L-401, L-402, L-403" / "L-40#, L-41#"
function promoRe_(pattern) {
  const one = x => str_(x).toUpperCase().replace(/[^A-Z0-9#*]/g, "").replace(/#/g, "\\d").replace(/\*/g, "[A-Z0-9]*");
  const parts = str_(pattern).split(/[,;\s]+/).map(one).filter(Boolean);
  return new RegExp("^(?:" + (parts.length ? parts.join("|") : "") + ")$");
}
function promoTabId_(pc, which) {
  const id = which === "tig" ? pc.tigTabId : pc.rosterTabId, name = which === "tig" ? pc.tigTabName : pc.rosterTabName;
  if (id != null) return id;
  if (!str_(name)) return null;
  const want = str_(name).toLowerCase();
  const sheets = rosterBook_().getSheets();
  const sh = sheets.find(x => x.getName() === name) || sheets.find(x => x.getName().trim().toLowerCase() === want) ||
    (which !== "tig" && sheets.find(x => x.getName().toLowerCase().indexOf(want.replace(/s$/, "")) !== -1));   // "Onboarding" also finds "Onboarding - Roster"
  return sh ? sh.getSheetId() : null;
}
// People in a program: [{ key, callsign, name, id, tigRaw }]
function promoCandidates_(fresh, pid) {
  const pc = promoCfg_(null, pid);
  const tabId = promoTabId_(pc);
  if (tabId == null) return { error: "Roster tab \"" + pc.rosterTabName + "\" not found in the roster sheet.", list: [] };
  // time in grade: a column on another tab (e.g. LSPD Personnel Roster col G), matched by Discord ID / callsign / name
  const tigTab = pc.tigCol ? promoTabId_(pc, "tig") : null;
  const ownTab = pc.tigTabId == null && !str_(pc.tigTabName);
  const sameTab = !!pc.tigCol && (ownTab || tigTab === tabId);
  const cols = [pc.col].concat(sameTab ? [pc.tigCol] : []).filter((x, i, a) => x && a.indexOf(x) === i).sort();
  const tab = getRosterTab_(tabId, !!fresh, cols, false, !!pc.allRows);
  let tigPeople = [];
  if (pc.tigCol && !sameTab && tigTab != null) { try { tigPeople = getRosterTab_(tigTab, !!fresh, [pc.tigCol]).people || []; } catch (e) {} }
  const re = str_(pc.match) ? promoRe_(pc.match) : null, list = [], seen = {};
  (tab.people || []).forEach(p => {
    // callsign: the chosen column, else the "L-801 | Name" prefix the roster already gives
    let cs = pc.col ? str_(p.more && p.more[pc.col]) : "";
    if (!cs && p.name.indexOf("|") !== -1) cs = p.name.split("|")[0].trim();
    if (re && (!cs || !re.test(cs.toUpperCase().replace(/[^A-Z0-9]/g, "")))) return;
    const name = p.name.indexOf("|") !== -1 ? p.name.split("|").slice(1).join("|").trim() : (cs ? p.name.replace(cs, "").trim() : p.name);
    const key = p.id || (cs ? "CS:" + callKey_(cs) : "NM:" + nameKey_(name || p.name));
    if (seen[key]) return; seen[key] = 1;
    let tigRaw = sameTab ? str_(p.more && p.more[pc.tigCol]) : "";
    if (!sameTab && tigPeople.length) {
      const ck = callKey_(cs), nk = nameKey_(name || p.name);
      const m = (p.id && tigPeople.find(x => x.id === p.id)) || (ck && tigPeople.find(x => callKey_(x.name) === ck)) || (nk && tigPeople.find(x => nameKey_(x.name) === nk));
      if (m) tigRaw = str_(m.more && m.more[pc.tigCol]);
    }
    list.push({ key: key, callsign: cs, name: name || p.name, id: p.id || "", tigRaw: tigRaw });
  });
  list.sort((a, b) => (a.callsign || "~").localeCompare(b.callsign || "~", undefined, { numeric: true }) || a.name.localeCompare(b.name));
  return { error: tab.error || "", list: list, tab: tab.tab };
}
function promoFind_(key, pid) {
  const c = promoCandidates_(false, pid).list.find(x => x.key === str_(key));
  if (!c) throw new Error("That person isn't on the roster tab any more.");
  return c;
}
function promoTask_(id, pid) {
  const t = promoCfg_(null, pid).tasks.find(x => x.id === str_(id));
  if (!t) throw new Error("Unknown requirement.");
  return t;
}
// Same person? "A. Ramirez" = "Alex Ramirez" = "a ramirez" (same last name and first initial)
function sameName_(a, b) {
  const x = nameKey_(a), y = nameKey_(b);
  if (!x || !y) return true;
  if (x === y) return true;
  const xs = x.split(" "), ys = y.split(" ");
  return xs[xs.length - 1] === ys[ys.length - 1] && xs[0][0] === ys[0][0];
}
// Whose record is this Promotion Log row? A spot (callsign) can change hands: when someone leaves the roster
// and a new person takes their callsign, the old person's check marks must NOT carry over to the new person.
//  - a row saved under a Discord ID belongs to whoever has that ID now
//  - a row saved under a callsign / name (no Discord ID on the roster) belongs to that spot only if the name matches
//  - an old row whose Discord ID is gone moves to a callsign only when it's the same person (their ID was added/changed)
// Returns the candidate's key, or "" when the row belongs to someone no longer on the roster.
function promoOwner_(r, list) {
  const k = str_(r[3]).replace(/^'/, ""), nm = str_(r[5]), byId = !/^(CS|NM):/.test(k);
  const exact = list.find(c => c.key === k);
  if (exact && (byId || sameName_(nm, exact.name))) return k;
  const ck = callKey_(str_(r[4]));
  const c = ck && nameKey_(nm) && list.find(x => x.callsign && callKey_(x.callsign) === ck && nameKey_(x.name) && sameName_(nm, x.name));
  return c ? c.key : "";
}
// remember the first day each person showed up (used for time in grade when no date is set)
function promoSync_() {
  const data = promoSheet_().getDataRange().getValues(), add = [];
  programs_().forEach(pc => {
    if (!pc.on || !pc.tigDays) return;
    const cands = promoCandidates_(false, pc.id).list;
    const have = {}, tS = metaType_(pc.id, "since"), tN = metaType_(pc.id, "seen");
    for (let i = 1; i < data.length; i++) if (data[i][2] === tS || data[i][2] === tN) { const k = promoOwner_(data[i], cands); if (k) have[k] = 1; }
    cands.filter(c => !have[c.key]).forEach(c => add.push({ type: tN, c: c, task: "", date: ymd_(new Date()), by: "system" }));
  });
  if (add.length) withLock_(() => { promoAppend_(add); return { ok: true }; });
}
// A filed report -> credits for every person named in the right box of a matching report, in every program
function promoFromReport_(cfg, form, values, repeaters) {
  repeaters = repeaters || {};
  // "trainees.trainee" = every row of list "trainees", column "trainee"
  const personVals = path => path.indexOf(".") === -1 ? [values[path]] : (repeaters[path.split(".")[0]] || []).map(r => r[path.split(".")[1]]).filter(Boolean);
  const caseF = allFields_(form).find(f => f.type === "case_number");
  const reportNo = caseF ? str_(values[caseF.id]) : "";
  const out = [], missed = [];
  // the report's result ("Completed: No", "Final Result: FAILED", "Needs retake", "Half Way Completed"):
  // the person being evaluated is NOT checked off, but the report is kept in their record marked with that result
  const outF = allFields_(form).find(f => f.type === "select" && /complete|result|status|outcome|pass|evaluation/i.test(f.label || ""));
  const outVal = outF ? str_(values[outF.id]).replace(/^[-–•\s]+/, "") : "";
  const failed = !!outVal && FAIL_RE_.test(outVal);
  const evaluated = src => src.field ? src.field === (outF && outF.id) : TRAINEE_RE_.test(src.person + " " + fieldLabel_(form, src.person));
  programs_(cfg).forEach(pc => {
    if (!pc.on) return;
    const hits = [];
    (pc.tasks || []).forEach(t => (t.sources || []).forEach(src => {
      if (src.form !== form.id) return;
      if (failed && evaluated(src)) { hits.push({ t: t, src: src, fail: true }); return; }
      if (src.field) {
        const v = str_(values[src.field]).toLowerCase(), want = str_(src.value).toLowerCase();
        if (src.op === "empty") { if (v) return; }                       // e.g. counts only when nobody supervised
        else if (want ? v.indexOf(want) === -1 : !v) return;
      }
      hits.push({ t: t, src: src });
    }));
    if (!hits.length) return;
    const cr = promoCandidates_(false, pc.id), cands = cr.list, done = {};
    const tabId = cr.error ? null : promoTabId_(pc);
    // only warn when the name box picks from this program's own roster tab (so a miss really is a mistake)
    const linked = hits.some(h => {
      let f = allFields_(form).find(x => x.id === h.src.person);
      if (!f && h.src.person.indexOf(".") !== -1) { const b = (form.blocks || []).find(x => x.id === h.src.person.split(".")[0]); f = b && (b.columns || []).find(c => c.id === h.src.person.split(".")[1]); }
      return f && tabId != null && Number(f.rosterTabId) === Number(tabId);
    });
    let any = false;
    hits.forEach(h => {
      personVals(h.src.person).forEach(pv => peopleIn_(pv).forEach(p => {
        const ck = callKey_(p.name), nk = nameKey_(p.name);
        const c = (p.id && cands.find(x => x.id === p.id)) || (ck && cands.find(x => x.callsign && callKey_(x.callsign) === ck)) || (nk && cands.find(x => nameKey_(x.name) === nk));
        if (!c) return;
        any = true;
        if (done[c.key + h.t.id]) return;
        done[c.key + h.t.id] = 1;
        out.push({ type: h.fail ? "fail" : "credit", c: c, task: taskKey_(pc.id, h.t.id), count: h.fail ? 0 : 1, form: form.id, report: reportNo, date: ymd_(parseYmd_(firstDate_(form, values)) || new Date()), by: "report",
          note: h.fail ? (/^no\b/i.test(outVal) ? "Not Complete" : clip_(outVal, 60)) : "" });
      }));
    });
    if (!any && linked) missed.push(pc.title);
  });
  if (out.length) promoAppend_(out);
  return { credited: out.length, problem: !out.length && missed.length ? "training progression (" + missed.join(", ") + "): nobody picked is on that roster tab, so nothing was checked off" : "" };
}
const FAIL_RE_ = /fail|not\s*complete|incomplete|unfinished|half|partial|retake|redo|^no\b|denied|terminat|reject|did\s*not|didn't|unsat/i;
const TRAINEE_RE_ = /trainee|student|cadet|recruit|onboard|candidate/i;
function fieldLabel_(form, path) {
  const p = String(path || ""), f = allFields_(form).find(x => x.id === p);
  if (f) return f.label || "";
  const b = (form.blocks || []).find(x => x.id === p.split(".")[0]), c = b && (b.columns || []).find(x => x.id === p.split(".")[1]);
  return (b ? (b.title || "") + " " : "") + (c ? c.label || "" : "");
}
function firstDate_(form, values) { const f = allFields_(form).find(x => x.type === "date"); return f ? values[f.id] : ""; }
// Everything a progression page shows. admin=true adds entry IDs + notes for editing.
function promoView_(admin, pid) {
  pid = progId_(pid);
  const cache = CacheService.getScriptCache(), ck = "promo_view_" + pid;
  if (!admin) { const hit = cache.get(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const cfg = getConfig_(), pc = promoCfg_(cfg, pid);
  const base = { id: pc.id, noun: pc.noun || "Person", on: pc.on, title: pc.title, subtitle: pc.subtitle, tigDays: pc.tigDays,
    deadlineDays: pc.deadlineDays || 0, warnDays: pc.warnDays || 0, ext: pc.ext || null,
    showTig: !!(pc.tigDays || pc.tigCol), tigLabel: pc.id === "cpl" ? "TIG" : "Joined",
    tasks: (pc.tasks || []).map(t => ({ id: t.id, title: t.title, desc: t.desc, need: t.need, final: t.final, freshDays: t.freshDays || 0 })) };
  if (!pc.on && !admin) return base;
  const cr = promoCandidates_(false, pid);
  const data = promoSheet_().getDataRange().getValues();
  const byKey = {}, since = {}, seen = {}, excused = {};
  const tS = metaType_(pid, "since"), tN = metaType_(pid, "seen");
  const mine = {}; (pc.tasks || []).forEach(t => mine[taskKey_(pid, t.id)] = t.id);
  const keyFor = r => promoOwner_(r, cr.list) || "gone:" + str_(r[3]);   // someone who left: their records stay in the sheet but go to nobody
  for (let i = 1; i < data.length; i++) {
    const r = data[i], type = str_(r[2]);
    if (type === tS) since[keyFor(r)] = str_(r[10]).replace(/^'/, "");
    else if (type === tN) { const k = keyFor(r); if (!seen[k]) seen[k] = str_(r[10]).replace(/^'/, ""); }
    else if ((type === "excuse" || type === "unexcuse") && mine[str_(r[6])]) excused[keyFor(r) + "|" + mine[str_(r[6])]] = type === "excuse";
    else if ((type === "credit" || type === "fail") && !str_(r[13]) && mine[str_(r[6])]) {
      const k = keyFor(r), fail = type === "fail";
      (byKey[k] = byKey[k] || []).push({ entry: str_(r[0]), task: mine[str_(r[6])], count: fail ? 0 : Number(r[7]) || 1, form: str_(r[8]), report: str_(r[9]), date: str_(r[10]).replace(/^'/, ""), by: str_(r[12]),
        note: admin && !fail ? str_(r[11]) : "", failed: fail ? str_(r[11]) || "Not complete" : "" });
    }
  }
  const forms = {}; cfg.forms.forEach(f => forms[f.id] = f.title);
  const today = parseYmd_(ymd_(new Date()));
  base.error = cr.error;
  base.candidates = cr.list.map(c => {
    const credits = byKey[c.key] || [];
    let sinceDate = since[c.key] || "", sinceSrc = sinceDate ? "set" : "";
    if (!sinceDate && c.tigRaw) {
      if (/^\d{1,4}$/.test(c.tigRaw.trim())) { const d = new Date(today.getTime() - Number(c.tigRaw) * 864e5); sinceDate = ymd_(d); sinceSrc = "roster"; }   // a day count
      else { const d = new Date(c.tigRaw); if (!isNaN(d)) { sinceDate = ymd_(d); sinceSrc = "roster"; } }               // a date
    }
    if (!sinceDate && seen[c.key]) { sinceDate = seen[c.key]; sinceSrc = "first seen"; }
    const tig = sinceDate ? Math.max(0, Math.round((today - parseYmd_(sinceDate)) / 864e5)) : null;
    const tasks = {};
    (pc.tasks || []).forEach(t => {
      const items = credits.filter(x => x.task === t.id).sort((a, b) => a.date < b.date ? -1 : 1);
      // "only the last N days count": older completions stay in the record but don't count (and can expire)
      const cutoff = t.freshDays ? today.getTime() - t.freshDays * 864e5 : null;
      const isOld = x => cutoff != null && (!parseYmd_(x.date) || parseYmd_(x.date).getTime() < cutoff);
      const count = items.reduce((n, x) => n + (isOld(x) ? 0 : x.count), 0);
      tasks[t.id] = { count: count, need: t.need, done: count >= t.need || !!excused[c.key + "|" + t.id], excused: !!excused[c.key + "|" + t.id],
        items: items.map(x => ({ entry: admin ? x.entry : undefined, date: x.date, count: x.count, source: x.form ? (forms[x.form] || x.form) : "Added by admin", report: x.report, note: x.note || undefined, failed: x.failed || undefined, expired: !x.failed && isOld(x) || undefined })) };
    });
    const others = (pc.tasks || []).filter(t => !t.final).every(t => tasks[t.id].done);
    const tigOk = !pc.tigDays || (tig != null && tig >= pc.tigDays);
    (pc.tasks || []).filter(t => t.final).forEach(t => { tasks[t.id].locked = !(others && tigOk); });
    const doneN = (pc.tasks || []).filter(t => tasks[t.id].done).length;
    const complete = doneN === (pc.tasks || []).length && (pc.tasks || []).length > 0;
    // deadline: N days from the start date; finishing the "extension" requirement in the last few days buys extra days from that date
    let dl = null;
    if (pc.deadlineDays && sinceDate) {
      let end = parseYmd_(sinceDate).getTime() + pc.deadlineDays * 864e5, extended = false;
      const ex = pc.ext && tasks[pc.ext.task];
      const passed = ex ? ex.items.filter(x => !x.failed) : [];
      if (ex && ex.done && passed.length) {
        const need = Math.max(1, ex.need || 1), at = passed[Math.min(need, passed.length) - 1].date;
        const t = at && parseYmd_(at) ? parseYmd_(at).getTime() : null;
        if (t != null && t >= end - pc.ext.window * 864e5 && t <= end && t + pc.ext.days * 864e5 > end) { end = t + pc.ext.days * 864e5; extended = true; }
      }
      const left = Math.round((end - today.getTime()) / 864e5);
      dl = { date: ymd_(new Date(end)), left: left, extended: extended,
        state: complete ? "done" : left <= 0 ? "over" : left <= (pc.warnDays || 0) ? "warn" : "ok" };
    }
    return { key: admin ? c.key : undefined, callsign: c.callsign, name: c.name, since: sinceDate, sinceSrc: admin ? sinceSrc : undefined, tig: pc.tigDays || pc.tigCol ? tig : null, tigOk: tigOk,
      tasks: tasks, done: doneN, total: (pc.tasks || []).length, complete: complete, deadline: dl };
  });
  base.updated = new Date().toISOString();
  if (!admin) { const js = JSON.stringify(base); if (js.length < 95000) cache.put(ck, js, 1200); }   // 20 min; cleared whenever a completion changes, rebuilt every 10 min
  return base;
}

// ---- Classic Discord layout ----
//   Instructor | Trainee | Session Date      (people with their @mention, then dates)
//   Evaluation Status: • ✅ - PASSED
//   📘 HEADING            **Label:** value   (fields under a heading text block)
//   📘 CHECKLIST          ✅ `item` / ❌ `item`
//   📝 Notes              > text
// "Text report" Discord layout: one code block per card with [ SECTION ] headings, a rule and lined-up answers.
// Boxes left blank are skipped. Links can't be clicked inside a code block, so they're listed under it.
function logSections_(form, values, checklists, repeaters) {
  const S = form.std || {}, secs = [], links = [];
  const sec = t => { let s = secs.find(x => x.title === t); if (!s) { s = { title: t, rows: [], items: [], text: "" }; secs.push(s); } return s; };
  const clean = t => String(t).replace(/```/g, "'''").replace(/\r/g, "");
  const noId = v => v.split(";").map(x => x.replace(/\s*\(\d{15,21}\)\s*$/, "").trim()).filter(Boolean).join(", ");
  const url = (label, v) => clean(v).replace(/https?:\/\/[^\s<>]+/gi, u => { links.push({ label: label, url: u }); return "link below"; });
  const lab = f => String(f.label || f.id).replace(/[:：]\s*$/, "").trim();
  const START = "REPORT INFORMATION";
  let head = START, cur = START;
  (form.blocks || []).forEach(b => {
    if (b.type === "text" && b.style === "heading") { head = cur = str_(b.text).toUpperCase(); return; }
    if (b.type === "fields" || b.type === "strip") {
      (b.fields || []).forEach(f => {
        if (f.type === "static") return;
        let v = str_(values[f.id]), L = lab(f);
        if (!v && f.id === S.units) v = "None";
        if (!v || ((S.onlyYes || []).indexOf(f.id) !== -1 && v !== "Yes")) return;
        const party = /^PARTY (\d)$/.exec(cur); if (party) L = L.replace(new RegExp("^P" + party[1] + "\\s+"), "");
        if (f.type === "officers") v = noId(v);          // the filing officer keeps their Discord ID: L-104 | F. Duzen (1234…)
        else if (f.type === "officer") v = v.split(";")[0].trim();
        sec(cur).rows.push([L, url((party ? "Party " + party[1] + " " : "") + L, v).replace(/\s*\n\s*/g, " ")]);
      });
      return;
    }
    const T = str_(b.title).toUpperCase();
    if (b.type === "checklist") {
      const st = checklists[b.id] || {}, on = (b.items || []).filter(it => st[it.topic] === true).map(it => it.topic);
      if (on.length) sec(T).items.push(...on.map(x => clean(x)));
    } else if (b.type === "repeater") {
      const cols = b.columns || [], tot = b.totals && b.totals.on ? b.totals : null;
      const rows = (repeaters[b.id] || []).filter(r => cols.some(c => ((c.type !== "select" && c.type !== "link") || c.blank) && str_(r[c.id]) && !(tot && c.id === tot.countCol)));
      let mo = 0, fine = 0;
      rows.forEach(r => {
        if (tot) {
          const raw = str_(r[tot.col]), n = Math.max(1, parseInt(r[tot.countCol], 10) || 1), x = sentence_(raw, n), m = /^(.*?)\s*\((Felony|Misdemeanor|Infraction)[^)]*\)\s*$/i.exec(raw);
          mo += x.months; fine += x.fine;
          const bits = [m ? m[2] : "", x.months ? x.months + " months" : "", x.fine ? "$" + x.fine.toLocaleString("en-US") : ""].filter(Boolean).join(" · ");
          const rest = cols.filter(c => c.id !== tot.col && c.id !== tot.countCol).map(c => str_(r[c.id])).filter(Boolean).join(" · ");
          sec(T).items.push(clean((m ? m[1] : raw) + " (x" + n + ")" + (bits ? " - " + bits : "") + (rest ? " · " + rest : "")));
        } else {
          const vals = cols.map(c => ({ c: c, v: str_(r[c.id]) })).filter(x => x.v), first = vals[0] ? vals[0].v : "";
          sec(T).items.push(vals.map((x, i) => { const v = url(/^https?:/i.test(first) ? titleWord_(b.title) : first, x.c.type === "officer" ? noId(x.v) : x.v); return i === 0 || v === "link below" ? v : lab(x.c) + ": " + v; }).join(" - "));
        }
      });
      if (tot && rows.length > 1 && (mo || fine)) sec(T).items.push("Total: " + [mo ? mo + " months" : "", fine ? "$" + fine.toLocaleString("en-US") : ""].filter(Boolean).join(" · "));
    } else if (b.type === "longtext") {
      const v = str_(values[b.id]).substring(0, b.maxLength || 8000);
      if (v) { const n = links.length, x = sec(T); x.text = url(titleWord_(b.title || "Notes"), v); if (b.followUp) { x.own = true; x.links = links.splice(n); } }   // the narrative goes in its own post
      if (head === START || !/scene|fault|force|footage|arrest|charges/i.test(head)) cur = "OUTCOME";   // boxes that follow a write-up (action taken, fine, arrest made…)
    }
  });
  return { secs: secs.filter(s => s.rows.length || s.items.length || s.text), links: links };
}
function logMessages_(form, values, checklists, repeaters, title, color, extras) {
  const all = logSections_(form, values, checklists, repeaters), RULE = "-".repeat(56), MAX = 3900, out = [];
  // one post (or more, if it's really long) from a set of sections and the links that belong to them
  const post = (secs, links, head) => {
    const parts = [], cards = []; let cur = "";
    secs.forEach(s => {
      // line the answers up; one very long question doesn't push all the others across
      const w = Math.max.apply(null, [0].concat(s.rows.map(x => x[0].length).filter(n => n <= 30))) + 2;
      const lines = s.rows.map(x => (x[0] + ":").padEnd(w) + (x[0].length + 1 >= w ? " " : "") + x[1]).concat(s.items.map(x => "  • " + x)), body = lines.concat(s.text ? [s.text] : []).join("\n");
      chunk_(body, MAX - 200).forEach((p, i) => parts.push("[ " + s.title + (i ? " (CONTINUED)" : "") + " ]\n" + RULE + "\n" + p));
    });
    parts.forEach(p => { if (cur && cur.length + p.length + 2 > MAX) { cards.push(cur); cur = ""; } cur += (cur ? "\n\n" : "") + p; });
    if (cur) cards.push(cur);
    const embeds = cards.map(c => ({ description: "```\n" + c + "\n```", color: color }));
    if (links.length) chunk_(links.map(l => "**" + clip_(l.label, 80) + "**\n" + l.url).join("\n"), 3900).forEach((p, i) => embeds.push(Object.assign({ description: p, color: color }, i ? {} : { title: "🔗 Links" })));
    if (!embeds.length) embeds.push({ description: "—", color: color });
    if (head) { embeds[0].title = title; if (extras.thumbnail) embeds[0].thumbnail = extras.thumbnail; }
    const last = embeds[embeds.length - 1]; last.footer = extras.footer; if (extras.timestamp) last.timestamp = extras.timestamp;
    let msg = [], size = 0;                                                       // Discord: about 6000 characters per post
    embeds.forEach(e => { const n = e.description.length + (e.title || "").length + ((e.footer && e.footer.text) || "").length; if (msg.length && size + n > 5800) { out.push(msg); msg = []; size = 0; } msg.push(e); size += n; });
    out.push(msg);
  };
  post(all.secs.filter(s => !s.own), all.links, true);
  all.secs.filter(s => s.own).forEach(s => post([s], s.links || [], false));
  return out;
}

function classicFields_(form, values, checklists, repFields) {
  const out = [], follow = [], header = [], status = [];
  const isHeading = b => b.type === "text" && (b.style === "heading" || (str_(b.text).length < 60 && str_(b.text) === str_(b.text).toUpperCase() && /[A-Z]/.test(str_(b.text))));
  const firstHeading = (form.blocks || []).findIndex(isHeading);
  const titleCase = t => String(t || "").toLowerCase().replace(/(^|[\s(/-])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\b(Of|And|The|To|For|In|On)\b/g, w => w.toLowerCase()).replace(/^./, x => x.toUpperCase());
  const mark = v => /pass|approved|complete|clear|yes/i.test(v) ? "✅ " : /fail|denied|terminat|no go|reject/i.test(v) ? "❌ " : "";
  const personVal = (raw, mention) => {
    const m = /^(.*?)\s*\((\d{15,21})\)\s*$/.exec(raw);
    const name = m ? m[1] : raw, id = mention || (m ? m[2] : "");
    return (name || "—") + (id ? " (<@" + id + ">)" : "");
  };
  let sec = null;
  const flush = () => { if (sec && sec.lines.length) out.push({ name: clip_("📘 " + sec.title, 256), value: clip_(sec.lines.join("\n"), 1024), inline: false }); sec = null; };
  const IGN_RE = /in[\s-]?game|\bign\b|character name/i, igns = [];   // "Trainee in Game Name" goes into the Trainee cell
  (form.blocks || []).forEach((b, bi) => {
    const inHeader = firstHeading === -1 || bi < firstHeading;
    if (b.type === "fields" || b.type === "strip") {
      (b.fields || []).forEach(f => {
        if (f.type === "static") return;
        const v = str_(values[f.id]), label = cleanLabel_(f.label || f.id);
        if (IGN_RE.test(label) && f.type !== "discord_id") { if (v) igns.push({ label: label, value: v }); return; }
        if (inHeader) {
          const prev = header[header.length - 1];
          if (f.type === "discord_id") {
            if (prev && prev.person && !prev.mention && (prev.fillId === f.id || sameSubject_(prev.label, label) || (v && prev.raw.indexOf(v) !== -1))) { if (v && prev.raw.indexOf(v) === -1) prev.mention = v; return; }
            if (v) header.push({ label: label.replace(/\s*discord\s*id\s*$/i, "") || label, raw: "", mention: v, person: true });
            return;
          }
          if (f.type === "select" && /result|status|outcome|verdict/i.test(label)) { status.push({ name: /final result/i.test(label) ? "Evaluation Status" : label, value: v ? "• " + mark(v) + v : "—" }); return; }
          const person = f.type === "officer" || f.type === "officers" || !!f.roster;
          header.push({ label: label.replace(/\s*call\s*sign\s*$/i, "").trim() || label, raw: v, person: person, fillId: f.fillId, date: f.type === "date", f: f });
        } else {
          if (!sec) sec = { title: "DETAILS", lines: [] };
          if (v) sec.lines.push("**" + (f.label || f.id).replace(/[:：]\s*$/, "") + ":** " + (f.type === "officer" || f.type === "officers" ? officersText_(v) : displayValue_(f, v).replace(/^[-–•]\s+/, "")));
        }
      });
    } else if (isHeading(b)) { flush(); sec = { title: String(b.text || "").toUpperCase(), lines: [] }; }
    else if (b.type === "checklist") {
      flush();
      const st = checklists[b.id] || {}, items = b.items || [];
      const list = b.display === "selected" ? items.filter(it => st[it.topic] === true) : items;
      const lines = list.map(it => (st[it.topic] === true ? "✅" : "❌") + " `" + String(it.topic).replace(/`/g, "'") + "`");
      addListFields_(out, "📘 " + clip_(String(b.title || "Checklist").toUpperCase(), 240), lines.length ? lines : ["*None*"]);
    } else if (b.type === "repeater") { flush(); (repFields[b.id] || []).forEach(x => out.push(Object.assign({}, x, { name: x.name.replace(/^\S+\s/, "📘 ") }))); }
    else if (b.type === "longtext") {
      flush();
      const v = str_(values[b.id]).substring(0, b.maxLength || 8000), name = "📝 " + clip_(titleCase(b.title || "Notes"), 240);
      if (v.length > 1000 && b.followUp) { follow.push({ title: String(b.title || "Notes").toUpperCase(), text: v }); out.push({ name: name, value: "> *See the next post.*", inline: false }); }
      else out.push({ name: name, value: v ? clip_("> " + v.split("\n").join("\n> "), 1024) : "> *No specific notes provided.*", inline: false });
    }
  });
  flush();
  // header row: leaders (instructor / FTO / lead) first, then other people, then dates and the rest
  const LEAD_RE = /instructor|fto|lead|supervisor|handler|pilot|commander/i;
  const rank = h => h.person ? (LEAD_RE.test(h.label) ? 0 : 1) : h.date ? 2 : 3;
  // in-game name(s) get their own line right above Evaluation Status
  const ignFields = igns.map(g => ({ name: igns.length > 1 ? g.label.replace(IGN_RE, "In-Game Name").replace(/\s+/g, " ").trim() : "In-Game Name", value: g.value, inline: false }));
  const top = header.filter(h => h.raw || h.mention).sort((a, b) => rank(a) - rank(b)).map(h => ({
    name: clip_(h.date && /completed/i.test(h.label) ? "Session Date" : h.label, 256),
    value: clip_(h.person ? personVal(h.raw, h.mention) : h.date ? displayValue_(h.f, h.raw) : h.f ? displayValue_(h.f, h.raw) : h.raw, 1024), inline: true }));
  while (top.length % 3) top.push({ name: "​", value: "​", inline: true });
  return { fields: top.concat(ignFields, status.map(x => ({ name: x.name, value: x.value, inline: false })), out), follow: follow };
}

const FIELD_ICONS_ = [[/date/i, "📅"], [/time/i, "⏰"], [/duration|length|minutes|mins/i, "⏱️"], [/complete|result|status|outcome|pass/i, "🎯"],
  [/supervis/i, "🛡️"], [/instructor|fto\b|trainer|teacher/i, "👨‍🏫"], [/witness|observ/i, "👀"], [/trainee|student|attend|cadet/i, "👥"],
  [/location|where|area|postal/i, "📍"], [/note|comment|remark/i, "📝"], [/officer|unit|member/i, "👮"]];
function fieldIcon_(l) { for (const [re, e] of FIELD_ICONS_) if (re.test(l)) return e; return ""; }
function titleWord_(t) { return String(t || "").toLowerCase().replace(/(^|\s)([a-z])/g, (m, a, b) => a + b.toUpperCase()); }

// "Simple record" Discord layout: emoji labels, Date · Time · Duration across the top,
// people as @mentions, lists as bullets (the original Google Sheets training post)
function recordFields_(form, values, checklists, repeaters) {
  const out = [], follow = [];
  const icon = l => fieldIcon_(l) || "🔹";
  const who = raw => {                                   // "L-505 | J. Raines (1234…)" → <@1234…>
    const m = /^(.*?)\s*\((\d{15,21})\)\s*$/.exec(str_(raw));
    return m ? "<@" + m[2] + ">" : str_(raw);
  };
  const fieldsAll = [];
  (form.blocks || []).forEach(b => { if (b.type === "fields" || b.type === "strip") (b.fields || []).forEach(f => fieldsAll.push(f)); });
  const filledBy = {};                                     // Discord ID boxes filled from a roster pick
  fieldsAll.forEach(f => { if (f.fillId) filledBy[f.fillId] = f; });
  const dateF = fieldsAll.find(f => f.type === "date"), timeF = fieldsAll.find(f => f.type === "time");
  let color = null, top = [];
  fieldsAll.forEach(f => {
    if (f.type === "static" || filledBy[f.id]) return;
    const v = str_(values[f.id]), label = cleanLabel_(f.label || f.id).replace(/^completed .*$/i, "Completed?");
    let val;
    if (f.type === "time" && v) val = discordTime_(dateF ? str_(values[dateF.id]) : "", v) || v;
    else if (f.type === "date" && v) { const p = v.split("-"); val = p.length === 3 ? p[1] + "/" + p[2] + "/" + p[0].slice(2) : v; }
    else if (f.type === "officer" || f.type === "officers") {
      if (!v && !(f.fillId && str_(values[f.fillId]))) return;
      const id = f.fillId ? str_(values[f.fillId]) : "";
      val = v ? str_(v).split(";").map(x => x.trim()).filter(Boolean).map(x => /\(\d{15,21}\)\s*$/.test(x) ? who(x) : id ? "<@" + id + ">" : x).join("\n") : "<@" + id + ">";
    } else if (f.type === "discord_id") { if (!v) return; val = "<@" + v + ">"; }
    else if (f.type === "select" && /yes|no|pass|fail/i.test(v) && /complete|result|status|outcome|pass/i.test(label)) {
      const good = /^(yes|pass|passed|complete|completed|approved)$/i.test(v);
      val = (good ? "✅ " : "❌ ") + "**" + v + "**"; if (color == null) color = good ? 0x2ECC71 : 0xE74C3C;
    } else { if (!v) return; val = v; }
    if (/duration|minutes|mins/i.test(f.label || "") && /^\d+(\.\d+)?$/.test(v)) val = v + " mins";
    const it = { name: clip_(icon(label) + " " + label, 256), value: clip_(val || "—", 1024), inline: f.type === "date" || f.type === "time" || /duration/i.test(label) };
    top.push(it);
  });
  // date / time / duration share the first row
  const row = top.filter(x => x.inline), rest = top.filter(x => !x.inline);
  out.push(...row); if (row.length % 3 && rest.length) while (out.length % 3) out.push({ name: "\u200b", value: "\u200b", inline: true });
  out.push(...rest);
  (form.blocks || []).forEach(b => {
    if (b.type === "repeater") {
      const cols = b.columns || [];
      const rows = (repeaters[b.id] || []).filter(r => cols.some(c => str_(r[c.id])));
      const lines = rows.map(r => {
        const parts = cols.map(c => str_(r[c.id]));
        const head = cols[0] && (cols[0].type === "officer" || /\(\d{15,21}\)\s*$/.test(parts[0])) ? who(parts[0]) : /^\d{15,21}$/.test(parts[0]) ? "<@" + parts[0] + ">" : parts[0];
        const extra = parts.slice(1).filter(Boolean).map(x => "*" + x + "*").join(" · ");
        return "• " + (head || "—") + (extra ? " — " + extra : "");
      });
      const t = titleWord_(b.title || "List");
      addListFields_(out, icon(t) + " " + t + " (" + rows.length + ")", lines.length ? lines : ["*None listed*"]);
    } else if (b.type === "checklist") {
      const st = checklists[b.id] || {};
      addListFields_(out, "☑️ " + titleWord_(b.title || "Checklist"), (b.items || []).map(it => (st[it.topic] === true ? "✅ " : "❌ ") + it.topic));
    } else if (b.type === "longtext") {
      const v = str_(values[b.id]); if (!v) return;
      if (v.length > 1000) follow.push({ title: String(b.title || "Notes").toUpperCase(), text: v });
      else out.push({ name: "📝 " + titleWord_(b.title || "Notes"), value: clip_(v, 1024), inline: false });
    }
  });
  return { fields: out, follow: follow, color: color };
}

// "2026-10-22" + "15:38" (Eastern) → <t:…:t>, which Discord shows in each reader's own time
function discordTime_(date, time) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "") || (() => { const n = new Date(); return [0, n.getFullYear(), n.getMonth() + 1, n.getDate()]; })();
  const t = /^(\d{1,2}):(\d{2})/.exec(time || ""); if (!t) return "";
  const guess = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2]);
  let off;
  try { off = Utilities.formatDate(new Date(guess), "America/New_York", "Z"); } catch (e) { return ""; }
  const m = /^([+-])(\d{2})(\d{2})$/.exec(off || ""); if (!m) return "";
  const mins = (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]);
  return "<t:" + Math.floor((guess - mins * 60000) / 1000) + ":t>";
}

// =====================================================================
// CID CASE BUILDER (cid.html): officer profile, forum tags, media links, case-file image,
// "Save to Discord" edits, and Command review (password or admin sign-in)
// =====================================================================
const CID_SHEET_ = "CID Submissions";
const CID_HEAD_ = ["ID", "Created", "Updated", "Case #", "Title", "Classification", "Case Status", "Priority", "Detective", "Rank", "Badge", "Callsign", "Discord ID", "Thread ID", "Message ID", "Webhook ID", "Content", "Report", "Case Data", "Review", "Grade", "Graded By", "Comments", "Graded At", "Form"];
const CID_MEDIA_HOSTS_ = ["imgur.com", "i.imgur.com", "m.imgur.com", "cdn.discordapp.com", "media.discordapp.net", "medal.tv", "www.medal.tv"];
function cidSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(CID_SHEET_);
  if (!sh) { sh = ss.insertSheet(CID_SHEET_); sh.appendRow(CID_HEAD_); sh.setFrozenRows(1); }
  return sh;
}
function cidMediaOk_(u) { const m = /^https:\/\/([^\/?#]+)(\/[^\s]*)?$/i.exec(str_(u)); return !!(m && CID_MEDIA_HOSTS_.indexOf(m[1].toLowerCase()) !== -1 && (m[2] || "").length > 1); }
function cidPrep_(form, c) {
  const p = c.profile || {}, did = /^\d{17,20}$/.test(str_(p.discordId)) ? str_(p.discordId) : "";
  if (!did) return { error: "Add your Discord ID to your officer profile (top of the page) before posting." };
  const allowed = (form.forumTagOptions || []).map(t => str_(t.id));
  const tags = (Array.isArray(c.forumTags) ? c.forumTags : []).map(str_).filter(t => allowed.indexOf(t) !== -1);
  const media = (Array.isArray(c.media) ? c.media : []).filter(m => m && cidMediaOk_(m.url)).slice(0, 10).map(m => ({ tag: clip_(str_(m.tag) || "Evidence", 40), url: str_(m.url) }));
  const who = [p.rank, p.name].map(str_).filter(Boolean).join(" ") + (str_(p.badge) ? " #" + str_(p.badge) : "") + (str_(p.callsign) ? " (" + str_(p.callsign) + ")" : "");
  const content = clip_("<@" + did + "> filed this case file" + (who ? " — " + who : "") + (media.length ? "\n📎 **Evidence media**\n" + media.map(m => "• " + m.tag + ": " + m.url).join("\n") : ""), 1900);
  let file = null;
  const b64 = str_(c.image).replace(/^data:image\/png;base64,/, "");
  if (b64 && b64.length < 11e6) { try { file = Utilities.newBlob(Utilities.base64Decode(b64), "image/png", "case-file.png"); } catch (e) {} }
  let rec = null;
  if (str_(c.update)) {
    rec = cidFind_(str_(c.update));
    if (!rec) return { error: "That case isn't in Command's records any more. Post it again instead." };
    if (rec.discordId !== did) return { error: "Only the detective who posted this case can update it." };
  }
  return { tags: tags, media: media, content: content, mentions: [did], file: file, profile: { name: clip_(str_(p.name), 60), rank: clip_(str_(p.rank), 40), badge: clip_(str_(p.badge), 20), callsign: clip_(str_(p.callsign), 30), discordId: did },
    report: clip_(str_(c.report), 45000), data: clip_(JSON.stringify(c.caseData || {}), 45000), rec: rec };
}
function cidRowObj_(r, i) {
  const g = k => r[CID_HEAD_.indexOf(k)];
  const iso = v => isDate_(v) ? v.toISOString() : str_(v);
  return { row: i + 1, id: str_(g("ID")), created: iso(g("Created")), updated: iso(g("Updated")), caseNo: str_(g("Case #")), title: str_(g("Title")), classification: str_(g("Classification")), status: str_(g("Case Status")), priority: str_(g("Priority")),
    detective: str_(g("Detective")), rank: str_(g("Rank")), badge: str_(g("Badge")).replace(/^'/, ""), callsign: str_(g("Callsign")), discordId: str_(g("Discord ID")).replace(/^'/, ""),
    threadId: str_(g("Thread ID")).replace(/^'/, ""), messageId: str_(g("Message ID")).replace(/^'/, ""), webhookId: str_(g("Webhook ID")), content: str_(g("Content")), report: str_(g("Report")),
    review: str_(g("Review")) || "pending", grade: str_(g("Grade")), gradedBy: str_(g("Graded By")), comments: str_(g("Comments")), gradedAt: iso(g("Graded At")) };
}
function cidAll_() { const v = cidSheet_().getDataRange().getValues(); const out = []; for (let i = 1; i < v.length; i++) if (str_(v[i][0])) out.push(cidRowObj_(v[i], i)); return out; }
function cidFind_(id) { return cidAll_().find(r => r.id === id) || null; }
function cidRecord_(form, webhook, x, first, threadId, messageId, values) {
  const id = Utilities.getUuid().replace(/-/g, "").slice(0, 16), now = new Date(), p = x.profile;
  const v = k => { const f = allFields_(form).find(ff => new RegExp(k, "i").test(ff.id + " " + (ff.label || ""))); return f ? str_(values[f.id]) : ""; };
  const row = [id, now, now, cellSafe_(v("case ?number|caseno")), cellSafe_(v("title")), cellSafe_(v("classification")), cellSafe_(v("case status|ccstatus")), cellSafe_(v("priority")),
    cellSafe_(p.name), p.rank, "'" + p.badge, cellSafe_(p.callsign), "'" + p.discordId, "'" + (threadId || ""), "'" + (messageId || ""), webhook.id, cellSafe_(first.content || ""), cellSafe_(x.report), cellSafe_(x.data), "pending", "", "", "", "", form.id];
  withLock_(() => { cidSheet_().appendRow(row); return { ok: true }; });
  return id;
}
function cidUpdate_(form, webhook, x, first, d) {
  const rec = x.rec, wh = webhookById_(rec.webhookId) || webhook;
  if (!rec.messageId) return { ok: false, error: "The original Discord post wasn't recorded, so it can't be edited. Post it again instead." };
  let url = wh.url.split("?")[0] + "/messages/" + rec.messageId + (rec.threadId ? "?thread_id=" + rec.threadId : "");
  const body = { content: first.content + (rec.review && rec.review !== "pending" ? "\n" + cidReviewLine_(rec) : ""), embeds: first.embeds, allowed_mentions: first.allowed_mentions, attachments: [] };
  const opts = { method: "patch", muteHttpExceptions: true };
  if (x.file) opts.payload = { payload_json: JSON.stringify(body), "files[0]": x.file }; else { opts.contentType = "application/json"; opts.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch(url, opts), code = res.getResponseCode();
  if (code !== 200) return { ok: false, error: "Discord wouldn't update the post (" + code + "). " + clip_(res.getContentText(), 200) };
  withLock_(() => {
    const sh = cidSheet_(), c = n => CID_HEAD_.indexOf(n) + 1;
    sh.getRange(rec.row, c("Updated")).setValue(new Date());
    sh.getRange(rec.row, c("Content")).setValue(cellSafe_(first.content));
    sh.getRange(rec.row, c("Report")).setValue(cellSafe_(x.report));
    sh.getRange(rec.row, c("Case Data")).setValue(cellSafe_(x.data));
    try { const a = actRows_().find(r => r.messageId && r.messageId === rec.messageId); if (a) actSheet_().getRange(a.row, 17).setValue(cellSafe_(clip_(x.report, 45000))); divClearCache_(); } catch (e) {}
    return { ok: true };
  });
  return { ok: true, id: rec.id, updated: true };
}
function cidReviewLine_(r) {
  const word = { accepted: "✅ Accepted", denied: "❌ Denied", pending: "⏳ Pending review" }[r.review] || r.review;
  return "🛡️ **Command review:** " + word + (r.grade ? " · Grade **" + r.grade + "**" : "") + (r.gradedBy ? " · by " + r.gradedBy : "");
}
// Command access: the CID Command password (set by an owner in admin), or a signed-in portal admin
function cidCommandOk_(d) {
  if (str_(d.token) && sessionAdmin_(d.token)) return true;
  const cache = CacheService.getScriptCache(), fails = Number(cache.get("cid_fails") || 0);
  if (fails >= 20) throw new Error("Too many wrong passwords. Try again in 15 minutes.");
  const salt = PROPS_.getProperty("CID_CMD_SALT"), hash = PROPS_.getProperty("CID_CMD_HASH");
  if (!salt || !hash) throw new Error("Command access isn't set up yet. An owner sets the CID Command password in the admin panel (Portal Settings).");
  if (hashPw_(String(d.password || ""), salt) === hash) return true;
  cache.put("cid_fails", String(fails + 1), 900);
  return false;
}
function cidHandle_(d) {
  const a = d.action;
  if (a === "cidMine") {                              // a detective's own cases: review status by the ids their browser kept
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(str_).filter(Boolean).slice(0, 200);
    const list = cidAll_().filter(r => ids.indexOf(r.id) !== -1).map(r => ({ id: r.id, review: r.review, grade: r.grade, gradedBy: r.gradedBy, comments: r.comments, gradedAt: r.gradedAt }));
    return { ok: true, reviews: list };
  }
  if (!cidCommandOk_(d)) return { ok: false, error: "Wrong password." };
  if (a === "cidList") {
    const q = str_(d.q).toLowerCase(), f = str_(d.filter);
    let list = cidAll_().reverse();
    const counts = { submitted: list.length, pending: list.filter(r => r.review === "pending").length, accepted: list.filter(r => r.review === "accepted").length, denied: list.filter(r => r.review === "denied").length };
    if (f && f !== "all") list = list.filter(r => r.review === f);
    if (q) list = list.filter(r => [r.caseNo, r.title, r.detective, r.callsign, r.badge, r.report].join(" ").toLowerCase().indexOf(q) !== -1);
    return { ok: true, counts: counts, cases: list.slice(0, 300).map(r => { const o = Object.assign({}, r); delete o.row; delete o.webhookId; delete o.content; return o; }) };
  }
  if (a === "cidReview") {
    const rec = cidFind_(str_(d.id)); if (!rec) return { ok: false, error: "Case not found." };
    const review = ["accepted", "denied", "pending"].indexOf(str_(d.review)) === -1 ? "pending" : str_(d.review);
    const grade = ["A", "B", "C", "D", "F"].indexOf(str_(d.grade)) === -1 ? "" : str_(d.grade);
    const by = clip_(str_(d.gradedBy), 60), comments = clip_(str_(d.comments), 1500);
    if (review !== "pending" && !by) return { ok: false, error: "Add who graded it." };
    Object.assign(rec, { review: review, grade: grade, gradedBy: by, comments: comments });
    withLock_(() => {
      const sh = cidSheet_(), c = n => CID_HEAD_.indexOf(n) + 1;
      sh.getRange(rec.row, c("Review"), 1, 5).setValues([[review, grade, cellSafe_(by), cellSafe_(comments), new Date()]]);
      return { ok: true };
    });
    let warning = "";
    const wh = webhookById_(rec.webhookId);
    if (wh && rec.messageId) {
      // the case's own post shows the decision, and the detective is tagged in the thread
      try {
        const base = wh.url.split("?")[0], tq = rec.threadId ? "?thread_id=" + rec.threadId : "";
        UrlFetchApp.fetch(base + "/messages/" + rec.messageId + tq, { method: "patch", contentType: "application/json", muteHttpExceptions: true,
          payload: JSON.stringify({ content: clip_(rec.content + "\n" + cidReviewLine_(rec), 1990), allowed_mentions: { parse: [] } }) });
        const r = discordPost_(wh.url, { content: clip_("<@" + rec.discordId + "> " + cidReviewLine_(rec) + (comments ? "\n> " + comments.split("\n").join("\n> ") : ""), 1990), allowed_mentions: { parse: [], users: rec.discordId ? [rec.discordId] : [] } }, rec.threadId || null);
        if (!r.ok) warning = "saved, but Discord said: " + r.error;
      } catch (e) { warning = "saved, but Discord couldn't be updated: " + errMsg_(e); }
    } else warning = "saved; the Discord post wasn't recorded so it wasn't updated";
    return warning ? { ok: true, warning: warning } : { ok: true };
  }
  return { ok: false, error: "Unknown action." };
}

// =====================================================================
// DIVISION COMMAND (division.html): every report, who filed it, who was tagged, grades
// =====================================================================
const ACT_SHEET_ = "Division Activity";
const ACT_HEAD_ = ["ID", "Filed", "Form", "Report #", "Title", "People", "Summary", "Thread ID", "Message ID", "Webhook ID", "Content", "Grade", "Graded By", "Comments", "Graded At", "Source", "Report", "Data"];
const LEADER_ACTIONS_ = { logout: 1, getAll: 1, divView: 1, divOverview: 1, hqPost: 1, hqAck: 1, hqReply: 1, hqDelete: 1, hqGoal: 1, divGrade: 1, divReport: 1, changePassword: 1, divDisc: 1, divDiscIssue: 1, divDiscRevoke: 1, divRemove: 1, divGear: 1, divGearSave: 1, divGearDel: 1, divSlots: 1, divMove: 1, divCerts: 1, divCertSet: 1, divCertDef: 1 };
const GRADES_ = ["A", "B", "C", "D", "F", "R"];   // R = returned to the officer for correction
function actSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(ACT_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(ACT_SHEET_);
    sh.appendRow(ACT_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, ACT_HEAD_.length).setFontWeight("bold");
    sh.getRange("H:J").setNumberFormat("@");
  } else if (sh.getLastColumn() < ACT_HEAD_.length) sh.getRange(1, 1, 1, ACT_HEAD_.length).setValues([ACT_HEAD_]).setFontWeight("bold");   // sheets made before the Report column
  return sh;
}
function divClearCache_() { try { const dv = (getConfig_().settings || {}).divisions || []; CacheService.getScriptCache().removeAll(dv.map(x => "div_view9_" + x.id + "_n").concat(dv.map(x => "divheal_ok_" + x.id))); } catch (e) {} }
// The script cache holds 100 KB per entry: bigger values are split over several entries ("key_n" says how many)
function bigPut_(key, text, secs) {
  const cache = CacheService.getScriptCache(), size = 90000, n = Math.ceil(text.length / size);
  if (n > 20) return;
  const parts = {}; for (let i = 0; i < n; i++) parts[key + "_" + i] = text.substr(i * size, size);
  cache.putAll(parts, secs); cache.put(key + "_n", String(n), secs);
}
function bigGet_(key) {
  const cache = CacheService.getScriptCache(), n = Number(cache.get(key + "_n") || 0); if (!n) return null;
  const keys = []; for (let i = 0; i < n; i++) keys.push(key + "_" + i);
  const got = cache.getAll(keys); if (keys.some(k => got[k] == null)) return null;
  return keys.map(k => got[k]).join("");
}
// Boxes that hold people: officer / officers / Discord ID fields, roster-picker text boxes, and the same inside lists.
function personSlots_(form) {
  const out = [], isP = f => ["officer", "officers", "discord_id"].indexOf(f.type) !== -1 || (f.type === "text" && (f.roster || f.rosterTabId != null && f.rosterTabId !== ""));
  (form.blocks || []).forEach(b => {
    if (b.type === "fields" || b.type === "strip") (b.fields || []).forEach(f => { if (isP(f)) out.push({ key: f.id, label: str_(f.label).replace(/[:(].*$/, "").trim() || f.id, single: f.type !== "officers" }); });
    if (b.type === "repeater") (b.columns || []).forEach(c => { if (isP(c)) out.push({ key: b.id + "." + c.id, label: titleWord_(str_(b.title)) + " · " + (str_(c.label) || c.id), single: false }); });
  });
  return out;
}
// Who "filed" the report when the division leader hasn't picked: the lead / reporting / instructor box
function autoAuthor_(form) {
  const slots = personSlots_(form);
  const good = /report|filing|filed|lead|primary|submit|author|your|instructor|investigator|detective|fto|trainer|evaluat|pilot|handler|officer/i, bad = /assist|witness|trainee|student|cadet|suspect|victim|backup|supervis|tagged|other|partner|passenger|recruit/i;
  const pick = slots.find(x => x.single && good.test(x.label) && !bad.test(x.label)) || slots.find(x => x.single && !bad.test(x.label)) || slots.find(x => x.single) || slots[0];
  return pick ? pick.key : "";
}
function actPeople_(form, values, repeaters) {
  const out = [], seen = {};
  personSlots_(form).forEach(sl => {
    const vals = sl.key.indexOf(".") === -1 ? [values[sl.key]] : ((repeaters || {})[sl.key.split(".")[0]] || []).map(r => r[sl.key.split(".")[1]]);
    vals.forEach(v => peopleIn_(v).forEach(p => {
      const k = sl.key + "|" + (p.id || nameKey_(p.name) || p.name); if (seen[k]) return; seen[k] = 1;
      out.push({ f: sl.key, n: clip_(p.name, 60), i: p.id });
    }));
  });
  return out;
}
function actSummary_(cols, people) {
  const skip = {}; people.forEach(p => skip[p.f] = 1);
  let txt = "";
  cols.forEach(c => { if (skip[c.id] || !str_(c.value)) return; const line = c.label.replace(/[:(].*$/, "").trim() + ": " + clip_(str_(c.value).replace(/\s+/g, " "), 400); if (txt.length + line.length < 3500) txt += (txt ? "\n" : "") + line; });
  return txt;
}
// The whole report as readable text (for reading it while grading): every box, lists one row per line, long text kept as written
function actFull_(cols) {
  return cols.filter(c => str_(c.value)).map(c => { const lab = str_(c.label).replace(/[:(].*$/, "").trim() || c.id, v = str_(c.value).replace(/\s*\(\d{15,21}\)/g, "");
    return v.length > 80 || v.indexOf("\n") !== -1 || v.indexOf("; ") !== -1 ? lab.toUpperCase() + "\n" + v.split(/;\s(?=\S)/).join("\n") + "\n" : lab + ": " + v; }).join("\n");
}
function actLog_(form, values, repeaters, cols, x) {
  const people = actPeople_(form, values, repeaters);
  const caseF = allFields_(form).find(f => f.type === "case_number");
  const id = Utilities.getUuid().replace(/-/g, "").slice(0, 14);
  try { CacheService.getScriptCache().remove("promo_people"); } catch (e) {} ACT_MEMO_ = null;
  actSheet_().appendRow([id, new Date(), form.id, cellSafe_(caseF ? str_(values[caseF.id]) : ""), cellSafe_(clip_(x.title, 200)), JSON.stringify(people), cellSafe_(actSummary_(cols, people)),
    "'" + (x.threadId || ""), "'" + (x.messageId || ""), x.webhookId || "", cellSafe_(clip_(x.content || "", 1900)), "", "", "", "", x.source || "report", cellSafe_(clip_(x.report || actFull_(cols), 45000)), (() => { const j = x.data ? JSON.stringify(x.data) : ""; return j.length < 48000 ? cellSafe_(j) : ""; })()]);
  divClearCache_();
  return id;
}
function cleanDivisions_(list, forms) {
  const ids = {};
  return (Array.isArray(list) ? list : []).slice(0, 20).map((d, i) => {
    let id = str_(d.id).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "div" + (i + 1);
    while (ids[id]) id += "x"; ids[id] = 1;
    const name = clip_(str_(d.name), 40); if (!name) throw new Error("Division Command: every division needs a name.");
    const logo = str_(d.logoUrl); if (logo && !/^(img\/[\w.\-\/]+|https:\/\/\S+)$/.test(logo)) throw new Error("Division " + name + ": the logo must be a file like img/logo.png or an https:// link.");
    const fl = (Array.isArray(d.forms) ? d.forms : []).filter(f => f && forms.some(x => x.id === f.id)).map(f => ({ id: str_(f.id), author: clip_(str_(f.author), 80) }));
    const n = v => Math.max(0, Math.min(365, parseInt(v, 10) || 0));
    return { id: id, name: name, tagline: clip_(str_(d.tagline), 80), color: /^#[0-9a-f]{6}$/i.test(str_(d.color)) ? str_(d.color) : "#2f7bff", logoUrl: logo,
      rosterTabId: d.rosterTabId === "" || d.rosterTabId == null ? null : Number(d.rosterTabId), rosterTabName: clip_(str_(d.rosterTabName), 100),
      forms: fl, quota: Math.max(0, Math.min(50, parseInt(d.quota, 10) || 0)), quotaPer: d.quotaPer === "month" ? "month" : "week", quotaAssists: d.quotaAssists !== false,
      warnDays: n(d.warnDays), inactiveDays: n(d.inactiveDays), pingTagged: !!d.pingTagged,
      exempt: clip_(str_(d.exempt), 300),
      unitCol: colIndex_(d.unitCol) >= 0 ? str_(d.unitCol).toUpperCase() : "", positionCol: colIndex_(d.positionCol) >= 0 ? str_(d.positionCol).toUpperCase() : "",
      groupBy: ["position", "headings", "none"].indexOf(d.groupBy) !== -1 ? d.groupBy : "auto",
      quotaPts: Math.max(0, Math.min(500, parseInt(d.quotaPts, 10) || 0)), inactWeeks: d.inactWeeks == null || d.inactWeeks === "" ? 3 : Math.max(0, Math.min(8, parseInt(d.inactWeeks, 10) || 0)),
      discWebhookId: clip_(str_(d.discWebhookId), 60), tagPending: str_(d.tagPending).replace(/\D/g, "").slice(0, 21), tagReviewed: str_(d.tagReviewed).replace(/\D/g, "").slice(0, 21), staff: (Array.isArray(d.staff) ? d.staff : []).map(x => str_(x).replace(/\D/g, "")).filter(x => /^\d{15,21}$/.test(x)).slice(0, 12) };
  });
}
// "Command, High Command, L-101" -> does any of these words appear in the officer's roster section, rank, callsign or name?
function exemptHit_(rule, fields) {
  const words = str_(rule).split(",").map(w => w.trim().toLowerCase()).filter(Boolean); if (!words.length) return "";
  const hay = fields.map(x => str_(x).toLowerCase());
  const hit = words.find(w => hay.some(h => h && (callKey_(w) && callKey_(h) ? callKey_(w) === callKey_(h) : new RegExp("(^|[^a-z])" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^a-z]|$)").test(h))));
  return hit ? fields.find(x => str_(x).toLowerCase().indexOf(hit) !== -1) || hit : "";
}
// =====================================================================
// Division Command extras: discipline record, inactivity actions, removal from the division, division fleet & uniforms.
// Quota and inactivity are worked out on the page from the reports it already has (division race points).
// Leaders & assistants (dv.staff: Discord IDs picked in Admin → Division Command; none picked = the first two on the
// division roster) and admins can discipline, remove and edit the division's fleet and uniforms.
// =====================================================================
const DISC_SHEET_ = "Division Discipline", DISC_HEAD_ = ["ID", "Division", "Discord ID", "Callsign", "Officer", "Type", "Points", "Reason", "By", "At", "Expires", "Status"];
const DISC_TYPES_ = [
  { id: "verbal", label: "Verbal warning", pts: 1, days: 30 },
  { id: "written", label: "Written warning", pts: 2, days: 45 },
  { id: "strike", label: "Strike", pts: 3, days: 60 },
  { id: "suspension", label: "Suspension (from division duty)", pts: 0, days: 7 },
  { id: "hold", label: "Not cleared to activate", pts: 0, days: 0 },
  { id: "inact1", label: "Inactivity · week 1 warning", pts: 1, days: 30 },
  { id: "inact2", label: "Inactivity · week 2 final notice", pts: 2, days: 30 },
  { id: "removal", label: "Removed from division", pts: 0, days: 0 },
  { id: "resigned", label: "Left the division (resigned)", pts: 0, days: 0 },
  { id: "note", label: "Note (no points)", pts: 0, days: 0 },
  { id: "cert", label: "Certification", pts: 0, days: 0 }
];
const DISC_LADDER_ = [{ min: 0, label: "Good standing" }, { min: 3, label: "Leader meeting" }, { min: 6, label: "Suspension" }, { min: 8, label: "Removal review" }];
const GEAR_SHEET_ = "Division Gear", GEAR_HEAD_ = ["ID", "Division", "Kind", "Data", "By", "At"];
// who's on leave: Personnel roster "Activity" column says LOA, or the Onboarding roster's LOA box is ticked
function loaIds_() {
  const c = CacheService.getScriptCache(), hit = c.get("loa_ids"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = {}, book = rosterBook_();
  try { const sh = book.getSheetByName(PERSONNEL_TAB_); if (sh && sh.getLastRow() > 1) { const D = sh.getRange(1, 1, sh.getLastRow(), Math.min(30, sh.getLastColumn())).getDisplayValues(), C = persCols_(D);
      const act = C.hr >= 0 ? D[C.hr].findIndex(h => /^activity$/i.test(str_(h).trim())) : -1, ac = act >= 0 ? act : 11;   // the "Activity" column (L)
      D.forEach(r => { const id = str_(r[C.id]).replace(/\D/g, ""); if (/^\d{15,21}$/.test(id) && /^\s*(loa|leave of absence|on leave)\s*$/i.test(str_(r[ac]))) out[id] = 1; }); } } catch (e) {}
  try { const sh = book.getSheetByName(ONBOARD_TAB_); if (sh && sh.getLastRow() > 1) { const v = sh.getRange(1, 1, sh.getLastRow(), 8).getValues();
      v.forEach(r => { const id = str_(r[3]).replace(/\D/g, ""); if (/^\d{15,21}$/.test(id) && (r[7] === true || /^(✔|✓|yes|true|x)$/i.test(str_(r[7]).trim()))) out[id] = 1; }); } } catch (e) {}
  try { c.put("loa_ids", JSON.stringify(out), 600); } catch (e) {}
  return out;
}
// leaders & assistants of a division (Discord IDs)
// a division's leaders: the first two names on its roster tab always, plus anyone picked in Admin → Division Command
function divStaff_(dv, officers) {
  const picked = (dv.staff || []).map(x => str_(x).replace(/\D/g, "")).filter(Boolean);
  // whoever holds the first two callsigns on the roster tab (K9-01, K9-02 …); an empty spot there just means one fewer
  const c = CacheService.getScriptCache(), ck = "div_top2_" + dv.id; let top = null;
  try { top = JSON.parse(c.get(ck) || "null"); } catch (e) {}
  if (!top) { top = [];
    try { const L = divLayout_(dv); if (!L.error) top = L.rows.filter(r => r.unit).slice(0, 2).filter(r => r.id).map(r => r.id); else throw new Error(L.error); }
    catch (e) { if (!officers) { try { officers = (getRosterTab_(dv.rosterTabId, false, [], false, false).people || []).filter(p => !rosterVacant_(p)); } catch (e2) { officers = []; } }
      top = officers.filter(o => o.id).slice(0, 2).map(o => o.id); }
    try { c.put(ck, JSON.stringify(top), 600); } catch (e) {} }
  return top.concat(picked.filter(x => top.indexOf(x) === -1));
}
// may this person discipline / remove / edit gear in this division?
function divCanAct_(dv, who) {
  if (!who) return false;
  if (["owner", "admin", "command", "leaderacct"].indexOf(who.role) !== -1) return true;   // leaderacct: a Division Command leader login
  return !!who.id && divStaff_(dv).indexOf(who.id) !== -1;
}
function discAll_(divId) {
  const sh = ss_().getSheetByName(DISC_SHEET_); if (!sh || sh.getLastRow() < 2) return [];
  const now = Date.now();
  return sh.getRange(2, 1, sh.getLastRow() - 1, DISC_HEAD_.length).getValues().map((r, i) => {
    const at = isDate_(r[9]) ? r[9].getTime() : 0, exp = isDate_(r[10]) ? r[10].getTime() : 0, st = str_(r[11]) || "active";
    return { row: i + 2, id: str_(r[0]), div: str_(r[1]), discord: str_(r[2]).replace(/^'/, ""), callsign: str_(r[3]), name: str_(r[4]), type: str_(r[5]), pts: Number(r[6]) || 0, reason: str_(r[7]),
      by: str_(r[8]), at: at, expires: exp, status: st, live: st === "active" && (!exp || exp > now) };
  }).filter(x => !divId || x.div === divId);
}
// an officer's duty status in a division, from their live record: a suspension (red) wins over "not cleared to activate" (amber)
function dutyOf_(entries, id) {
  if (!id) return null; const L = entries.filter(x => x.live && x.discord === id && (x.type === "suspension" || x.type === "hold"));
  const x = L.find(y => y.type === "suspension") || L[0]; if (!x) return null;
  return { lvl: x.type === "suspension" ? "red" : "amber", label: x.type === "suspension" ? "Suspended" : "Not cleared to activate", until: x.expires || 0, reason: x.reason, by: x.by, at: x.at, ids: L.map(y => y.id) };
}
function dutyAttach_(out, divId) {   // fresh on every view (not cached with the roster)
  try { const E = discAll_(divId); (out.officers || []).forEach(o => { o.duty = dutyOf_(E, o.id); }); } catch (e) {}
  return out;
}
function discPub_(x) { const t = DISC_TYPES_.find(y => y.id === x.type); return { id: x.id, discord: x.discord, callsign: x.callsign, name: x.name, type: x.type, label: t ? t.label : x.type, pts: x.pts, reason: x.reason, by: x.by, at: x.at, expires: x.expires, status: x.status, live: x.live }; }
// A division roster tab's layout, worked out from its header row (each division's tab is laid out a little differently):
// name, Discord ID, unit callsign, position (billet), promotion date, status and notes columns, and every spot under them.
// text certifications ("Undercover Ops / Gang Task Force"): the column, the names in a cell, and names leaders added
// that nobody holds yet (kept in Script Properties so they still show as a column)
function divTextCertCol_(v, hr, C, certs) {
  const used = {}; Object.keys(C).forEach(k => { if (C[k] >= 0) used[C[k]] = 1; }); certs.forEach(c => { used[c.col] = 1; });
  return (v[hr] || []).findIndex((h, j) => !used[j] && /certif/i.test(str_(h)) && v.slice(hr + 1).some(r => certTokens_(r[j]).length));
}
function divNoNameCerts_(dv) {
  const n = (str_(dv.name) + " " + str_(dv.id)).toLowerCase();
  return /\bteu\b|traffic/.test(n) ? { M: "RA", N: "FTO", O: "MBU", P: "DUI", Q: "CVE", R: "BPU" }
    : /\bcru\b|crisis/.test(n) ? { K: "CRU Certified", M: "FTO", N: "HRO", O: "Marine", P: "Dive", Q: "S&R", R: "FO" } : {};
}
// certifications that come with the spot: CRU-01 … CRU-32 are CRU Certified (not the honorary HCRU spots)
// lowest rank that can join a division (index into PB_ABBR_: PO 0, PO2 1, PO3 2 …): Admin can set dv.minRank, else
// K9 and TEU take PO2 and above, CID / CRU / ASU take PO3 and above
function divMinIdx_(dv) {
  if (dv.minRank) { const i = PB_ABBR_.indexOf(str_(dv.minRank).toUpperCase()); if (i >= 0) return i; }
  const n = (str_(dv.name) + " " + str_(dv.id)).toLowerCase();
  return /k-?9|canine|\bteu\b|traffic/.test(n) ? 1 : /\bcid\b|investigat|\bcru\b|crisis|\basu\b|air support|aviation/.test(n) ? 2 : 0;
}
function divAutoCerts_(dv) {
  const n = (str_(dv.name) + " " + str_(dv.id)).toLowerCase();
  if (/\bcru\b|crisis/.test(n)) return [{ cert: /cru\s*certif/i, why: "CRU-32 and lower are CRU Certified", test: u => { const m = /^CRU\s*-?\s*(\d{1,3})$/i.exec(str_(u).trim()); return !!m && +m[1] <= 32; } }];
  return [];
}
// tick those boxes on the roster tab too (runs in the background warm-up and after a move / add)
function divAutoCertSync_(dv) {
  const A = divAutoCerts_(dv); if (!A.length) return 0; const L = divLayout_(dv); if (L.error) return 0; let n = 0;
  A.forEach(a => { const c = L.certs.find(x => a.cert.test(x.name) && !x.text && !x.status); if (!c) return;
    L.rows.forEach(r => { if ((r.name || r.id) && a.test(r.unit) && r.raw && r.raw[c.name] !== true) { L.sh.getRange(r.row, c.col + 1).setValue(true); n++; } }); });
  if (n) myDivBust_(dv); return n;
}
function certTokens_(x) {
  const t = str_(x).trim(); if (!t || /^(n\/?a|none|no|x|-+|—|tbd|pending|true|false)$/i.test(t)) return [];
  return t.split(/\s*[\/,;+&|]\s*|\s+and\s+/i).map(y => y.replace(/\s+/g, " ").trim()).filter(y => y && !/^(n|a|n\/a|none)$/i.test(y)).map(y => y.slice(0, 30));
}
function divCertExtra_(dv, set) {
  const k = "DIV_CERTX_" + dv.id;
  if (set) { PROPS_.setProperty(k, JSON.stringify(set.slice(0, 30))); return set; }
  try { return JSON.parse(PROPS_.getProperty(k) || "[]"); } catch (e) { return []; }
}
function divHealTab_(dv, force) {   // re-point a division at its roster tab by stored name when the tab id has drifted (re-imports/reorders change gids)
  try {
    if (!dv || dv.rosterTabId == null) return;
    const want = str_(dv.rosterTabName || "").trim(); if (!want) return;
    // cheap guard: once a division's tab is verified (or fixed) we skip the spreadsheet open for a while.
    // the warm job passes force=true so a drift from a re-import is still caught on the next warm pass.
    const okKey = "divheal_ok_" + dv.id, sc = CacheService.getScriptCache();
    if (!force) { try { if (sc.get(okKey)) return; } catch (e) {} }
    const sheets = rosterBook_().getSheets(), oldGid = Number(dv.rosterTabId);
    const cur = sheets.find(x => x.getSheetId() === oldGid);
    if (cur && cur.getName().trim() === want) { try { sc.put(okKey, "1", 1800); } catch (e) {} return; }   // already pointed at the right-named tab
    const byName = sheets.find(x => x.getName().trim() === want);
    if (!byName || byName.getSheetId() === oldGid) { try { sc.put(okKey, "1", 1800); } catch (e) {} return; }   // no better tab to move to
    dv.rosterTabId = byName.getSheetId();                             // fix the object this request is using
    try { withLock_(() => { const cfg = getConfig_(), d2 = ((cfg.settings || {}).divisions || []).find(x => x.id === dv.id);
      if (d2 && Number(d2.rosterTabId) !== byName.getSheetId()) { d2.rosterTabId = byName.getSheetId(); d2.rosterTabName = want; writeConfig_(cfg, "auto: roster tab re-point"); } }); } catch (e) {}   // persist once so it sticks
    try { sc.removeAll(["div_view9_" + dv.id + "_n", "roster_tab6_" + oldGid, "roster_tab6_" + byName.getSheetId(), "div_top2_" + dv.id]); myDivBust_(dv); sc.put(okKey, "1", 1800); } catch (e) {}
  } catch (e) {}
}
function divLayout_(dv) {
  divHealTab_(dv);
  if (dv.rosterTabId == null) return { error: "This division has no roster tab picked (Admin → Division Command)." };
  const sh = rosterBook_().getSheets().find(x => x.getSheetId() === Number(dv.rosterTabId)); if (!sh) return { error: "The division's roster tab wasn't found." };
  const v = sh.getDataRange().getDisplayValues(); let hr = -1;
  for (let i = 0; i < Math.min(15, v.length) && hr < 0; i++) if (v[i].some(c => /discord/i.test(c)) && v[i].some(c => /name/i.test(c))) hr = i;
  // no "Discord" header (CID calls it "Email ID"): the row with a Name header and a few other headers
  for (let i = 0; i < Math.min(15, v.length) && hr < 0; i++) if (v[i].some(c => /^\s*(officer'?s?\s*)?name\s*$/i.test(c)) && v[i].filter(c => str_(c).trim()).length >= 3) hr = i;
  if (hr < 0) return { error: "Couldn't find the header row (Name / Discord ID) on the " + sh.getName() + " tab." };
  const H = v[hr].map(x => str_(x).trim().toLowerCase()), find = re => H.findIndex(h => re.test(h));
  const C = { name: H.findIndex(h => /(officer'?s?\s*)?name/.test(h) && !/k-?9|dog|pilot|horse|unit/.test(h)), id: find(/discord/), unit: find(/callsign|unit/), billet: find(/rank|billet|position/),
    status: find(/status|activity/), notes: find(/note/), date: find(/promo|date/) };
  { const isD = c => c >= 0 && v.slice(hr + 1, hr + 60).some(r => /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(str_(r[c]).trim()));
    if (C.date >= 0 && !isD(C.date)) C.date = isD(C.date + 1) && !Object.keys(C).some(k => C[k] === C.date + 1) ? C.date + 1 : -1; }
  if (C.date < 0) { const tig = find(/t\.?\s*i\.?\s*g/); if (tig > 0 && v.slice(hr + 1, hr + 40).some(r => /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(str_(r[tig - 1]).trim()))) C.date = tig - 1; }
  { // the Discord ID column by what's in it (17-20 digit numbers), whatever the header says
    const isId = x => /^\s*\d{17,20}\s*$/.test(str_(x)), body = v.slice(hr + 1), n = c => body.filter(r => isId(r[c])).length;
    let best = -1, bn = 0; for (let c = 0; c < (v[hr] || []).length; c++) { if (c === C.name) continue; const k = n(c); if (k > bn) { best = c; bn = k; } }
    if (best >= 0 && bn >= 2 && (C.id < 0 || n(C.id) < bn * 0.6)) C.id = best; }
  if (C.name < 0 || C.id < 0) return { error: "The " + sh.getName() + " tab needs Name and Discord ID columns." };
  // certifications: any column whose cells are tick boxes (TRUE / FALSE) under a header
  const raw = sh.getRange(1, 1, v.length, v[0].length).getValues(), certs = [];
  v[hr].forEach((h, j) => { const name = str_(h).trim(); if (!name || Object.keys(C).some(k => C[k] === j)) return;
    let bools = 0, other = 0; for (let i = hr + 1; i < raw.length; i++) { const x = raw[i][j]; if (x === true || x === false) bools++; else if (str_(x).trim()) other++; }
    if ((bools >= 3 || (bools >= 1 && /cert|qualif/i.test(name))) && bools > other * 3) certs.push({ col: j, name: name.replace(/\s+/g, " ").slice(0, 30) }); });
  // a "Certifications" column written as text ("Undercover Ops / Gang Task Force", "N/A"): each name in it is a certification
  // tick-box columns with no header text (TEU's headers are pictures): known names by column, else "Cert M"
  const NONAME = divNoNameCerts_(dv);
  v[hr].forEach((h, j) => { if (str_(h).trim() || Object.keys(C).some(k => C[k] === j)) return;
    let bools = 0, other = 0; for (let i = hr + 1; i < raw.length; i++) { const x = raw[i][j]; if (x === true || x === false) bools++; else if (str_(x).trim()) other++; }
    if (bools >= 3 && bools > other * 3) { const L1 = String.fromCharCode(65 + j); certs.push({ col: j, name: NONAME[L1] || "Cert " + L1, noHead: true }); } });
  // "Certification Status" (Certified / FTO / Not Certified / N/A): one "Certified" cert, ticked when it says Certified or FTO
  const ST = (v[hr] || []).findIndex((h, j) => /certif/i.test(str_(h)) && !certs.some(c => c.col === j) && !Object.keys(C).some(k => C[k] === j) &&
    v.slice(hr + 1).filter(r => str_(r[j]).trim()).every(r => /^(not\s*)?certified$|^fto$|^n\/?a$|^pending$|^entry$|^in training$|^-+$/i.test(str_(r[j]).trim())));
  if (ST >= 0) certs.unshift({ col: ST, name: "Certified", status: true });
  const TX = divTextCertCol_(v, hr, C, certs);
  if (TX >= 0) { const seen = {}; const add = n => { if (n && !seen[n.toLowerCase()]) { seen[n.toLowerCase()] = 1; certs.push({ col: TX, name: n, text: true }); } };
    for (let i = hr + 1; i < v.length; i++) certTokens_(v[i][TX]).forEach(add); divCertExtra_(dv).forEach(add); }
  const rows = [], billets = [], AUTO = divAutoCerts_(dv); let section = "", prevHead = false;
  for (let i = hr + 1; i < v.length; i++) {
    { // section headings (the roster's own ranks): a row with text but no unit / name / ID, like the MDT roster reads them
      const r0 = v[i], cells = r0.map(c => str_(c).trim()).filter(Boolean), nm0 = C.name >= 0 ? str_(r0[C.name]).trim() : "", id0 = C.id >= 0 ? str_(r0[C.id]).trim() : "";
      const un0 = C.unit >= 0 ? str_(r0[C.unit]).trim() : "";
      if (!nm0 && !id0 && (!un0 || !/\d/.test(un0)) && cells.length && cells.length <= 2 && cells.every(t => !/\d{3,}/.test(t))) {
        const t = cells.join(" · ").replace(/\s*\|\s*/g, " · ").replace(/^[-–—\s]+|[-–—\s]+$/g, "");
        if (!(prevHead && (t.length > 40 || /[:.;]/.test(t))) && !((t.match(/·/g) || []).length > 2)) section = t;
        prevHead = true; continue; }
      prevHead = false; }
    const r = v[i], unit = C.unit >= 0 ? str_(r[C.unit]).trim().toUpperCase() : "", billet = C.billet >= 0 ? str_(r[C.billet]).trim() : "", name = str_(r[C.name]).trim(), id = str_(r[C.id]).replace(/\D/g, "");
    if (!unit && !name && !id) continue;
    if (!name && !id && !/\d/.test(unit)) continue;   // a heading spread over two cells ("Detective" | "Major Crimes Unit"), not an open spot
    const x = { row: i + 1, unit: unit, billet: billet, section: section, name: name, id: id, open: !name && !id && !!unit, certs: {} };
    x.raw = {}; certs.forEach(c => { if (!c.text && !c.status) x.raw[c.name] = raw[i][c.col]; });
    certs.forEach(c => { if (c.status) { if (name || id) x.certs[c.name] = /^(certified|fto)$/i.test(str_(v[i][c.col]).trim()); return; }
      if (c.text) { if (name || id) x.certs[c.name] = certTokens_(v[i][c.col]).some(t => t.toLowerCase() === c.name.toLowerCase()); return; }
      const val = raw[i][c.col]; if (val === true || val === false) x.certs[c.name] = val; });
    if (name || id) AUTO.forEach(a => { const c = certs.find(y => a.cert.test(y.name)); if (c && a.test(unit)) { x.certs[c.name] = true; (x.auto = x.auto || {})[c.name] = a.why; } });
    rows.push(x);
    if (billet && unit) { let b = billets.find(y => y.name === billet); if (!b) { b = { name: billet, open: [], filled: 0 }; billets.push(b); } if (x.open) b.open.push(unit); else b.filled++; }
  }
  const colNames = {}; Object.keys(C).forEach(k => { if (C[k] >= 0) colNames[k] = String.fromCharCode(65 + C[k]); });
  return { sh: sh, hr: hr + 1, cols: C, colNames: colNames, rows: rows, certs: certs, textCol: TX, billets: billets.map(b => ({ name: b.name, filled: b.filled, open: b.open.length, next: b.open[0] || "" })),
    spots: rows.filter(r => r.open).map(r => ({ unit: r.unit, billet: r.billet, section: r.section })) };
}
// Division Command actions that come from the page: discipline, removal, fleet & uniforms
function divExtra_(d, who) {
  const cfg = getConfig_(), divs = (cfg.settings || {}).divisions || [], dv = divs.find(x => x.id === str_(d.division));
  if (!dv) return { ok: false, error: "That division wasn't found." };
  const a = d.action, can = divCanAct_(dv, who);
  if (a === "divDisc") return { ok: true, can: can, types: DISC_TYPES_, ladder: DISC_LADDER_, staff: divStaff_(dv), entries: discAll_(dv.id).sort((x, y) => y.at - x.at).slice(0, 600).map(discPub_),
    post: !!(dv.discWebhookId && webhookById_(dv.discWebhookId)) };
  if (a === "divGear") return { ok: true, can: can, items: gearAll_(dv.id) };
  if (a === "divCerts") { const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
    const cnt = {}; L.rows.forEach(r => { if (r.id) (cnt[r.id] = cnt[r.id] || []).push((r.unit ? r.unit + " " : "") + r.name); });
    return { ok: true, can: can, dupIds: Object.keys(cnt).filter(k => cnt[k].length > 1).map(k => cnt[k]), certs: L.certs.map(c => c.name), people: L.rows.filter(r => r.id || r.name).map(r => ({ id: r.id, name: r.name, unit: r.unit, billet: r.billet, certs: r.certs, auto: r.auto || null })) }; }
  if (a === "divSlots") { const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error }; return { ok: true, can: can, billets: L.billets, spots: L.spots, cols: L.colNames }; }
  if (!can) return { ok: false, error: "Only this division's leaders and assistants (or command) can do that." };
  if (a === "divDiscIssue") {
    const t = DISC_TYPES_.find(x => x.id === str_(d.type)); if (!t) return { ok: false, error: "Pick a type." };
    const id = str_(d.discord).replace(/\D/g, ""), name = clip_(str_(d.name).trim(), 60), cs = clip_(str_(d.callsign).trim(), 16), reason = clip_(str_(d.reason).trim(), 1500);
    if (!name && !id) return { ok: false, error: "Pick the officer." };
    if (!reason && t.id !== "inact1" && t.id !== "inact2") return { ok: false, error: "Write the reason." };
    const pts = d.pts != null && d.pts !== "" ? Math.max(0, Math.min(20, Number(d.pts) || 0)) : t.pts, days = d.days != null && d.days !== "" ? Math.max(0, Math.min(365, Number(d.days) || 0)) : t.days;
    const now = new Date(), rec = { id: "D" + now.getTime().toString(36) + Math.floor(Math.random() * 1296).toString(36), at: now };
    withLock_(() => { const sh = dpSheet_(DISC_SHEET_, DISC_HEAD_);
      sh.appendRow([rec.id, dv.id, id ? "'" + id : "", cellSafe_(cs), cellSafe_(name), t.id, pts, cellSafe_(reason || t.label), cellSafe_(clip_(who.name || "", 60)), now, days ? new Date(now.getTime() + days * 864e5) : "", "active"]); return { ok: true }; });
    let posted = false;
    if (d.post && dv.discWebhookId) { const wh = webhookById_(dv.discWebhookId);
      if (wh) { const live = discAll_(dv.id).filter(x => x.live && x.discord === id && id).reduce((n, x) => n + x.pts, 0);
        const e = { title: t.label + " · " + (cs ? cs + " | " : "") + name, color: t.id === "removal" ? 0xef4444 : pts >= 3 ? 0xf97316 : 0xfbbf24,
          description: clip_(reason || t.label, 1800), fields: [{ name: "Points", value: pts + (days ? " (expires in " + days + " days)" : ""), inline: true }, { name: "Active points", value: String(live), inline: true }, { name: "Issued by", value: clip_(who.name || "—", 80), inline: true }],
          footer: { text: dv.name + " · Division Command" }, timestamp: now.toISOString() };
        const payload = { content: id ? "<@" + id + ">" : "", embeds: [e], allowed_mentions: { users: id ? [id] : [] } }; if (wh.kind === "forum") payload.thread_name = clip_(t.label + " · " + name, 90);
        try { const r = discordPost_(wh.url, payload); posted = !!(r && r.ok !== false); } catch (e2) {} } }
    return { ok: true, id: rec.id, posted: posted };
  }
  if (a === "divDiscRevoke") return withLock_(() => { const x = discAll_(dv.id).find(y => y.id === str_(d.id)); if (!x) return { ok: false, error: "Not found." };
    ss_().getSheetByName(DISC_SHEET_).getRange(x.row, 12).setValue("revoked by " + clip_(who.name || "", 50)); return { ok: true }; });
  if (a === "divCertDef") {   // add / rename / remove a certification (a tick-box column on the division's roster tab)
    const op = str_(d.op), name = clip_(str_(d.name).replace(/\s+/g, " ").trim(), 30), nn = clip_(str_(d.newName).replace(/\s+/g, " ").trim(), 30);
    const res = withLock_(() => { const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
      const sh = L.sh, c = L.certs.find(x => x.name === name), taken = n => L.certs.some(x => x.name.toLowerCase() === n.toLowerCase());
      if (L.textCol >= 0 && (op === "add" || (c && c.text))) {   // certifications written as text in one column: edit the names in the cells
        const X = divCertExtra_(dv);
        if (op === "add") { if (!name) return { ok: false, error: "Name the certification." }; if (taken(name)) return { ok: false, error: "There's already a \"" + name + "\" certification." };
          divCertExtra_(dv, X.concat([name])); return { ok: true, msg: "Added \"" + name + "\" (tick people to write it into column " + String.fromCharCode(65 + L.textCol) + ")" }; }
        if (op === "rename" && !nn) return { ok: false, error: "Type the new name." };
        if (op === "rename" && nn.toLowerCase() !== name.toLowerCase() && taken(nn)) return { ok: false, error: "There's already a \"" + nn + "\"." };
        const rg = sh.getRange(L.hr + 1, L.textCol + 1, Math.max(1, sh.getLastRow() - L.hr), 1), vals = rg.getDisplayValues();
        rg.setValues(vals.map(r => { const t = certTokens_(r[0]); if (!t.some(x => x.toLowerCase() === name.toLowerCase())) return [r[0]];
          const out = op === "rename" ? t.map(x => x.toLowerCase() === name.toLowerCase() ? nn : x) : t.filter(x => x.toLowerCase() !== name.toLowerCase());
          return [out.length ? out.join(" / ") : "N/A"]; }));
        const X2 = X.filter(x => x.toLowerCase() !== name.toLowerCase()); if (op === "rename") X2.push(nn); divCertExtra_(dv, X2);
        return { ok: true, msg: op === "rename" ? "Renamed \"" + name + "\" to \"" + nn + "\"" : "Removed \"" + name + "\" from everyone" }; }
      if (op === "add") {
        if (!name) return { ok: false, error: "Name the certification." }; if (taken(name)) return { ok: false, error: "There's already a \"" + name + "\" certification." };
        const last = L.certs.length ? L.certs[L.certs.length - 1].col + 1 : sh.getLastColumn();   // 1-based column to insert after
        sh.insertColumnAfter(last); const col = last + 1, n = sh.getMaxRows();
        if (L.certs.length) { const src = sh.getRange(1, last, n, 1), dst = sh.getRange(1, col, n, 1);
          src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false); src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false); }
        sh.getRange(L.hr, col).setValue(name);
        L.rows.forEach(r => { if (r.unit || r.name || r.id) { const cell = sh.getRange(r.row, col); if (!L.certs.length) cell.insertCheckboxes(); cell.setValue(false); } });
        return { ok: true, msg: "Added \"" + name + "\" (column " + String.fromCharCode(64 + col) + ")" };
      }
      if (!c) return { ok: false, error: "\"" + name + "\" isn't a certification column on the roster tab." };
      if (c.status) return { ok: false, error: "\"" + name + "\" comes from the Certification Status column (Certified / FTO). Change it on the sheet." };
      if (op === "rename") { if (!nn) return { ok: false, error: "Type the new name." }; if (nn.toLowerCase() !== name.toLowerCase() && taken(nn)) return { ok: false, error: "There's already a \"" + nn + "\"." };
        sh.getRange(L.hr, c.col + 1).setValue(nn); return { ok: true, msg: "Renamed \"" + name + "\" to \"" + nn + "\"" }; }
      if (op === "remove") { sh.deleteColumn(c.col + 1); return { ok: true, msg: "Removed the \"" + name + "\" column" }; }
      return { ok: false, error: "Unknown change." };
    });
    if (res.ok) { myDivBust_(dv);
      divExtra_(Object.assign({}, d, { action: "divDiscIssue", type: "note", discord: "", name: dv.name, callsign: "", reason: res.msg + " on the roster tab.", post: false }), who); }
    return res;
  }
  if (a === "divCertSet") {   // tick / untick a certification box on the division roster tab
    const id = str_(d.discord).replace(/\D/g, ""), cert = str_(d.cert), on = d.on === true || d.on === "true";
    if (!id) return { ok: false, error: "That officer has no Discord ID on the roster." };
    const res = withLock_(() => { const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
      const same = L.rows.filter(x => x.id === id), c = L.certs.find(x => x.name === cert), r = same.length > 1 ? (same.find(x => dnk_(x.name) === dnk_(d.name)) || null) : same[0];
      if (same.length > 1 && !r) return { ok: false, error: "Two people on the roster tab have the same Discord ID (" + same.map(x => x.name).join(" and ") + "). Fix the ID on the sheet first." };
      if (!c) return { ok: false, error: "\"" + cert + "\" isn't a certification column on the roster tab." };
      if (!r) return { ok: false, error: "Couldn't find them on the roster tab." };
      if (!on && r.auto && r.auto[cert]) return { ok: false, error: r.auto[cert] + " automatically — move them to a higher callsign to take it off." };
      if (r.certs[cert] === on) return { ok: true, same: true };
      if (c.status) { const cell = L.sh.getRange(r.row, c.col + 1), cur = str_(cell.getDisplayValue()).trim();
        if (on && /^fto$/i.test(cur)) return { ok: true, same: true }; cell.setValue(on ? "Certified" : "Not Certified"); return { ok: true, name: r.name }; }
      if (c.text) { const cell = L.sh.getRange(r.row, c.col + 1); let t = certTokens_(cell.getDisplayValue()).filter(x => x.toLowerCase() !== cert.toLowerCase());
        if (on) { const order = L.certs.filter(x => x.text).map(x => x.name); t.push(cert); t.sort((p, q) => order.indexOf(p) - order.indexOf(q)); }
        cell.setValue(t.length ? t.join(" / ") : "N/A"); return { ok: true, name: r.name }; }
      L.sh.getRange(r.row, c.col + 1).setValue(on); return { ok: true, name: r.name }; });
    if (res.ok && !res.same) { divExtra_(Object.assign({}, d, { action: "divDiscIssue", type: "cert", reason: (on ? "Certified: " : "Certification removed: ") + cert + (str_(d.reason).trim() ? " · " + str_(d.reason).trim() : ""), post: false }), who);
      myDivBust_(dv); }
    return res;
  }
  if (a === "divPeople") {   // department officers who aren't on this division's roster tab yet (for "Add officer")
    if (!can) return { ok: false, error: "Only this division's leaders and assistants (or command) can do that." };
    const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
    const on = {}; L.rows.forEach(r => { if (r.id) on[r.id] = 1; });
    const min = divMinIdx_(dv), all = promoPeople_().filter(o => o.id && !on[o.id]);
    const P = all.filter(o => !o.trainee && o.idx >= min).map(o => ({ id: o.id, name: o.name, callsign: o.callsign, rank: o.rank, trainee: !!o.trainee }));
    P.sort((x, y) => String(x.callsign).localeCompare(String(y.callsign), undefined, { numeric: true }));
    return { ok: true, people: P, billets: L.billets, minRank: PB_ABBR_[min] || "", hidden: all.length - P.length };
  }
  if (a === "divAdd") {   // put a department officer into the next open callsign of a position on the division's roster tab
    const id = str_(d.discord).replace(/\D/g, ""), want = str_(d.billet).trim(); if (!id) return { ok: false, error: "Pick the officer." };
    const who0 = promoPeople_().find(o => o.id === id); if (!who0) return { ok: false, error: "They're not on the department roster." };
    const min = divMinIdx_(dv); if (who0.trainee || who0.idx < min) return { ok: false, error: dv.name + " is for " + (PB_ABBR_[min] || "") + " and above; " + who0.name + " is " + (who0.rank || "below that") + "." };
    const nm = str_(d.name).trim() || who0.name;
    const res = withLock_(() => {
      const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
      const have = L.rows.find(r => r.id === id); if (have) return { ok: false, error: nm + " is already on the roster" + (have.unit ? " at " + have.unit : "") + "." };
      const C = L.cols, sh = L.sh, dst = L.rows.find(r => r.open && r.billet === want); if (!dst) return { ok: false, error: "No open spot left in " + want + "." };
      const get = c => sh.getRange(dst.row, c + 1);
      get(C.name).setValue(nm); get(C.id).setNumberFormat("@").setValue(id);
      if (C.date >= 0) get(C.date).setValue(new Date(new Date().setHours(0, 0, 0, 0)));
      if (C.status >= 0) { const st = get(C.status); st.setValue(pbDropOpt_(st, "Active")); }
      return { ok: true, to: dst.unit, billet: want, row: dst.row, name: nm };
    });
    if (!res.ok) return res;
    try { divAutoCertSync_(dv); } catch (e) {}
    divExtra_(Object.assign({}, d, { action: "divDiscIssue", discord: id, name: nm, callsign: res.to, type: "note", reason: "Added to " + dv.name + " at " + res.to + " (" + res.billet + ").", post: false }), who);
    try { CacheService.getScriptCache().removeAll(["div_view9_" + dv.id + "_n", "roster_tab6_" + dv.rosterTabId, "roster_tab6_" + dv.rosterTabId + "_all", "roster_tab6_" + dv.rosterTabId + "_" + [divUnitCol_(dv), dv.positionCol].filter(Boolean).join(""), "div_hq_" + dv.id, "mydivs3_" + id]); myDivBust_(dv); } catch (e) {}
    return res;
  }
  if (a === "divMove") {   // move / promote inside the division: into the next open callsign of the picked position
    const id = str_(d.discord).replace(/\D/g, ""), want = str_(d.billet).trim(); if (!id) return { ok: false, error: "That officer has no Discord ID on the roster, so they can't be moved here." };
    const res = withLock_(() => {
      const L = divLayout_(dv); if (L.error) return { ok: false, error: L.error };
      const same = L.rows.filter(r => r.id === id), C = L.cols, sh = L.sh, src = same.length > 1 ? (same.find(r => dnk_(r.name) === dnk_(d.name)) || same[0]) : same[0];
      if (!src) return { ok: false, error: "Couldn't find them on the " + (dv.rosterTabName || dv.name) + " roster tab." };
      const to = str_(d.to).trim().toUpperCase();
      const dst = to ? L.rows.find(r => r.open && r.unit === to && r.row !== src.row) : L.rows.find(r => r.open && r.billet === want && r.row !== src.row);
      if (!dst) return { ok: false, error: to ? to + " isn't open any more — refresh and pick another spot." : "No open spot left in " + want + "." };
      const get = (row, c) => c < 0 ? null : sh.getRange(row, c + 1);
      const name = get(src.row, C.name).getValue(), notes = C.notes >= 0 ? get(src.row, C.notes).getValue() : "", stat = C.status >= 0 ? str_(get(src.row, C.status).getDisplayValue()) : "";
      get(dst.row, C.name).setValue(name); get(dst.row, C.id).setNumberFormat("@").setValue(id);
      if (C.date >= 0) get(dst.row, C.date).setValue(new Date(new Date().setHours(0, 0, 0, 0)));
      if (C.status >= 0) { const st = get(dst.row, C.status); st.setValue(stat && !/^(n\/?a)?$/i.test(stat.trim()) ? stat : pbDropOpt_(st, "Active")); }
      if (C.notes >= 0 && notes !== "") get(dst.row, C.notes).setValue(notes);
      // their certifications and the division's own columns (K9 name, Qualification…) go with them; formulas and the rank / unit / T.I.G. stay put
      const W = sh.getLastColumn(), sv = sh.getRange(src.row, 1, 1, W), dvv = sh.getRange(dst.row, 1, 1, W), sF = sv.getFormulas()[0], dF = dvv.getFormulas()[0], sV = sv.getValues()[0], dV = dvv.getValues()[0], H = sh.getRange(L.hr, 1, 1, W).getDisplayValues()[0];
      const fixed = {}; [C.unit, C.billet, C.name, C.id, C.date, C.status, C.notes].forEach(c => { if (c >= 0) fixed[c] = 1; });
      const certCols = {}; L.certs.forEach(c => { certCols[c.col] = c; });
      for (let j = 0; j < W; j++) { if (fixed[j] || sF[j] || dF[j]) continue; const h = str_(H[j]).trim(), x = sV[j];
        if (!certCols[j] && (!h || /t\.?\s*i\.?\s*g|strike|rank|billet|position|unit|callsign/i.test(h))) continue;
        const d0 = dV[j], empty0 = d0 === "" || d0 === null || d0 === false || /^(n\/?a|-+)$/i.test(str_(d0).trim());
        if (x === "" || x === null || (!certCols[j] && !empty0)) continue;   // a value the open spot already has (its role…) belongs to the position
        sh.getRange(dst.row, j + 1).setValue(x);
        const cell = sh.getRange(src.row, j + 1); if (d0 === "" || d0 === null) cell.clearContent(); else cell.setValue(d0); }   // the old spot gets what the open one had
      [C.name, C.id, C.date, C.notes].filter(c => c >= 0).forEach(c => get(src.row, c).clearContent());
      if (C.status >= 0) { const st = get(src.row, C.status); st.setValue(pbDropOpt_(st, "N/A")); }
      return { ok: true, from: src.unit, to: dst.unit, billet: dst.billet || want, row: dst.row };
    });
    if (!res.ok) return res;
    try { divAutoCertSync_(dv); } catch (e) {}
    divExtra_(Object.assign({}, d, { action: "divDiscIssue", type: "note", reason: "Moved " + (res.from || "") + " → " + res.to + " (" + res.billet + ").", post: false }), who);
    try { CacheService.getScriptCache().removeAll(["div_view9_" + dv.id + "_n", "roster_tab6_" + dv.rosterTabId, "roster_tab6_" + dv.rosterTabId + "_all", "roster_tab6_" + dv.rosterTabId + "_" + [divUnitCol_(dv), dv.positionCol].filter(Boolean).join(""), "div_hq_" + dv.id]); } catch (e) {}
    return res;
  }
  if (a === "divRemove") {   // take them off the division's roster tab (their name and Discord ID cells), and log it
    const id = str_(d.discord).replace(/\D/g, ""), name = str_(d.name).trim(), cs = str_(d.callsign).trim();
    if (!id && !name) return { ok: false, error: "Pick the officer." };
    if (dv.rosterTabId == null) return { ok: false, error: "This division has no roster tab picked (Admin → Division Command)." };
    const res = withLock_(() => {
      const sh = rosterBook_().getSheets().find(x => x.getSheetId() === Number(dv.rosterTabId)); if (!sh) return { ok: false, error: "The division's roster tab wasn't found." };
      const v = sh.getDataRange().getDisplayValues(); let hit = -1;
      for (let i = 0; i < v.length && hit < 0; i++) if (id ? v[i].some(c => str_(c).replace(/\D/g, "") === id) : v[i].some(c => nameKey_(c) && nameKey_(c) === nameKey_(name))) hit = i;
      if (hit < 0) return { ok: false, error: "Couldn't find them on the " + (dv.rosterTabName || dv.name) + " roster tab." };
      const nk = nameKey_(name), cols = [];
      v[hit].forEach((c, j) => { const t = str_(c).trim(); if (!t) return; if ((id && t.replace(/\D/g, "") === id) || (nk && nameKey_(t) && (nameKey_(t) === nk || nameKey_(t).indexOf(nk) !== -1))) cols.push(j); });
      cols.forEach(j => sh.getRange(hit + 1, j + 1).clearContent());
      return { ok: true, row: hit + 1, cleared: cols.length };
    });
    if (!res.ok) return res;
    const why = { inactive: "Inactive", discipline: "Discipline", resigned: "Resigned" }[str_(d.kind)] || "";
    divExtra_(Object.assign({}, d, { action: "divDiscIssue", type: d.kind === "resigned" ? "resigned" : "removal", reason: (why ? why + ": " : "") + (str_(d.reason).trim() || "Removed from " + dv.name + " (row " + res.row + " cleared on the roster)."), post: d.post }), who);
    try { CacheService.getScriptCache().removeAll(["div_view9_" + dv.id + "_n", "roster_tab6_" + dv.rosterTabId, "roster_tab6_" + dv.rosterTabId + "_all", "roster_tab6_" + dv.rosterTabId + "_" + [divUnitCol_(dv), dv.positionCol].filter(Boolean).join(""), "div_hq_" + dv.id]); } catch (e) {}
    return { ok: true, row: res.row };
  }
  if (a === "divGearSave") {
    const it = d.item || {}, kind = it.kind === "uniform" ? "uniform" : it.kind === "rules" ? "rules" : "vehicle";
    const clean = { name: clip_(str_(it.name).trim(), 60), photo: clip_(str_(it.photo).trim(), 400), note: clip_(str_(it.note).trim(), 300) };
    if (!clean.name) return { ok: false, error: "Give it a name." };
    if (clean.photo && !/^https:\/\//i.test(clean.photo)) clean.photo = "";
    if (kind === "rules") { clean.name = clean.name || "Fleet rules"; clean.lines = (Array.isArray(it.lines) ? it.lines : []).slice(0, 20).map(x => clip_(str_(x).trim(), 160)).filter(Boolean); }
    else if (kind === "vehicle") Object.assign(clean, { rank: clip_(str_(it.rank), 30), code: clip_(str_(it.code), 40), livery: clip_(str_(it.livery), 60), extras: clip_(str_(it.extras), 60), use: clip_(str_(it.use), 120),
      // what each officer title is allowed to run on this vehicle
      tiers: (Array.isArray(it.tiers) ? it.tiers : []).slice(0, 8).map(t => ({ who: clip_(str_(t.who).trim(), 50), livery: clip_(str_(t.livery).trim(), 60), color: clip_(str_(t.color).trim(), 60), extras: clip_(str_(t.extras).trim(), 80), opt: clip_(str_(t.opt).trim(), 80) })).filter(t => t.who) });
    else Object.assign(clean, { code: clip_(str_(it.code), 40), when: clip_(str_(it.when), 120), items: (Array.isArray(it.items) ? it.items : []).slice(0, 14).map(x => ({ k: clip_(str_(x.k), 30), v: clip_(str_(x.v), 80) })).filter(x => x.k || x.v) });
    return withLock_(() => { const sh = dpSheet_(GEAR_SHEET_, GEAR_HEAD_), cur = gearAll_(dv.id, true).find(x => x.id === str_(it.id));
      const row = [cur ? cur.id : "G" + Date.now().toString(36), dv.id, kind, JSON.stringify(clean), cellSafe_(clip_(who.name || "", 60)), new Date()];
      if (cur) sh.getRange(cur.row, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
      CacheService.getScriptCache().remove("gear_all"); return { ok: true, id: row[0] }; });
  }
  if (a === "divGearDel") return withLock_(() => { const cur = gearAll_(dv.id, true).find(x => x.id === str_(d.id)); if (!cur) return { ok: false, error: "Not found." };
    ss_().getSheetByName(GEAR_SHEET_).deleteRow(cur.row); CacheService.getScriptCache().remove("gear_all"); return { ok: true }; });
  return { ok: false, error: "Unknown action." };
}
function gearAll_(divId, rows) {
  gearSeedTeu_();
  const sh = ss_().getSheetByName(GEAR_SHEET_); if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, GEAR_HEAD_.length).getValues().map((r, i) => { let data = {}; try { data = JSON.parse(r[3] || "{}"); } catch (e) {}
    return Object.assign({ id: str_(r[0]), div: str_(r[1]), kind: str_(r[2]) }, data, rows ? { row: i + 2 } : {}); }).filter(x => x.id && (!divId || x.div === divId));
}
// one time: the TEU Vehicle Roster 1.2 sheet, loaded into TEU's division fleet (leaders edit it in Division Command after this)
function gearSeedTeu_() {
  if (PROPS_.getProperty("PATCH_TEUFLEET")) return;
  const dv = ((getConfig_().settings || {}).divisions || []).find(x => /\bteu\b|traffic/i.test(str_(x.name) + " " + str_(x.id))); if (!dv) return;
  PROPS_.setProperty("PATCH_TEUFLEET", "1");
  const T = (who, livery, color, extras, opt) => ({ who: who, livery: livery, color: color, extras: extras, opt: opt });
  const V = (name, code, rank, tiers, note) => ({ kind: "vehicle", name: name, code: code, rank: rank, livery: "", extras: "", use: "", photo: "", note: note || "", tiers: tiers });
  const items = [
    { kind: "rules", name: "Fleet rules", photo: "", note: "", lines: ["No suspension modifications allowed", "\"Keep Vehicle Clean\" must be selected", "No changes to headlight color allowed"] },
    V("Wide Body Charger", "lspd_c3vcat", "TEU Probationary Officer+", [T("TEU Probationary Officer", "Livery #1", "Galaxy Blue #31", "1 / 5 / 7 / 8 / 12", "Extra #10"), T("TEU Officer", "Livery #1 or #2", "White #65", "1 / 5 / 7 / 8 / 13", "Extra #10"), T("TEU Officer II to Senior Officer", "Livery #1 or #2", "Black #1 or #31", "1 / 5 / 7 / 8 / 14", "Extra #10"), T("TEU FTO", "Any livery", "#1, #31 or #65", "Any configuration", "Slick top authorized")]),
    V("TEU Camaro", "lspd_c3exorcistp", "TEU Officer+", [T("TEU Officer", "Livery #1", "White #65", "1 / 5 / 8 / 12", "Extra #10"), T("TEU Officer II to Senior Officer", "Livery #1", "Black #1 or #31", "1 / 5 / 8 / 13", "Extra #11"), T("TEU FTO", "Livery #2 or #1", "#1, #31 or #65", "Any configuration", "Slick top authorized")]),
    V("23 Charger", "1135", "TEU Officer+", [T("TEU Officer", "Livery #3", "White #65", "1 / 4 / 5 / 7 / 8 / 9 / 10", "No optionals"), T("TEU Officer II to Senior Officer", "Livery #3", "Black #1", "1 / 4 / 5 / 7 / 8 / 9 / 11", "No optionals"), T("TEU FTO", "Livery #3", "#1, #31 or #65", "Any configuration", "Slick top authorized")]),
    V("2020 F-250", "1394", "TEU Senior Officer+", [T("TEU Senior Officer", "Livery #2", "No color needed", "1 / 3 / 11", "5 / 6 / 8 / 9 / 10 / 12"), T("TEU FTO", "Livery #2", "No color needed", "1 / 3 / 11", "5 / 6 / 8 / 9 / 10 / 13"), T("CVE Certified", "Livery #1", "No color needed", "3 / 11", "#12")]),
    V("DUI 2024 F-250", "1397", "DUI Certified", [T("DUI Certified", "Livery #4", "No color", "#7", "No extras")]),
    V("MBU BMW", "1670", "MBU", [T("MBU", "B/W LSPD livery", "Black or white", "All extras", "No optionals")]),
    V("MBU Harley", "1671", "MBU", [T("MBU", "B/W LSPD livery", "Black or white", "All extras", "No optionals")]),
    V("MW", "lspd_22gscrb", "TEU FTO + Command", [T("TEU FTO + Command", "Livery #0 or #1", "#1, #31, #65 or #74", "3 / 4 / 5 / 6 / 7 / 8 / 9 / 10", "No optionals")]),
    V("TEU Bicycle", "LSPD_c3policebike", "Bicycle Patrol Certified", [T("Bicycle Patrol Certified", "N/A", "#1 Black", "N/A", "Extra #1")]),
    V("2025 Durango Pursuit", "lspd_25ValorDur", "TEU Senior Officer+", [T("TEU Senior Officer", "Livery #1, #2, #3 or unmarked", "No color", "5 / 6 / 7 / 11", ""), T("TEU FTO", "Livery #1, #2, #3 or unmarked", "No color", "5 / 6 / 7 / 11", ""), T("TEU Command", "Livery #1, #2, #3 or unmarked", "No color", "5 / 6 / 7 / 11", "")], "Hardtop only. 32 siren.")
  ];
  try { const sh = dpSheet_(GEAR_SHEET_, GEAR_HEAD_), now = new Date(), base = Date.now();
    sh.getRange(sh.getLastRow() + 1, 1, items.length, GEAR_HEAD_.length).setValues(items.map((x, i) => { const kind = x.kind; const data = Object.assign({}, x); delete data.kind;
      return ["G" + (base + i).toString(36), dv.id, kind, JSON.stringify(data), "TEU Vehicle Roster 1.2", now]; }));
    CacheService.getScriptCache().remove("gear_all"); } catch (e) { PROPS_.deleteProperty("PATCH_TEUFLEET"); }
}
// ---- MDT → My Division: what a division member sees about their own division(s) ----
// the divisions whose roster tab has this officer on it
function myDivisions_(id) {
  if (!id) return [];
  const c = CacheService.getScriptCache(), ck = "mydivs3_" + id, hit = c.get(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = [];
  ((getConfig_().settings || {}).divisions || []).forEach(dv => { divHealTab_(dv); if (dv.rosterTabId == null) return;
    try { if ((getRosterTab_(dv.rosterTabId, false, [], false, false).people || []).some(p => p.id === id && !rosterVacant_(p))) out.push({ id: dv.id, name: dv.name, color: dv.color, logoUrl: dv.logoUrl }); } catch (e) {} });
  try { c.put(ck, JSON.stringify(out), 900); } catch (e) {}
  return out;
}
function myDivision_(acct, divId) {
  const mine = myDivisions_(acct.id), dvs = (getConfig_().settings || {}).divisions || [], dv = dvs.find(x => x.id === divId);
  if (!dv || !mine.some(x => x.id === divId)) return { ok: false, error: "You're not on that division's roster." };
  const V = divView_({ division: dv.id }, { username: "", role: "officer" }); if (!V || !V.officers) return { ok: false, error: "Couldn't load the division." };
  const me = V.officers.find(o => o.id === acct.id); if (!me) return { ok: false, error: "You're not on that division's roster." };
  const P = RACE_PTS_, W0 = raceWeek_(), DAY = 864e5, staff = divStaff_(dv, V.officers);
  // division race points per officer, between two times (same rules as the Command Center)
  const ptsOf = (key, from, to, items) => { const cap = {}; let n = 0;
    V.reports.filter(r => r.at >= from && r.at < to).slice().sort((a, b) => a.at - b.at).forEach(r => {
      const au = r.author && r.author.key === key, as = !au && (r.tagged || []).some(t => t.key === key); if (!au && !as) return;
      const k = new Date(r.at).toDateString() + (au ? "r" : "a"); cap[k] = (cap[k] || 0) + 1;
      const g = cap[k] <= (au ? P.capReports : P.capAssists) ? (au ? P.report + (P[r.grade] || 0) : P.assist) : 0; n += g;
      if (items) items.push({ at: r.at, kind: au ? "filed" : "assist", title: r.title || r.formTitle, form: r.formTitle, grade: r.grade || "", pts: g }); });
    return n; };
  const items = [], ptsW = ptsOf(me.key, W0, Infinity, items), weeks = [];
  for (let k = 1; k <= 4; k++) weeks.push(ptsOf(me.key, W0 - k * 7 * DAY, W0 - (k - 1) * 7 * DAY));
  const NW = dv.inactWeeks == null ? 3 : dv.inactWeeks; let stage = 0;
  if (!ptsW && !me.loa && !me.exempt && NW) for (let k = 0; k < weeks.length && !weeks[k]; k++) stage++;
  const board = V.officers.map(o => ({ name: o.name, callsign: o.callsign, pts: ptsOf(o.key, W0, Infinity), me: o.id === acct.id })).filter(x => x.pts).sort((a, b) => b.pts - a.pts).slice(0, 10);
  let race = null;
  try { const ov = divOverview_(null, { username: "", role: "officer", key: acct.id }, true), L = (ov.divisions || []).slice().sort((a, b) => b.week.points - a.week.points), i = L.findIndex(x => x.id === dv.id);
    if (i !== -1) race = { rank: i + 1, of: L.length, points: L[i].week.points, last: L[i].lastWeek ? L[i].lastWeek.points : 0, ahead: i ? { name: L[i - 1].name, points: L[i - 1].week.points } : null, weekEnd: W0 + 7 * DAY,
      standings: L.map(x => ({ name: x.name, color: x.color, points: x.week.points, me: x.id === dv.id })) }; } catch (e) {}
  const MD = myDivData_(dv), CERTS = myDivCerts_(dv), prof = myDivPick_(MD, "prof", acct.id, me.name) || { fields: [] }, RC = myDivRosterCols_(dv);
  const DCS = {}; try { promoPeople_().forEach(p => { if (p.id && p.callsign) DCS[p.id] = p.callsign; }); } catch (e) {}
  let lf = 0, la = 0, lp = 0, first = 0; V.reports.forEach(r => { const au = r.author && r.author.key === me.key, as = !au && (r.tagged || []).some(t => t.key === me.key); if (!au && !as) return; if (au) lf++; else la++; if (!first || r.at < first) first = r.at; });
  lp = ptsOf(me.key, 0, Infinity); const place = board.findIndex(x => x.me) + 1;
  const D = discAll_(dv.id).filter(x => x.discord === acct.id).sort((a, b) => b.at - a.at), live = D.filter(x => x.live).reduce((n, x) => n + x.pts, 0);
  let lad = DISC_LADDER_[0]; DISC_LADDER_.forEach(l => { if (live >= l.min) lad = l; });
  return { ok: true, division: { id: dv.id, name: dv.name, color: dv.color, logoUrl: dv.logoUrl, tagline: dv.tagline, quotaPts: dv.quotaPts || 0, inactWeeks: NW },
    me: { name: me.name, duty: me.duty || null, section: me.section || "", callsign: me.callsign, deptCallsign: DCS[acct.id] || me.alt || "", rank: me.rank, profile: prof, life: { filed: lf, assists: la, pts: lp, first: first, best: Math.max.apply(null, [ptsW].concat(weeks)) }, place: place, onBoard: board.length, loa: !!me.loa, exempt: me.exempt || "", staff: staff.indexOf(acct.id) !== -1, ptsW: ptsW, weeks: weeks, stage: Math.min(stage, NW || 0), items: items.sort((a, b) => b.at - a.at).slice(0, 30) },
    weekStart: W0, weekEnd: W0 + 7 * DAY, board: board, race: race,
    record: { points: live, ladder: lad.label, entries: D.slice(0, 40).map(discPub_) },
    rosterCols: RC.fields, roster: V.officers.map(o => ({ name: o.name, duty: o.duty ? { lvl: o.duty.lvl, label: o.duty.label, until: o.duty.until } : null, callsign: o.callsign, dept: DCS[o.id] || o.alt || "", id: o.id || "", date: (myDivPick_(MD, "rc", o.id, o.name) || {}).date || "", billet: (myDivPick_(MD, "rc", o.id, o.name) || {}).billet || "", f: (myDivPick_(MD, "rc", o.id, o.name) || {}).f || {}, rank: o.rank, section: o.section, loa: !!o.loa, staff: !!o.id && staff.indexOf(o.id) !== -1, me: o.id === acct.id, certs: (myDivPick_(MD, "by", o.id, o.name) || []) })),
    gear: gearAll_(dv.id), certNames: CERTS.names, myCerts: myDivPick_(MD, "by", acct.id, me.name) || [], dupIds: Object.keys(MD.dup || {}).map(k => MD.dup[k]) };
}
// ---- MDT → My certifications: everything this officer is certified in ----
//  FTO program: SGT and above are FTOs; a CPL is an FTO in training until they've witnessed one GOM training and led one
//  (with a SGT+ supervising), then they're a GOM FTO. Plus the tick / ✔ columns on the Personnel roster and every division they're in.
function myCerts_(acct) {
  const o = promoPeople_().find(x => x.id === acct.id) || null, fto = [];
  if (o && !o.trainee) {
    if (o.idx >= 4) fto.push({ name: "FTO", has: true, how: "Sergeant and above", src: "auto" });
    else if (o.idx === 3) { const c = o.cpl || {}, done = !!c.certAt;
      fto.push(done ? { name: "GOM FTO", has: true, how: "Witnessed and led a GOM training", since: c.certAt, src: "auto" }
        : { name: "FTO in training", has: true, how: "Corporal", src: "auto", steps: [{ t: "Witness a GOM training", done: (c.witness || 0) > 0 }, { t: "Lead a GOM training with a SGT+ supervising", done: (c.lead || 0) > 0 }], next: "GOM FTO" }); }
  }
  // Personnel / Onboarding roster: the ✔ / tick-box columns on their row
  const dept = []; try { const book = rosterBook_();
    [PERSONNEL_TAB_, ONBOARD_TAB_].some(tab => { const sh = book.getSheetByName(tab); if (!sh || sh.getLastRow() < 2) return false;
      const v = sh.getDataRange().getValues(), dv = sh.getDataRange().getDisplayValues(); let hr = -1;
      for (let i = 0; i < Math.min(8, v.length) && hr < 0; i++) if (dv[i].some(c => /discord/i.test(c))) hr = i;
      if (hr < 0) return false; const idc = dv[hr].findIndex(c => /discord/i.test(c));
      const row = v.findIndex((r, i) => i > hr && str_(dv[i][idc]).replace(/\D/g, "") === acct.id); if (row < 0) return false;
      const seen = {};
      dv[hr].forEach((h, j) => { const name = str_(h).replace(/\s+/g, " ").trim(); if (!name || seen[name] || /loa|leave|status|activ|strike|hold|term|remov|suspend|note|date|discord|name|rank|call/i.test(name)) return;
        let marks = 0; for (let i = hr + 1; i < Math.min(v.length, hr + 80); i++) { const x = v[i][j]; if (x === true || x === false || /^[✔✓✗✘x]$/i.test(str_(x).trim())) marks++; }
        if (marks < 3) return; const x = v[row][j], has = x === true || /^[✔✓]$/.test(str_(x).trim()); seen[name] = 1; dept.push({ name: name, has: has, src: tab === PERSONNEL_TAB_ ? "Personnel roster" : "Onboarding roster" }); });
      return true; }); } catch (e) {}
  const divs = myDivisions_(acct.id).map(m => { const dv = ((getConfig_().settings || {}).divisions || []).find(x => x.id === m.id); if (!dv) return null;
    const MD = myDivData_(dv), C = myDivCerts_(dv), mine = myDivPick_(MD, "by", acct.id, o ? o.name : acct.name) || []; return { id: dv.id, name: dv.name, color: dv.color, certs: C.names.map(n => ({ name: n, has: mine.indexOf(n) !== -1 })) }; }).filter(Boolean);
  return { ok: true, rank: o ? o.rank : "", fto: fto, dept: dept, divisions: divs };
}
// every member's certifications in a division (from its roster tab's tick boxes), cached a few minutes
// everything the MDT's My Division pages need from a division's roster tab, read ONCE per division and cached 15 minutes
// (warmed every 10 minutes in the background): certs, each officer's row (billet, unit, date, extra columns)
function myDivData_(dv, fresh) {
  const k = "mydiv_data3_" + dv.id;
  if (!fresh) { const hit = bigGet_(k); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const out = { names: [], by: {}, fields: [], rc: {}, prof: {}, dup: {}, byFirst: {}, nm: {}, byN: {}, rcN: {}, profN: {} };
  try { const L = divLayout_(dv); if (!L.error) {
    out.names = L.certs.map(x => x.name);
    const v = L.sh.getDataRange().getDisplayValues(), H = v[L.hr - 1] || [], skip = {};
    Object.keys(L.cols).forEach(q => { if (L.cols[q] >= 0) skip[L.cols[q]] = 1; }); L.certs.forEach(x => { skip[x.col] = 1; });
    const ext = []; H.forEach((h, j) => { const name = str_(h).replace(/\s+/g, " ").trim();
      if (skip[j] || !name || /strike|discipline|warning|note|status|activity|discord|^id$/i.test(name)) return;
      if (L.rows.some(r => r.id && str_((v[r.row - 1] || [])[j]).trim() && !/^(true|false)$/i.test(str_(v[r.row - 1][j]).trim()))) ext.push({ col: j, name: name.length > 18 ? name.split(" ")[0] : name }); });
    out.fields = ext.slice(0, 4).map(x => x.name);
    L.rows.forEach(r => { if (!r.id) return; const row = v[r.row - 1] || [], f = {}, pf = [];
      out.by[r.id] = Object.keys(r.certs).filter(n => r.certs[n]);
      ext.forEach((x, i) => { const val = str_(row[x.col]).trim(); if (!val || /^(true|false)$/i.test(val)) return; if (i < 4) f[x.name] = val.slice(0, 40); if (val.length <= 60 && pf.length < 8) pf.push({ k: x.name.slice(0, 24), v: val }); });
      const date = L.cols.date >= 0 ? str_(row[L.cols.date]).trim() : "";
      const rc = { date: date, billet: r.billet, f: f }, pr = { unit: r.unit, billet: r.billet, date: date, fields: pf }, ce = out.by[r.id];
      if (out.rc[r.id]) { out.dup[r.id] = (out.dup[r.id] || [out.rc[r.id]._n]).concat([r.name]); out.by[r.id] = out.byFirst[r.id]; } else { out.rc[r.id] = rc; out.prof[r.id] = pr; out.byFirst[r.id] = ce; rc._n = r.name; }
      const k = dnk_(r.name); if (k) { out.nm[k] = 1; out.byN[k] = ce; out.rcN[k] = rc; out.profN[k] = pr; } }); } } catch (e) {}
  try { bigPut_(k, JSON.stringify(out), 900); } catch (e) {}
  return out;
}
// "1704 | L. Watkins" → "lwatkins": matches a roster row to an officer when two rows share one Discord ID by mistake
function dnk_(n) { return str_(n).split("|").pop().toLowerCase().replace(/[^a-z]/g, ""); }
function myDivPick_(D, map, id, name) { if (D.dup && D.dup[id] && name) { const k = dnk_(name), hit = (D.nm || {})[k]; if (hit) return (D[map + "N"] || {})[k]; } return (D[map] || {})[id]; }
function myDivProfile_(dv, id) { return myDivData_(dv).prof[id] || { fields: [] }; }
function myDivRosterCols_(dv) { const D = myDivData_(dv); return { fields: D.fields, by: D.rc }; }
function myDivCerts_(dv) { const D = myDivData_(dv); return { names: D.names, by: D.by }; }
function myDivBust_(dv) { try { CacheService.getScriptCache().removeAll(["mydiv_data3_" + dv.id, "mydiv_data3_" + dv.id + "_n"]); } catch (e) {} }
// MDT Fleet / Uniform pages: every division's own vehicles and outfits
function gearForMdt_() {
  const c = CacheService.getScriptCache(), hit = c.get("gear_all"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const divs = divList_(), all = gearAll_(), out = divs.map(dv => ({ id: dv.id, name: dv.name, color: dv.color, logoUrl: dv.logoUrl, vehicles: all.filter(x => x.div === dv.id && x.kind === "vehicle"), uniforms: all.filter(x => x.div === dv.id && x.kind === "uniform"), rules: (all.find(x => x.div === dv.id && x.kind === "rules") || {}).lines || [] })).filter(x => x.vehicles.length || x.uniforms.length);
  try { c.put("gear_all", JSON.stringify(out), 600); } catch (e) {}
  return out;
}
function divList_() { return ((getConfig_().settings || {}).divisions || []).map(x => ({ id: x.id, name: x.name, color: x.color, logoUrl: x.logoUrl, tagline: x.tagline })); }
// the report log. Lists only need the first 16 columns; the full report text and data (the big cells) are read
// only when a report is opened (full = true). Read once per request.
var ACT_MEMO_ = null;
function actRows_(full) {
  if (ACT_MEMO_ && (ACT_MEMO_.full || !full)) return ACT_MEMO_.rows;
  const sh = actSheet_(), n = sh.getLastRow(), w = full ? Math.max(sh.getLastColumn(), 18) : 16;
  const v = n < 2 ? [] : sh.getRange(1, 1, n, w).getValues(), out = [];
  for (let i = 1; i < v.length; i++) { const r = v[i]; if (!str_(r[0])) continue;
    let people = []; try { people = JSON.parse(str_(r[5]) || "[]"); } catch (e) {}
    out.push({ row: i + 1, id: str_(r[0]), at: isDate_(r[1]) ? r[1].getTime() : new Date(r[1]).getTime() || 0, form: str_(r[2]), no: str_(r[3]), title: str_(r[4]), people: people, summary: str_(r[6]),
      threadId: str_(r[7]).replace(/^'/, ""), messageId: str_(r[8]).replace(/^'/, ""), webhookId: str_(r[9]), content: str_(r[10]),
      grade: str_(r[11]), gradedBy: str_(r[12]), comments: str_(r[13]), gradedAt: isDate_(r[14]) ? r[14].getTime() : 0, source: str_(r[15]), report: str_(r[16] || ""), data: str_(r[17] || "") }); }
  ACT_MEMO_ = { full: !!full, rows: out };
  return out;
}
// Everything the Division Command page shows for one division: its officers + every report from its forms.
// Stats, leaderboard, quotas and alerts are worked out in the browser from this.
// roster names: "L-404 | 1T-03 | N. James" -> callsign L-404, division (unit) callsign 1T-03, name N. James
const CS_SEG_ = /^(?=[^.]*\d)[A-Za-z0-9]{1,5}(?:\s*-\s*|\s)?[A-Za-z0-9]{0,5}$/;
function rosterName_(raw) {
  const name = str_(raw);
  if (name.indexOf("|") === -1) { const cs = callKey_(name) ? (/\b[A-Za-z]{1,4}\s*-?\s*\d{1,5}\b/.exec(name) || [""])[0] : ""; return { cs: cs, unit: "", n: name.replace(cs, "").trim() || name }; }
  const seg = name.split("|").map(x => x.trim()); let i = 0; const css = [];
  while (i < seg.length - 1 && CS_SEG_.test(seg[i])) css.push(seg[i++]);
  if (!css.length) css.push(seg[i++]);   // old rule: the first part is the callsign
  return { cs: css[0] || "", unit: css[1] || "", n: seg.slice(i).join(" | ") };
}
// an open spot on a roster: no Discord ID and no officer name (just a unit callsign, "VACANT", "—"…)
function rosterVacant_(p) {
  if (p.id) return false;
  const n = rosterName_(p.name).n.replace(/[()\[\]]/g, "").trim();
  return !n || CS_SEG_.test(n) || /^(vacant|open|opening|available|n\/?a|tbd|tba|none|empty|unassigned|reserved|-+|—+|\.+|x+)$/i.test(n) || (n === p.name.trim() && CS_SEG_.test(n));
}
// the column on each division's roster tab that holds the division callsign (K9-04, TEU-12…). Admin → Division Command
// can set it; otherwise K9 / CID / ASU use column C and TEU / CRU use column G.
function divUnitCol_(dv) {
  if (dv.unitCol) return dv.unitCol;
  const n = (str_(dv.name) + " " + str_(dv.id)).toLowerCase();
  return /k-?9|canine/.test(n) ? "C" : /\bcid\b|investigat|detective/.test(n) ? "C" : /\bteu\b|traffic/.test(n) ? "G" : /\basu\b|air support|aviation/.test(n) ? "C" : /\bcru\b|crisis|response/.test(n) ? "G" : "";
}
function divView_(d, me) {
  const cfg = getConfig_(), divs = (cfg.settings || {}).divisions || [];
  const dv = divs.find(x => x.id === str_(d.division)) || divs[0];
  if (!dv) return { ok: true, divisions: [], me: { username: me.username, role: me.role } };
  divHealTab_(dv);
  const cache = CacheService.getScriptCache(), ck = "div_view9_" + dv.id;   // (v153: unit column defaults)
  if (!d.fresh) { const hit = bigGet_(ck); if (hit) { try { return dutyAttach_(Object.assign(JSON.parse(hit), { me: { username: me.username, role: me.role }, cached: true }), dv.id); } catch (e) {} } }
  // officers from the division's roster tab
  let officers = [], rosterError = "";
  const LOA_ = loaIds_(), UC = divUnitCol_(dv);
  if (dv.rosterTabId != null) {
    try { const t = getRosterTab_(dv.rosterTabId, !!d.fresh, [UC, dv.positionCol].filter(Boolean), false, false); rosterError = t.error || "";
      officers = (t.people || []).filter(p => !rosterVacant_(p)).map(p => { const rp = rosterName_(p.name), cs = rp.cs, nm = rp.n;
        const more = p.more || {}, unit = ((UC ? str_(more[UC]) : "") || rp.unit || "").toUpperCase(), rank = (dv.positionCol ? str_(more[dv.positionCol]) : "") || p.extra || "";
        return { key: p.id ? "ID:" + p.id : "CS:" + (callKey_(cs) || nameKey_(nm)), name: nm, callsign: unit || cs, alt: unit && cs ? cs : "", id: p.id || "", section: p.bil || p.sec || "", rank: rank,
          // honorary positions (Honorary Detective, Honorary TEU Officer, HCRU-…) don't have a quota or report requirement
          exempt: exemptHit_(dv.exempt, [p.sec, p.bil, rank, unit, cs, nm]) || (/honorary/i.test([p.sec, p.bil, rank, p.extra].join(" ")) || /^H[A-Z0-9]{1,5}-\d/i.test(unit) ? "Honorary" : ""), loa: !!(p.id && LOA_[p.id]) }; });
    } catch (e) { rosterError = errMsg_(e); }
  } else rosterError = "No roster tab picked for this division yet (admin → Division Command).";
  const find = p => (p.i && officers.find(o => o.id === p.i)) || (callKey_(p.n) && officers.find(o => [o.callsign, o.alt].some(c => c && callKey_(c) === callKey_(p.n)))) || (nameKey_(p.n) && officers.find(o => nameKey_(o.name) === nameKey_(p.n))) || null;
  const formsById = {}; cfg.forms.forEach(f => formsById[f.id] = f);
  const fset = {}; dv.forms.forEach(f => { const form = formsById[f.id]; if (!form) return; const slots = personSlots_(form); fset[f.id] = { author: f.author && slots.some(x => x.key === f.author) ? f.author : autoAuthor_(form), labels: slots.reduce((m, x) => (m[x.key] = x.label, m), {}) }; });
  const since = Date.now() - 400 * 864e5;
  const reports = actRows_().filter(r => fset[r.form] && r.at >= since).sort((a, b) => b.at - a.at).slice(0, 2500).map(r => {
    const fs = fset[r.form], person = p => { const o = find(p); return { key: o ? o.key : "", name: o ? o.name : (p.n.indexOf("|") !== -1 ? p.n.split("|").slice(1).join("|").trim() : p.n) || "ID " + p.i, callsign: o ? o.callsign : (callKey_(p.n) ? (/\b[A-Za-z]{1,4}\s*-?\s*\d{1,5}\b/.exec(p.n) || [""])[0] : ""), id: p.i || (o && o.id) || "", role: fs.labels[p.f] || p.f }; };
    const authorP = r.people.find(p => p.f === fs.author);
    const author = authorP ? person(authorP) : null;
    const tagged = [], tk = {};
    r.people.filter(p => p !== authorP).forEach(p => { const x = person(p); const k = x.key || x.id || nameKey_(x.name); if (!k || tk[k] || (author && (author.key ? author.key === x.key : author.name === x.name))) return; tk[k] = 1; tagged.push(x); });
    return { id: r.id, at: r.at, form: r.form, formTitle: formsById[r.form].title, icon: formsById[r.form].icon || "📄", no: r.no, title: r.title, summary: r.summary, author: author, tagged: tagged,
      grade: r.grade, gradedBy: r.gradedBy, comments: r.comments, gradedAt: r.gradedAt, canPost: !!(r.webhookId && webhookById_(r.webhookId) && (r.messageId || r.threadId)), imported: r.source !== "report" };
  });
  // division leaders and assistants don't have a quota or report requirement either
  const STAFF = divStaff_(dv, officers); officers.forEach(o => { if (!o.exempt && o.id && STAFF.indexOf(o.id) !== -1) o.exempt = "Division leadership"; });
  const out = { ok: true, division: Object.assign({}, dv, { staffIds: STAFF, discWebhookId: undefined, tagSwap: !!(dv.tagReviewed && PROPS_.getProperty("BOT_TOKEN")) }), divisions: divList_(), officers: officers, rosterError: rosterError, reports: reports, raceWeek: raceWeek_(), pts: RACE_PTS_,
    forms: dv.forms.filter(f => formsById[f.id]).map(f => ({ id: f.id, title: formsById[f.id].title, icon: formsById[f.id].icon || "📄" })),
    weekStart: (cfg.settings.hours && cfg.settings.hours.weekStart != null) ? cfg.settings.hours.weekStart : 1, at: Date.now() };
  try { bigPut_(ck, JSON.stringify(out), 900); } catch (e) {}   // 15 min; cleared the moment a report is filed or graded
  out.me = { username: me.username, role: me.role };
  return dutyAttach_(out, dv.id);
}
// Discord profile pictures (saved when an officer signs in with Discord)
function avatarUrl_(id, hash) { return id && hash ? "https://cdn.discordapp.com/avatars/" + id + "/" + hash + ".png?size=128" : ""; }
function avMap_() { const m = {}; try { acctAll_().forEach(a => { if (a.avatar) m[a.id] = avatarUrl_(a.id, a.avatar); }); } catch (e) {} return m; }
// the race week closes Sunday 8 PM (no late-night pressure) and the next one starts right then
function raceWeek_() {
  const cfg = getConfig_(), ws = (cfg.settings.hours && cfg.settings.hours.weekStart != null) ? cfg.settings.hours.weekStart : 1;
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() - ws + 7) % 7));
  let W = d.getTime() - 4 * 3600e3; if (Date.now() >= W + 7 * 864e5) W += 7 * 864e5;
  return W;
}
// ---- Command Center: every division side by side, and the division race (points) ----
// Points: report filed 10 · officer assisted 4 · graded A +5 / B +3 / C +1 · every active officer +5
const RACE_PTS_ = { report: 10, assist: 4, A: 5, B: 3, C: 1, active: 5, capReports: 3, capAssists: 6 };   // per officer, per day
function divOverview_(allowed, me, bare) {
  const cfg = getConfig_(), divs = ((cfg.settings || {}).divisions || []).filter(x => !allowed || allowed.indexOf(x.id) !== -1);
  const cache = CacheService.getScriptCache(), ck = "div_hq_" + divs.map(x => x.id).join(",").slice(0, 200);
  const hit = bigGet_(ck); if (hit) { try { const o = Object.assign(JSON.parse(hit), { me: me, cached: true }); return bare ? o : hqExtras_(o, me, allowed); } catch (e) {} }
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const W = raceWeek_(), LW = W - 7 * 864e5, M = new Date(d0.getFullYear(), d0.getMonth(), 1).getTime(), LM = new Date(d0.getFullYear(), d0.getMonth() - 1, 1).getTime();
  const formsById = {}; cfg.forms.forEach(f => formsById[f.id] = f);
  const rows = actRows_().filter(r => r.at >= Math.min(LW, LM));
  const people = {};   // key -> { name, callsign, div, pts }
  const out = divs.map(dv => {
    let roster = [];
    if (dv.rosterTabId != null) { try { roster = (getRosterTab_(dv.rosterTabId, false, [], false, false).people || []).filter(p => !rosterVacant_(p)).map(p => { const rp = rosterName_(p.name); return { id: p.id, cs: rp.cs, unit: rp.unit, n: rp.n }; }); } catch (e) {} }
    const find = p => (p.i && roster.find(o => o.id === p.i)) || (callKey_(p.n) && roster.find(o => o.cs && callKey_(o.cs) === callKey_(p.n))) || (nameKey_(p.n) && roster.find(o => nameKey_(o.n) === nameKey_(cleanName_(p.n.indexOf("|") !== -1 ? p.n.split("|").slice(1).join("|") : p.n)))) || null;
    const fset = {}; (dv.forms || []).forEach(f => { const form = formsById[f.id]; if (!form) return; const slots = personSlots_(form); fset[f.id] = f.author && slots.some(x => x.key === f.author) ? f.author : autoAuthor_(form); });
    const mine = rows.filter(r => fset[r.form] !== undefined);
    const per = (from, to) => {
      const list = mine.filter(r => r.at >= from && r.at < to).slice().sort((a, b) => a.at - b.at), act = {}, ppl = {}, cap = {};
      let assists = 0, bonus = 0, graded = 0, gsum = 0, capped = 0;
      list.forEach(r => {
        const day = new Date(r.at).toDateString();
        const au = r.people.find(p => p.f === fset[r.form]);
        (r.people || []).forEach(p => { const isAu = p === au;
          const o = find(p) || (p.i || p.n ? { id: p.i || "", cs: p.n.indexOf("|") !== -1 ? p.n.split("|")[0].trim() : "", n: cleanName_((p.n.indexOf("|") !== -1 ? p.n.split("|").slice(1).join("|") : p.n).replace(/\s*\(\d{15,21}\)/, "").trim()) || "ID " + p.i } : null);
          const k = o ? "R:" + (o.id || o.cs || nameKey_(o.n)) : "";
          if (!isAu) assists++;
          if (o) { act[k] = 1; const pk = (o.id || o.cs || nameKey_(o.n)); ppl[pk] = ppl[pk] || { name: cleanName_(o.n), callsign: o.cs, id: o.id || "", pts: 0, reports: 0 };
            const ck2 = pk + "|" + day + "|" + (isAu ? "r" : "a"); cap[ck2] = (cap[ck2] || 0) + 1;
            if (isAu) ppl[pk].reports++;
            if (cap[ck2] <= (isAu ? RACE_PTS_.capReports : RACE_PTS_.capAssists)) { const g = isAu ? RACE_PTS_.report + (RACE_PTS_[r.grade] || 0) : RACE_PTS_.assist; ppl[pk].pts += g; capped += g; } } });
        if (r.grade && "ABCDF".indexOf(r.grade) !== -1) { graded++; gsum += { A: 4, B: 3, C: 2, D: 1, F: 0 }[r.grade]; bonus += RACE_PTS_[r.grade] || 0; }
      });
      const active = Object.keys(act).length;
      return { reports: list.length, assists: assists, active: active, graded: graded, avg: graded ? gsum / graded : null, awaiting: list.filter(r => !r.grade).length,
        points: capped + active * RACE_PTS_.active, people: ppl };
    };
    const wk = per(W, Infinity), lwk = per(LW, W), mo = per(M, Infinity), lmo = per(LM, M);
    Object.keys(wk.people).forEach(k => { const x = wk.people[k]; const pk = k + "|" + dv.id; people[pk] = Object.assign({ div: dv.id }, x); });
    const top = Object.keys(wk.people).map(k => wk.people[k]).sort((a, b) => b.pts - a.pts)[0] || null;
    const days = []; for (let i = 6; i >= 0; i--) { const a = d0.getTime() - i * 864e5; days.push(mine.filter(r => r.at >= a && r.at < a + 864e5).length); }
    let streak = 0; for (let i = days[6] ? 0 : 1; i < 60; i++) { const a = d0.getTime() - i * 864e5; if (mine.some(r => r.at >= a && r.at < a + 864e5)) streak++; else break; }
    const h24 = per(Date.now() - 864e5, Infinity).points;
    const ptsById = {}; Object.keys(wk.people).forEach(k => { const x = wk.people[k]; if (x.id) ptsById[x.id] = { pts: x.pts, reports: x.reports }; });
    const strip = x => { const o = Object.assign({}, x); delete o.people; return o; };
    return { id: dv.id, name: dv.name, color: dv.color || "#2f7bff", logoUrl: dv.logoUrl || "", tagline: dv.tagline || "", roster: roster.length,
      week: strip(wk), lastWeek: strip(lwk), month: strip(mo), lastMonth: strip(lmo), days: days, top: top, last: mine.length ? Math.max.apply(null, mine.map(r => r.at)) : 0,
      today: days[6], streak: streak, h24: h24, ptsById: ptsById };
  });
  const feed = rows.filter(r => out.some(dv => (divs.find(x => x.id === dv.id).forms || []).some(f => f.id === r.form))).sort((a, b) => b.at - a.at).slice(0, 10).map(r => {
    const dv = divs.find(x => (x.forms || []).some(f => f.id === r.form)), au = (r.people || [])[0];
    return { at: r.at, div: dv ? dv.id : "", title: r.title || r.no || (formsById[r.form] || {}).title || r.form, form: (formsById[r.form] || {}).title || r.form, icon: (formsById[r.form] || {}).icon || "📄", by: au ? cleanName_(au.n).replace(/\s*\(\d{15,21}\)/, "") : "", grade: r.grade };
  });
  const mvp = Object.keys(people).map(k => people[k]).sort((a, b) => b.pts - a.pts)[0] || null;
  // seasons: every finished month's champion (last 6 months)
  const seasons = [], all = actRows_();
  for (let i = 1; i <= 6; i++) {
    const a = new Date(d0.getFullYear(), d0.getMonth() - i, 1).getTime(), b = new Date(d0.getFullYear(), d0.getMonth() - i + 1, 1).getTime();
    const st = divs.map(dv => { const fs = {}; (dv.forms || []).forEach(f => fs[f.id] = 1); const list = all.filter(r => fs[r.form] && r.at >= a && r.at < b);
      const act = {}; let assists = 0, bonus = 0; list.forEach(r => { (r.people || []).forEach((p, pi) => { act[p.i || nameKey_(p.n)] = 1; if (pi) assists++; }); bonus += RACE_PTS_[r.grade] || 0; });
      return { id: dv.id, points: list.length * RACE_PTS_.report + assists * RACE_PTS_.assist + bonus + Object.keys(act).length * RACE_PTS_.active }; }).sort((x, y) => y.points - x.points);
    if (st[0] && st[0].points) seasons.push({ month: a, champ: st[0].id, points: st[0].points, runner: st[1] && st[1].points ? st[1].id : "" });
  }
  out.forEach(dv => { dv.trophies = seasons.filter(x => x.champ === dv.id).length; });
  const av = avMap_(); out.forEach(dv => { if (dv.top && dv.top.id) dv.top.avatar = av[dv.top.id] || ""; }); if (mvp && mvp.id) mvp.avatar = av[mvp.id] || "";
  const hot = out.slice().sort((a, b) => b.h24 - a.h24)[0], imp = out.map(dv => ({ id: dv.id, d: dv.week.points - dv.lastWeek.points })).sort((a, b) => b.d - a.d)[0];
  const res = { ok: true, hq: true, divisions: out, feed: feed, mvp: mvp, seasons: seasons, points: RACE_PTS_, weekStart: W, weekEnd: W + 7 * 864e5, monthStart: M, at: Date.now(),
    hot: hot && hot.h24 > 0 ? hot.id : "", improved: imp && imp.d > 0 && out.length > 1 ? { id: imp.id, by: imp.d } : null };
  try { const js = JSON.stringify(res); bigPut_(ck, js, 120); bigPut_(ck + "_last", js, 21600); } catch (e) {}   // 2 min fresh; the last good copy is kept 6 h for the MDT
  res.me = me;
  return hqExtras_(res, me, allowed);
}
// ---- Leader bulletin board + weekly division goals (Command Center) ----
const HQB_SHEET_ = "Leader Board", HQB_HEAD_ = ["ID", "Posted", "From", "From key", "Tag", "Title", "Body", "Pinned", "Acknowledged (JSON)", "Replies (JSON)"];
const HQG_SHEET_ = "Division Goals", HQG_HEAD_ = ["Division", "Week start", "Target reports", "Note", "Set by", "Set at"];
const HQ_TAGS_ = ["Announcement", "Need help", "Joint operation", "Policy change", "Shout-out"];
function hqSheet_(name, head) { const ss = ss_(); let sh = ss.getSheetByName(name); if (!sh) { sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); sh.getRange(1, 1, 1, head.length).setFontWeight("bold"); } return sh; }
function hqPosts_() {
  const v = hqSheet_(HQB_SHEET_, HQB_HEAD_).getDataRange().getValues(), out = [];
  for (let i = 1; i < v.length; i++) { const r = v[i]; if (!str_(r[0])) continue; let acks = [], reps = []; try { acks = JSON.parse(str_(r[8]) || "[]"); } catch (e) {} try { reps = JSON.parse(str_(r[9]) || "[]"); } catch (e) {}
    out.push({ row: i + 1, id: str_(r[0]), at: isDate_(r[1]) ? r[1].getTime() : 0, from: str_(r[2]), fromKey: str_(r[3]), tag: str_(r[4]), title: str_(r[5]), body: str_(r[6]), pinned: r[7] === true || str_(r[7]) === "TRUE", acks: acks, replies: reps }); }
  return out.sort((a, b) => (b.pinned - a.pinned) || b.at - a.at);
}
function hqGoals_(weekStart) {
  const v = hqSheet_(HQG_SHEET_, HQG_HEAD_).getDataRange().getValues(), out = {};
  for (let i = 1; i < v.length; i++) { const r = v[i], ws = isDate_(r[1]) ? r[1].getTime() : Number(r[1]) || 0; if (ws !== weekStart) continue; out[str_(r[0])] = { target: Number(r[2]) || 0, note: str_(r[3]), by: str_(r[4]), row: i + 1 }; }
  return out;
}
function hqWeekStart_() { return raceWeek_(); }
// what this person may do on the Command Center
function hqPerms_(me, allowed) {
  const boss = ["command", "admin", "owner"].indexOf(me.role) !== -1;
  return { post: true, pin: boss, goalAll: boss || !allowed, divisions: allowed };
}
function hqExtras_(res, me, allowed) {
  const ws = hqWeekStart_();
  const av = avMap_();
  res.board = hqPosts_().slice(0, 40).map(p => ({ id: p.id, at: p.at, from: p.from, avatar: av[p.fromKey] || "", mine: p.fromKey === me.key, tag: p.tag, title: p.title, body: p.body, pinned: p.pinned,
    acks: p.acks.map(a => a.n), acked: p.acks.some(a => a.k === me.key), replies: p.replies.slice(-30) }));
  res.goals = hqGoals_(ws); Object.keys(res.goals).forEach(k => delete res.goals[k].row);
  res.perms = hqPerms_(me, allowed); res.tags = HQ_TAGS_;
  return res;
}
function hqAct_(d, me, allowed) {
  const P = hqPerms_(me, allowed);
  return withLock_(() => {
    if (d.action === "hqPost") {
      const title = clip_(str_(d.title), 120), body = clip_(str_(d.body), 2000), tag = HQ_TAGS_.indexOf(str_(d.tag)) !== -1 ? str_(d.tag) : HQ_TAGS_[0];
      if (!title) return { ok: false, error: "Give the post a title." };
      hqSheet_(HQB_SHEET_, HQB_HEAD_).appendRow([Utilities.getUuid().slice(0, 8), new Date(), cellSafe_(me.username), me.key, tag, cellSafe_(title), cellSafe_(body), false, "[]", "[]"]);
      return { ok: true };
    }
    if (d.action === "hqGoal") {
      const div = str_(d.division);
      if (!P.goalAll && (allowed || []).indexOf(div) === -1) return { ok: false, error: "You can only set goals for your own divisions." };
      const target = Math.max(0, Math.min(500, parseInt(d.target, 10) || 0)), ws = hqWeekStart_(), have = hqGoals_(ws)[div], sh = hqSheet_(HQG_SHEET_, HQG_HEAD_);
      const row = [div, new Date(ws), target, cellSafe_(clip_(str_(d.note), 120)), cellSafe_(me.username), new Date()];
      if (have) sh.getRange(have.row, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
      return { ok: true };
    }
    const post = hqPosts_().find(x => x.id === str_(d.id)); if (!post) return { ok: false, error: "That post was removed." };
    const sh = hqSheet_(HQB_SHEET_, HQB_HEAD_);
    if (d.action === "hqAck") { if (!post.acks.some(a => a.k === me.key)) { post.acks.push({ k: me.key, n: me.username, at: Date.now() }); sh.getRange(post.row, 9).setValue(JSON.stringify(post.acks)); } return { ok: true }; }
    if (d.action === "hqReply") { const t = clip_(str_(d.text), 600); if (!t) return { ok: false, error: "Type a reply." }; post.replies.push({ n: me.username, t: t, at: Date.now() }); sh.getRange(post.row, 10).setValue(JSON.stringify(post.replies.slice(-60))); return { ok: true }; }
    if (d.action === "hqPin") { if (!P.pin) return { ok: false, error: "Only command staff can pin posts." }; sh.getRange(post.row, 8).setValue(!!d.on); return { ok: true }; }
    if (d.action === "hqDelete") { if (!P.pin && post.fromKey !== me.key) return { ok: false, error: "You can only remove your own posts." }; sh.deleteRow(post.row); return { ok: true }; }
    return { ok: false, error: "Unknown action." };
  });
}
function divGrade_(d, me) {
  const rows = actRows_(), rec = rows.find(r => r.id === str_(d.id));
  if (!rec) return { ok: false, error: "That report isn't in the log." };
  const clear = !!d.clear, grade = clear ? "" : str_(d.grade).toUpperCase();
  if (!clear && GRADES_.indexOf(grade) === -1) return { ok: false, error: "Pick a grade A to F, or R to return it for correction." };
  const by = clip_(str_(d.gradedBy) || me.username, 60), comments = clear ? "" : clip_(str_(d.comments), 1500);
  actSheet_().getRange(rec.row, 12, 1, 4).setValues([[grade, clear ? "" : cellSafe_(by), cellSafe_(comments), clear ? "" : new Date()]]);
  divClearCache_();
  logAdmin_(me.username, "division grade", (rec.no || rec.title) + " -> " + (grade || "cleared"));
  if (grade) try { const au = (rec.people || [])[0]; if (au && au.i) { const ret = grade === "R", t = rec.no || rec.title;
    dm_(au.i, (ret ? "↩️ Your report **" + t + "** was returned for correction by " + by : "🏅 Your report **" + t + "** was graded **" + grade + "** by " + by) + (comments ? "\n> " + clip_(comments, 400) : ""));
    notify_(au.i, ret ? "report-returned" : "report-graded", (ret ? "↩️ Report returned: " : "🏅 Report graded " + grade + ": ") + t, (comments ? clip_(comments, 400) + " " : "") + "— " + by); } } catch (e) {}
  // the report's forum post: swap the division's "Pending" tag for its "Command Review" tag (needs the MDT bot, with Manage Threads)
  let tagNote = "";
  if (!clear && d.reviewTag) { const dv0 = ((getConfig_().settings || {}).divisions || []).find(x => x.id === str_(d.division));
    tagNote = threadTagSwap_(rec.threadId, dv0 && dv0.tagPending, dv0 && dv0.tagReviewed); }
  if (clear || !d.post) return tagNote ? { ok: true, warning: tagNote } : { ok: true };
  // Discord: the report's own post gets a grade line, and a reply tags whoever filed it (and the tagged officers if asked)
  const wh = webhookById_(rec.webhookId);
  if (!wh || !(rec.messageId || rec.threadId)) return { ok: true, warning: "grade saved; this report's Discord post wasn't recorded, so nothing was posted" };
  const form = getConfig_().forms.find(f => f.id === rec.form) || { blocks: [] };
  const dv = ((getConfig_().settings || {}).divisions || []).find(x => x.id === str_(d.division));
  const author = rec.people.find(p => p.f === ((dv && (dv.forms.find(f => f.id === rec.form) || {}).author) || autoAuthor_(form)));
  const ids = [], add = id => { if (/^\d{15,21}$/.test(id || "") && ids.indexOf(id) === -1) ids.push(id); };
  if (author) add(author.i);
  if (d.pingTagged) rec.people.forEach(p => add(p.i));
  const medal = { A: "🟢", B: "🟢", C: "🟡", D: "🟠", F: "🔴" }[grade];
  const line = grade === "R" ? "🏅 **Division review:** ↩️ **Returned for correction** · by " + by + " — fix and file it again" : "🏅 **Division review:** " + medal + " Grade **" + grade + "** · by " + by;
  let warning = "";
  try {
    const base = wh.url.split("?")[0];
    if (rec.messageId) {
      const tq = rec.threadId ? "?thread_id=" + rec.threadId : "";
      const res = UrlFetchApp.fetch(base + "/messages/" + rec.messageId + tq, { method: "patch", contentType: "application/json", muteHttpExceptions: true,
        payload: JSON.stringify({ content: clip_((rec.content ? rec.content.replace(/\n🏅 \*\*Division review:\*\*.*$/m, "") + "\n" : "") + line, 1990), allowed_mentions: { parse: [] } }) });
      if (res.getResponseCode() !== 200) warning = "the post's grade line couldn't be added (" + res.getResponseCode() + ")";
      else actSheet_().getRange(rec.row, 11).setValue(cellSafe_(clip_((rec.content ? rec.content.replace(/\n🏅 \*\*Division review:\*\*.*$/m, "") + "\n" : "") + line, 1900)));
    }
    const msg = (ids.length ? ids.map(x => "<@" + x + ">").join(" ") + " " : "") + line + (rec.threadId ? "" : " — " + (rec.no ? rec.no + " · " : "") + clip_(rec.title, 120)) + (comments ? "\n> " + comments.split("\n").join("\n> ") : "");
    const r = discordPost_(wh.url, { content: clip_(msg, 1990), allowed_mentions: { parse: [], users: ids } }, rec.threadId || null);
    if (!r.ok) warning = "grade saved, but Discord said: " + r.error;
  } catch (e) { warning = "grade saved, but Discord couldn't be reached: " + errMsg_(e); }
  if (tagNote) warning = warning ? warning + "; " + tagNote : tagNote;
  return warning ? { ok: true, warning: warning } : { ok: true };
}
// change a forum post's tags: take one off, put another on (Discord only lets a bot do this). "" when it worked, else why not.
function threadTagSwap_(threadId, offId, onId) {
  const tok = PROPS_.getProperty("BOT_TOKEN"); if (!tok) return "the tag wasn't changed: no MDT bot token is set (Admin → Extras)";
  if (!threadId) return "the tag wasn't changed: this report's forum post wasn't recorded"; if (!onId) return "the tag wasn't changed: set this division's Command Review tag ID in Admin";
  try { const H = { Authorization: "Bot " + tok };
    const g = botFetch_("/channels/" + threadId, { headers: H, muteHttpExceptions: true });
    if (g.getResponseCode() !== 200) return "the tag wasn't changed: Discord said " + g.getResponseCode() + (g.getResponseCode() === 403 || g.getResponseCode() === 404 ? " (is the bot in the server and allowed in that forum?)" : "");
    let tags = (JSON.parse(g.getContentText()).applied_tags || []).filter(t => t !== offId && t !== onId); tags.push(onId); tags = tags.slice(-5);
    const r = botFetch_("/channels/" + threadId, { method: "patch", contentType: "application/json", headers: H, muteHttpExceptions: true, payload: JSON.stringify({ applied_tags: tags }) });
    if (r.getResponseCode() !== 200) return "the tag wasn't changed: Discord said " + r.getResponseCode() + (r.getResponseCode() === 403 ? " (the bot needs Manage Threads / Manage Posts in that forum)" : r.getResponseCode() === 400 ? " (check the tag IDs belong to that forum)" : "");
    return "";
  } catch (e) { return "the tag wasn't changed: " + errMsg_(e); }
}
// One report for reading/grading: the printed case file (CID page), and the answers + the form, so the page can lay it
// out like the report writer. Reports logged before answers were saved get theirs back from the form's sheet tab.
function divReport_(d) {
  const r = actRows_(true).find(x => x.id === str_(d.id)); if (!r) return { ok: false, error: "That report isn't in the log." };
  const form = getConfig_().forms.find(f => f.id === r.form);
  let data = null; try { data = r.data ? JSON.parse(r.data) : null; } catch (e) {}
  if (!data && form) { try { data = archiveLookup_(form, r); } catch (e) {} }
  return { ok: true, report: r.report || r.summary, printed: /^={20,}/.test(r.report), data: data, pics: reportPics_(r, data), form: form ? { id: form.id, title: form.title, textStyle: form.textStyle || "", blocks: form.blocks } : null };
}
function archiveLookup_(form, r) {
  const src = r.source.indexOf("import:") === 0 ? Number(r.source.split(":")[2]) : r.at;
  const sh = ss_().getSheetByName(clip_(str_(form.archiveSheet) || form.title || form.id, 90)); if (!sh || sh.getLastRow() < 2) return null;
  const lastCol = sh.getLastColumn(), notes = sh.getRange(1, 1, 1, lastCol).getNotes()[0];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, lastCol).getValues();
  const caseF = allFields_(form).find(f => f.type === "case_number"), ci = caseF ? notes.indexOf(caseF.id) : -1;
  let best = null, bestD = 6 * 60000;
  rows.forEach(row => { const t = isDate_(row[0]) ? row[0].getTime() : new Date(row[0]).getTime(); if (isNaN(t)) return; const dd = Math.abs(t - src);
    if (dd < bestD && (ci < 0 || !r.no || str_(row[ci]) === r.no)) { best = row; bestD = dd; } });
  if (!best) return null;
  const values = {}; notes.forEach((n, j) => { if (j && n) values[n] = str_(best[j]); });
  return { values: values, repeaters: {}, checklists: {}, flat: true };    // lists come back as text ("a / b; c / d")
}
// An officer's own reports, by the log IDs their browser kept when they filed them (or a CID case's ID): grades and comments
function divMine_(d) {
  const ids = (Array.isArray(d.ids) ? d.ids : []).map(str_).filter(Boolean).slice(0, 300);
  const cids = (Array.isArray(d.cidIds) ? d.cidIds : []).map(str_).filter(Boolean).slice(0, 300);
  const rows = actRows_(), forms = {}; getConfig_().forms.forEach(f => forms[f.id] = f);
  const pick = r => ({ id: r.id, at: r.at, form: r.form, formTitle: forms[r.form] ? forms[r.form].title : r.form, icon: forms[r.form] ? forms[r.form].icon || "📄" : "📄", no: r.no, title: r.title,
    grade: r.grade, gradedBy: r.gradedBy, comments: r.comments, gradedAt: r.gradedAt, canEdit: r.source === "report" && !!forms[r.form] && forms[r.form].status === "live" });
  const out = rows.filter(r => ids.indexOf(r.id) !== -1).map(pick), cid = {};
  if (cids.length) { try { cidAll_().filter(c => cids.indexOf(c.id) !== -1 && c.messageId).forEach(c => { const r = rows.find(x => x.messageId === c.messageId); if (r) cid[c.id] = pick(r); }); } catch (e) {} }
  return { ok: true, reports: out, cid: cid };
}
// ---- My reports → Edit: an officer reopens a report they filed, changes it, and the original Discord post is updated ----
// Only the officer in the report's "filed by" box (the form's own officer box, or the lead/reporting officer) can edit it.
function myReportRec_(d) {
  const acct = officerSession_(d.session); if (!acct) return { error: "Sign on to the MDT to edit your reports." };
  const id = str_(d.edit || d.id), r = actRows_(true).find(x => x.id === id);
  if (!r) return { error: "That report isn't in the report log anymore." };
  const form = getConfig_().forms.find(f => f.id === r.form);
  if (!form) return { error: "The form this report was filed on no longer exists." };
  const lead = [str_(form.meField), autoAuthor_(form)].filter(Boolean);
  if (!(r.people || []).some(p => p.i === acct.id && lead.indexOf(p.f) !== -1)) return { error: "Only the officer who filed this report can edit it." };
  return { rec: r, acct: acct, form: form };
}
function myReportOpen_(d) {
  const x = myReportRec_(d); if (x.error) return { ok: false, error: x.error };
  let data = null; try { data = JSON.parse(x.rec.data || "null"); } catch (e) {}
  if (!data || !data.values) return { ok: false, error: "This report was filed before editing was added, so its answers weren't saved. File it again instead." };
  if (x.form.status !== "live") return { ok: false, error: "That form isn't accepting reports right now, so it can't be edited." };
  return { ok: true, id: x.rec.id, form: x.rec.form, at: x.rec.at, title: x.rec.title, grade: x.rec.grade, data: data,
    canPost: !!(x.rec.messageId && webhookById_(x.rec.webhookId)) };
}
function myReportSave_(form, webhook, rec, messages, first, values, repeaters, checklists, cols, pics) {
  const wh = webhookById_(rec.webhookId) || webhook, tz = Session.getScriptTimeZone();
  let warning = "";
  const embeds = JSON.parse(JSON.stringify(messages[0])), last = embeds[embeds.length - 1];
  const note = "✏️ Edited by the filing officer · " + Utilities.formatDate(new Date(), tz, "MM/dd/yyyy h:mm a");
  last.footer = { text: clip_(((last.footer && last.footer.text) ? last.footer.text + "  •  " : "") + note, 2000) };
  if (wh && rec.messageId) {
    const base = wh.url.split("?")[0], tq = rec.threadId ? "?thread_id=" + rec.threadId : "";
    const res = UrlFetchApp.fetch(base + "/messages/" + rec.messageId + tq, { method: "patch", contentType: "application/json", muteHttpExceptions: true,
      payload: JSON.stringify({ embeds: embeds, allowed_mentions: { parse: [] } }) });
    const code = res.getResponseCode();
    if (code >= 300) warning = code === 404 ? "the original Discord post was deleted, so only the record was updated" : "the record was updated, but Discord refused the edit (" + code + ")";
    else if (messages.length > 1) {
      if (rec.threadId) {
        for (let i = 1; i < messages.length; i++) {
          Utilities.sleep(350);
          const r = discordPost_(wh.url, Object.assign({ embeds: messages[i], allowed_mentions: { parse: [] } }, i === 1 ? { content: "✏️ **Updated** (the report above was edited)" } : {}), rec.threadId);
          if (!r.ok) { warning = "the post was updated, but part " + (i + 1) + " failed: " + r.error; break; }
        }
      } else warning = "the main post was updated; the longer narrative posts below it weren't changed";
    }
  } else warning = "the record was updated, but this report's Discord post wasn't recorded, so Discord wasn't changed";
  const people = actPeople_(form, values, repeaters), caseF = allFields_(form).find(f => f.type === "case_number");
  const title = first.thread_name || fillTemplate_(form.embedTitle || form.title, values) || form.title;
  const saved = withLock_(() => {
    const sh = actSheet_();
    sh.getRange(rec.row, 4, 1, 4).setValues([[cellSafe_(caseF ? str_(values[caseF.id]) : rec.no), cellSafe_(clip_(title, 200)), JSON.stringify(people), cellSafe_(actSummary_(cols, people))]]);
    if (rec.grade === "R") sh.getRange(rec.row, 12, 1, 4).setValues([["", "", "", ""]]);   // "fix & refile": back in the queue to be graded again
    const j = JSON.stringify(Object.assign({ values: values, repeaters: repeaters, checklists: checklists }, pics && pics.length ? { pics: pics } : {}));
    sh.getRange(rec.row, 17, 1, 2).setValues([[cellSafe_(clip_(actFull_(cols), 45000)), j.length < 48000 ? cellSafe_(j) : ""]]);
    ACT_MEMO_ = null; divClearCache_();
    try { CacheService.getScriptCache().remove("promo_people"); } catch (e) {}
    return { ok: true };
  });
  if (!saved.ok) return { ok: false, error: "The report log was busy. Try saving again in a moment." };
  return warning ? { ok: true, logId: rec.id, edited: true, warning: warning } : { ok: true, logId: rec.id, edited: true };
}

// Reports filed before Division Command existed: read back from each form's sheet tab (no Discord post to reply to)
function divImport_() {
  const cfg = getConfig_(), divs = (cfg.settings || {}).divisions || [], want = {};
  divs.forEach(dv => dv.forms.forEach(f => want[f.id] = 1));
  const have = {}, live = actRows_(); live.forEach(r => { if (r.source.indexOf("import:") === 0) have[r.source] = 1; });
  const already = (formId, ts, no, ppl) => live.some(r => r.form === formId && r.source === "report" && r.no === no && (Math.abs(r.at - ts) < 180000 || (no && JSON.stringify(r.people) === ppl)));   // logged live already
  const rows = [];
  cfg.forms.filter(f => want[f.id]).forEach(form => {
    const sh = ss_().getSheetByName(clip_(str_(form.archiveSheet) || form.title || form.id, 90)); if (!sh || sh.getLastRow() < 2) return;
    const lastCol = sh.getLastColumn(), notes = sh.getRange(1, 1, 1, lastCol).getNotes()[0], heads = sh.getRange(1, 1, 1, lastCol).getValues()[0];
    const data = sh.getRange(2, 1, sh.getLastRow() - 1, lastCol).getValues();
    const caseF = allFields_(form).find(f => f.type === "case_number");
    data.forEach((r, i) => {
      const ts = isDate_(r[0]) ? r[0] : new Date(r[0]); if (isNaN(ts)) return;
      const src = "import:" + form.id + ":" + ts.getTime(); if (have[src]) return; have[src] = 1;
      const values = {}, cols = []; notes.forEach((n, j) => { if (j && n) { values[n] = str_(r[j]); cols.push({ id: n, label: str_(heads[j]), value: str_(r[j]) }); } });
      const people = actPeople_(form, values, {});
      if (!people.length || already(form.id, ts.getTime(), caseF ? str_(values[caseF.id]) : "", JSON.stringify(people))) return;
      rows.push([Utilities.getUuid().replace(/-/g, "").slice(0, 14), ts, form.id, cellSafe_(caseF ? values[caseF.id] || "" : ""), cellSafe_(clip_(fillTemplate_(form.embedTitle || form.title, values) || form.title, 200)), JSON.stringify(people), cellSafe_(actSummary_(cols, people)), "", "", "", "", "", "", "", "", src, cellSafe_(clip_(actFull_(cols), 45000))]);
    });
  });
  if (rows.length) withLock_(() => { const sh = actSheet_(); sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows); return { ok: true }; });
  divClearCache_();
  return { added: rows.length };
}

// =====================================================================
// CHIEF'S REPORT BUILDER SYNC (the Netlify builder adds one line: <script src="https://lspdisthebest.net/sync.js"></script>)
//   · when an officer copies a finished report, it's logged to Division Command (Patrol division) and credited
//     to every roster officer named in it (by callsign like L-104, or by name)
//   · the builder's name boxes get roster autocomplete
// =====================================================================
const BUILDER_FORM_ = "patrolbuilder";
function builderPeople_() {
  const cache = CacheService.getScriptCache(), hit = cache.get("builder_people"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = [], seen = {};
  [PERSONNEL_TAB_, ONBOARD_TAB_].forEach(t => { const tid = rosterTabByName_(t); if (tid == null) return;
    try { (getRosterTab_(tid, false, [], false, true).people || []).forEach(p => { const cs = p.name.indexOf("|") !== -1 ? p.name.split("|")[0].trim() : "", nm = cleanName_(cs ? p.name.split("|").slice(1).join("|").trim() : p.name);
      if (!nm || seen[p.id || nm]) return; seen[p.id || nm] = 1; out.push({ n: nm, cs: cs, i: p.id || "" }); }); } catch (e) {} });
  cache.put("builder_people", JSON.stringify(out), 600);
  return out;
}
function builderLog_(d) {
  if (PROPS_.getProperty("BUILDER_ON") !== "1") return { ok: false, error: "Builder sync is off." };
  const text = str_(d.text).replace(/\r/g, "").trim();
  if (text.length < 60) return { ok: false, error: "Too short to be a report." };
  const cache = CacheService.getScriptCache(), key = "bld_" + voiceHash_(text.slice(0, 4000));
  if (cache.get(key)) return { ok: true, dup: true };
  const day = "bld_day_" + ymd_(new Date()), n = Number(cache.get(day) || 0); if (n > 600) return { ok: false, error: "Daily limit reached." };
  cache.put(key, "1", 1800); cache.put(day, String(n + 1), 21600);
  // who is in it: callsigns first, then full names; in the order they appear
  const lower = text.toLowerCase(), found = [];
  builderPeople_().forEach(p => {
    let at = -1;
    if (p.cs) { const m = new RegExp("(^|[^A-Za-z0-9])" + p.cs.replace(/[-]/g, "\\-") + "(?![0-9])", "i").exec(text); if (m) at = m.index; }
    if (at < 0 && p.n.length > 4) at = lower.indexOf(p.n.toLowerCase());
    if (at >= 0) found.push({ at: at, p: p });
  });
  found.sort((a, b) => a.at - b.at);
  if (!found.length) return { ok: true, logged: false, reason: "No roster officer named in the report." };
  const people = found.slice(0, 12).map((x, i) => ({ f: i === 0 ? "author" : "assist", n: clip_((x.p.cs ? x.p.cs + " | " : "") + x.p.n, 60), i: x.p.i }));
  const lines = text.split("\n").map(x => x.trim()).filter(Boolean), title = clip_((lines[0] || "Patrol report").replace(/^[#*\s]+/, ""), 120);
  const no = (/(?:report|case|incident|cad)\s*(?:#|no\.?|number)\s*[:\-]?\s*([A-Z0-9][A-Z0-9-]{2,})/i.exec(text) || [])[1] || "";
  withLock_(() => { const sh = actSheet_();
    sh.appendRow([Utilities.getUuid().replace(/-/g, "").slice(0, 14), new Date(), BUILDER_FORM_, cellSafe_(no), cellSafe_(title), JSON.stringify(people), cellSafe_(clip_(lines.slice(1, 8).join("\n"), 1500)), "", "", "", "", "", "", "", "", "builder:" + clip_(str_(d.page), 200), cellSafe_(clip_(text, 45000)), ""]);
    return { ok: true }; });
  divClearCache_(); try { cache.remove("mdt_dept"); } catch (e) {}
  return { ok: true, logged: true, credited: people.map(p => p.n) };
}
// owner/admin: make sure the hidden "Patrol Report (Builder)" form and a Patrol division exist
function builderSetup_(me, on) {
  return withLock_(() => {
    const cfg = getConfig_(); cfg.settings = cfg.settings || {};
    if (!cfg.forms.some(f => f.id === BUILDER_FORM_)) cfg.forms.push({ id: BUILDER_FORM_, title: "Patrol Report (Builder)", icon: "🚓", status: "hidden", section: "", blocks: [], desc: "Logged automatically from the chief's report builder." });
    const divs = cfg.settings.divisions = cfg.settings.divisions || [];
    let dv = divs.find(x => x.forms && x.forms.some(f => f.id === BUILDER_FORM_)) || divs.find(x => /patrol/i.test(x.name));
    if (!dv) { const tid = rosterTabByName_(PERSONNEL_TAB_); dv = { id: "patrol", name: "Patrol", tagline: "Reports from the report builder", color: "#2f7bff", logoUrl: "img/lspd-badge.png", rosterTabId: tid, rosterTabName: tid != null ? PERSONNEL_TAB_ : "", forms: [], quota: 0, quotaPer: "week", quotaAssists: true, warnDays: 0, inactiveDays: 0, pingTagged: false, exempt: "" }; divs.push(dv); }
    dv.forms = dv.forms || []; if (!dv.forms.some(f => f.id === BUILDER_FORM_)) dv.forms.push({ id: BUILDER_FORM_, author: "author" });
    cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username);
    if (on != null) PROPS_.setProperty("BUILDER_ON", on ? "1" : "");
    logAdmin_(me.username, "builder sync", (on ? "on" : "off") + " · Patrol division ready");
    return { ok: true, config: cfg, builder: builderStatus_() };
  });
}
function builderStatus_() {
  const rows = actRows_().filter(r => r.form === BUILDER_FORM_), wk = rows.filter(r => Date.now() - r.at < 7 * 864e5);
  return { on: PROPS_.getProperty("BUILDER_ON") === "1", week: wk.length, total: rows.length, last: rows.length ? rows[rows.length - 1].at : 0 };
}

// =====================================================================
// UNIT LIFE: kudos, ribbons, Officer of the Month, training sign-ups, knowledge checks,
// weekly digest (Discord), and Discord DMs (built, OFF until the bot owner allows it)
// =====================================================================
function tab_(name, head) {
  const ss = ss_(); let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); sh.getRange(1, 1, 1, head.length).setFontWeight("bold"); }
  return sh;
}
function rows_(name, head) { const sh = tab_(name, head), n = sh.getLastRow(); return n < 2 ? [] : sh.getRange(2, 1, n - 1, head.length).getValues().map((r, i) => ({ row: i + 2, r: r })); }
const KUDOS_ = ["ID", "When", "From ID", "From", "To ID", "To", "Message"];
const AWARDS_ = ["ID", "When", "Type", "Title", "Emoji", "To ID", "To", "Awarded By", "Note"];
const SESS_ = ["ID", "Posted", "When", "Topic", "Host ID", "Host", "Slots", "Signed Up", "Closed", "Details"];
const CHECKS_ = ["ID", "Created", "Title", "By", "Questions (JSON)", "Pass %", "Closed", "Draw", "Locked"];   // Locked: only an admin or owner can archive it   // Draw: questions per attempt, picked at random from the bank (0 = all)
const RESULTS_ = ["Check ID", "When", "Officer ID", "Officer", "Score", "Out Of", "Passed"];
function me_(acct) { const p = acctProfile_(acct); return { id: acct.id, name: ((p.title || "Officer") + " " + voiceLast_(p.name || "")).trim(), cs: p.callsign || "", level: p.level, lv: LEVELS_.indexOf(p.level) }; }
const atLeast_ = (m, lv) => m.lv >= LEVELS_.indexOf(lv);
// every call made AS THE BOT goes through the site's own relay (functions/api/discord): Discord refuses bot calls that don't
// identify themselves as a bot, and Apps Script can't change how it identifies itself. (Webhooks and sign-in aren't affected.)
// (the site's built-in Cloudflare address, so it keeps working whatever happens to the lspdisthebest.net name)
const BOT_RELAY_ = "https://lspd-portal.pages.dev/api/discord";
function botFetch_(path, opts) {
  const r = UrlFetchApp.fetch(BOT_RELAY_ + path, Object.assign({ muteHttpExceptions: true, followRedirects: false }, opts)), h = r.getHeaders();
  if (!Object.keys(h).some(k => k.toLowerCase() === "x-lspd-relay")) throw new Error("the site's Discord connection didn't answer (HTTP " + r.getResponseCode() + "). Check that the latest site version is published and Cloudflare isn't blocking /api/discord");
  return r;
}
// --- Discord DMs: only when switched on AND a bot token is saved (Admin → Officer Accounts, owner) ---
// --- the MDT's Discord bot (owner, Admin -> Officer Accounts): who it is and every slash command it has ---
function botInfo_(fresh) {
  const tok = PROPS_.getProperty("BOT_TOKEN"); if (!tok) return { ok: true, hasToken: false };
  const c = CacheService.getScriptCache(); if (!fresh) { const hit = c.get("bot_info"); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const H = { headers: { Authorization: "Bot " + tok }, muteHttpExceptions: true }, get = u => { const r = botFetch_(u, H); return { c: r.getResponseCode(), j: (() => { try { return JSON.parse(r.getContentText()); } catch (e) { return null; } })() }; };
  const me = get("/users/@me"); if (me.c === 401) return { ok: true, hasToken: true, error: "Discord says the saved bot token isn't valid (it may have been reset). Paste the new one." };
  if (me.c !== 200 || !me.j) return { ok: true, hasToken: true, error: "Couldn't reach Discord (" + me.c + ")." };
  const app = get("/oauth2/applications/@me"), appId = app.j && app.j.id ? str_(app.j.id) : str_(me.j.id), guild = discordStatus_().guildId;
  const flat = (list, scope) => { const out = []; (list || []).forEach(cm => { if (cm.type && cm.type !== 1) { out.push({ name: cm.name, desc: cm.type === 2 ? "Right-click a member → Apps" : "Right-click a message → Apps", opts: "", scope: scope }); return; }
    const subs = (cm.options || []).filter(o => o.type === 1 || o.type === 2);
    const T = { 3: "text", 4: "number", 5: "yes/no", 6: "member", 7: "channel", 8: "role", 9: "member or role", 10: "number", 11: "file" };
    const optL = o => (o.options || []).filter(x => x.type > 2).map(x => ({ n: str_(x.name), d: str_(x.description), r: !!x.required, t: T[x.type] || "", c: (x.choices || []).map(ch => str_(ch.name)).slice(0, 25) }));
    const row = (name, desc, o) => { const L = optL(o); return { name: name, desc: str_(desc), opts: L.map(x => (x.r ? "<" : "[") + x.n + (x.r ? ">" : "]")).join(" "), o: L, scope: scope }; };
    if (!subs.length) out.push(row(cm.name, cm.description, cm));
    subs.forEach(sb => { if (sb.type === 1) out.push(row(cm.name + " " + sb.name, sb.description, sb));
      else (sb.options || []).forEach(x => out.push(row(cm.name + " " + sb.name + " " + x.name, x.description, x))); }); }); return out; };
  const g = get("/applications/" + appId + "/commands"), gg = guild ? get("/applications/" + appId + "/guilds/" + guild + "/commands") : { c: 0, j: [] };
  let cmds = []; if (g.c === 200) cmds = cmds.concat(flat(g.j, "everywhere")); if (gg.c === 200) cmds = cmds.concat(flat(gg.j, "LSPD server"));
  cmds.sort((a, b) => a.name.localeCompare(b.name));
  let inServer = null; if (guild) { const m = get("/guilds/" + guild + "/members/" + str_(me.j.id)); inServer = m.c === 200; }
  const out = { ok: true, hasToken: true, bot: { id: str_(me.j.id), name: str_(me.j.global_name || me.j.username), username: str_(me.j.username), avatar: avatarUrl_(str_(me.j.id), str_(me.j.avatar)), inServer: inServer },
    commands: cmds, live: g.c === 200 || gg.c === 200, at: Date.now() };
  try { c.put("bot_info", JSON.stringify(out), 600); } catch (e) {}
  return out;
}
function dmOn_() { return PROPS_.getProperty("DM_ON") === "1" && !!PROPS_.getProperty("BOT_TOKEN"); }
function dm_(discordId, text) {
  if (!dmOn_() || !/^\d{15,21}$/.test(str_(discordId))) return false;
  try {
    const H = { Authorization: "Bot " + PROPS_.getProperty("BOT_TOKEN") };
    const ch = botFetch_("/users/@me/channels", { method: "post", contentType: "application/json", headers: H, payload: JSON.stringify({ recipient_id: str_(discordId) }), muteHttpExceptions: true });
    if (ch.getResponseCode() !== 200) return false;
    const id = JSON.parse(ch.getContentText()).id;
    return botFetch_("/channels/" + id + "/messages", { method: "post", contentType: "application/json", headers: H, payload: JSON.stringify({ content: clip_(text, 1900), allowed_mentions: { parse: [] } }), muteHttpExceptions: true }).getResponseCode() === 200;
  } catch (e) { return false; }
}
// =====================================================================
// RIBBONS: the LSPD ribbon rack. One catalog, in order of precedence (first = worn top row, wearer's right).
//   how "award": command gives it (Kudos & awards -> Award); several = devices
//   how "auto":  the portal works it out every 15 minutes from data it already has
// stripes: [colour, width] left to right. tiers: bar 1 = plain, 2 = bronze oak leaf, 3 = silver star, 4 = gold star
// =====================================================================
const RIBBONS_ = [
  { id: "valor", name: "LSPD Medal of Valor", group: "Bravery", how: "award", desc: "Bravery above and beyond the call of duty, at great personal risk, anywhere in Los Santos.", stripes: [["#0b2a5b", 3], ["#f2c230", 2], ["#ffffff", 1], ["#0b2a5b", 8], ["#ffffff", 1], ["#f2c230", 2], ["#0b2a5b", 3]] },
  { id: "preserve", name: "LSPD Preservation of Life Medal", group: "Bravery", how: "award", desc: "Exceptional tactics and judgement that preserved a life during a volatile encounter (hostage, barricade, armed subject).", stripes: [["#14532d", 4], ["#ffffff", 2], ["#22c55e", 6], ["#ffffff", 2], ["#14532d", 4]] },
  { id: "dsm", name: "LSPD Distinguished Service Medal", group: "Service", how: "award", desc: "Exceptional service in a role of great responsibility for the department.", stripes: [["#b91c1c", 3], ["#ffffff", 2], ["#1e3a8a", 10], ["#ffffff", 2], ["#b91c1c", 3]] },
  { id: "unitcit", name: "LSPD Chief's Unit Citation", group: "Unit", how: "award", desc: "A whole unit or shift that showed outstanding teamwork on a major call.", stripes: [["#1d4ed8", 6], ["#f2c230", 8], ["#1d4ed8", 6]], frame: "#f2c230" },
  { id: "police", name: "LSPD Police Medal", group: "Bravery", how: "award", desc: "An act of heroism in the line of duty.", stripes: [["#1e3a8a", 5], ["#ffffff", 2], ["#60a5fa", 6], ["#ffffff", 2], ["#1e3a8a", 5]] },
  { id: "purple", name: "LSPD Purple Heart", group: "Bravery", how: "award", desc: "Injured by a suspect's actions during an on-duty tactical situation.", stripes: [["#ffffff", 2], ["#5b21b6", 16], ["#ffffff", 2]] },
  { id: "msm", name: "LSPD Meritorious Service Medal", group: "Service", how: "award", desc: "Outstanding service over time, to a lesser degree than the Distinguished Service Medal.", stripes: [["#7f1d1d", 6], ["#ffffff", 2], ["#7f1d1d", 4], ["#ffffff", 2], ["#7f1d1d", 6]] },
  { id: "star", name: "LSPD Police Star", group: "Bravery", how: "award", desc: "Sound judgement and skilful tactics that defused a dangerous situation.", stripes: [["#f2c230", 7], ["#1e3a8a", 6], ["#f2c230", 7]] },
  { id: "lifesave", name: "LSPD Life Saving Medal", group: "Bravery", how: "award", desc: "Saved, or tried to save, a person from imminent danger: CPR on scene, pulled from a burning vehicle, water rescue at the Del Perro Pier.", stripes: [["#dc2626", 6], ["#facc15", 2], ["#ffffff", 4], ["#facc15", 2], ["#dc2626", 6]] },
  { id: "community", name: "LSPD Community Policing Medal", group: "Service", how: "award", desc: "Solved a real problem for the people of Los Santos, or built trust with a neighbourhood (Grove Street to Vinewood Hills).", stripes: [["#0f766e", 6], ["#fb923c", 3], ["#ffffff", 2], ["#fb923c", 3], ["#0f766e", 6]] },
  { id: "human", name: "LSPD Human Relations Medal", group: "Service", how: "award", desc: "Great compassion and care for the public, a victim or a fellow officer.", stripes: [["#7dd3fc", 7], ["#ffffff", 6], ["#7dd3fc", 7]] },
  { id: "mutual", name: "LSPD Blaine County Mutual Aid Ribbon", group: "Event", how: "award", desc: "Answered a mutual-aid call outside the city: Sandy Shores, Paleto Bay, Grapeseed or Mount Chiliad, alongside BCSO / SAHP.", stripes: [["#a16207", 5], ["#166534", 3], ["#e7d6a7", 4], ["#166534", 3], ["#a16207", 5]] },
  { id: "major", name: "LSPD Major Incident Ribbon", group: "Event", how: "award", desc: "Worked a major incident to the end: a Pacific Standard, Paleto or Fleeca bank job, the Humane Labs, a jewelry store hit or a city-wide pursuit.", stripes: [["#111827", 5], ["#b91c1c", 3], ["#f2c230", 4], ["#b91c1c", 3], ["#111827", 5]] },
  { id: "ootm", name: "LSPD Officer of the Month Ribbon", group: "Achievement", how: "auto", stat: "ootm", tiers: [1, 2, 3, 4], unit: "time", desc: "Named LSPD Officer of the Month. Each time adds a device.", stripes: [["#f2c230", 4], ["#1e3a8a", 3], ["#ffffff", 6], ["#1e3a8a", 3], ["#f2c230", 4]] },
  { id: "commend", name: "LSPD Commendation Ribbon", group: "Achievement", how: "auto", stat: "kudos", tiers: [10, 25, 50, 100], unit: "kudos", desc: "Kudos from fellow officers on the MDT.", stripes: [["#15803d", 5], ["#ffffff", 1], ["#15803d", 8], ["#ffffff", 1], ["#15803d", 5]] },
  { id: "service", name: "LSPD Patrol Service Ribbon", group: "Achievement", how: "auto", stat: "months", tiers: [3, 6, 12, 24], unit: "months", desc: "Time serving with the LSPD (from when they joined the LSPD Discord).", stripes: [["#1e3a8a", 4], ["#93c5fd", 2], ["#1e3a8a", 8], ["#93c5fd", 2], ["#1e3a8a", 4]] },
  { id: "duty", name: "LSPD Duty Hours Ribbon", group: "Achievement", how: "auto", stat: "hours", tiers: [50, 100, 250, 500], unit: "hours", desc: "Hours on duty: report hours plus time with the On Duty role in Discord.", stripes: [["#334155", 4], ["#38bdf8", 3], ["#334155", 6], ["#38bdf8", 3], ["#334155", 4]] },
  { id: "instructor", name: "LSPD Field Instructor Ribbon", group: "Achievement", how: "auto", stat: "instr", tiers: [5, 15, 30, 60], unit: "trainings", desc: "Ran trainings: Global Operation Manual Trainings as Instructor or Supervising FTO, and Academy Evaluations as Instructor.", stripes: [["#f59e0b", 4], ["#111827", 2], ["#f59e0b", 8], ["#111827", 2], ["#f59e0b", 4]] },
  { id: "reports", name: "LSPD Field Report Ribbon", group: "Achievement", how: "auto", stat: "reports", tiers: [25, 50, 100, 200], unit: "reports", desc: "Reports filed or tagged on through the portal.", stripes: [["#475569", 6], ["#e2e8f0", 2], ["#475569", 4], ["#e2e8f0", 2], ["#475569", 6]] },
  { id: "sop", name: "LSPD SOP Certification Ribbon", group: "Qualification", how: "auto", stat: "sop", tiers: [1], desc: "SOP certified (the SOP Certified role in the LSPD Discord).", stripes: [["#1e40af", 8], ["#ffffff", 4], ["#1e40af", 8]] },
  { id: "academy", name: "LSPD Academy Graduate Ribbon", group: "Qualification", how: "auto", stat: "academy", tiers: [1], desc: "Graduated the LSPD Academy: on the LSPD Personnel Roster as a certified officer.", stripes: [["#0b2a5b", 9], ["#f2c230", 2], ["#0b2a5b", 9]] },
  { id: "u_fto", name: "LSPD Field Training Officer Ribbon", group: "Unit", how: "auto", stat: "unit", match: /\bfto\b|field training/i, tiers: [1], desc: "On the FTO roster.", stripes: [["#ca8a04", 6], ["#111827", 8], ["#ca8a04", 6]] },
  { id: "u_k9", name: "LSPD K-9 Unit Ribbon", group: "Unit", how: "auto", stat: "unit", match: /k-?9/i, tiers: [1], desc: "On the K-9 roster.", stripes: [["#3f6212", 5], ["#a3e635", 3], ["#f59e0b", 4], ["#a3e635", 3], ["#3f6212", 5]] },
  { id: "u_asu", name: "LSPD Air Support Unit Ribbon", group: "Unit", how: "auto", stat: "unit", match: /\basu\b|air support/i, tiers: [1], desc: "On the Air Support Unit roster.", stripes: [["#0c4a6e", 5], ["#7dd3fc", 4], ["#ffffff", 2], ["#7dd3fc", 4], ["#0c4a6e", 5]] },
  { id: "u_cru", name: "LSPD Crisis Response Unit Ribbon", group: "Unit", how: "auto", stat: "unit", match: /\bcru\b|crisis response/i, tiers: [1], desc: "On the Crisis Response Unit roster.", stripes: [["#9a3412", 5], ["#fb923c", 4], ["#facc15", 2], ["#fb923c", 4], ["#9a3412", 5]] },
  { id: "u_cid", name: "LSPD Criminal Investigations Ribbon", group: "Unit", how: "auto", stat: "unit", match: /\bcid\b|investigat/i, tiers: [1], desc: "On the CID roster.", stripes: [["#78350f", 6], ["#f0b94a", 2], ["#78350f", 4], ["#f0b94a", 2], ["#78350f", 6]] },
  { id: "u_teu", name: "LSPD Traffic Enforcement Ribbon", group: "Unit", how: "auto", stat: "unit", match: /\bteu\b|traffic/i, tiers: [1], desc: "On the Traffic Enforcement Unit roster.", stripes: [["#14532d", 5], ["#4ade80", 3], ["#111827", 4], ["#4ade80", 3], ["#14532d", 5]] },
  { id: "u_swat", name: "LSPD SWAT Ribbon", group: "Unit", how: "auto", stat: "unit", match: /swat/i, tiers: [1], desc: "On the SWAT roster.", stripes: [["#111827", 7], ["#6b7280", 6], ["#111827", 7]] },
  { id: "u_ia", name: "LSPD Internal Affairs Ribbon", group: "Unit", how: "auto", stat: "unit", match: /internal affairs|\bia\b/i, tiers: [1], desc: "On the Internal Affairs roster.", stripes: [["#1f2937", 6], ["#e5e7eb", 3], ["#991b1b", 2], ["#e5e7eb", 3], ["#1f2937", 6]] }
];
const RB_GROUPS_ = ["Bravery", "Service", "Unit", "Event", "Achievement", "Qualification"];
// unit roster tabs: Division Command divisions + any roster tab whose name matches a unit ribbon (FTO, SWAT, IA…)
function ribbonUnitTabs_() {
  const out = {}, divs = (getConfig_().settings || {}).divisions || [];
  let sheets = []; try { sheets = rosterBook_().getSheets().map(sh => ({ id: sh.getSheetId(), name: sh.getName() })); } catch (e) {}
  RIBBONS_.filter(r => r.stat === "unit").forEach(r => {
    const dv = divs.find(d => d.rosterTabId != null && (r.match.test(d.name || "") || r.match.test(d.id || "")));
    const sh = dv ? { id: dv.rosterTabId } : sheets.find(x => r.match.test(x.name) && /roster/i.test(x.name));
    if (sh) out[r.id] = sh.id;
  });
  return out;
}
// everything the automatic ribbons need, for every officer, worked out once (15 min)
function ribbonBump_(id, fn) {
  try { const hit = bigGet_("ribbon_stats_v1"); if (!hit) return; const S = JSON.parse(hit), x = S[id]; if (!x) return; fn(x); bigPut_("ribbon_stats_v1", JSON.stringify(S), 900); } catch (e) {}
}
function ribbonStats_(fresh) {
  const cache = CacheService.getScriptCache(), ck = "ribbon_stats_v1";
  if (!fresh) { const hit = bigGet_(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const now = Date.now(), S = {}, get = id => (S[id] = S[id] || { kudos: 0, months: 0, hours: 0, instr: 0, reports: 0, ootm: 0, sop: 0, academy: 0, units: [], awards: [] });
  const people = promoPeople_(); people.forEach(o => { if (o.id) { const x = get(o.id); if (!o.trainee) x.academy = 1; } });
  const known = id => !!S[id];
  // kudos received, command awards, Officer of the Month
  rows_("Kudos", KUDOS_).forEach(x => { const id = str_(x.r[4]).replace(/^'/, ""); if (known(id)) get(id).kudos++; });
  rows_("Awards", AWARDS_).forEach(x => { const id = str_(x.r[5]).replace(/^'/, ""), type = str_(x.r[2]), em = str_(x.r[4]); if (!known(id)) return;
    if (type === "ootm") get(id).ootm++;
    else if (/^rb:/.test(em)) get(id).awards.push({ rb: em.slice(3), at: isDate_(x.r[1]) ? x.r[1].getTime() : 0, by: str_(x.r[7]), note: str_(x.r[8]) }); });
  // hours: report hours + On Duty time
  [[HOURS_SHEET_, 6, 11], [DUTY_SHEET_, 3, 6]].forEach(t => { const sh = ss_().getSheetByName(t[0]); if (!sh || sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, t[2] + 1).getValues().forEach(r => { const id = str_(r[t[1]]).replace(/^'/, ""); if (known(id)) get(id).hours += (Number(r[t[2]]) || 0) / 60; }); });
  // reports filed / tagged on, and trainings run
  const INSTR = { gomtraining: { gtInstructor: 1, gtInstructorId: 1, gtSupervisor: 1 }, academy: { ftoCallsign: 1, ftoDiscordId: 1 } }, first = {};
  actRows_().forEach(r => { const seen = {}, seenI = {};
    (r.people || []).forEach(x => { if (!x.i || !known(x.i)) return;
      if (!seen[x.i]) { seen[x.i] = 1; get(x.i).reports++; if (r.at && (!first[x.i] || r.at < first[x.i])) first[x.i] = r.at; }
      if (INSTR[r.form] && INSTR[r.form][x.f] && !seenI[x.i]) { seenI[x.i] = 1; get(x.i).instr++; } }); });
  // time in the LSPD: joined the LSPD Discord (when known), else the portal account / first report
  const mem = (() => { try { return dmemAll_(); } catch (e) { return {}; } })(), accts = (() => { try { return acctAll_(); } catch (e) { return []; } })();
  Object.keys(S).forEach(id => { const c = [];
    const j = mem[id] && Date.parse(mem[id].j || ""); if (j) c.push(j);
    if (!c.length) { const a = accts.find(x => x.id === id); const t = a && Date.parse(a.created || ""); if (t) c.push(t); if (first[id]) c.push(first[id]); }
    if (c.length) S[id].months = Math.max(0, Math.floor((now - Math.min.apply(null, c)) / (30.44 * 864e5))); });
  // SOP role, unit rosters
  try { const sop = sopIds_(); Object.keys(sop).forEach(id => { if (known(id)) get(id).sop = 1; }); } catch (e) {}
  const tabs = ribbonUnitTabs_(); Object.keys(tabs).forEach(rid => { tabIds_(tabs[rid], false).forEach(id => { if (known(id)) get(id).units.push(rid); }); });
  Object.keys(S).forEach(id => { S[id].hours = Math.round(S[id].hours); });
  try { bigPut_(ck, JSON.stringify(S), 900); } catch (e) {}
  return S;
}
function rbTier_(rb, v) { let t = 0; (rb.tiers || [1]).forEach((n, i) => { if (v >= n) t = i + 1; }); return t; }
// one officer's ribbons, in order of precedence: [{ id, tier, count, by, note, at }]
function ribbonsFor_(id, S) {
  const st = (S || ribbonStats_())[id]; if (!st) return [];
  const out = [];
  RIBBONS_.forEach(rb => {
    if (rb.how === "award") { const got = st.awards.filter(a => a.rb === rb.id); if (got.length) { const last = got[got.length - 1]; out.push({ id: rb.id, tier: Math.min(4, got.length), count: got.length, by: last.by, note: last.note, at: last.at }); } return; }
    const v = rb.stat === "unit" ? (st.units.indexOf(rb.id) !== -1 ? 1 : 0) : st[rb.stat] || 0, t = rbTier_(rb, v);
    if (t) out.push({ id: rb.id, tier: t, count: v });
  });
  return out;
}
// the guide: every ribbon, with this officer's progress toward the next device
function ribbonGuide_(id, S) {
  const st = (S || ribbonStats_())[id] || { units: [], awards: [] };
  return RIBBONS_.map(rb => {
    const g = { id: rb.id, name: rb.name, group: rb.group, how: rb.how, desc: rb.desc, stripes: rb.stripes, frame: rb.frame || "", tiers: rb.tiers || null, unit: rb.unit || "" };
    if (rb.how === "auto") { const v = rb.stat === "unit" ? (st.units.indexOf(rb.id) !== -1 ? 1 : 0) : st[rb.stat] || 0; g.have = v; g.tier = rbTier_(rb, v); g.next = (rb.tiers || []).find(n => n > v) || null; }
    else { const n = st.awards.filter(a => a.rb === rb.id).length; g.have = n; g.tier = Math.min(4, n); }
    return g;
  });
}
// ---- MDT → Department roster: everyone on the Personnel roster (by rank) + cadets from Onboarding, with their divisions and ribbons ----
//  no Discord IDs, strikes or pending columns. Cached 10 minutes.
function deptRoster_(acct) {
  const cache = CacheService.getScriptCache(), ck = "dept_roster_v2", hit = bigGet_(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const book = rosterBook_(), groups = [], at = {}, people = [];
  const grp = (name, idx) => { if (!at[name]) { at[name] = { name: name, idx: idx, list: [], open: 0 }; groups.push(at[name]); } return at[name]; };
  const sh = book.getSheetByName(PERSONNEL_TAB_);
  if (sh && sh.getLastRow() > 1) { const D = sh.getRange(1, 1, sh.getLastRow(), Math.min(30, sh.getLastColumn())).getDisplayValues(), C = persCols_(D), H = C.hr >= 0 ? D[C.hr] : [];
    const col = re => H.findIndex(h => re.test(str_(h).trim())), act = col(/^activity$/i), badge = col(/^badge/i);
    for (let i = C.hr + 1; i < D.length; i++) { const b = str_(D[i][C.billet]).trim(); if (!b || /\[/.test(b)) continue; const idx = rankIndex_(b); if (idx < 0) continue;
      const g = grp(b, idx), nm = cleanName_(str_(D[i][C.name]).trim()), id = str_(D[i][C.id]).replace(/\D/g, ""), cs = str_(D[i][C.cs]).trim();
      if (!nm) { g.open++; continue; }
      const p = { cs: cs, name: nm, badge: badge >= 0 ? str_(D[i][badge]).trim() : "", st: act >= 0 ? str_(D[i][act]).trim() : "", id: id }; g.list.push(p); people.push(p); } }
  const ob = book.getSheetByName(ONBOARD_TAB_);
  if (ob && ob.getLastRow() > 1) { const v = ob.getRange(1, 1, ob.getLastRow(), 9).getValues(), dv = ob.getRange(1, 1, ob.getLastRow(), 9).getDisplayValues(), g = grp("Cadets (Onboarding)", 99);
    for (let i = 0; i < dv.length; i++) { const cs = str_(dv[i][0]).trim(), nm = cleanName_(str_(dv[i][2]).trim()), id = str_(dv[i][3]).replace(/\D/g, "");
      if (!/^[A-Z]{1,3}-?\d{2,4}$/i.test(cs) || !nm || /^name$/i.test(nm)) { if (/^[A-Z]{1,3}-?\d{2,4}$/i.test(cs) && !nm) g.open++; continue; }
      const p = { cs: cs, name: nm, badge: "", st: v[i][7] === true ? "LOA" : "Cadet", id: id }; g.list.push(p); people.push(p); } }
  // divisions each person is on
  const divOf = {};
  ((getConfig_().settings || {}).divisions || []).forEach(dv => { if (dv.rosterTabId == null) return; try { Object.keys(myDivData_(dv).rc || {}).forEach(id => { (divOf[id] = divOf[id] || []).push({ n: dv.name, c: dv.color || "#2f7bff" }); }); } catch (e) {} });
  // ribbons each person wears (ids + device tier), and the catalog to draw them
  let S = {}; try { S = ribbonStats_(); } catch (e) {}
  people.forEach(p => { p.divs = divOf[p.id] || []; try { p.rb = p.id ? ribbonsFor_(p.id, S).map(x => [x.id, x.tier]) : []; } catch (e) { p.rb = []; } delete p.id; });
  const out = { ok: true, at: Date.now(), groups: groups.filter(g => g.list.length || g.open).sort((a, b) => ((a.idx === 99) - (b.idx === 99)) || (b.idx - a.idx)),
    ribbons: RIBBONS_.map(r => ({ id: r.id, name: r.name, stripes: r.stripes, frame: r.frame || "" })) };
  try { bigPut_(ck, JSON.stringify(out), 600); } catch (e) {}
  return out;
}
function unitView_(acct) {
  const m = me_(acct), now = Date.now();
  const kudos = rows_("Kudos", KUDOS_).map(x => ({ id: str_(x.r[0]), at: isDate_(x.r[1]) ? x.r[1].getTime() : 0, fromId: str_(x.r[2]), from: str_(x.r[3]), toId: str_(x.r[4]), to: str_(x.r[5]), msg: str_(x.r[6]) })).reverse();
  const awards = rows_("Awards", AWARDS_).map(x => ({ id: str_(x.r[0]), at: isDate_(x.r[1]) ? x.r[1].getTime() : 0, type: str_(x.r[2]), title: str_(x.r[3]), emoji: str_(x.r[4]), toId: str_(x.r[5]), to: str_(x.r[6]), by: str_(x.r[7]), note: str_(x.r[8]) })).reverse();
  const ootm = awards.find(a => a.type === "ootm") || null;
  const sessions = rows_("Training Sessions", SESS_).map(x => { let su = []; try { su = JSON.parse(str_(x.r[7]) || "[]"); } catch (e) {}
    return { id: str_(x.r[0]), when: isDate_(x.r[2]) ? x.r[2].getTime() : Date.parse(x.r[2]) || 0, topic: str_(x.r[3]), hostId: str_(x.r[4]), host: str_(x.r[5]), slots: Number(x.r[6]) || 0, signups: su, closed: x.r[8] === true || str_(x.r[8]).toUpperCase() === "TRUE", details: str_(x.r[9]) }; })
    .filter(x => x.id && !x.closed && x.when > now - 3 * 3600e3).sort((a, b) => a.when - b.when).map(x => Object.assign(x, { mine: x.signups.some(y => y.i === m.id), full: x.slots > 0 && x.signups.length >= x.slots, canManage: x.hostId === m.id || atLeast_(m, "command") }));
  const results = rows_("Check Results", RESULTS_).map(x => ({ check: str_(x.r[0]), id: str_(x.r[2]), score: Number(x.r[4]) || 0, of: Number(x.r[5]) || 0, passed: x.r[6] === true || str_(x.r[6]).toUpperCase() === "TRUE" }));
  const checks = rows_("Knowledge Checks", CHECKS_).filter(x => str_(x.r[0]) && !(x.r[6] === true || str_(x.r[6]).toUpperCase() === "TRUE")).map(x => { let qs = []; try { qs = JSON.parse(str_(x.r[4]) || "[]"); } catch (e) {}
    const mine = results.filter(r => r.check === str_(x.r[0]) && r.id === m.id), best = mine.sort((a, b) => b.score - a.score)[0] || null, all = results.filter(r => r.check === str_(x.r[0]));
    const draw = Math.min(qs.length, Number(x.r[7]) || 0), locked = x.r[8] === true || str_(x.r[8]).toUpperCase() === "TRUE";
    return { id: str_(x.r[0]), locked: locked, canArchive: atLeast_(m, "fto") && (!locked || atLeast_(m, "admin")), title: str_(x.r[2]), by: str_(x.r[3]), pass: Number(x.r[5]) || 80, draw: draw, bank: qs.length, questions: draw ? [] : qs.map(q => ({ q: q.q, options: q.options })), best: best, takers: atLeast_(m, "fto") ? all.length : undefined, passedN: atLeast_(m, "fto") ? all.filter(r => r.passed).length : undefined }; }).reverse();
  const HIDE = awardsHide_();
  return { ok: true, me: { id: m.id, name: m.name, level: m.level }, canAward: atLeast_(m, "command"), canManage: atLeast_(m, "admin"), canTrain: atLeast_(m, "fto"),
    kudos: kudos.slice(0, 40), mineReceived: kudos.filter(k => k.toId === m.id).length, ribbons: awards.filter(a => a.type === "ribbon" && a.toId === m.id), recentAwards: awards.filter(a => a.at > HIDE.before && HIDE.ids.indexOf(a.id) === -1).slice(0, 12).map(a => Object.assign(a, { rb: /^rb:/.test(a.emoji) ? a.emoji.slice(3) : "" })), ootm: ootm,
    rack: (() => { try { const S = ribbonStats_(); return { mine: ribbonsFor_(m.id, S), guide: ribbonGuide_(m.id, S) }; } catch (e) { return null; } })(),
    sessions: sessions, checks: checks, people: builderPeople_().filter(p => p.i).map(p => ({ i: p.i, n: (p.cs ? p.cs + " | " : "") + p.n })), dm: dmOn_() };
}
function checkAdd_(title, by, qs, pass, draw, locked) {
  const id = Utilities.getUuid().slice(0, 8);
  withLock_(() => { const sh = tab_("Knowledge Checks", CHECKS_); if (str_(sh.getRange(1, 8).getValue()) !== "Draw") sh.getRange(1, 8).setValue("Draw").setFontWeight("bold");
    if (str_(sh.getRange(1, 9).getValue()) !== "Locked") sh.getRange(1, 9).setValue("Locked").setFontWeight("bold");
    sh.appendRow([id, new Date(), cellSafe_(title), cellSafe_(by), JSON.stringify(qs), Math.max(1, Math.min(100, Number(pass) || 80)), false, Math.max(0, Math.min(qs.length, Number(draw) || 0)), !!locked]); return { ok: true }; });
  return id;
}
function signoffFields_(form) {   // {chk: supervisor boxes, cf: the person being signed off}
  const lb = form.leaderboard || {}, chk = (Array.isArray(lb.checkFields) ? lb.checkFields : []).slice(), cf = [lb.countField];
  try { allFields_(form).forEach(x => { if (x.fillId && chk.indexOf(x.fillId) !== -1) chk.push(x.id); if (x.fillId && x.fillId === lb.countField) cf.push(x.id); }); } catch (e) {}
  return { chk: chk, cf: cf };
}
function signoffData_(acct) {   // the FTO sign-off queue: reports where you (or anyone, if command) are the check-off supervisor
  if (!lbCanView_(acct)) return { ok: false, error: "FTO sign-offs are for FTOs (Corporal and up)." };
  const isCmd = /^(owner|admin|command)$/i.test(str_((acctProfile_(acct) || {}).level));
  const forms = (getConfig_().forms || []).filter(f => f.signoff && f.signoff.enabled && f.leaderboard && f.leaderboard.enabled);
  const byForm = {}; forms.forEach(f => byForm[f.id] = Object.assign({ title: f.title }, signoffFields_(f)));
  const pending = [], done = [];
  try { actRows_().forEach(r => { const F = byForm[r.form]; if (!F) return;
    const sup = (r.people || []).find(p => F.chk.indexOf(p.f) !== -1 && p.i); if (!sup) return;
    const mine = sup.i === acct.id; if (!mine && !isCmd) return;
    const cpl = (r.people || []).find(p => F.cf.indexOf(p.f) !== -1 && p.i) || {};
    const it = { row: r.row, formTitle: F.title, at: r.at, no: r.no || "", title: r.title || F.title,
      cplName: cleanName_(cpl.n || "") || (cpl.i ? "Officer" : "—"), supName: cleanName_(sup.n || ""), mine: mine, posted: !!(r.webhookId && (r.threadId || r.messageId)),
      verdict: r.grade || "", words: r.comments || "", by: r.gradedBy || "", byAt: r.gradedAt || 0 };
    (it.verdict ? done : pending).push(it); }); } catch (e) {}
  pending.sort((a, b) => b.at - a.at); done.sort((a, b) => (b.byAt || b.at) - (a.byAt || a.at));
  return { ok: true, pending: pending, done: done.slice(0, 60), canCommand: isCmd, me: acct.id };
}
function signOff_(d, acct) {   // save the supervisor's words + verdict and add a second post on the original report
  if (!lbCanView_(acct)) return { ok: false, error: "AUTH" };
  const row = Number(d.row); if (!row) return { ok: false, error: "Which sign-off?" };
  const r = actRows_().find(x => x.row === row); if (!r) return { ok: false, error: "That report isn't in the log anymore." };
  const form = (getConfig_().forms || []).find(f => f.id === r.form);
  if (!form || !form.signoff || !form.signoff.enabled) return { ok: false, error: "Sign-offs aren't turned on for this form." };
  const FF = signoffFields_(form), sup = (r.people || []).find(p => FF.chk.indexOf(p.f) !== -1 && p.i);
  const isCmd = /^(owner|admin|command)$/i.test(str_((acctProfile_(acct) || {}).level));
  if (!sup || (sup.i !== acct.id && !isCmd)) return { ok: false, error: "Only the supervisor who checked them off (or command) can sign this off." };
  const good = d.verdict === "good", verdict = good ? "Good to be an FTO" : "Not yet";
  const words = clip_(str_(d.words), 1500), by = clip_((acctProfile_(acct) || {}).name || acct.id, 60);
  actSheet_().getRange(row, 12, 1, 4).setValues([[verdict, cellSafe_(by), cellSafe_(words), new Date()]]);
  ACT_MEMO_ = null;
  let warning = "";
  try {
    const wh = webhookById_(r.webhookId), cpl = (r.people || []).find(p => FF.cf.indexOf(p.f) !== -1 && p.i) || {};
    if (wh && (r.threadId || r.messageId)) {
      const line = (good ? "🎓 **FTO sign-off:** ✅ **Good to be an FTO for " + form.title + "**" : "🎓 **FTO sign-off:** ⏸ **Not yet**") + " · by " + by + (words ? "\n> " + words.split("\n").join("\n> ") : "");
      const tag = cpl.i ? "<@" + cpl.i + "> " : "", refs = r.threadId ? "" : (r.no ? r.no + " · " : "") + clip_(r.title || form.title, 120);
      const pr = discordPost_(wh.url, { content: clip_(tag + line + (refs ? " — " + refs : ""), 1990), allowed_mentions: { parse: [], users: cpl.i ? [cpl.i] : [] } }, r.threadId || null);
      if (!pr.ok) warning = "Sign-off saved, but the post to the report failed: " + pr.error;
    } else warning = "Sign-off saved. (This report's Discord post wasn't recorded, so nothing was posted on it.)";
  } catch (e) { warning = "Sign-off saved, but the post failed: " + errMsg_(e); }
  try { logAdmin_(acct.id, "fto sign-off", (r.no || r.title) + " -> " + verdict); } catch (e) {}
  return { ok: true, warning: warning };
}
function trainRec_(acct) {   // FTO+: every person's training reports (GOM, Academy, evaluations), searchable by name
  if (!lbCanView_(acct)) return { ok: false, error: "Training records are for FTOs (Corporal and up)." };
  const forms = {}; (getConfig_().forms || []).forEach(f => { forms[f.id] = str_(f.title); });
  const resultLine = s => { const L = String(s || "").split("\n"); for (let i = 0; i < L.length; i++) { const l = L[i], c = l.indexOf(":"); if (c > 0 && /complete|result|status|outcome|pass|grade/i.test(l.slice(0, c))) return clip_(l.trim(), 70); } return ""; };
  const keyOf = (i, n) => i ? "id:" + i : (nameKey_(n) ? "nm:" + nameKey_(n) : "");
  const people = {}, slot = k => people[k] || (people[k] = { id: "", name: "", cs: "", status: "", days: null, recs: [] });
  // training reports, indexed under each tagged person
  actRows_().forEach(r => { if (repKindOf_(r.form).k !== "train") return; const seenP = {};
    (r.people || []).forEach(p => { const k = keyOf(p.i, p.n); if (!k || seenP[k]) return; seenP[k] = 1; const P = slot(k);
      if (p.i && !P.id) P.id = p.i; if (p.n && !P.name) P.name = cleanName_(p.n);
      P.recs.push({ at: r.at, title: clip_(r.title || forms[r.form] || "Training", 120), form: clip_(forms[r.form] || "", 60), result: resultLine(r.summary), by: clip_(r.gradedBy || "", 60) }); }); });
  // current active + onboarding roster -> status, callsign, clean name
  promoPeople_().forEach(o => { const k = "id:" + o.id, P = people[k];
    if (P) { P.id = o.id; P.name = o.name || P.name; P.cs = o.callsign || P.cs; P.status = o.trainee ? "Onboarding" : "Active"; }
    else if (o.trainee) { const Q = slot(k); Q.id = o.id; Q.name = o.name; Q.cs = o.callsign || ""; Q.status = "Onboarding"; } });
  // onboarding cadets removed within ~30 days (kept findable)
  try { const tm = rosterBook_().getSheetByName(OB_TERM_TAB_);
    if (tm && tm.getLastRow() > 1) { const B = obTermBlocks_(tm), dd = tm.getRange(1, 1, tm.getLastRow(), 5).getDisplayValues();
      B.blocks.forEach(b => { if (b.age == null || b.age > 30) return;
        for (let rr = b.from; rr <= b.to; rr++) { const row = dd[rr - 1]; const cs = str_(row[0]).trim(), nm = cleanName_(str_(row[2]).trim()), id = str_(row[3]).replace(/\D/g, ""); if (!nm && !id) continue;
          const k = keyOf(id, nm); if (!k) continue; const P = slot(k); if (!P.id && id) P.id = id; if (!P.name) P.name = nm; if (!P.cs) P.cs = cs;
          if (!/^Active/.test(P.status)) { P.status = "Removed"; P.days = b.age; } } }); } } catch (e) {}
  const dedupe = recs => { recs.sort((a, b) => a.at - b.at); const kept = [];
    recs.forEach(r => { const dup = kept.find(x => x.form === r.form && x.title === r.title && Math.abs(x.at - r.at) <= 24 * 3600000);
      if (dup) { if (!dup.by && r.by) dup.by = r.by; if (!dup.result && r.result) dup.result = r.result; return; } kept.push(r); });
    return kept.sort((a, b) => b.at - a.at); };
  const list = Object.keys(people).map(k => { const P = people[k]; P.recs = dedupe(P.recs);
    return { id: P.id, name: P.name, cs: P.cs, status: P.status || "Former", days: P.days, count: P.recs.length, recs: P.recs.slice(0, 80) }; })
    .filter(p => p.name).sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, people: list, at: Date.now() };
}
// ---------- in-app notifications: a per-officer alert feed (report grades, kudos, awards, training) ----------
const NOTIFS_ = ["ID", "When", "To ID", "Kind", "Title", "Body", "Read"];
function notify_(toId, kind, title, body) {          // drop an alert in an officer's feed; safe to call from anywhere (never throws)
  toId = str_(toId).replace(/^'/, ""); if (!/^\d{15,21}$/.test(toId)) return;
  try {
    const sh = tab_("Notifications", NOTIFS_);
    sh.appendRow([Utilities.getUuid().slice(0, 8), new Date(), "'" + toId, str_(kind), cellSafe_(clip_(str_(title), 140)), cellSafe_(clip_(str_(body), 500)), false]);
    const n = sh.getLastRow(); if (n > 2001) sh.deleteRows(2, n - 2001);   // keep the sheet bounded
  } catch (e) {}
}
function notifUnread_(id) {
  id = str_(id).replace(/^'/, ""); if (!/^\d{15,21}$/.test(id)) return 0;
  try { return rows_("Notifications", NOTIFS_).filter(x => str_(x.r[2]).replace(/^'/, "") === id && !(x.r[6] === true || str_(x.r[6]).toUpperCase() === "TRUE")).length; } catch (e) { return 0; }
}
function notifList_(acct) {
  const id = acct.id, mine = rows_("Notifications", NOTIFS_).filter(x => str_(x.r[2]).replace(/^'/, "") === id)
    .map(x => ({ id: str_(x.r[0]), at: isDate_(x.r[1]) ? x.r[1].getTime() : 0, kind: str_(x.r[3]), title: str_(x.r[4]), body: str_(x.r[5]), read: x.r[6] === true || str_(x.r[6]).toUpperCase() === "TRUE" }))
    .sort((a, b) => b.at - a.at).slice(0, 50);
  return { ok: true, items: mine, unread: mine.filter(n => !n.read).length };
}
function notifMark_(d, acct) {                        // mark one / all read, or clear all of mine
  const id = acct.id;
  return withLock_(() => {
    const sh = tab_("Notifications", NOTIFS_), last = sh.getLastRow(); if (last < 2) return { ok: true, items: [], unread: 0 };
    const vals = sh.getRange(2, 1, last - 1, NOTIFS_.length).getValues();
    if (d.clear) { for (let i = vals.length - 1; i >= 0; i--) if (str_(vals[i][2]).replace(/^'/, "") === id) sh.deleteRow(i + 2); }
    else { const only = str_(d.id); for (let i = 0; i < vals.length; i++) if (str_(vals[i][2]).replace(/^'/, "") === id && (!only || str_(vals[i][0]) === only) && vals[i][6] !== true) sh.getRange(i + 2, 7).setValue(true); }
    return notifList_(acct);
  });
}
// ---------- awards: the "Recent awards" feed can hide old entries (a command "clear") and silent (admin) awards ----------
function awardsHide_() { try { const h = JSON.parse(PROPS_.getProperty("AWARDS_HIDE") || "{}"); return { before: Number(h.before) || 0, ids: Array.isArray(h.ids) ? h.ids : [] }; } catch (e) { return { before: 0, ids: [] }; } }
function awardsHideSave_(h) { try { PROPS_.setProperty("AWARDS_HIDE", JSON.stringify({ before: Number(h.before) || 0, ids: (h.ids || []).slice(-300) })); } catch (e) {} }
function unitAct_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const m = me_(acct), a = d.action, who = id => builderPeople_().find(p => p.i === str_(id));
  if (a === "unitView") return unitView_(acct);
  if (a === "deptRoster") return deptRoster_(acct);
  if (a === "lbView") return lbView_(acct);
  if (a === "trainRec") return trainRec_(acct);
  if (a === "signoffs") return signoffData_(acct);
  if (a === "signOff") return signOff_(d, acct);
  if (a === "unitKudos") {
    const to = who(d.to), msg = clip_(str_(d.msg), 300); if (!to) return { ok: false, error: "Pick an officer from the roster." }; if (to.i === m.id) return { ok: false, error: "Kudos are for someone else 🙂" }; if (msg.length < 3) return { ok: false, error: "Say what they did." };
    const ck = "kudo_" + m.id + "_" + to.i, c = CacheService.getScriptCache(); if (c.get(ck)) return { ok: false, error: "You just sent them kudos. Try again later." }; c.put(ck, "1", 3600);
    withLock_(() => { tab_("Kudos", KUDOS_).appendRow([Utilities.getUuid().slice(0, 8), new Date(), "'" + m.id, cellSafe_(m.name), "'" + to.i, cellSafe_((to.cs ? to.cs + " | " : "") + to.n), cellSafe_(msg)]); return { ok: true }; });
    ribbonBump_(to.i, x => { x.kudos = (x.kudos || 0) + 1; });
    dm_(to.i, "👏 **Kudos from " + m.name + "** on the LSPD MDT:\n> " + msg);
    notify_(to.i, "kudos", "👏 Kudos from " + m.name, msg);
    return d.quick ? { ok: true } : unitView_(acct);
  }
  if (a === "unitAward") {
    if (!atLeast_(m, "command")) return { ok: false, error: "Command staff give ribbons and Officer of the Month." };
    const to = who(d.to); if (!to) return { ok: false, error: "Pick an officer from the roster." };
    const type = d.type === "ootm" ? "ootm" : "ribbon", rb = type === "ribbon" ? RIBBONS_.find(x => x.id === str_(d.ribbon) && x.how === "award") : null;
    if (type === "ribbon" && !rb) return { ok: false, error: "Pick a ribbon from the list." };
    const title = type === "ootm" ? "Officer of the Month · " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "MMMM yyyy") : rb.name;
    if (type === "ribbon" && !str_(d.note)) return { ok: false, error: "Say what it's for (the citation)." };
    const silent = !!d.silent && atLeast_(m, "admin");   // admins can record an award quietly: no DM, no alert, kept off the Recent awards feed
    const awId = Utilities.getUuid().slice(0, 8);
    withLock_(() => { tab_("Awards", AWARDS_).appendRow([awId, new Date(), type, cellSafe_(title), type === "ootm" ? "🏆" : "rb:" + rb.id, "'" + to.i, cellSafe_((to.cs ? to.cs + " | " : "") + to.n), cellSafe_(m.name), cellSafe_(clip_(str_(d.note), 300))]); return { ok: true }; });
    ribbonBump_(to.i, x => { if (type === "ootm") x.ootm = (x.ootm || 0) + 1; else (x.awards = x.awards || []).push({ rb: rb.id, at: Date.now(), by: m.name, note: clip_(str_(d.note), 300) }); });
    if (silent) { const H = awardsHide_(); H.ids.push(awId); awardsHideSave_(H); }
    else {
      dm_(to.i, (type === "ootm" ? "🏆 **You're LSPD Officer of the Month!**" : "🎖️ **You've been awarded the " + title + ".**") + " — " + m.name + (str_(d.note) ? "\n> " + clip_(str_(d.note), 300) : ""));
      notify_(to.i, "award", (type === "ootm" ? "🏆 Officer of the Month" : "🎖️ " + title), (str_(d.note) ? str_(d.note) + " " : "") + "— " + m.name);
    }
    try { CacheService.getScriptCache().remove("mdt_dept"); } catch (e) {}
    return d.quick ? { ok: true, silent: silent, award: { id: awId, at: Date.now(), type: type, title: title, emoji: type === "ootm" ? "🏆" : "rb:" + rb.id, rb: type === "ootm" ? "" : rb.id, toId: to.i, to: (to.cs ? to.cs + " | " : "") + to.n, by: m.name, note: clip_(str_(d.note), 300) } } : unitView_(acct);
  }
  if (a === "unitAwardBulk") {          // admin/owner: record many awards in one shot (release backfill); silent by default
    if (!atLeast_(m, "admin")) return { ok: false, error: "Only admins can bulk-award." };
    const items = Array.isArray(d.items) ? d.items.slice(0, 250) : [];
    if (!items.length) return { ok: false, error: "Add at least one award to the list." };
    const silent = d.silent !== false;   // bulk defaults to silent (no DMs / alerts / feed spam)
    const rows = [], newIds = [], toNotify = [], skipped = [];
    items.forEach((it, idx) => {
      const to = who(it.to); if (!to) { skipped.push("#" + (idx + 1) + ": unknown officer"); return; }
      const type = it.type === "ootm" ? "ootm" : "ribbon", rb = type === "ribbon" ? RIBBONS_.find(x => x.id === str_(it.ribbon) && x.how === "award") : null;
      if (type === "ribbon" && !rb) { skipped.push("#" + (idx + 1) + ": unknown ribbon"); return; }
      const title = type === "ootm" ? "Officer of the Month · " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "MMMM yyyy") : rb.name;
      const id = Utilities.getUuid().slice(0, 8), note = clip_(str_(it.note), 300);
      rows.push([id, new Date(), type, cellSafe_(title), type === "ootm" ? "🏆" : "rb:" + rb.id, "'" + to.i, cellSafe_((to.cs ? to.cs + " | " : "") + to.n), cellSafe_(m.name), cellSafe_(note)]);
      newIds.push(id);
      ribbonBump_(to.i, x => { if (type === "ootm") x.ootm = (x.ootm || 0) + 1; else (x.awards = x.awards || []).push({ rb: rb.id, at: Date.now(), by: m.name, note: note }); });
      if (!silent) toNotify.push({ i: to.i, type: type, title: title, note: note });
    });
    if (!rows.length) return { ok: false, error: "Nothing to add. " + skipped.join("; ") };
    withLock_(() => { const sh = tab_("Awards", AWARDS_); sh.getRange(sh.getLastRow() + 1, 1, rows.length, AWARDS_.length).setValues(rows); return { ok: true }; });
    if (silent) { const H = awardsHide_(); newIds.forEach(id => H.ids.push(id)); awardsHideSave_(H); }
    else toNotify.forEach(n => { dm_(n.i, (n.type === "ootm" ? "🏆 **You're LSPD Officer of the Month!**" : "🎖️ **You've been awarded the " + n.title + ".**") + " — " + m.name + (n.note ? "\n> " + n.note : "")); notify_(n.i, "award", (n.type === "ootm" ? "🏆 Officer of the Month" : "🎖️ " + n.title), (n.note ? n.note + " " : "") + "— " + m.name); });
    try { CacheService.getScriptCache().remove("mdt_dept"); } catch (e) {}
    ribbonStats_(true);
    logAdmin_(acct.username, "bulk award", rows.length + " added" + (skipped.length ? ", " + skipped.length + " skipped" : "") + (silent ? " (silent)" : ""));
    const v = unitView_(acct); v.added = rows.length; v.skipped = skipped; return v;
  }
  if (a === "unitAwardRemove") {        // admin: delete an award row entirely (removes the ribbon it conferred too)
    if (!atLeast_(m, "admin")) return { ok: false, error: "Only admins can remove awards." };
    const awId = str_(d.id); if (!awId) return { ok: false, error: "Which award?" };
    const done = withLock_(() => {
      const sh = tab_("Awards", AWARDS_), last = sh.getLastRow(); if (last < 2) return false;
      const vals = sh.getRange(2, 1, last - 1, AWARDS_.length).getValues();
      for (let i = 0; i < vals.length; i++) if (str_(vals[i][0]) === awId) { sh.deleteRow(i + 2); return true; }
      return false;
    });
    if (!done) return { ok: false, error: "That award is already gone." };
    const H = awardsHide_(); H.ids = H.ids.filter(x => x !== awId); awardsHideSave_(H);
    try { CacheService.getScriptCache().remove("mdt_dept"); } catch (e) {}
    ribbonStats_(true);                                                // recompute the rack from the sheet (the removed award is gone)
    logAdmin_(acct.username, "award removed", awId);
    return unitView_(acct);
  }
  if (a === "unitAwardsClear") {         // admin: empty the Recent awards feed for everyone (the awards themselves stay)
    if (!atLeast_(m, "admin")) return { ok: false, error: "Only admins can clear the recent list." };
    const H = awardsHide_(); H.before = Date.now(); awardsHideSave_(H);
    logAdmin_(acct.username, "recent awards cleared", "");
    return unitView_(acct);
  }
  if (a === "unitSession") {
    if (!atLeast_(m, "fto")) return { ok: false, error: "FTOs and up post training sessions." };
    const when = Date.parse(str_(d.when)), topic = clip_(str_(d.topic), 120); if (!when || when < Date.now() - 3600e3) return { ok: false, error: "Pick a date and time in the future." }; if (!topic) return { ok: false, error: "What's the training?" };
    withLock_(() => { tab_("Training Sessions", SESS_).appendRow([Utilities.getUuid().slice(0, 8), new Date(), new Date(when), cellSafe_(topic), "'" + m.id, cellSafe_(m.name), Math.max(0, Math.min(50, Number(d.slots) || 0)), "[]", false, cellSafe_(clip_(str_(d.details), 600))]); return { ok: true }; });
    return unitView_(acct);
  }
  if (a === "unitJoin" || a === "unitSessionClose") {
    return withLock_(() => {
      const x = rows_("Training Sessions", SESS_).find(y => str_(y.r[0]) === str_(d.id)); if (!x) return { ok: false, error: "That session is gone." };
      const sh = tab_("Training Sessions", SESS_);
      if (a === "unitSessionClose") { if (str_(x.r[4]).replace(/^'/, "") !== m.id && !atLeast_(m, "command")) return { ok: false, error: "Only the host or command can close it." }; sh.getRange(x.row, 9).setValue(true); return unitView_(acct); }
      let su = []; try { su = JSON.parse(str_(x.r[7]) || "[]"); } catch (e) {}
      if (d.leave) su = su.filter(y => y.i !== m.id);
      else { if (su.some(y => y.i === m.id)) return unitView_(acct); if (Number(x.r[6]) > 0 && su.length >= Number(x.r[6])) return { ok: false, error: "That session is full." }; su.push({ i: m.id, n: (m.cs ? m.cs + " | " : "") + m.name }); }
      sh.getRange(x.row, 8).setValue(JSON.stringify(su));
      if (!d.leave) { const host = str_(x.r[4]).replace(/^'/, ""); dm_(host, "📋 " + m.name + " signed up for your training: **" + str_(x.r[3]) + "**"); notify_(host, "training", "📋 New signup: " + str_(x.r[3]), m.name + " signed up for your training session."); }
      return unitView_(acct);
    });
  }
  if (a === "unitCheckSave") {
    if (!atLeast_(m, "fto")) return { ok: false, error: "FTOs and up write knowledge checks." };
    const title = clip_(str_(d.title), 100), qs = (Array.isArray(d.questions) ? d.questions : []).slice(0, 200).map(q => ({ q: clip_(str_(q.q), 300), options: (Array.isArray(q.options) ? q.options : []).map(o => clip_(str_(o), 160)).filter(Boolean).slice(0, 6), answer: Number(q.answer) || 0 }))
      .filter(q => q.q && q.options.length >= 2 && q.answer >= 0 && q.answer < q.options.length);
    if (!title || !qs.length) return { ok: false, error: "Give it a title and at least one question with 2+ answers." };
    checkAdd_(title, m.name, qs, d.pass, d.draw);
    return unitView_(acct);
  }
  if (a === "unitCheckScores") {       // for the "Test score" field on reports: recent results, newest first
    if (!atLeast_(m, "fto")) return { ok: false, error: "FTOs and up attach test scores." };
    const since = Date.now() - 30 * 864e5, checks = {}, who = {};
    rows_("Knowledge Checks", CHECKS_).forEach(y => checks[str_(y.r[0])] = str_(y.r[2]));
    try { promoPeople_().forEach(o => { if (o.id) who[o.id] = (o.callsign ? o.callsign + " | " : "") + o.name; }); } catch (e) {}
    const tz = Session.getScriptTimeZone(), many = Object.keys(checks).length > 1;
    const list = rows_("Check Results", RESULTS_).map(y => ({ check: str_(y.r[0]), at: isDate_(y.r[1]) ? y.r[1].getTime() : 0, id: str_(y.r[2]).replace(/^'/, ""), name: str_(y.r[3]), score: Number(y.r[4]) || 0, of: Number(y.r[5]) || 0, passed: y.r[6] === true || str_(y.r[6]).toUpperCase() === "TRUE" }))
      .filter(x => x.at >= since && checks[x.check]).sort((a, b) => b.at - a.at).slice(0, 150)
      .map(x => (who[x.id] || x.name) + " — " + x.score + "/" + x.of + (x.passed ? " PASSED" : " NOT PASSED") + " (" + (many ? checks[x.check] + ", " : "") + Utilities.formatDate(new Date(x.at), tz, "MMM d h:mm a") + ")");
    return { ok: true, scores: list };
  }
  if (a === "unitCheckStart") {        // a random draw: N questions from the bank; the server signs which ones were handed out
    const x = rows_("Knowledge Checks", CHECKS_).find(y => str_(y.r[0]) === str_(d.id)); if (!x) return { ok: false, error: "That check is gone." };
    let qs = []; try { qs = JSON.parse(str_(x.r[4]) || "[]"); } catch (e) {}
    const draw = Math.min(qs.length, Number(x.r[7]) || 0) || qs.length, idx = qs.map((q, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = idx[i]; idx[i] = idx[j]; idx[j] = t; }
    const pick = idx.slice(0, draw), payload = Utilities.base64EncodeWebSafe(str_(x.r[0]) + "|" + m.id + "|" + pick.join(",") + "|" + (Date.now() + 3 * 3600e3)).replace(/=+$/, "");
    return { ok: true, id: str_(x.r[0]), questions: pick.map(i => ({ q: qs[i].q, options: qs[i].options })), ticket: payload + "." + sessSign_(payload) };
  }
  if (a === "unitCheckTake") {
    const x = rows_("Knowledge Checks", CHECKS_).find(y => str_(y.r[0]) === str_(d.id)); if (!x) return { ok: false, error: "That check is gone." };
    let qs = []; try { qs = JSON.parse(str_(x.r[4]) || "[]"); } catch (e) {}
    let asked = qs.map((q, i) => i);
    if (Number(x.r[7]) > 0) {           // random-draw check: only the questions this attempt was given
      const t = str_(d.ticket), dot = t.indexOf("."), pl = t.slice(0, dot);
      let parts = []; try { parts = Utilities.newBlob(Utilities.base64DecodeWebSafe(pl + "===".slice((pl.length + 3) % 4))).getDataAsString().split("|"); } catch (e) {}
      if (dot < 1 || sessSign_(pl) !== t.slice(dot + 1) || parts[0] !== str_(x.r[0]) || parts[1] !== m.id || !(Number(parts[3]) > Date.now())) return { ok: false, error: "This attempt expired. Start the check again." };
      asked = parts[2].split(",").map(Number).filter(i => i >= 0 && i < qs.length);
    }
    const ans = Array.isArray(d.answers) ? d.answers : [], score = asked.reduce((n, qi, k) => n + (Number(ans[k]) === qs[qi].answer ? 1 : 0), 0), passed = score / Math.max(1, asked.length) * 100 >= (Number(x.r[5]) || 80);
    withLock_(() => { tab_("Check Results", RESULTS_).appendRow([str_(x.r[0]), new Date(), "'" + m.id, cellSafe_(m.name), score, asked.length, passed]); return { ok: true }; });
    return Object.assign(unitView_(acct), { result: { score: score, of: asked.length, passed: passed, correct: asked.map(qi => qs[qi].answer) } });
  }
  if (a === "unitCheckClose") {
    if (!atLeast_(m, "fto")) return { ok: false, error: "FTOs and up manage knowledge checks." };
    const x = rows_("Knowledge Checks", CHECKS_).find(y => str_(y.r[0]) === str_(d.id));
    if (x && (x.r[8] === true || str_(x.r[8]).toUpperCase() === "TRUE") && !atLeast_(m, "admin")) return { ok: false, error: "This test is locked. Only an admin can archive it." };
    if (x) tab_("Knowledge Checks", CHECKS_).getRange(x.row, 7).setValue(true);
    return unitView_(acct);
  }
  return { ok: false, error: "Unknown action." };
}
// ---- weekly digest to Discord (Monday morning): reports, top officers, grades, kudos, Officer of the Month ----
function weeklyDigest() { try { digestPost_(false); } catch (e) {} }
function digestPost_(test) {
  const url = PROPS_.getProperty("DIGEST_WEBHOOK_URL"); if (!url) return { ok: false, error: "Add the digest webhook first." };
  if (!test && PROPS_.getProperty("DIGEST_ON") !== "1") return { ok: false, error: "Digest is off." };
  const rows = actRows_(), now = Date.now(), wk = rows.filter(r => now - r.at < 7 * 864e5), cnt = {};
  wk.forEach(r => { const p = (r.people || [])[0]; if (p) cnt[p.n] = (cnt[p.n] || 0) + 1; });
  const top = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]).slice(0, 5);
  const graded = wk.filter(r => GRADE_PTS_[str_(r.grade).toUpperCase()] != null), avg = graded.length ? graded.reduce((t, r) => t + GRADE_PTS_[r.grade.toUpperCase()], 0) / graded.length : null;
  const kud = rows_("Kudos", KUDOS_).filter(x => isDate_(x.r[1]) && now - x.r[1].getTime() < 7 * 864e5).length;
  const aw = rows_("Awards", AWARDS_).map(x => ({ type: str_(x.r[2]), to: str_(x.r[6]), at: isDate_(x.r[1]) ? x.r[1].getTime() : 0 })).filter(x => x.type === "ootm").pop();
  const medals = ["🥇", "🥈", "🥉", "4.", "5."];
  const fields = [{ name: "📄 Reports filed", value: "**" + wk.length + "** this week", inline: true }, { name: "🏅 Average grade", value: avg == null ? "—" : "**" + avg.toFixed(1) + "** / 4", inline: true }, { name: "👏 Kudos given", value: "**" + kud + "**", inline: true }];
  if (top.length) fields.push({ name: "Top reporters", value: top.map((n, i) => medals[i] + " " + n + " — " + cnt[n]).join("\n"), inline: false });
  if (aw) fields.push({ name: "🏆 Officer of the Month", value: aw.to, inline: false });
  const r = discordPost_(url, { embeds: [{ title: "LSPD weekly digest" + (test ? " (test)" : ""), description: "Week ending " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "EEE d MMM yyyy"), color: 0x3f7fff, fields: fields }], allowed_mentions: { parse: [] } }, null);
  return r.ok ? { ok: true } : { ok: false, error: r.error || "Discord refused the post." };
}
function digestTrigger_(on) {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "weeklyDigest").forEach(t => ScriptApp.deleteTrigger(t));
  if (on) ScriptApp.newTrigger("weeklyDigest").timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).create();
}

// =====================================================================
// OFFICER ACCOUNTS: sign in with Discord once per device, then a 4-digit PIN
// =====================================================================
const ACCT_SHEET_ = "Officer Accounts";
const ACCT_HEAD_ = ["Discord ID", "Username", "Callsign", "Name", "Level Override", "PIN Salt", "PIN Hash", "Created", "Last Sign-in", "Locked", "Signed Out", "Devices", "Say Name As", "Say Rank As", "Divisions", "Avatar"];
const LEVELS_ = ["trainee", "officer", "fto", "leader", "command", "admin", "owner"];
const LEVEL_NAMES_ = { trainee: "Trainees", officer: "Officers", fto: "FTOs", leader: "Division leaders", command: "Command staff", admin: "Admins", owner: "Owners" };
const OFFICER_DAYS_ = 30;              // a PIN sign-in lasts 30 days on that device
function acctSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(ACCT_SHEET_);
  if (!sh) { sh = ss.insertSheet(ACCT_SHEET_); sh.appendRow(ACCT_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, ACCT_HEAD_.length).setFontWeight("bold"); sh.getRange("A:A").setNumberFormat("@"); }
  return sh;
}
var ACCT_MEMO_ = null;
function acctAll_() {
  if (ACCT_MEMO_) return ACCT_MEMO_;
  const v = acctSheet_().getDataRange().getValues(), out = [];
  for (let i = 1; i < v.length; i++) { const r = v[i], id = str_(r[0]).replace(/^'/, ""); if (!id) continue;
    out.push({ row: i + 1, id: id, username: str_(r[1]), callsign: str_(r[2]), name: str_(r[3]), override: str_(r[4]), salt: str_(r[5]), hash: str_(r[6]),
      created: isDate_(r[7]) ? r[7].toISOString() : str_(r[7]), last: isDate_(r[8]) ? r[8].toISOString() : str_(r[8]), locked: r[9] === true || str_(r[9]).toUpperCase() === "TRUE", signedOut: Number(r[10]) || 0, devices: Number(r[11]) || 0, sayAs: str_(r[12]), rankAs: str_(r[13]), divisions: str_(r[14]).split(",").map(x => x.trim()).filter(Boolean), avatar: str_(r[15]) }); }
  ACCT_MEMO_ = out;
  return out;
}
function acctFind_(id) { return acctAll_().find(a => a.id === str_(id)) || null; }
function discordStatus_() {
  return { clientId: PROPS_.getProperty("DISCORD_CLIENT_ID") || "", hasSecret: !!PROPS_.getProperty("DISCORD_CLIENT_SECRET"), redirect: PROPS_.getProperty("DISCORD_REDIRECT") || "", guildId: PROPS_.getProperty("DISCORD_GUILD") || "" };
}
// signed tokens: "kind|discordId|expires|issued" + HMAC (same secret as admin sessions, but a different kind, so they never mix)
function offToken_(kind, id, ms) { const now = Date.now(); const p = Utilities.base64EncodeWebSafe(kind + "|" + id + "|" + (now + ms) + "|" + now, Utilities.Charset.UTF_8).replace(/=+$/, ""); return p + "." + sessSign_(p); }
function offRead_(token, kind) {
  const t = str_(token); if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) return null;
  const [p, sig] = t.split("."); if (sessSign_(p) !== sig) return null;
  let raw; try { raw = Utilities.newBlob(Utilities.base64DecodeWebSafe(p + "===".slice((p.length + 3) % 4))).getDataAsString(); } catch (e) { return null; }
  const b = raw.split("|"); if (b[0] !== kind || !(Number(b[2]) > Date.now())) return null;
  return { id: b[1], issued: Number(b[3]) };
}
// who is this Discord ID on the rosters? main roster first, then the progression (onboarding) and division tabs
// Certified officers are on "LSPD Personnel Roster"; onboarding officers (trainees) on "LSPD Onboarding Roster".
const PERSONNEL_TAB_ = "LSPD Personnel Roster", ONBOARD_TAB_ = "LSPD Onboarding Roster", RANK_COL_ = "B";   // ranks live in column B of both tabs
function rosterTabByName_(name) {
  const cache = CacheService.getScriptCache(), ck = "tabid_" + voiceHash_(str_(((getConfig_().settings || {}).roster || {}).url) + "|" + name.toLowerCase());
  const hit = cache.get(ck); if (hit !== null) return hit === "" ? null : Number(hit);
  let id = null;
  try { const want = name.toLowerCase(), sh = rosterBook_().getSheets().find(x => x.getName().trim().toLowerCase() === want); id = sh ? sh.getSheetId() : null; } catch (e) { return null; }
  cache.put(ck, id == null ? "" : String(id), 21600);
  return id;
}
// roster tags stuck to the end of a name ("F. DuzenRM", "A. RoyRA", "F. Duzen RM") aren't part of the name
function cleanName_(n) { return str_(n).replace(/([a-z'])R[MA]\b/g, "$1").replace(/\s+R[MA]\b/g, "").trim(); }   // roster tags RM, RA
function rosterPerson_(id) {
  const cache = CacheService.getScriptCache(), ck = "rp_" + str_(id), hit = cache.get(ck);
  if (hit !== null) { try { return hit === "" ? null : JSON.parse(hit); } catch (e) {} }
  const p = rosterPersonRead_(id);
  try { cache.put(ck, p ? JSON.stringify(p) : "", p ? 600 : 60); } catch (e) {}   // someone just added to the roster is found within a minute
  return p;
}
function rosterPersonRead_(id) {
  const split = n => { const cs = n.indexOf("|") !== -1 ? n.split("|")[0].trim() : ""; return { callsign: cs, name: cleanName_(cs ? n.split("|").slice(1).join("|").trim() : n) }; };
  let hit = null, trainee = false;
  const fromTab = (name, isTrainee) => { if (hit) return; const tid = rosterTabByName_(name); if (tid == null) return;
    try { const p = (getRosterTab_(tid, false, [RANK_COL_], false, true).people || []).find(x => x.id === id); if (p) { hit = Object.assign(split(p.name), { rank: str_(p.more && p.more[RANK_COL_]) || p.extra || "", section: p.sec || "" }); trainee = isTrainee; } } catch (e) {} };
  fromTab(PERSONNEL_TAB_, false);
  fromTab(ONBOARD_TAB_, true);
  if (hit && trainee) { if (!hit.callsign) hit.callsign = callsignIn_(hit.rank); hit.rank = rankShown_(hit.rank, true); }
  if (hit) return Object.assign(hit, { trainee: trainee, onboarding: trainee });
  try { const p = (getRoster_(false).people || []).find(x => x.id === id); if (p) hit = Object.assign(split(p.name), { rank: p.extra || "" }); } catch (e) {}
  try { programs_().forEach(pc => { if (!pc.on) return; const c = promoCandidates_(false, pc.id).list.find(x => x.id === id); if (c) { if (!hit) hit = { callsign: c.callsign, name: cleanName_(c.name), rank: "" }; if (/onboard|recruit|cadet|trainee|probation/i.test(pc.id + " " + pc.title + " " + (pc.rosterTabName || ""))) trainee = true; } }); } catch (e) {}
  return hit ? Object.assign(hit, { trainee: trainee }) : null;
}
function acctLevel_(acct, person) {
  if (acct && LEVELS_.indexOf(acct.override) !== -1) return acct.override;
  return person && person.trainee ? "trainee" : "officer";
}
// Division Command through the officer sign-in: Leaders see the divisions assigned to them; Command, Admin and Owner see all
function acctDivisions_(acct, level) {
  const all = ((getConfig_().settings || {}).divisions || []).map(x => x.id);
  if (["command", "admin", "owner"].indexOf(level) !== -1) return all;
  if (level === "leader") return (acct.divisions || []).filter(id => all.indexOf(id) !== -1);
  return [];
}
function acctProfile_(acct) {
  const person = rosterPerson_(acct.id) || {};
  const level = acctLevel_(acct, person);
  return { discordId: acct.id, username: acct.username, callsign: person.callsign || acct.callsign, name: person.name || acct.name, rank: person.rank || "", title: str_(acct.rankAs) || voiceTitleFor_(person), level: level, rank_i: LEVELS_.indexOf(level), divisions: acctDivisions_(acct, level),
    forms: (() => { try { const pr = { level: level }; return getConfig_().forms.filter(f => (f.accessTabs || []).length && formAllowed_(f, acct, pr)).map(f => f.id); } catch (e) { return []; } })() };
}
// "View the MDT as…" (Admin → MDT Preview): a 1-hour read-only session that sees exactly what that officer sees
const PV_READ_ = { lbView: 1, deptRoster: 1, myCerts: 1, divCerts: 1, myDivision: 1, gearMdt: 1, divDisc: 1, divGear: 1, divSlots: 1, officerHome: 1, divMine: 1, myReportOpen: 1, cidMine: 1, cidList: 1, promoBoard: 1, pbBoard: 1, pbPreview: 1, pbPunRefresh: 1, obBoard: 1, obPreview: 1, unitView: 1, unitCheckScores: 1, notifList: 1, recordsSearch: 1, quickRef: 1, acctMe: 1, acctVoice: 1, divView: 1, divOverview: 1 };
function previewOf_(token) {
  const t = offRead_(token, "PV"); if (!t) return null;
  const b = t.id.split(":"); return { id: b[0], level: LEVELS_.indexOf(b[1]) !== -1 ? b[1] : "", by: b.slice(2).join(":") };
}
function previewAcct_(pv) {
  const a = acctFind_(pv.id), p = a ? Object.assign({}, a) : { id: pv.id, username: "", name: "", callsign: "", divisions: [] };
  if (pv.level) p.override = pv.level;
  p.preview = true; p.locked = false;
  return p;
}
function officerSession_(token) {
  const pv = previewOf_(token); if (pv) return previewAcct_(pv);
  const t = offRead_(token, "OFF"); if (!t) return null;
  const a = acctFind_(t.id); if (!a || a.locked || !a.hash || (a.signedOut && t.issued < a.signedOut)) return null;
  return a;
}
function acctHandle_(d) {
  const a = d.action, st = discordStatus_();
  if (a === "acctDiscordUrl") {
    if (!st.clientId || !st.hasSecret || !st.redirect) return { ok: false, error: "Sign in with Discord isn't set up yet. An owner adds the Discord app in Admin → Accounts." };
    const state = offToken_("STATE", "x", 10 * 60000);
    const q = { client_id: st.clientId, redirect_uri: st.redirect, response_type: "code", scope: st.guildId ? "identify guilds guilds.members.read" : "identify", state: state, prompt: "none" };
    return { ok: true, url: "https://discord.com/oauth2/authorize?" + Object.keys(q).map(k => k + "=" + encodeURIComponent(q[k])).join("&") };
  }
  if (a === "acctDiscord") {
    if (!offRead_(d.state, "STATE")) return { ok: false, error: "That sign-in link expired. Try again." };
    const tok = UrlFetchApp.fetch("https://discord.com/api/oauth2/token", { method: "post", muteHttpExceptions: true,
      payload: { client_id: st.clientId, client_secret: PROPS_.getProperty("DISCORD_CLIENT_SECRET"), grant_type: "authorization_code", code: str_(d.code), redirect_uri: st.redirect } });
    mark_("discord token"); if (tok.getResponseCode() !== 200) return { ok: false, error: "Discord didn't accept the sign-in. Try again." };
    const tokJ = JSON.parse(tok.getContentText()), access = tokJ.access_token, H = { headers: { Authorization: "Bearer " + access }, muteHttpExceptions: true };
    const meR = UrlFetchApp.fetch("https://discord.com/api/users/@me", H); if (meR.getResponseCode() !== 200) return { ok: false, error: "Couldn't read your Discord account." };
    const du = JSON.parse(meR.getContentText()), id = str_(du.id); mark_("discord user");
    if (st.guildId) {             // member info (roles) when they allowed it; the plain server list otherwise
      const mR = /guilds\.members\.read/.test(str_(tokJ.scope)) ? UrlFetchApp.fetch("https://discord.com/api/v10/users/@me/guilds/" + st.guildId + "/member", H) : null, mc = mR ? mR.getResponseCode() : 0;
      if (mc === 404) return { ok: false, error: "This Discord account isn't in the LSPD Discord server." };
      if (mc !== 200) { const gR = UrlFetchApp.fetch("https://discord.com/api/users/@me/guilds", H); const gs = gR.getResponseCode() === 200 ? JSON.parse(gR.getContentText()) : [];
        if (!gs.some(g => str_(g.id) === st.guildId)) return { ok: false, error: "This Discord account isn't in the LSPD Discord server." }; }
      if (mc === 200) { dlinkSave_(id, tokJ);     // lets the portal check the On Duty role every 10 minutes
        try { const mm = JSON.parse(mR.getContentText()), rl = (mm.roles || []).map(String), dc = dutyCfg_();
          if (dc.on && dc.sopRoleId) { const ch = {}; ch[id] = rl.indexOf(dc.sopRoleId) !== -1; sopApply_(ch); }
          const one = {}; one[id] = { n: str_(mm.nick), r: rl, j: str_(mm.joined_at).slice(0, 10), t: Date.now() }; dmemWrite_(one); } catch (e) {} }
    }
    mark_("discord guilds"); const person = rosterPerson_(id); mark_("roster");
    let acct = acctFind_(id); mark_("account");
    if (!person && !acct) return { ok: false, error: "Your Discord account (" + (du.username || id) + ") isn't on the LSPD roster. Ask a supervisor to add your Discord ID to the roster." };
    if (acct && acct.locked) return { ok: false, error: "This account is locked. Contact command staff." };
    withLock_(() => {
      const sh = acctSheet_(); acct = acctFind_(id);
      const av = /^[\w]{6,40}$/.test(str_(du.avatar)) ? str_(du.avatar) : "";
      if (str_(sh.getRange(1, 16).getValue()) !== "Avatar") sh.getRange(1, 16).setValue("Avatar").setFontWeight("bold");
      if (!acct) sh.appendRow(["'" + id, cellSafe_(du.username || ""), cellSafe_(person ? person.callsign : ""), cellSafe_(person ? person.name : ""), "", "", "", new Date(), "", false, 0, 1, "", "", "", av]);
      else { sh.getRange(acct.row, 2).setValue(cellSafe_(du.username || acct.username)); sh.getRange(acct.row, 12).setValue((acct.devices || 0) + 1); sh.getRange(acct.row, 16).setValue(av); }
      return { ok: true };
    });
    acct = acctFind_(id); mark_("saved");
    const prof = acctProfile_(acct); mark_("profile");
    return { ok: true, device: offToken_("DEV", id, 400 * 864e5), hasPin: !!acct.hash, profile: prof };
  }
  // device token → set the first PIN (or a new one after an admin reset)
  if (a === "acctSetPin") {
    const dv = offRead_(d.device, "DEV"); if (!dv) return { ok: false, error: "Sign in with Discord again on this device." };
    const pin = str_(d.pin); if (!/^\d{4}$/.test(pin)) return { ok: false, error: "Your PIN must be 4 digits." };
    if (/^(\d)\1{3}$/.test(pin) || /^(\d\d)\1$/.test(pin) || "0123456789012".indexOf(pin) !== -1 || "9876543210987".indexOf(pin) !== -1) return { ok: false, error: "Pick a less obvious PIN (not 1111, 1212 or 1234)." };
    let acct = acctFind_(dv.id); if (!acct) return { ok: false, error: "Sign in with Discord again on this device." };
    if (acct.hash) return { ok: false, error: "You already have a PIN. Enter it to sign in (an admin can reset it)." };
    const salt = Utilities.getUuid();
    withLock_(() => { acctSheet_().getRange(acct.row, 6, 1, 4).setValues([[salt, hashPw_(pin, salt), acct.created || new Date(), new Date()]]); return { ok: true }; });
    acct = acctFind_(dv.id);
    return { ok: true, session: offToken_("OFF", acct.id, OFFICER_DAYS_ * 864e5), profile: acctProfile_(acct) };
  }
  if (a === "acctPin") {
    const dv = offRead_(d.device, "DEV"); if (!dv) return { ok: false, error: "Sign in with Discord again on this device." };
    const cache = CacheService.getScriptCache(), fk = "pinfail_" + dv.id, fails = Number(cache.get(fk) || 0);
    if (fails >= 5) return { ok: false, error: "Too many wrong PINs. Try again in 15 minutes, or ask an admin to reset it." };
    const acct = acctFind_(dv.id); mark_("account");
    if (!acct) return { ok: false, error: "Sign in with Discord again on this device." };
    if (acct.locked) return { ok: false, error: "This account is locked. Contact command staff." };
    if (!acct.hash) return { ok: false, needPin: true, error: "Create your PIN first." };
    if (acct.signedOut && dv.issued < acct.signedOut) return { ok: false, error: "This device was signed out. Sign in with Discord again." };
    if (hashPw_(str_(d.pin), acct.salt) !== acct.hash) { cache.put(fk, String(fails + 1), 900); return { ok: false, error: "Wrong PIN" + (fails >= 3 ? " — " + (4 - fails) + " tr" + (4 - fails === 1 ? "y" : "ies") + " left." : ".") }; }
    cache.remove(fk);
    try { acctSheet_().getRange(acct.row, 9).setValue(new Date()); } catch (e) {} mark_("saved");
    const prof = acctProfile_(acct); mark_("profile");
    return { ok: true, session: offToken_("OFF", acct.id, OFFICER_DAYS_ * 864e5), profile: prof };
  }
  if (a === "acctMe") { const acct = officerSession_(d.session); return acct ? { ok: true, profile: acctProfile_(acct) } : { ok: false, error: "AUTH" }; }
  if (a === "acctOut") return { ok: true };       // the browser forgets its tokens
  return { ok: false, error: "Unknown action." };
}
// Division Command for a signed-in officer (no separate login): only their allowed divisions
function divOfficer_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH", message: "Sign on again." };
  const prof = acctProfile_(acct), allowed = prof.divisions || [];
  if (!allowed.length) return { ok: false, error: "Division Command is for division leaders and command staff. Ask command to give your account access." };
  const name = ((prof.title || "Officer") + " " + voiceLast_(prof.name || "")).trim() || prof.callsign || acct.username;
  const me = { username: name, role: prof.level === "leader" ? "leader" : prof.level, officer: true };
  if (d.action === "divView") {
    const want = allowed.indexOf(str_(d.division)) !== -1 ? str_(d.division) : allowed[0];
    const r = divView_(Object.assign({}, d, { division: want }), me);
    if (r && r.divisions) r.divisions = r.divisions.filter(x => allowed.indexOf(x.id) !== -1);
    if (r) r.me = me;
    return r;
  }
  if (d.action === "divGrade") { if (allowed.indexOf(str_(d.division)) === -1) return { ok: false, error: "That isn't one of your divisions." }; return withLock_(() => divGrade_(d, me)); }
  if (/^div(Disc|DiscIssue|DiscRevoke|Remove|Gear|GearSave|GearDel|Slots|Move|Certs|CertSet|CertDef|People|Add)$/.test(d.action)) { if (allowed.indexOf(str_(d.division)) === -1) return { ok: false, error: "That isn't one of your divisions." };
    return divExtra_(d, { id: acct.id, name: name, role: ["owner", "admin", "command"].indexOf(prof.level) !== -1 ? prof.level : "officer" }); }
  me.key = acct.id;
  if (d.action === "divOverview") return divOverview_(allowed, me);
  if (/^hq(Post|Ack|Reply|Pin|Delete|Goal)$/.test(d.action)) { const r = hqAct_(d, me, allowed); return r.ok ? divOverview_(allowed, me) : r; }
  return divReport_(d);
}
function acctList_() {
  return acctAll_().map(a => { const p = rosterPerson_(a.id); return { discordId: a.id, username: a.username, callsign: (p && p.callsign) || a.callsign, name: (p && p.name) || a.name, rank: p ? p.rank : "", section: p ? p.section || "" : "", title: a.rankAs || voiceTitleFor_(p), rankAs: a.rankAs, onRoster: !!p,
    level: acctLevel_(a, p), override: a.override, divisions: a.divisions, sayAs: a.sayAs, voiceAs: voiceNameText_(a, p), hasPin: !!a.hash, locked: a.locked, created: a.created, last: a.last, devices: a.devices }; });
}
function acctAdmin_(a, d, me) {
  const acct = acctFind_(d.discordId); if (!acct) throw new Error("Account not found.");
  const sh = acctSheet_();
  return withLock_(() => {
    if (a === "acctReset") sh.getRange(acct.row, 6, 1, 2).setValues([["", ""]]), sh.getRange(acct.row, 11).setValue(Date.now());          // new PIN + every device signs in again
    if (a === "acctSignOut") sh.getRange(acct.row, 11).setValue(Date.now());
    if (a === "acctLock") { sh.getRange(acct.row, 10).setValue(!!d.locked); if (d.locked) sh.getRange(acct.row, 11).setValue(Date.now()); }
    if (a === "acctLevel") {
      const lv = str_(d.level);
      if (lv && LEVELS_.indexOf(lv) === -1) throw new Error("Unknown level.");
      if ((lv === "owner" || lv === "admin") && me.role !== "owner") throw new Error("Only an owner can give Admin or Owner level.");
      sh.getRange(acct.row, 5).setValue(lv);
    }
    return { ok: true, accounts: acctList_() };
  });
}

// =====================================================================
// OFFICER HOME: training path, SOP, Fleet (vehicles by rank) and Uniforms
// Fleet and uniforms are read from the main roster's guideline tabs, laid out as card grids:
//   vehicles: a rank heading, then "Mods: / Color: / Required Extras: / Optional Extras: / Requiered Livery: / Slicktop: / Spawncode:" rows, then the vehicle name
//   uniforms: an outfit title, then "Duplicate code: NNNN | Category | Male" and one row per clothing item; plus the Rank Insignia Chart
// Photos: an =IMAGE("https://…") formula inside the card, or a link an admin adds (Admin → Fleet & Uniforms).
// =====================================================================
const SOP_URL_DEFAULT_ = "https://docs.google.com/document/d/1t4vHCiHS3xH2VTfDgOKRX3L7BeZyh8YrCLaC_bZTJqw/edit?tab=t.0";
const RANKS_ = ["Police Officer", "Police Officer II", "Police Officer III", "Corporal", "Sergeant", "Staff Sergeant", "Sergeant Major", "Lieutenant", "Captain", "Major", "Commander", "Deputy Chief", "Assistant Chief", "Chief of Police"];
// any rank text (full or abbreviated) -> position on the ladder above; -1 if none
function rankIndex_(t) {
  const r = " " + str_(t).toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim() + " ";
  const T = [[/ (sergeant major|sgt ?maj|sgm) /, 6], [/ (assistant chief|asst chief|aoc) /, 12], [/ (deputy chief|dep chief) /, 11],
    [/ (division chief|chief of staff|chief of operations) /, 11], [/ (chief|cop) /, 13], [/ (commander|cmdr|cdr) /, 10],
    [/ (captain|capt|cpt) /, 8], [/ (major|maj) /, 9], [/ (lieutenant|lieut|lt) /, 7], [/ (staff sergeant|staff sgt|ssgt|s sgt) /, 5], [/ (sergeant|sgt) /, 4], [/ (corporal|cpl) /, 3],
    [/ (third class|po ?iii|po ?3|officer iii|officer 3) /, 2], [/ (second class|po ?ii|po ?2|officer ii|officer 2) /, 1],
    [/ (first class|po ?i|po ?1|police officer|officer|ofc|probationary|recruit|cadet|trainee) /, 0]];
  for (let i = 0; i < T.length; i++) if (T[i][0].test(r)) return T[i][1];
  return -1;
}
// the rank to show for someone: their roster rank as written ("Division Chief", "Head Lieutenant");
// onboarding officers' rank column holds their name, so they show as "Police Officer (Onboarding)"
const ONBOARD_RANK_ = "Police Officer (Onboarding)";
// Honorary Officers (retired command members) have no promotion requirements
function promoExempt_(rank) { return /honou?rary/i.test(str_(rank)); }
function callsignIn_(t) { const seg = str_(t).split("|").map(x => x.trim()).find(x => /^[A-Za-z]{1,4}\s*-\s*\d{1,5}$/.test(x)); return seg ? seg.replace(/\s+/g, "") : ""; }
function rankShown_(t, trainee) {
  const x = str_(t).replace(/\s+/g, " ");
  if (trainee) return !x || /\|/.test(x) || rankIndex_(x) !== 0 ? ONBOARD_RANK_ : x;
  return x && !/\|/.test(x) && rankIndex_(x) >= 0 ? x : "";
}
// which ranks an outfit/vehicle heading covers ("Class A Police Officer Second Class - Police Officer Third Class", "Supervisor Team", "All Ranks"…)
function rankSpan_(t) {
  const x = str_(t).toLowerCase();
  if (/all ranks/.test(x)) return [0, RANKS_.length - 1];
  if (/command staff|\bcommand\b/.test(x)) return [7, RANKS_.length - 1];   // "Command Staff", or "[Command]" on the female tab
  if (/supervisor/.test(x)) return [4, 6];
  if (/po ?1 ?- ?po ?3/.test(x)) return [0, 2];
  const parts = x.split(/\s[-–&]\s|\s(?:to|and)\s/).map(rankIndex_).filter(i => i >= 0);
  if (!parts.length) { const i = rankIndex_(x); return i >= 0 ? [i, i] : null; }
  return [Math.min.apply(null, parts), Math.max.apply(null, parts)];
}
function guideTab_(re) { try { return rosterBook_().getSheets().find(sh => re.test(sh.getName())) || null; } catch (e) { return null; } }
function imgUrl_(f) { const m = /IMAGE\(\s*"([^"]+)"/i.exec(str_(f)); return m ? m[1] : ""; }
function fleetParse_(fresh) {
  const cache = CacheService.getScriptCache(), ck = "fleet_v1";
  if (!fresh) { const hit = cache.get(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const out = { vehicles: [], uniforms: { male: [], female: [] }, insignia: [], vehicleRules: [], uniformRules: [], tabs: {} };
  // ---- vehicles ----
  const vt = guideTab_(/vehicle guidelines/i);
  if (vt) {
    out.tabs.vehicles = vt.getName();
    const R = vt.getRange(1, 1, Math.min(vt.getLastRow(), 400), Math.min(vt.getLastColumn(), 40)), v = R.getDisplayValues(), fx = R.getFormulas();
    const cell = (r, c) => r >= 0 && r < v.length && c >= 0 && c < v[r].length ? str_(v[r][c]).trim() : "";
    const LBL = { "mods:": "mods", "color:": "color", "required extras:": "req", "optional extras:": "opt", "requiered livery:": "livery", "required livery:": "livery", "slicktop:": "slick", "spawncode:": "spawn", "spawn code:": "spawn" };
    let section = "", firstCard = v.length;
    for (let r = 0; r < v.length; r++) for (let c = 0; c < v[r].length; c++) {
      if (cell(r, c).toLowerCase() !== "mods:") continue;
      firstCard = Math.min(firstCard, r);
      const card = {}; let rr = r;
      for (; rr < Math.min(v.length, r + 9); rr++) { const k = LBL[cell(rr, c).toLowerCase()]; if (!k) break;
        let val = ""; for (let cc = c + 1; cc <= c + 4 && !val; cc++) { if (LBL[cell(rr, cc).toLowerCase()]) break; val = cell(rr, cc); } card[k] = val; }
      const name = cell(rr, c) || cell(rr, c - 1) || cell(rr, c + 1);
      // rank heading: nearest text above the card in its columns (not a label)
      let rank = "", rankRow = -1, photo = "";
      for (let up = r - 1; up >= Math.max(0, r - 12) && !rank; up--) for (let cc = c - 1; cc <= c + 2; cc++) { const t = cell(up, cc); if (t && !LBL[t.toLowerCase()] && (rankSpan_(t) || /rank/i.test(t))) { rank = t; rankRow = up; break; } }
      for (let up = r - 1; up > rankRow && !photo; up--) for (let cc = c - 1; cc <= c + 4 && !photo; cc++) photo = imgUrl_(fx[up] && fx[up][cc]);
      section = "";
      for (let up = r - 1; up >= 0 && !section; up--) for (let cc = 0; cc < v[up].length; cc++) { const t = cell(up, cc); if (/vehicles$/i.test(t) && !/guidelines/i.test(t)) { section = t; break; } }
      const span = rankSpan_(rank) || [0, RANKS_.length - 1];
      out.vehicles.push({ key: "v:" + (card.spawn || name).toLowerCase(), name: name || "Vehicle", rank: rank || "All Ranks", minRank: span[0], section: section,
        spawn: card.spawn || "", mods: card.mods || "", color: card.color || "", req: card.req || "", opt: card.opt || "", livery: card.livery || "", slick: card.slick || "", photo: photo });
    }
    for (let r = 0; r < Math.min(firstCard, v.length); r++) { const t = cell(r, 1) || cell(r, 0); if (t && t.length > 25 && !/^★/.test(t) && !/vehicle guidelines|regulations|structure/i.test(t) && out.vehicleRules.indexOf(t) === -1) out.vehicleRules.push(t); }
  }
  // ---- uniforms (male tab, and a female tab when one exists) ----
  [["male", /^(?!.*female).*attire/i], ["female", /female.*attire/i]].forEach(pair => {
    const ut = guideTab_(pair[1]); if (!ut) return;
    out.tabs[pair[0]] = ut.getName();
    const R = ut.getRange(1, 1, Math.min(ut.getLastRow(), 400), Math.min(ut.getLastColumn(), 40)), v = R.getDisplayValues(), fx = R.getFormulas();
    const cell = (r, c) => r >= 0 && r < v.length && c >= 0 && c < v[r].length ? str_(v[r][c]).trim() : "";
    for (let r = 0; r < v.length; r++) for (let c = 0; c < v[r].length; c++) {
      const t = cell(r, c);
      if (/^duplicate code/i.test(t)) {
        const title = cell(r - 1, c) || cell(r - 1, c + 1), code = t.replace(/^duplicate code:?\s*/i, ""), items = []; let photo = "";
        for (let rr = r + 1; rr < Math.min(v.length, r + 25); rr++) { const lab = cell(rr, c + 1); if (!lab) break; if (/^more customization$/i.test(lab)) { items.push({ head: lab }); continue; } items.push({ label: lab, value: cell(rr, c + 2) }); }
        for (let up = r - 1; up >= Math.max(0, r - 6) && !photo; up--) for (let cc = c; cc <= c + 3 && !photo; cc++) photo = imgUrl_(fx[up] && fx[up][cc]);
        const span = rankSpan_(title) || [0, RANKS_.length - 1];
        out.uniforms[pair[0]].push({ key: "u:" + code, title: title, code: code, items: items, from: span[0], to: span[1], photo: photo });
      }
      if (pair[0] === "male" && /^rank insignia chart$/i.test(t)) {       // Chevron | Rank | Badges & Logos
        for (let rr = r + 2; rr < Math.min(v.length, r + 25); rr++) { const rk = cell(rr, c + 1); if (!rk) break; out.insignia.push({ rank: rk, idx: rankIndex_(rk), chevron: cell(rr, c), badge: cell(rr, c + 2) }); }
      }
      if (pair[0] === "male" && /attire guidelines/i.test(t) && !/^duplicate/i.test(t)) {
        for (let rr = r + 1; rr < v.length; rr++) { const x = cell(rr, c); if (/^rank insignia chart$/i.test(x)) break; if (x && x.length > 12 && out.uniformRules.indexOf(x) === -1) out.uniformRules.push(x.replace(/\s+/g, " ")); }
      }
    }
  });
  const js = JSON.stringify(out); if (js.length < 95000) cache.put(ck, js, 900);   // 15 min: fixes in the sheet (like a missing spawn code) show up on their own
  return out;
}
// this officer's view: everything marked for their rank (vehicles at or below it; uniforms that include it; their own badge)
function fleetFor_(rank, trainee) {
  const f = fleetParse_(false), photos = (getConfig_().settings || {}).fleetPhotos || {};
  let ri = trainee ? 0 : rankIndex_(rank); const known = ri >= 0; if (!known) ri = 0;
  const honorary = !trainee && promoExempt_(rank);
  if (honorary) ri = 10;                       // Honorary Officers (retired command): every command vehicle and uniform
  const ins = honorary ? null : f.insignia.find(x => x.idx === ri) || null;   // their badge isn't a command rank's badge
  const pic = x => photos[x.key] || x.photo || "";
  return {
    rank: { idx: ri, name: rankShown_(rank, trainee) || RANKS_[ri], known: known, trainee: !!trainee },
    vehicles: f.vehicles.map(x => Object.assign({}, x, { photo: pic(x), allowed: x.minRank <= ri })),
    uniforms: { male: f.uniforms.male.map(x => Object.assign({}, x, { photo: pic(x), yours: ri >= x.from && ri <= x.to, locked: ri < x.from })),
      female: f.uniforms.female.map(x => Object.assign({}, x, { photo: pic(x), yours: ri >= x.from && ri <= x.to, locked: ri < x.from })) },
    badge: ins ? { rank: ins.rank, value: ins.badge, chevron: ins.chevron } : null,
    insignia: f.insignia, vehicleRules: f.vehicleRules, uniformRules: f.uniformRules, female: f.uniforms.female.length > 0
  };
}
// ---- Promotion requirements: read from the LSPD Promotion Guidelines Google Doc ----
// Each rank heading in the doc (e.g. "Sergeant (SGT) - 14 TIG") is the officer's CURRENT rank; the lines under it are
// what they need for their next promotion. "[Supervisor Team]" style lines are group names; lines starting with "-" are
// details of the requirement above; "* = …" is a note for that rank. Reading stops at "Effective Date".
const PROMO_DOC_DEFAULT_ = "https://docs.google.com/document/d/12H5Ihu6cAH3m3uaEdYuZfcgQlkiAyYq6PPbai1B4woE/edit";
function promoDocId_(u) { const m = /\/document\/d\/([\w-]{20,})/.exec(str_(u)); return m ? m[1] : ""; }
function promoDocUrl_() { return str_((getConfig_().settings || {}).promoDocUrl) || PROMO_DOC_DEFAULT_; }
function promoLines_(docId) {
  const body = DocumentApp.openById(docId).getBody(), out = [];
  const n = body.getNumChildren();
  for (let i = 0; i < n; i++) {
    const el = body.getChild(i), t = el.getType();
    if (t === DocumentApp.ElementType.PARAGRAPH || t === DocumentApp.ElementType.LIST_ITEM) {
      const txt = el.asText().getText();
      out.push((t === DocumentApp.ElementType.LIST_ITEM && el.asListItem().getNestingLevel() > 0 ? "- " : "") + txt);
    } else if (t === DocumentApp.ElementType.TABLE) {
      const tb = el.asTable(); for (let r = 0; r < tb.getNumRows(); r++) out.push(tb.getRow(r).getText().replace(/\n/g, " "));
    }
  }
  return out;
}
function promoParseLines_(lines) {
  const out = { ranks: [], notes: [] }; let group = "", cur = null, started = false;
  const isHead = x => x.length < 160 && !/\bmust\b/i.test(x) && /\([A-Z0-9]{2,6}\)/.test(x) && rankIndex_(x) >= 0;
  lines.map(x => str_(x).replace(/\s+/g, " ").trim()).forEach(x => {
    if (!x || out.stop) return;
    if (/^effective date/i.test(x)) { out.stop = true; return; }
    const g = /^\[(.+)\]$/.exec(x); if (g) { group = clip_(g[1], 60); started = true; return; }
    if (isHead(x)) {
      started = true;
      const i = rankIndex_(x.split(/\s[-–]\s/)[0]), tig = /(\d+)\s*TIG\b/i.exec(x);
      cur = { idx: i, name: RANKS_[i], label: clip_(x.split(/\s[-–]\s/)[0].trim(), 80), group: group, tig: tig ? Number(tig[1]) : 0, draft: /not final/i.test(x), reqs: [], note: "" };
      out.ranks.push(cur); return;
    }
    if (!started || !cur) { if (/unreachable|ticket|tag @/i.test(x)) out.notes.push(clip_(x, 400)); return; }
    if (/^\*\s*=/.test(x)) { cur.note = clip_(x.replace(/^\*\s*=\s*/, "").replace(/^\((.*)\)$/, "$1"), 400); return; }
    if (/^[-–•○]\s*/.test(x) || /^\(.*\)$/.test(x)) { const last = cur.reqs[cur.reqs.length - 1]; const d = x.replace(/^[-–•○]\s*/, "").replace(/\s*-\.?$/, "").trim(); if (last) last.d = clip_((last.d ? last.d + "\n" : "") + d, 900); else cur.reqs.push({ t: clip_(d, 400), d: "" }); return; }
    const star = /^\*\s*/.test(x);
    cur.reqs.push({ t: clip_(x.replace(/^\*\s*/, "").replace(/,$/, ""), 400), d: "", star: star });
  });
  delete out.stop;
  // two headings for the same rank: keep them together
  const byIdx = {}; out.ranks = out.ranks.filter(r => { if (byIdx[r.idx]) { byIdx[r.idx].reqs = byIdx[r.idx].reqs.concat(r.reqs); return false; } byIdx[r.idx] = r; return true; }).sort((x, y) => x.idx - y.idx);
  return out;
}
// "Promotions can not be guaranteed… no open positions ahead" is a note, not a tickable requirement — pull it out of every rank's list
const OPENPOS_RE_ = /promotions?\s*can\s*\s?not\s+be\s+guaranteed|no\s+open\s+positions?\s+ahead/i;
function promoReqNote_(out) {
  let noted = false;
  (out.ranks || []).forEach(r => { r.reqs = (r.reqs || []).filter(q => { if (OPENPOS_RE_.test(q.t)) { noted = true; return false; } return true; }); });
  if (noted) { out.notes = out.notes || []; if (!out.notes.some(n => OPENPOS_RE_.test(n))) out.notes.push("Promotions aren't guaranteed if there are no open positions ahead of your rank."); }
  return out;
}
// 10-71 Response Log: a simple form that credits the Corporal 10-71 requirement when filed
const TEN71_FORM_ = "ten71";
const TEN71_FORM_DEFAULT_ = {
  id: "ten71", theme: "sheet", status: "live", copyText: true, webhookId: "", tags: { base: [], rules: [] },
  leaderboard: { enabled: false, countField: "", webhookId: "", messageId: "", title: "", heading: "" },
  icon: "🚨", section: "Training", title: "10-71 Response Log", color: "#dc2626",
  description: "Log a Corporal responding to or observing a supervisor (10-71) request. Credits the CPL promotion requirement automatically.",
  submitLabel: "Submit 10-71 Log", embedTitle: "🚨 LSPD 10-71 Response — {t71Cpl}", threadTitle: "10-71 | {t71Cpl} | {t71Date}",
  archiveSheet: "10-71 Log", hours: { on: false, dateField: "", startField: "", endField: "", people: [] },
  minLevel: "officer", accessTabs: [], forumTagOptions: [], cidApp: false,
  blocks: [
    { type: "banner", title: "LSPD 10-71 RESPONSE LOG", subtitle: "Record a Corporal responding to or observing a supervisor (10-71) request." },
    { type: "fields", fields: [
      { id: "t71Cpl", label: "Corporal (L-5XX | J. Doe):", type: "officer", required: true, rosterTabName: "FTO - Roster", fillId: "t71CplId", callCol: "A" },
      { id: "t71CplId", label: "Corporal Discord ID:", type: "discord_id", required: true } ] },
    { type: "fields", fields: [
      { id: "t71Sup", label: "Supervisor on scene (SGT+):", type: "text", required: true },
      { id: "t71Date", label: "Date", type: "date", defaultToday: true, required: true } ] },
    { type: "strip", fields: [
      { id: "t71Role", label: "Corporal's involvement", type: "select", options: ["Responded", "Observed / Witnessed"], required: true } ] },
    { type: "longtext", id: "t71Notes", label: "What happened (brief):", required: false } ]
};
// Build the requirements ladder from the in-portal config (same shape promoParseLines_ returns)
function promoReqFromCfg_(pr) {
  const ranks = (pr.ranks || []).map(r => ({
    idx: Number(r.idx), name: RANKS_[Number(r.idx)] || str_(r.label), label: clip_(str_(r.label || RANKS_[Number(r.idx)] || ""), 80),
    group: clip_(str_(r.group || ""), 60), tig: Number(r.tig) || 0, draft: !!r.draft, note: clip_(str_(r.note || ""), 400),
    reqs: (r.reqs || []).filter(q => str_(q.t)).map(q => ({ t: clip_(str_(q.t), 400), d: clip_(str_(q.d || ""), 900), star: !!q.star }))
  })).filter(r => !isNaN(r.idx) && r.idx >= 0).sort((a, b) => a.idx - b.idx);
  return { ranks: ranks, notes: (pr.notes || []).map(n => clip_(str_(n), 400)).filter(Boolean) };
}
function promoReqParse_(fresh) {
  const cache = CacheService.getScriptCache(), ck = "promoreq_v2";
  if (!fresh) { const hit = cache.get(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const pr = (getConfig_().settings || {}).promoReq || null;
  if (pr && pr.on && (pr.ranks || []).length) {   // requirements edited in the portal (admin), not the doc
    const out = promoReqNote_(promoReqFromCfg_(pr));
    out.doc = promoDocUrl_(); out.title = "Promotion requirements (edited in the portal)"; out.source = "portal";
    const js = JSON.stringify(out); if (js.length < 95000) cache.put(ck, js, 900);
    return out;
  }
  const url = promoDocUrl_(), id = promoDocId_(url);
  let out;
  try { out = promoReqNote_(promoParseLines_(promoLines_(id))); out.doc = url; out.title = ""; try { out.title = DocumentApp.openById(id).getName(); } catch (e) {} out.source = "doc"; }
  catch (e) { return { doc: url, ranks: [], notes: [], error: "Couldn't read the promotion guidelines doc: " + errMsg_(e) }; }
  const js = JSON.stringify(out); if (js.length < 95000) cache.put(ck, js, 900);
  return out;
}

// ---- Promotion tracker: every officer's checklist for their current rank (requirements from the guidelines doc) ----
// Ticks themselves:  time in grade (roster column G: a date or a day count)  ·  "N reports" (every report that credits the
// officer since they reached their rank, division reports included).  Everything else is ticked by command.
// Ticks live in the "Promotion Checks" tab; a promotion starts a fresh checklist (the rank is part of each key).
const OB_DATE_COL_ = "K";   // Onboarding roster: date the trainee was added
const PCHK_SHEET_ = "Promotion Checks", PCHK_HEAD_ = ["Discord ID", "Officer", "Rank", "Key", "Requirement", "Checked by", "Checked at"], TIG_COL_ = "H";   // Main roster "T.I.G." column (the date time in grade is counted from)
function pchkSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(PCHK_SHEET_);
  if (!sh) { sh = ss.insertSheet(PCHK_SHEET_); sh.appendRow(PCHK_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, PCHK_HEAD_.length).setFontWeight("bold"); }
  return sh;
}
function pchkAll_() {
  const v = pchkSheet_().getDataRange().getValues(), out = {};
  for (let i = 1; i < v.length; i++) { const id = str_(v[i][0]).replace(/^'/, ""), k = str_(v[i][3]); if (!id || !k) continue;
    (out[id] = out[id] || {})[k] = { by: str_(v[i][5]), at: isDate_(v[i][6]) ? v[i][6].getTime() : 0, row: i + 1 }; }
  return out;
}
function reqKey_(idx, t) { let h = 5381; const x = str_(t).toLowerCase().replace(/[^a-z0-9]/g, ""); for (let i = 0; i < x.length; i++) h = ((h * 33) ^ x.charCodeAt(i)) >>> 0; return idx + "-" + h.toString(36); }
// what a requirement line asks for, when the portal can count it itself
// SGT+ training and PO RA requirements count every report the officer is tagged on (any name box):
// Global Operation Manual Training -> trainings, Academy Evaluation -> PO RAs
const TAG_FORMS_ = { gom: "gomtraining", ra: "academy" };
function reqAuto_(t, sopOn, idx) {
  if (idx === 0) {   // Police Officer: the onboarding steps tick themselves from the training forms
    if (/\bR\s*\/\s*A\b|ride[- ]?along/i.test(t) && /basic|academy|field training/i.test(t)) return { type: "pora", need: 1 };
    if (/basic\s+(police\s+)?training|\bBPA\b|global operation/i.test(t)) return { type: "pobt", need: 1 };
    if (/official callsign/i.test(t) && /roster/i.test(t)) return { type: "poroster", need: 1 };
    if (/\bsop\b.*certified|certified.*\bsop\b/i.test(t)) return { type: "sop", need: 1 };   // SOP Certified role, or an Academy Evaluation's SOP check answered Yes
  }
  if (idx === 3) {   // Corporal: Basic Training Instructor certification, then hosting on their own
    const h = /after being certified/i.test(t) && /host\s*(?:a\s+minimum\s+of\s+)?\(?(\d+)\)?/i.exec(t);
    if (h) return { type: "cplhost", need: Number(h[1]) || 3 };
    if (/certified\s+basic\s+training\s+instructor/i.test(t) && /witness/i.test(t) && /lead/i.test(t)) return { type: "cplcert", need: 2 };
    if ((/10-?71/i.test(t) || /\b71\s*request/i.test(t)) && /respond|witness|handle|observe/i.test(t)) {   // credited by the 10-71 Response Log form
      const words = { one: 1, two: 2, three: 3, four: 4, five: 5 }, m = /(?:at least|minimum of)\s*(\d+)|\((\d+)\)/i.exec(t), w = /\b(one|two|three|four|five)\b/i.exec(t);
      return { type: "t71", need: (m ? Number(m[1] || m[2]) : 0) || (w ? words[w[1].toLowerCase()] : 0) || 3 };
    }
  }
  if (idx >= 4) {
    const n = (/(?:minimum of|at least|min\.?)\s*(\d+)/i.exec(t) || /\((\d+)\)/.exec(t) || [])[1];
    if (/training/i.test(t) && /\b(host|lead|conduct|run|teach|instruct)/i.test(t)) {
      // split wording, e.g. "(1 as Lead Instructor & 1 as Certified FTO for CPL)": each role counted on its own
      const L = /(\d+)\s*(?:as\s+)?(?:the\s+|a\s+)?lead/i.exec(t), F = /(\d+)\s*(?:as\s+)?(?:the\s+|a\s+)?(?:certified\s+)?(?:fto|supervis)/i.exec(t);
      if (L && F) return { type: "gom", need: Math.max(Number(n) || 0, Number(L[1]) + Number(F[1])), lead: Number(L[1]), fto: Number(F[1]) };
      return { type: "gom", need: Number(n) || 1 };
    }
    if (/\b(RA|R\/A|ride[- ]?alongs?)\b/i.test(t) && /\bPO\b/i.test(t) && !/command/i.test(t)) return { type: "ra", need: Number(n) || 1 };
  }
  if (/time in grade|\btig\b/i.test(t)) { const m = /\((\d+)\)\s*days/i.exec(t) || /(\d+)\s*days/i.exec(t); if (m) return { type: "tig", need: Number(m[1]) }; }
  { const h = /\((\d+)\)\s*hours/i.exec(t) || /minimum of (\d+) hours/i.exec(t);
    if (h && /logged|on duty|every|within|days|weeks?/i.test(t) && !/per week\)?\s*$/i.test(t.slice(0, h.index))) { const w = /\((\d+)\)\s*hours per week/i.exec(t); return { type: "hours", need: Number(h[1]), weekMin: w ? Number(w[1]) : 0 }; } }
  const r = /\((\d+)\)\s*reports/i.exec(t) || /minimum of (\d+) reports/i.exec(t); if (r) return { type: "reports", need: Number(r[1]) };
  if (sopOn && /\bsop\b.*certified|certified.*\bsop\b/i.test(t)) return { type: "sop", need: 1 };   // SOP Certified role in Discord
  return null;
}
function promoLadderKeys_() {
  const L = promoReqParse_(false);
  const dc = dutyCfg_(), sopOn = dc.on && !!dc.sopRoleId;
  (L.ranks || []).forEach(r => r.reqs.forEach(q => { q.key = reqKey_(r.idx, q.t); const a = reqAuto_(q.t, sopOn, r.idx); if (a) q.auto = a; else delete q.auto; }));
  return L;
}
// everyone on the Personnel and Onboarding rosters, with their rank, time in grade and report count
function promoPeople_(fresh) {
  const cache = CacheService.getScriptCache(), ck = "promo_people";
  if (!fresh) { const hit = cache.get(ck); if (hit) { try { const o = JSON.parse(hit), now = Date.now(); if (o.some(x => x.idx === 0 && !(x.po && "sop" in x.po)) || !o.some(x => x.v138)) throw 0; o.forEach(x => { x.tigDays = x.since ? Math.floor((now - x.since) / 864e5) : null; }); return o; } catch (e) {} } }
  const out = promoPeopleRead_();
  try { const js = JSON.stringify(out); if (js.length < 95000) cache.put(ck, js, 900); } catch (e) {}
  return out;
}
function promoPeopleRead_() {
  const out = [], seen = {}, now = Date.now();
  [[PERSONNEL_TAB_, false], [ONBOARD_TAB_, true]].forEach(pair => {
    const tid = rosterTabByName_(pair[0]); if (tid == null) return;
    let people = []; try { people = getRosterTab_(tid, false, pair[1] ? [RANK_COL_, TIG_COL_, OB_DATE_COL_] : [RANK_COL_, TIG_COL_], false, true).people || []; } catch (e) {}
    people.forEach(p => {
      if (!p.id || seen[p.id]) return; seen[p.id] = 1;
      const cs = p.name.indexOf("|") !== -1 ? p.name.split("|")[0].trim() : "", name = cleanName_(cs ? p.name.split("|").slice(1).join("|").trim() : p.name);
      const idx = pair[1] ? 0 : rankIndex_(str_(p.more && p.more[RANK_COL_]) || p.extra || "");
      const raw = str_(p.more && p.more[pair[1] ? OB_DATE_COL_ : TIG_COL_]).trim(); let since = 0;   // trainees (PO): the date they were added to the Onboarding roster (column K)
      if (/^\d{1,4}$/.test(raw)) since = now - Number(raw) * 864e5;
      else if (raw) { const d = new Date(raw); if (!isNaN(d)) since = d.getTime(); }   // Main roster: counted from the T.I.G. date
      if (since > now) since = now;
      out.push({ v138: 1, id: p.id, callsign: cs || (pair[1] ? callsignIn_(p.more && p.more[RANK_COL_]) : ""), name: name, rank: pair[1] ? rankShown_(p.more && p.more[RANK_COL_], true) : str_(p.more && p.more[RANK_COL_]), idx: idx, trainee: pair[1], since: since });
    });
  });
  // reports that credit each officer
  const rows = actRows_(), byId = {};
  rows.forEach(r => (r.people || []).forEach(x => { if (x.i) (byId[x.i] = byId[x.i] || []).push(r.at); }));
  out.forEach(o => { const from = o.since || now - 28 * 864e5; o.reports = (byId[o.id] || []).filter(t => t >= from).length; o.tigDays = o.since ? Math.floor((now - o.since) / 864e5) : null; });
  // GOM Trainings / Academy Evaluations each officer is tagged on (by Discord ID, else callsign or name), since reaching their rank
  // the role each box on the GOM Training form stands for: Instructor = lead, Supervising/Certified FTO = fto, Witness, Trainees
  const gomForm = (getConfig_().forms || []).find(f => f.id === TAG_FORMS_.gom), role = {};
  if (gomForm) personSlots_(gomForm).forEach(sl => { const l = sl.label + " " + sl.key; role[sl.key] = /witness/i.test(l) ? "witness" : /trainee|student/i.test(l) ? "trainee" : /supervis|fto/i.test(l) ? "fto" : /instructor|lead|host/i.test(l) ? "lead" : "other"; });
  const tag = {};
  rows.forEach(r => { if (r.form !== TAG_FORMS_.gom && r.form !== TAG_FORMS_.ra) return;
    (r.people || []).forEach(x => { const ks = x.i ? ["id:" + x.i] : [callKey_(x.n) ? "cs:" + callKey_(x.n) : "", nameKey_(x.n) ? "nm:" + nameKey_(x.n) : ""].filter(Boolean);
      const keys = [r.form]; if (r.form === TAG_FORMS_.gom) keys.push("gom_" + (role[x.f] || "other"));
      ks.forEach(k => { const m = (tag[k] = tag[k] || {}); keys.forEach(fk => { (m[fk] = m[fk] || {})[r.row] = r.at; }); }); }); });
  out.forEach(o => { const from = o.since || now - 28 * 864e5, got = {};
    ["id:" + o.id, o.callsign ? "cs:" + callKey_(o.callsign) : "", "nm:" + nameKey_(o.name)].filter(k => k && k !== "id:" && k !== "nm:").forEach(k => {
      const m = tag[k] || {}; Object.keys(m).forEach(f => Object.keys(m[f]).forEach(row => { if (m[f][row] >= from) (got[f] = got[f] || {})[row] = 1; })); });
    const n = k => Object.keys(got[k] || {}).length, host = Object.assign({}, got.gom_lead || {}, got.gom_fto || {});
    o.tagged = { gom: Object.keys(host).length, gomAny: n(TAG_FORMS_.gom), gomLead: n("gom_lead"), gomFto: n("gom_fto"), gomWitness: n("gom_witness"), ra: n(TAG_FORMS_.ra) }; });
  // 10-71 Response Log: the Corporal is the only person box on the form, so every tagged person is the responder. Counted since they reached CPL.
  const t71by = {}; rows.forEach(r => { if (r.form !== TEN71_FORM_) return; (r.people || []).forEach(x => { if (x.i) (t71by[x.i] = t71by[x.i] || []).push(r.at); }); });
  out.forEach(o => { const from = o.since || now - 28 * 864e5; o.t71 = (t71by[o.id] || []).filter(t => t >= from).length; });
  // Police Officers: Basic Police Training (GOM Training / BPA log, in a Trainee box, completed) and the Basic Police R/A
  // (Academy Evaluation, in the Trainee box, passed). A training marked No / FAILED / Half Way doesn't count.
  const poForms = [TAG_FORMS_.gom, TAG_FORMS_.ra, "bpalog"], trSlot = {};
  (getConfig_().forms || []).forEach(f => { if (poForms.indexOf(f.id) === -1) return; trSlot[f.id] = {};
    personSlots_(f).forEach(sl => { if (TRAINEE_RE_.test(sl.label + " " + sl.key) && !/instructor|fto|witness|supervis/i.test(sl.label)) trSlot[f.id][sl.key] = 1; }); });
  const rowFailed = r => String(r.summary || "").split("\n").some(l => { const i = l.indexOf(":"); if (i < 1) return false;
    return /complete|result|status|outcome|pass/i.test(l.slice(0, i)) && FAIL_RE_.test(l.slice(i + 1).replace(/^[\s\-–•]+/, "").trim()); });
  const poRows = rows.filter(r => poForms.indexOf(r.form) !== -1 && trSlot[r.form]);
  const sopYes = r => String(r.summary || "").split("\n").some(l => { const i = l.indexOf(":"); return i > 0 && /\bsop\b/i.test(l.slice(0, i)) && /verified|✅|\byes\b|has\b/i.test(l.slice(i + 1)) && !/\bnot\b|❌/i.test(l.slice(i + 1)); });
  out.forEach(o => { if (o.idx !== 0) return; const got = { bt: 0, ra: 0, sop: 0 }, csk = o.callsign ? callKey_(o.callsign) : "", nk = nameKey_(o.name);
    poRows.forEach(r => { const me = (r.people || []).some(x => { if (!trSlot[r.form][x.f]) return false;
        if (x.i) return x.i === o.id;
        const xn = nameKey_(x.n), xc = callKey_(x.n);
        if (xn && nk && xn === nk) return true;
        return !!csk && xc === csk && (!xn || !nk || sameName_(x.n, o.name)) && now - r.at < 60 * 864e5; });   // a callsign alone only for recent trainings (callsigns get reused)
      if (me && r.form === TAG_FORMS_.ra && sopYes(r)) got.sop = 1;   // the instructor confirmed the SOP Certified role
      if (!me || rowFailed(r)) return;
      if (r.form === TAG_FORMS_.ra) got.ra++; else got.bt++; });
    o.po = got; });
  // Corporals: Basic Training Instructor certification (witness one, then lead one with a SGT+ in the Supervising box),
  // then the trainings they host after that (a SGT+ may supervise or not)
  const pById = {}, pByCs = {}; out.forEach(o => { if (o.id) pById[o.id] = o; if (o.callsign) pByCs[callKey_(o.callsign)] = o; });
  const isSgt = x => { const p = (x.i && pById[x.i]) || (callKey_(x.n) && pByCs[callKey_(x.n)]); return !!p && !p.trainee && p.idx >= 4; };
  const gomRows = rows.filter(r => r.form === TAG_FORMS_.gom).sort((a, b) => a.at - b.at);
  out.forEach(o => { if (o.trainee || o.idx !== 3) return;
    const mine = x => x.i ? x.i === o.id : ((o.callsign && callKey_(x.n) && callKey_(x.n) === callKey_(o.callsign)) || (nameKey_(x.n) && nameKey_(x.n) === nameKey_(o.name)));
    const W = [], Lh = [], H = [];
    gomRows.forEach(r => { if (o.since && r.at < o.since) return; const P = r.people || [], me = P.filter(mine); if (!me.length) return;
      const roles = me.map(x => role[x.f]), supSgt = P.some(x => role[x.f] === "fto" && isSgt(x));
      if (roles.indexOf("witness") !== -1) W.push(r.at);
      if (roles.indexOf("lead") !== -1) { if (supSgt) Lh.push(r.at); H.push(r.at); } });
    const certAt = W.length && Lh.length ? Math.max(W[0], Lh[0]) : 0;
    o.cpl = { witness: W.length, lead: Lh.length, certAt: certAt, host: certAt ? H.filter(t => t > certAt).length : 0 };
  });
  return out;
}
// Academy Evaluation pop-up: has this trainee finished the Global Operation Manual training? (and is the SOP role on file)
function traineeCheck_(id, name) {
  id = str_(id).replace(/\D/g, ""); name = str_(name);
  if (!id && !name) return { ok: false, error: "Pick the trainee first." };
  const ppl = promoPeople_(), ck = callKey_(name), nk = nameKey_(name);
  const o = (id && ppl.find(x => x.id === id)) || (ck && ppl.find(x => x.callsign && callKey_(x.callsign) === ck && sameName_(x.name, name))) || (nk && ppl.find(x => nameKey_(x.name) === nk));
  if (!o) return { ok: true, found: false };
  const po = o.po || {}, sop = sopLive_(o.id);
  return { ok: true, found: true, linked: sop.linked, sopLive: sop.has, name: (o.callsign ? o.callsign + " | " : "") + o.name, trainee: !!o.trainee, rank: o.rank, gom: o.idx > 0 ? 1 : (po.bt || 0), sopRole: sop.has === true || (sop.has == null && !!sopIds_()[o.id]), sopAcademy: !!po.sop, ra: po.ra || 0 };
}
// the SOP Certified role right now, through the officer's own MDT Discord sign-in: has = true / false / null (couldn't tell)
function sopLive_(id) {
  const out = { linked: false, has: null }, dc = dutyCfg_(), st = discordStatus_();
  if (!id || !dc.sopRoleId || !st.guildId) return out;
  const raw = PROPS_.getProperty("DLINK_" + id); if (!raw) return out;
  out.linked = true;
  try { const a = dlinkAccess_(id, JSON.parse(raw)); if (!a) return out;
    const r = UrlFetchApp.fetch("https://discord.com/api/v10/users/@me/guilds/" + st.guildId + "/member", { headers: { Authorization: "Bearer " + a }, muteHttpExceptions: true }), c = r.getResponseCode();
    if (c === 200) out.has = (JSON.parse(r.getContentText()).roles || []).map(String).indexOf(dc.sopRoleId) !== -1;
    else if (c === 404) out.has = false;
    if (out.has != null) { const ch = {}; ch[id] = out.has; sopApply_(ch); }
  } catch (e) {}
  return out;
}
var SOP_MEMO_ = null, REP_MEMO_ = null;
// every report each officer filed: MDT forms (as the form's own officer), the Data Link, the Report Builder — read once per request
function repSources_() {
  if (REP_MEMO_) return REP_MEMO_;
  const lead = {}; (getConfig_().forms || []).forEach(f => { lead[f.id] = [str_(f.meField), autoAuthor_(f)].filter(Boolean); });
  const repM = {}; actRows_().forEach(r => { const L0 = lead[r.form] || [], x = (r.people || []).find(p => p.i && L0.indexOf(p.f) !== -1); if (x) (repM[x.i] = repM[x.i] || []).push({ at: r.at, title: r.title, form: r.form }); });
  let dp = {}; try { if (dpState_().at) dp = dpReports_(); } catch (e) {}
  let rb = {}; try { rb = rbReports_(); } catch (e) {}
  return (REP_MEMO_ = { mdt: repM, dp: dp, rb: rb });
}
function repFiledSince_(id, since, until) {
  const R = repSources_(), now = until || Date.now(), inR = t => t >= since && t < now;
  const ev = ((R.mdt[id] || []).filter(x => inR(x.at)).map(x => ({ at: x.at, s: "mdt" }))).concat((R.dp[id] || []).filter(x => inR(x.at)).map(x => ({ at: x.at, s: "dp" })), (R.rb[id] || []).filter(x => inR(x.at)).map(x => ({ at: x.at, s: "rb" }))).sort((a, b) => a.at - b.at), G = [];
  ev.forEach(x => { const g = G.find(g0 => !g0.s[x.s] && Math.abs(g0.at - x.at) <= 90 * 60000); if (g) g.s[x.s] = 1; else { const s0 = {}; s0[x.s] = 1; G.push({ at: x.at, s: s0 }); } });
  return G.length;
}
// what kind of report an MDT form is: a division's own report (its color), a training (GOM / Academy), or a regular MDT report
var REPKIND_MEMO_ = null;
function repKindOf_(formId) {
  if (!REPKIND_MEMO_) { REPKIND_MEMO_ = {}; const cfg = getConfig_();
    (cfg.forms || []).forEach(f => { if (/global operation|\bgom\b|academy|training|evaluation/i.test(str_(f.title))) REPKIND_MEMO_[f.id] = { k: "train", n: "Training" }; });
    ((cfg.settings || {}).divisions || []).forEach(dv => (dv.forms || []).forEach(f => { if (!REPKIND_MEMO_[f.id]) REPKIND_MEMO_[f.id] = { k: "div", n: dv.name, c: dv.color || "#22c55e" }; })); }
  return REPKIND_MEMO_[formId] || { k: "mdt", n: "MDT" };
}
function repFiledDetail_(id, since, until) {   // the same count, with where each report came from (for the requirement's breakdown)
  const R = repSources_(), now = until || Date.now(), inR = t => t >= since && t < now;
  const m = (R.mdt[id] || []).filter(x => inR(x.at)), dp = (R.dp[id] || []).filter(x => inR(x.at)), rb = (R.rb[id] || []).filter(x => inR(x.at)), n = repFiledSince_(id, since, now);
  const list = m.map(x => Object.assign({ at: x.at, t: x.title }, repKindOf_(x.form))).concat(dp.map(x => ({ at: x.at, t: x.title, k: "dp", n: "Data Link" })), rb.map(x => ({ at: x.at, t: x.title, k: "rb", n: "Report Builder" }))).sort((a, b) => b.at - a.at);
  const by = {}; list.forEach(x => { const key = x.k + "|" + x.n; (by[key] = by[key] || { k: x.k, n: x.n, c: x.c, count: 0 }).count++; });
  return { n: n, split: { mdt: m.length, dp: dp.length, rb: rb.length, both: m.length + dp.length + rb.length - n, kinds: Object.keys(by).map(k => by[k]) }, list: list.slice(0, 15) };
}
function promoEval_(o, rankReqs, checks) {
  const mine = checks || {};
  const items = (rankReqs ? rankReqs.reqs : []).map(q => {
    const c = mine[q.key]; let a = q.auto, have = null, auto = false;
    // time in grade: counts as met up to 12 hours early
    if (a && a.type === "tig") { have = o.tigDays; auto = have != null && (have >= a.need || (o.since > 0 && Date.now() - o.since >= a.need * 864e5 - 12 * 36e5)); if (auto && have < a.need) have = a.need; }
    // "(5) reports" since reaching the rank: the reports that credit them on the MDT, or the ones they filed across the MDT, the Data Link
    // and the Report Builder (the same report in more than one place counted once), whichever is more
    // reports and hours are counted in the current 2-week promotion cycle (Friday to Friday), the same window as the board's hours
    let rsplit = null, rlist = null, hweeks = null, hwarn = "";
    if (a && a.type === "reports") { const W = o.pbWin || (() => { const P = pbPeriod_(Date.now(), 14); return [P.start, P.end]; })();
      const D = repFiledDetail_(o.id, W[0], W[1]); have = D.n; auto = have >= a.need; rsplit = Object.assign({ from: W[0], to: W[1] }, D.split); rlist = D.list; }
    if (a && a.type === "hours" && o.pbHours) { const H = o.pbHours; have = H.total; auto = H.total >= a.need * 60; hweeks = H.weeks;
      const wm = a.weekMin || H.weekMin || 0, low = wm ? H.weeks.filter(w => w.to <= Date.now() && w.min < wm * 60) : []; if (wm) hweeks = H.weeks.map(w => Object.assign({}, w, { low: w.to <= Date.now() && w.min < wm * 60 }));
      if (auto && low.length) hwarn = "Total met, but " + low.length + " week" + (low.length > 1 ? "s were" : " was") + " under " + wm + " hours."; }
    let split = null, parts = null, locked = false;
    if (a && a.type === "cplcert") { const C = o.cpl || {}; parts = [{ t: "Witness a Basic Training (in the Witness box)", done: (C.witness || 0) >= 1 }, { t: "Lead a Basic Training with a SGT+ in the Supervising box", done: (C.lead || 0) >= 1 }];
      have = parts.filter(x => x.done).length; auto = have >= 2; }
    if (a && a.type === "cplhost") { const C = o.cpl || {}; locked = !C.certAt; have = C.host || 0; auto = !locked && have >= a.need; }
    if (a && a.type === "t71") { have = o.t71 || 0; auto = have >= a.need; }
    if (a && a.type === "gom" && (a.lead || a.fto)) { const T = o.tagged || {}, l = T.gomLead || 0, f = T.gomFto || 0;
      split = { lead: [l, a.lead || 0], fto: [f, a.fto || 0] }; have = Math.min(l + f, a.need); auto = l >= (a.lead || 0) && f >= (a.fto || 0) && (l + f) >= a.need; }
    else if (a && (a.type === "gom" || a.type === "ra")) { have = (o.tagged || {})[a.type] || 0; auto = have >= a.need; }
    if (a && a.type === "pobt") { have = (o.po || {}).bt || 0; auto = have >= a.need; }
    if (a && a.type === "pora") { have = (o.po || {}).ra || 0; auto = have >= a.need; }
    if (a && a.type === "poroster") { have = o.callsign ? 1 : 0; auto = have >= 1; }
    if (a && a.type === "sop") { have = (o.po && o.po.sop) ? 1 : SOP_MEMO_ ? (SOP_MEMO_[o.id] ? 1 : 0) : (sopIds_()[o.id] ? 1 : 0); auto = have >= 1; }
    if (a && a.type === "hours" && !o.pbHours) a = null;   // hours come from the Data Link on the board; elsewhere it stays a sign-off
    return { key: q.key, t: q.t, auto: a ? a.type : "", need: a ? (a.type === "hours" ? a.need * 60 : a.need) : 0, have: have, split: split || rsplit, list: rlist || undefined, weeks: hweeks || undefined, warn: hwarn || undefined, src: a && a.type === "hours" && o.pbHours ? o.pbHours.src : undefined, parts: parts, locked: locked, done: auto || !!c, by: c ? c.by : (auto ? "auto" : ""), at: c ? c.at : 0, manual: !!c };
  });
  return { items: items, done: items.filter(x => x.done).length, total: items.length, ready: items.length > 0 && items.every(x => x.done) };
}
function promoBoard_() {
  const L = promoLadderKeys_(), people = promoPeople_(), checks = pchkAll_(); SOP_MEMO_ = sopIds_(); REP_MEMO_ = null;
  const byIdx = {}; (L.ranks || []).forEach(r => byIdx[r.idx] = r);
  const nextName = idx => { const n = (L.ranks || []).find(x => x.idx > idx); return n ? n.name : "High Command"; };
  return { ok: true, error: L.error || "", doc: L.doc, ranks: (L.ranks || []).map(r => ({ idx: r.idx, label: r.label, name: r.name, next: nextName(r.idx), tig: r.tig, group: r.group })),
    officers: people.filter(o => o.idx >= 0).map(o => Object.assign({ id: o.id, callsign: o.callsign, name: o.name, rank: o.rank, idx: o.idx, trainee: o.trainee, tigDays: o.tigDays, reports: o.reports, exempt: promoExempt_(o.rank), listed: !!byIdx[o.idx] && !promoExempt_(o.rank) },
      promoEval_(o, byIdx[o.idx], checks[o.id]))) };
}
function promoMine_(acct) {
  try {
    const L = promoLadderKeys_(), o = promoPeople_().find(x => x.id === acct.id); if (!o) return null;
    if (promoExempt_(o.rank)) return { idx: o.idx, exempt: true, rank: o.rank, items: [], ready: false };
    const r = (L.ranks || []).find(x => x.idx === o.idx); if (!r) return null;
    const e = promoEval_(o, r, pchkAll_()[acct.id]);
    return { idx: o.idx, tigDays: o.tigDays, reports: o.reports, items: e.items.map(x => ({ key: x.key, done: x.done, auto: x.auto, need: x.need, have: x.have, by: x.manual ? x.by : "" })), ready: e.ready };
  } catch (e) { return null; }
}
function promoTrack_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const prof = acctProfile_(acct), cmd = LEVELS_.indexOf(prof.level) >= LEVELS_.indexOf("command");
  if (d.action === "promoCheck") {
    if (!cmd) return { ok: false, error: "Only command staff can sign off requirements." };
    const who = promoPeople_().find(x => x.id === str_(d.id)); if (!who) return { ok: false, error: "That officer isn't on the roster any more." };
    const L = promoLadderKeys_(), r = (L.ranks || []).find(x => x.idx === who.idx), q = r && r.reqs.find(x => x.key === str_(d.key));
    if (!q) return { ok: false, error: "That requirement changed in the guidelines doc. Refresh the tracker." };
    const by = ((prof.title || "") + " " + voiceLast_(prof.name || "")).trim() + (prof.callsign ? " (" + prof.callsign + ")" : "");
    withLock_(() => {
      const sh = pchkSheet_(), have = (pchkAll_()[who.id] || {})[q.key];
      if (d.on && !have) sh.appendRow(["'" + who.id, cellSafe_((who.callsign ? who.callsign + " | " : "") + who.name), cellSafe_(r.name), q.key, cellSafe_(q.t), cellSafe_(by), new Date()]);
      if (!d.on && have) sh.deleteRow(have.row);
      return { ok: true };
    });
    try { CacheService.getScriptCache().remove("promo_people"); } catch (e) {}
  }
  // every signed-in officer can see the tracker (like the Training Progression pages); only command ticks boxes
  const b = promoBoard_();
  b.canTick = cmd;
  b.programs = programs_().filter(p => p.on).map(p => ({ id: p.id, title: p.title || p.id }));
  (b.officers || []).forEach(o => { o.me = o.id === acct.id; if (!cmd) o.id = ""; });   // others' Discord IDs stay with command
  return b;
}

// the race, from an officer's side: their divisions' standing and their own points this week
function officerRace_(acct) {
  try {
    const divs = ((getConfig_().settings || {}).divisions || []);
    if (!divs.length) return null;
    const ck = "div_hq_" + divs.map(x => x.id).join(",").slice(0, 200), hit = bigGet_(ck) || bigGet_(ck + "_last");   // the 10-minute timer keeps this fresh
    let ov = null; if (hit) { try { ov = JSON.parse(hit); } catch (e) {} }
    if (!ov) ov = divOverview_(null, { username: "", role: "officer", key: acct.id }, true);
    const L = ov.divisions || [];
    const order = L.slice().sort((a, b) => b.week.points - a.week.points);
    const mine = divs.filter(dv => dv.rosterTabId != null && tabIds_(dv.rosterTabId, false).indexOf(acct.id) !== -1).map(dv => dv.id);
    return { weekEnd: ov.weekEnd, of: order.length, leader: order[0] ? { name: order[0].name, color: order[0].color, points: order[0].week.points } : null,
      divisions: order.map((d, i) => ({ id: d.id, name: d.name, color: d.color, logoUrl: d.logoUrl, rank: i + 1, points: d.week.points, mine: mine.indexOf(d.id) !== -1,
        ahead: i ? { name: order[i - 1].name, points: order[i - 1].week.points } : null, my: (d.ptsById || {})[acct.id] || null, streak: d.streak })).filter(x => x.mine || x.my),
      standings: order.slice(0, 5).map(d => ({ name: d.name, color: d.color, points: d.week.points })), improved: ov.improved ? (L.find(d => d.id === ov.improved.id) || {}).name || "" : "" };
  } catch (e) { return null; }
}
// the officer's own progression (onboarding, promotion programs): tasks, counts, deadline
function myPaths_(person) {
  const out = []; if (!person) return out;
  try {
    programs_().forEach(pc => {
      if (!pc.on) return;
      const v = promoView_(false, pc.id), c = (v.candidates || []).find(x => (person.callsign && x.callsign === person.callsign) || (!person.callsign && x.name === person.name));
      if (!c) return;
      out.push({ id: pc.id, title: v.title, subtitle: v.subtitle, since: c.since, tig: c.tig, tigDays: v.tigDays, done: c.done, total: c.total, complete: c.complete, deadline: c.deadline,
        tasks: (v.tasks || []).map(t => Object.assign({ id: t.id, title: t.title, desc: t.desc, need: t.need, final: t.final }, c.tasks[t.id] || {})) });
    });
  } catch (e) {}
  return out;
}
// ---- MDT home board: shift briefing (roll call), my reports, department pulse, trainer "needs you", live ticker ----
const BRIEF_SHEET_ = "Briefings", BRIEF_HEAD_ = ["ID", "Posted", "From", "To", "RE", "Body", "Acknowledged (Discord IDs)"];
function briefSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(BRIEF_SHEET_);
  if (!sh) { sh = ss.insertSheet(BRIEF_SHEET_); sh.appendRow(BRIEF_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, BRIEF_HEAD_.length).setFontWeight("bold"); }
  return sh;
}
function briefAll_() {
  const sh = briefSheet_(), n = sh.getLastRow(); if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, 7).getValues().map((r, i) => { let acks = []; try { acks = JSON.parse(str_(r[6]) || "[]"); } catch (e) {}
    return { row: i + 2, id: str_(r[0]), at: isDate_(r[1]) ? r[1].getTime() : 0, from: str_(r[2]), to: str_(r[3]), re: str_(r[4]), body: str_(r[5]), acks: acks }; }).filter(b => b.id).reverse();
}
const GRADE_PTS_ = { "A+": 4.3, A: 4, "A-": 3.7, "B+": 3.3, B: 3, "B-": 2.7, "C+": 2.3, C: 2, "C-": 1.7, D: 1, F: 0 };
function mdtDept_() {
  const cache = CacheService.getScriptCache(), hit = cache.get("mdt_dept"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const rows = actRows_(), forms = {}; getConfig_().forms.forEach(f => forms[f.id] = f.title);
  const now = Date.now(), day = 864e5, start = new Date(); start.setHours(0, 0, 0, 0);
  const wk = rows.filter(r => now - r.at < 7 * day), prev = rows.filter(r => now - r.at >= 7 * day && now - r.at < 14 * day);
  const active = {}; wk.forEach(r => (r.people || []).forEach(p => { if (p.i) active[p.i] = 1; }));
  const graded = rows.filter(r => r.grade && now - r.at < 30 * day && GRADE_PTS_[r.grade.toUpperCase()] != null);
  const avg = graded.length ? graded.reduce((t, r) => t + GRADE_PTS_[r.grade.toUpperCase()], 0) / graded.length : null;
  const letter = avg == null ? "—" : avg >= 3.85 ? "A" : avg >= 3.5 ? "A-" : avg >= 3.15 ? "B+" : avg >= 2.85 ? "B" : avg >= 2.5 ? "B-" : avg >= 2.15 ? "C+" : avg >= 1.85 ? "C" : avg >= 1.5 ? "C-" : avg >= 0.5 ? "D" : "F";
  const days = []; for (let i = 6; i >= 0; i--) { const a = start.getTime() - i * day, b = a + day; days.push({ d: new Date(a).toLocaleDateString("en-US", { weekday: "narrow" }), n: rows.filter(r => r.at >= a && r.at < b).length }); }
  let trainees = 0; try { const tid = rosterTabByName_(ONBOARD_TAB_); if (tid != null) trainees = (getRosterTab_(tid, false, [], false, true).people || []).length; } catch (e) {}
  const who = r => { const p = (r.people || [])[0]; return p ? clip_(p.n, 40) : "An officer"; };
  const tick = [];
  rows.slice(-25).forEach(r => { tick.push({ at: r.at, t: who(r) + " filed " + (forms[r.form] || r.form) }); if (r.grade && r.gradedAt) tick.push({ at: r.gradedAt, t: (r.gradedBy || "Command") + " graded " + (r.no || forms[r.form] || "a report") + " " + r.grade }); });
  tick.sort((a, b) => b.at - a.at);
  const out = { week: wk.length, delta: wk.length - prev.length, active: Object.keys(active).length, avg: letter, trainees: trainees, days: days, ticker: tick.slice(0, 12) };
  cache.put("mdt_dept", JSON.stringify(out), 120);
  return out;
}
function mdtMine_(acct, person) {
  const forms = {}; getConfig_().forms.forEach(f => forms[f.id] = f);
  const nk = person && person.name ? nameKey_(person.name) : "";
  return actRows_().filter(r => (r.people || []).some(p => (p.i && p.i === acct.id) || (!p.i && nk && nameKey_(p.n) === nk)))
    .sort((a, b) => b.at - a.at).slice(0, 6).map(r => ({ id: r.id, at: r.at, formTitle: forms[r.form] ? forms[r.form].title : r.form, icon: forms[r.form] ? forms[r.form].icon || "📄" : "📄", no: r.no, title: r.title,
      grade: r.grade, gradedBy: r.gradedBy, comments: clip_(r.comments, 160), tagged: !!((r.people || [])[0] && (r.people[0].i ? r.people[0].i !== acct.id : nameKey_(r.people[0].n) !== nk)) }));
}
// trainers (FTO and up): trainees who need something — overdue, close to the deadline, or ready for their final evaluation
function mdtNeeds_() {
  const out = [];
  try {
    programs_().forEach(pc => {
      if (!pc.on || !/onboard|recruit|cadet|trainee|probation|academy/i.test(pc.id + " " + pc.title + " " + (pc.rosterTabName || ""))) return;
      const v = promoView_(false, pc.id);
      (v.candidates || []).forEach(c => {
        if (c.complete) return;
        const finals = (v.tasks || []).filter(t => t.final), ready = finals.some(t => c.tasks[t.id] && !c.tasks[t.id].done && !c.tasks[t.id].locked);
        const open = (v.tasks || []).filter(t => !t.final && !(c.tasks[t.id] || {}).done);
        let why = "", hot = false, act = "";
        if (c.deadline && c.deadline.state === "over") { why = "Deadline passed · " + c.done + " of " + c.total + " done"; hot = true; act = "REVIEW"; }
        else if (ready) { why = "Ready for final evaluation"; act = "FINAL"; }
        else if (c.deadline && c.deadline.state === "warn") { why = c.deadline.left + " days left · " + (open[0] ? "needs " + open[0].title : c.done + " of " + c.total + " done"); hot = true; act = "HELP"; }
        else if (open.length) { const t = open[0], x = c.tasks[t.id] || {}; why = "Next: " + t.title + (t.need > 1 ? " (" + (x.count || 0) + "/" + t.need + ")" : ""); act = "TRAIN"; }
        if (why) out.push({ callsign: c.callsign, name: c.name, why: why, hot: hot, act: act, program: v.title, order: hot ? 0 : ready ? 1 : 2 });
      });
    });
  } catch (e) {}
  return out.sort((a, b) => a.order - b.order).slice(0, 8);
}
function mdtBoard_(acct, prof, person) {
  const lv = LEVELS_.indexOf(prof.level), briefs = briefAll_(), b = briefs[0] || null;
  return {
    briefing: b ? { id: b.id, at: b.at, from: b.from, to: b.to, re: b.re, body: b.body, acked: b.acks.indexOf(acct.id) !== -1, ackCount: lv >= LEVELS_.indexOf("command") ? b.acks.length : undefined } : null,
    past: briefs.slice(1, 6).map(x => ({ id: x.id, at: x.at, from: x.from, re: x.re, body: x.body })),
    canBrief: lv >= LEVELS_.indexOf("command"), canNotice: lv >= LEVELS_.indexOf("leader"), canRecords: lv >= LEVELS_.indexOf("officer"),
    notices: noticesActive_().map(x => ({ id: x.id, at: x.at, from: x.from, type: x.type, title: x.title, details: x.details, image: x.image, expires: x.expires })),
    mine: mdtMine_(acct, person), dept: mdtDept_(),
    needs: lv >= LEVELS_.indexOf("fto") ? mdtNeeds_() : null
  };
}
function mdtBrief_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const prof = acctProfile_(acct);
  if (d.action === "mdtBriefAck") {
    return withLock_(() => { const b = briefAll_().find(x => x.id === str_(d.id)); if (!b) return { ok: false, error: "That briefing is gone." };
      if (b.acks.indexOf(acct.id) === -1) { b.acks.push(acct.id); briefSheet_().getRange(b.row, 7).setValue(JSON.stringify(b.acks)); }
      return { ok: true }; });
  }
  if (LEVELS_.indexOf(prof.level) < LEVELS_.indexOf("command")) return { ok: false, error: "Only command staff can post the shift briefing." };
  const re = clip_(str_(d.re), 120), body = clip_(str_(d.body), 3000), to = clip_(str_(d.to) || "All sworn personnel", 120);
  if (!re || !body) return { ok: false, error: "Add a subject and the briefing text." };
  const from = ((prof.title || "") + " " + voiceLast_(prof.name || "")).trim() + (prof.callsign ? " (" + prof.callsign + ")" : "");
  withLock_(() => { briefSheet_().appendRow([Utilities.getUuid().slice(0, 8), new Date(), cellSafe_(from), cellSafe_(to), cellSafe_(re), cellSafe_(body), "[]"]); return { ok: true }; });
  return { ok: true };
}

// ---- Records lookup (people & vehicles in every filed report), quick reference, BOLO / notices ----
const REC_PERSON_ = /name|suspect|victim|witness|officer|person|subject|driver|owner|complainant|offender|detainee|arrest|lead|assist|trainee|discord|\bid\b|dob|phone/i;
const REC_VEHICLE_ = /plate|vehicle|model|make|colou?r|vin|car|registration|reg\b/i;
function recordsSearch_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  if (LEVELS_.indexOf(acctProfile_(acct).level) < LEVELS_.indexOf("officer")) return { ok: false, error: "Records lookup is for sworn officers. Trainees get access when they're certified." };
  const q = str_(d.q).toLowerCase().trim(), kind = ["person", "vehicle"].indexOf(str_(d.kind)) !== -1 ? str_(d.kind) : "any";
  if (q.length < 2) return { ok: false, error: "Type at least 2 characters." };
  const cfg = getConfig_(), ss = ss_(), hits = [], subjects = {};
  cfg.forms.forEach(form => {
    const sh = ss.getSheetByName(clip_(str_(form.archiveSheet) || form.title || form.id, 90)); if (!sh || sh.getLastRow() < 2) return;
    const n = sh.getLastRow(), first = Math.max(2, n - 1999), lastCol = Math.min(sh.getLastColumn(), 60);
    const heads = sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0], rows = sh.getRange(first, 1, n - first + 1, lastCol).getDisplayValues();
    const want = heads.map(hd => kind === "any" || (kind === "person" ? REC_PERSON_ : REC_VEHICLE_).test(hd));
    rows.forEach((r, i) => {
      const match = []; r.forEach((v, c) => { if (want[c] && v && v.toLowerCase().indexOf(q) !== -1) match.push({ label: heads[c] || "Field", value: clip_(v, 300) }); });
      if (!match.length) return;
      const at = (() => { for (let c = 0; c < Math.min(r.length, 4); c++) { const t = Date.parse(r[c]); if (!isNaN(t) && /\d{4}|\d{1,2}\/\d{1,2}/.test(r[c])) return t; } return 0; })();
      const fields = []; r.forEach((v, c) => { if (v && heads[c] && fields.length < 40) fields.push({ label: heads[c], value: clip_(v, 600) }); });
      hits.push({ form: form.title, icon: form.icon || "📄", row: first + i, at: at, match: match.slice(0, 4), fields: fields });
      match.forEach(m => { m.value.split(/[;,\n]/).map(x => x.trim()).filter(x => x.toLowerCase().indexOf(q) !== -1).forEach(x => { const k = x.toLowerCase().replace(/\s*\(\d{15,21}\)\s*$/, ""); subjects[k] = subjects[k] || { name: x.replace(/\s*\(\d{15,21}\)\s*$/, ""), n: 0, kind: REC_VEHICLE_.test(m.label) ? "vehicle" : "person" }; subjects[k].n++; }); });
    });
  });
  hits.sort((a, b) => b.at - a.at);
  return { ok: true, q: str_(d.q), kind: kind, total: hits.length, results: hits.slice(0, 40), subjects: Object.keys(subjects).map(k => subjects[k]).sort((a, b) => b.n - a.n).slice(0, 12) };
}
// penal code from every charge list in the forms: "Robbery (Felony, 18 Months - $9,000 Fine)"
function penalCode_() {
  const cfg = getConfig_(), seen = {}, out = [];
  const walk = x => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") Object.keys(x).forEach(k => walk(x[k])); else if (typeof x === "string" && /\d+\s*Months?|\$\s*[\d,]+\s*Fine/i.test(x)) {
    const key = x.trim().toLowerCase(); if (seen[key]) return; seen[key] = 1;
    const m = /(\d+)\s*Months?/i.exec(x), f = /\$\s*([\d,]+)\s*Fine/i.exec(x), cls = /\b(felony|misdemeanor|infraction|citation)\b/i.exec(x);
    out.push({ name: x.replace(/\s*\([^)]*(months?|fine)[^)]*\)\s*$/i, "").trim() || x.trim(), months: m ? +m[1] : 0, fine: f ? +f[1].replace(/,/g, "") : 0, cls: cls ? cls[1][0].toUpperCase() + cls[1].slice(1).toLowerCase() : "", raw: x.trim() }); } };
  walk(cfg.forms);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
const TEN_CODES_ = [["10-1", "Weak signal"], ["10-3", "Stop transmitting"], ["10-4", "Acknowledged"], ["10-5", "Meal break"], ["10-6", "Busy"], ["10-7", "Out of service"], ["10-8", "In service"], ["10-9", "Repeat"],
  ["10-10", "Fight in progress"], ["10-11", "Traffic stop"], ["10-12", "Stand by"], ["10-13", "Shots fired"], ["10-15", "Prisoner in custody"], ["10-16", "Pick up prisoner"], ["10-19", "Return to station"], ["10-20", "Location"],
  ["10-23", "Arrived on scene"], ["10-26", "ETA"], ["10-28", "Plate check"], ["10-29", "Warrant check"], ["10-31", "Crime in progress"], ["10-32", "Requesting backup"], ["10-38", "Suspicious vehicle"], ["10-41", "Beginning tour of duty"],
  ["10-42", "Ending tour of duty"], ["10-50", "Vehicle accident"], ["10-52", "EMS needed"], ["10-55", "Intoxicated driver"], ["10-57", "Hit and run"], ["10-60", "Pursuit"], ["10-70", "Foot pursuit"], ["10-71", "Shooting"],
  ["10-78", "Officer needs assistance"], ["10-80", "Vehicle pursuit"], ["10-97", "En route"], ["10-99", "Officer down / emergency"], ["Code 1", "Routine, no lights"], ["Code 2", "Urgent, lights only"], ["Code 3", "Emergency, lights and siren"], ["Code 4", "Scene secure, no further help"]];
function chargeLists_() {
  const out = [];
  getConfig_().forms.forEach(f => (f.blocks || []).forEach(b => (b.columns || []).concat(b.fields || []).forEach(c => {
    const o = (c.options || []).map(str_).filter(Boolean), real = o.filter(x => !/^#\s*\S/.test(x));
    if (real.length >= 8 && real.filter(x => /\d+\s*Months?|\$\s*[\d,]+\s*Fine/i.test(x)).length >= real.length / 2) out.push({ form: f.title, label: c.label || b.title || "Charges", options: o });
  })));
  return out.sort((a, b) => b.options.length - a.options.length);
}
function quickRef_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const s = getConfig_().settings || {}, lists = chargeLists_();
  return { ok: true, penal: penalCode_(), charges: lists.length ? lists[0] : null, tenCodes: Array.isArray(s.tenCodes) && s.tenCodes.length ? s.tenCodes : TEN_CODES_ };
}
const NOTICE_SHEET_ = "Notices", NOTICE_HEAD_ = ["ID", "Posted", "From", "Type", "Title", "Details", "Image", "Expires", "Closed"];
function noticeSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(NOTICE_SHEET_);
  if (!sh) { sh = ss.insertSheet(NOTICE_SHEET_); sh.appendRow(NOTICE_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, NOTICE_HEAD_.length).setFontWeight("bold"); }
  return sh;
}
function noticesActive_() {
  const sh = noticeSheet_(), n = sh.getLastRow(); if (n < 2) return [];
  const now = Date.now();
  return sh.getRange(2, 1, n - 1, 9).getValues().map((r, i) => ({ row: i + 2, id: str_(r[0]), at: isDate_(r[1]) ? r[1].getTime() : 0, from: str_(r[2]), type: str_(r[3]), title: str_(r[4]), details: str_(r[5]), image: str_(r[6]),
    expires: isDate_(r[7]) ? r[7].getTime() : 0, closed: r[8] === true || str_(r[8]).toUpperCase() === "TRUE" }))
    .filter(x => x.id && !x.closed && (!x.expires || x.expires > now)).reverse().slice(0, 20);
}
function mdtNotice_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const prof = acctProfile_(acct);
  if (LEVELS_.indexOf(prof.level) < LEVELS_.indexOf("leader")) return { ok: false, error: "Division leaders and command staff post BOLOs and notices." };
  if (d.action === "mdtNoticeClose") return withLock_(() => { const x = noticesActive_().find(n => n.id === str_(d.id)); if (x) noticeSheet_().getRange(x.row, 9).setValue(true); return { ok: true }; });
  const type = ["BOLO", "Wanted", "Notice"].indexOf(str_(d.type)) !== -1 ? str_(d.type) : "Notice", title = clip_(str_(d.title), 120), details = clip_(str_(d.details), 2000);
  const img = /^https:\/\/\S+$/.test(str_(d.image)) ? clip_(str_(d.image), 500) : "", days = Math.min(30, Math.max(1, Number(d.days) || 7));
  if (!title) return { ok: false, error: "Give it a title." };
  const from = ((prof.title || "") + " " + voiceLast_(prof.name || "")).trim() + (prof.callsign ? " (" + prof.callsign + ")" : "");
  withLock_(() => { noticeSheet_().appendRow([Utilities.getUuid().slice(0, 8), new Date(), cellSafe_(from), type, cellSafe_(title), cellSafe_(details), img, new Date(Date.now() + days * 864e5), false]); return { ok: true }; });
  return { ok: true };
}

// can this officer file this form? level (minLevel) + division rosters (accessTabs; command and up see every division's forms)
// who's on a division roster tab: just the Discord IDs, kept in the cache for 6 hours (refreshed every 10 minutes)
function tabIds_(tabId, fresh) {
  const cache = CacheService.getScriptCache(), ck = "tabids_" + tabId;
  if (!fresh) { const hit = cache.get(ck); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  let ids = []; try { ids = (getRosterTab_(tabId, !!fresh, [], false, true).people || []).map(p => p.id).filter(Boolean); } catch (e) { return []; }
  try { cache.put(ck, JSON.stringify(ids), 21600); } catch (e) {}
  return ids;
}
function formAllowed_(form, acct, prof) {
  const lv = LEVELS_.indexOf(prof.level);
  if (form.minLevel && lv < LEVELS_.indexOf(form.minLevel)) return false;
  if ((form.accessTabs || []).length && lv < LEVELS_.indexOf("command")) return form.accessTabs.some(t => tabIds_(t.id, false).indexOf(acct.id) !== -1 || hasDivRole_(acct.id, t.id));   // division roster, or the division's role in Discord
  return true;
}
// the CID Case File is always posted from the CID case builder page (also when the admin toggle is off)
function isCidApp_(f) { return !!(f && (f.cidApp || f.id === "cidcase")); }
function myForms_(acct, prof) {
  return getConfig_().forms.filter(f => (f.status === "live" || f.status === "soon") && formAllowed_(f, acct, prof))
    .map(f => ({ id: f.id, title: f.title, icon: f.icon || "📄", status: f.status, section: f.section || "", desc: clip_(str_(f.desc || f.subtitle), 140), cid: isCidApp_(f), division: (f.accessTabs || []).map(t => t.name).join(", ") }));
}
// =====================================================================
// DUTY FROM DISCORD: the server's own bot gives officers an "On Duty" role while they're on duty in game.
// No bot of ours: each officer's own Discord sign-in (scope guilds.members.read) lets the portal ask
// Discord for that officer's roles in the LSPD server. A trigger checks everyone every 10 minutes.
//   - sign-ins are kept in Script Properties only ("DLINK_<discordId>"), never in a sheet or a page
//   - who is on duty right now -> Script Property "DUTY_STATE" ({ id: [startMs, lastSeenMs] })
//   - finished duty sessions   -> "Duty Log" tab
// Times are accurate to about one check (10 minutes); on and off are both seen late, so lengths even out.
// =====================================================================
const DUTY_SHEET_ = "Duty Log", DUTY_EVERY_MIN_ = 10, DUTY_STALE_MS_ = 3 * 3600000;
const DUTY_BIG_ = 110;   // more connected officers than this: check about every 15 min instead (Google allows ~20,000 outside requests a day)
function dutyCfg_() {
  const s = (getConfig_().settings || {}).duty || {};
  const id = v => /^\d{15,21}$/.test(str_(v)) ? str_(v) : "";
  return { on: !!s.on, roleId: id(s.roleId), roleName: str_(s.roleName), sopRoleId: id(s.sopRoleId) };
}
function dlinkSave_(id, tok) {
  if (!tok || !tok.refresh_token || !/^\d{15,21}$/.test(str_(id))) return;
  try { PROPS_.setProperty("DLINK_" + id, JSON.stringify({ a: tok.access_token, r: tok.refresh_token, x: Date.now() + (Number(tok.expires_in) || 604800) * 1000 - 3600000 })); } catch (e) {}
}
function dlinkHas_(id) { return !!PROPS_.getProperty("DLINK_" + str_(id)); }
// officers seen holding the SOP Certified role ({ id: first seen ms }); ticks the "SOP Certified" promotion requirement
function sopIds_() { try { return JSON.parse(PROPS_.getProperty("SOP_IDS") || "{}") || {}; } catch (e) { return {}; } }
function sopApply_(changes) {        // { id: true | false }
  const cur = sopIds_(); let changed = false;
  Object.keys(changes).forEach(id => { if (changes[id] && !cur[id]) { cur[id] = Date.now(); changed = true; } if (!changes[id] && cur[id]) { delete cur[id]; changed = true; } });
  if (changed) { PROPS_.setProperty("SOP_IDS", JSON.stringify(cur)); try { CacheService.getScriptCache().remove("promo_people"); } catch (e) {} }
}
// a working access token for this officer: "" = try again later, null = the link is gone (they removed the app)
function dlinkAccess_(id, link) {
  if (link.a && link.x > Date.now()) return link.a;
  const st = discordStatus_();
  const r = UrlFetchApp.fetch("https://discord.com/api/oauth2/token", { method: "post", muteHttpExceptions: true,
    payload: { client_id: st.clientId, client_secret: PROPS_.getProperty("DISCORD_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: link.r } });
  const c = r.getResponseCode();
  if (c === 200) { const t = JSON.parse(r.getContentText()); dlinkSave_(id, t); return t.access_token; }
  if (c === 400 || c === 401) { PROPS_.deleteProperty("DLINK_" + id); return null; }
  return "";
}
function dutyState_() { try { return JSON.parse(PROPS_.getProperty("DUTY_STATE") || "{}") || {}; } catch (e) { return {}; } }
function dutySheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(DUTY_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(DUTY_SHEET_);
    sh.appendRow(["Logged", "Week Of", "Officer", "Discord ID", "On duty", "Off duty", "Minutes", "Hours", "Note"]);
    sh.setFrozenRows(1); sh.getRange(1, 1, 1, 9).setFontWeight("bold");
    sh.getRange("B:B").setNumberFormat("@"); sh.getRange("D:D").setNumberFormat("@");
  }
  return sh;
}
function dutyWho_(id) {
  const p = rosterPerson_(id); if (p) return { name: p.name || "", callsign: p.callsign || "", rank: p.rank || "" };
  const a = acctFind_(id); return { name: (a && (a.name || a.username)) || "", callsign: (a && a.callsign) || "", rank: "" };
}
// install or remove the duty check (re-made when the interval changes)
function dutyTrigger_(on) {
  const mine = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "dutyPoll"), every = String(DUTY_EVERY_MIN_);
  if (on && mine.length && PROPS_.getProperty("DUTY_TRIGGER_MIN") !== every) { mine.forEach(t => ScriptApp.deleteTrigger(t)); mine.length = 0; }
  if (on && !mine.length) { ScriptApp.newTrigger("dutyPoll").timeBased().everyMinutes(DUTY_EVERY_MIN_).create(); PROPS_.setProperty("DUTY_TRIGGER_MIN", every); }
  if (!on) mine.forEach(t => ScriptApp.deleteTrigger(t));
}
function dutyPoll() {                                            // trigger entry point
  const cfg = dutyCfg_(), st = discordStatus_();
  if (!cfg.on || !(cfg.roleId || cfg.sopRoleId) || !st.guildId) return;
  const props = PROPS_.getProperties(), now = Date.now(), seen = {}, sop = {}, mem = {};
  if (Object.keys(props).filter(k => /^DLINK_\d+$/.test(k)).length > DUTY_BIG_) {   // lots of officers connected: space checks to ~15 min
    let lastT = 0; try { lastT = JSON.parse(props.DUTY_LAST || "{}").t || 0; } catch (e) {}
    if (now - lastT < 14 * 60000) return;
  }   // id -> true (role), false (no role), null (couldn't tell)
  const ready = [];
  Object.keys(props).filter(k => /^DLINK_\d+$/.test(k)).forEach(k => {
    const id = k.slice(6); let link; try { link = JSON.parse(props[k]); } catch (e) { return; }
    let a = ""; try { a = dlinkAccess_(id, link); } catch (e) {}
    if (a) ready.push({ id: id, a: a }); else seen[id] = null;
  });
  let checked = 0, failed = 0;
  for (let i = 0; i < ready.length; i += 25) {
    const batch = ready.slice(i, i + 25);
    let rs = []; try { rs = UrlFetchApp.fetchAll(batch.map(b => ({ url: "https://discord.com/api/v10/users/@me/guilds/" + st.guildId + "/member", headers: { Authorization: "Bearer " + b.a }, muteHttpExceptions: true }))); } catch (e) { rs = []; }
    batch.forEach((b, k) => {
      const r = rs[k], c = r ? r.getResponseCode() : 0;
      if (c === 200) { let m = {}; try { m = JSON.parse(r.getContentText()); } catch (e) {} const roles = (m.roles || []).map(String);
        seen[b.id] = !!cfg.roleId && roles.indexOf(cfg.roleId) !== -1; if (cfg.sopRoleId) sop[b.id] = roles.indexOf(cfg.sopRoleId) !== -1; checked++;
        mem[b.id] = { n: str_(m.nick), r: roles, j: str_(m.joined_at).slice(0, 10), t: now }; }
      else if (c === 404) { seen[b.id] = false; if (cfg.sopRoleId) sop[b.id] = false; checked++; mem[b.id] = { g: 1, t: now }; }   // left the server
      else { seen[b.id] = null; failed++;
        if (c === 401) { try { const l = JSON.parse(props["DLINK_" + b.id]); l.x = 0; PROPS_.setProperty("DLINK_" + b.id, JSON.stringify(l)); } catch (e) {} } }   // refresh next time
    });
    if (i + 25 < ready.length) Utilities.sleep(1000);
  }
  const state = dutyState_(), done = [];
  Object.keys(seen).forEach(id => {
    const was = state[id];
    if (seen[id] === true) { if (was) was[1] = now; else state[id] = [now, now]; }
    else if (seen[id] === false && was) { done.push([id, was[0], now]); delete state[id]; }
  });
  Object.keys(state).forEach(id => {                             // unlinked, or unreadable for hours: close at the last time we saw them
    if (!(id in seen) || (seen[id] === null && now - state[id][1] > DUTY_STALE_MS_)) { done.push([id, state[id][0], state[id][1], "closed: couldn't check Discord"]); delete state[id]; }
  });
  PROPS_.setProperty("DUTY_STATE", JSON.stringify(state));
  try { sopApply_(sop); } catch (e) {}
  try { dmemWrite_(mem); } catch (e) {}
  PROPS_.setProperty("DUTY_LAST", JSON.stringify({ t: now, linked: ready.length + Object.keys(seen).filter(id => seen[id] === null && !ready.some(b => b.id === id)).length, checked: checked, failed: failed, onDuty: Object.keys(state).length }));
  if (done.length) dutyLog_(done);
}
function dutyLog_(done) {
  const ws = ((getConfig_().settings || {}).hours || {}).weekStart; const fmt = ms => Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm");
  const rows = done.map(x => { const w = dutyWho_(x[0]), min = Math.max(0, Math.round((x[2] - x[1]) / 60000));
    return [new Date(), "'" + weekOf_(new Date(x[1]), ws == null ? 1 : ws), cellSafe_((w.callsign ? w.callsign + " | " : "") + w.name), "'" + x[0], fmt(x[1]), fmt(x[2]), min, Math.round(min / 6) / 10,
      x[3] || (min > 12 * 60 ? "Long shift - check" : min === 0 ? "Seen on duty once (under 15 min)" : "")]; });
  withLock_(() => { const sh = dutySheet_(); sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows); return { ok: true }; });
  try { CacheService.getScriptCache().remove("duty_sum"); } catch (e) {}
}
function dutyAdmin_() {
  const c = dutyCfg_(); let last = {}; try { last = JSON.parse(PROPS_.getProperty("DUTY_LAST") || "{}"); } catch (e) {}
  const linked = Object.keys(PROPS_.getProperties()).filter(k => /^DLINK_\d+$/.test(k)).length;
  let warm = null; try { warm = JSON.parse(PROPS_.getProperty("WARM_LAST") || "null"); } catch (e) {}
  return { warm: warm, on: c.on, roleId: c.roleId, roleName: c.roleName, sopRoleId: c.sopRoleId, sopCount: Object.keys(sopIds_()).length, guildId: discordStatus_().guildId, linked: linked, last: last, board: c.on && c.roleId ? dutyBoard_() : null,
    trigger: (() => { try { return ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "dutyPoll"); } catch (e) { return null; } })() };
}
// ---- what Discord says about each connected officer: nickname, role IDs, join date (hidden "Discord Members" tab) ----
const DMEM_SHEET_ = "Discord Members";
function dmemSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(DMEM_SHEET_);
  if (!sh) { sh = ss.insertSheet(DMEM_SHEET_); sh.appendRow(["Discord ID", "Server nickname", "Role IDs", "Joined server", "Checked", "In LSPD Discord"]);
    sh.setFrozenRows(1); sh.getRange(1, 1, 1, 6).setFontWeight("bold"); sh.getRange("A:A").setNumberFormat("@"); sh.getRange("C:C").setNumberFormat("@"); try { sh.hideSheet(); } catch (e) {} }
  return sh;
}
var DMEM_MEMO_ = null;
function dmemAll_() {           // { id: { n: nickname, r: [roleIds], j: "yyyy-mm-dd", t: checkedMs, g: 1 if they left the server } }
  if (DMEM_MEMO_) return DMEM_MEMO_;
  const cache = CacheService.getScriptCache(), hit = cache.get("dmem");
  if (hit) { try { return (DMEM_MEMO_ = JSON.parse(hit)); } catch (e) {} }
  const out = {}; const sh = ss_().getSheetByName(DMEM_SHEET_);
  if (sh && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues().forEach(r => { const id = str_(r[0]).replace(/^'/, ""); if (!/^\d{15,21}$/.test(id)) return;
    out[id] = { n: str_(r[1]), r: str_(r[2]).split(",").map(x => x.trim()).filter(Boolean), j: str_(r[3]), t: isDate_(r[4]) ? r[4].getTime() : 0 }; if (str_(r[5]).toLowerCase() === "no") out[id].g = 1; });
  try { const js = JSON.stringify(out); if (js.length < 95000) cache.put("dmem", js, 21600); } catch (e) {}
  return (DMEM_MEMO_ = out);
}
function dmemWrite_(changes) {
  const ids = Object.keys(changes || {}); if (!ids.length) return;
  withLock_(() => {
    DMEM_MEMO_ = null; try { CacheService.getScriptCache().remove("dmem"); } catch (e) {}
    const cur = dmemAll_(); ids.forEach(id => { cur[id] = changes[id].g ? Object.assign({}, cur[id] || { r: [] }, { g: 1, t: changes[id].t }) : changes[id]; });
    const rows = Object.keys(cur).map(id => { const m = cur[id]; return ["'" + id, cellSafe_(m.n || ""), "'" + (m.r || []).join(","), m.j || "", m.t ? new Date(m.t) : "", m.g ? "No" : "Yes"]; });
    const sh = dmemSheet_(); if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 6).clearContent();
    if (rows.length) sh.getRange(2, 1, rows.length, 6).setValues(rows);
    DMEM_MEMO_ = null; try { CacheService.getScriptCache().remove("dmem"); } catch (e) {}
    return { ok: true };
  });
}
// ---- role map: which Discord role ID means which rank / division (admin confirms; the portal suggests) ----
//   settings.roleMap = { "<roleId>": { kind: "rank", rank: 3 } | { kind: "div", tab: <roster tab id>, name } | { kind: "lspd" } | { kind: "ignore" } }
function roleMap_() { return ((getConfig_().settings || {}).roleMap) || {}; }
function divTabs_() {           // the division rosters that restricted reports use (Admin -> Forms -> who can file)
  const seen = {}, out = []; getConfig_().forms.forEach(f => (f.accessTabs || []).forEach(t => { if (t && t.id != null && !seen[t.id]) { seen[t.id] = 1; out.push({ id: t.id, name: str_(t.name) }); } }));
  return out;
}
function hasDivRole_(discordId, tabId) {
  const map = roleMap_(), m = dmemAll_()[str_(discordId)]; if (!m || m.g) return false;
  return (m.r || []).some(r => map[r] && map[r].kind === "div" && String(map[r].tab) === String(tabId));
}
function roleSuggest_() {
  const mem = dmemAll_(), map = roleMap_(), dc = dutyCfg_(), people = promoPeople_(), byId = {}; people.forEach(o => byId[o.id] = o);
  const ids = Object.keys(mem).filter(id => !mem[id].g), tabs = divTabs_(), tabSets = {};
  tabs.forEach(t => { const set = {}; tabIds_(t.id, false).forEach(x => set[x] = 1); tabSets[t.id] = set; });
  const holders = {}; ids.forEach(id => (mem[id].r || []).forEach(r => (holders[r] = holders[r] || []).push(id)));
  const onRoster = ids.filter(id => byId[id]).length;
  return Object.keys(holders).map(rid => {
    const H = holders[rid], n = H.length, row = { id: rid, holders: n, map: map[rid] || null, sample: H.slice(0, 4).map(id => { const o = byId[id]; return o ? (o.callsign ? o.callsign + " " : "") + o.name : (mem[id].n || id); }) };
    if (rid === dc.roleId) { row.special = "On Duty"; return row; }
    if (rid === dc.sopRoleId) { row.special = "SOP Certified"; return row; }
    let best = null;
    const rk = {}; H.forEach(id => { const o = byId[id]; if (o && o.idx >= 0) rk[o.idx] = (rk[o.idx] || 0) + 1; });
    Object.keys(rk).forEach(k => { const hit = rk[k], score = hit / n; if (hit >= 2 && score >= 0.7 && (!best || score > best.score)) best = { kind: "rank", rank: Number(k), score: score, why: hit + " of " + n + " holders are " + RANKS_[k] + " on the roster" }; });
    tabs.forEach(t => { const hit = H.filter(id => tabSets[t.id][id]).length, score = hit / n; if (hit >= 2 && score >= 0.7 && (!best || score > best.score + 0.05)) best = { kind: "div", tab: t.id, name: t.name, score: score, why: hit + " of " + n + " holders are on " + t.name }; });
    if (onRoster >= 5 && n >= onRoster * 0.8) { const hit = H.filter(id => byId[id]).length; if (!best || n > 15) best = { kind: "lspd", score: hit / n, why: "held by " + n + " of " + ids.length + " connected officers" }; }
    row.suggest = best; return row;
  }).sort((a, b) => b.holders - a.holders);
}
// ---- roster vs Discord audit ----
function discordAudit_() {
  const mem = dmemAll_(), map = roleMap_(), people = promoPeople_(), tabs = divTabs_(), tabSets = {}, tabName = {};
  tabs.forEach(t => { const set = {}; tabIds_(t.id, false).forEach(x => set[x] = 1); tabSets[t.id] = set; tabName[t.id] = t.name; });
  const rankRoles = Object.keys(map).filter(r => map[r].kind === "rank"), divRoles = Object.keys(map).filter(r => map[r].kind === "div"), lspdRoles = Object.keys(map).filter(r => map[r].kind === "lspd");
  const issues = [], notConnected = [], seen = {};
  people.forEach(o => {
    seen[o.id] = 1; const m = mem[o.id], who = { id: o.id, callsign: o.callsign, name: o.name, rank: o.rank };
    if (!m) { notConnected.push(who); return; }
    const p = [];
    if (m.g) p.push("Not in the LSPD Discord any more");
    else {
      const R = m.r || [];
      if (lspdRoles.length && !lspdRoles.some(r => R.indexOf(r) !== -1)) p.push("Missing the LSPD role in Discord");
      if (rankRoles.length && o.idx >= 0 && !o.trainee) {
        const held = rankRoles.filter(r => R.indexOf(r) !== -1).map(r => map[r].rank), mapped = rankRoles.some(r => map[r].rank === o.idx);
        if (held.indexOf(o.idx) === -1 && (held.length || mapped)) p.push("Roster: " + RANKS_[o.idx] + " · Discord: " + (held.length ? held.map(i => RANKS_[i]).join(", ") : "no rank role"));
      }
      divRoles.forEach(r => { const t = map[r].tab, has = R.indexOf(r) !== -1, on = !!(tabSets[t] && tabSets[t][o.id]), nm = str_(tabName[t] || map[r].name || "division").replace(/\s*-?\s*roster\s*$/i, "").trim() || "division";
        if (has && !on) p.push("Has the " + nm + " role, not on the " + nm + " roster");
        if (!has && on) p.push("On the " + nm + " roster, no " + nm + " role in Discord"); });
    }
    if (p.length) issues.push(Object.assign(who, { problems: p, nick: m.n || "" }));
  });
  Object.keys(mem).forEach(id => { if (seen[id] || mem[id].g) return; const R = mem[id].r || [];
    if (lspdRoles.some(r => R.indexOf(r) !== -1) || rankRoles.some(r => R.indexOf(r) !== -1)) issues.push({ id: id, callsign: "", name: mem[id].n || id, rank: "", nick: mem[id].n || "", problems: ["Has LSPD roles in Discord but isn't on the roster"] }); });
  return { issues: issues, notConnected: notConnected, connected: Object.keys(mem).length, rosterCount: people.length, mapped: { rank: rankRoles.length, div: divRoles.length, lspd: lspdRoles.length } };
}
// ---- an officer's own duty time: last shift, this week, the last 14 days (from the Duty Log) ----
function dutySums_() {
  const cache = CacheService.getScriptCache(), hit = cache.get("duty_sum");
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = {}, sh = ss_().getSheetByName(DUTY_SHEET_), since = Date.now() - 35 * 864e5;
  if (sh && sh.getLastRow() > 1) { const from = Math.max(2, sh.getLastRow() - 4000 + 1);
    const ms = v => isDate_(v) ? v.getTime() : new Date(str_(v).replace(" ", "T")).getTime();    // the sheet turns "yyyy-MM-dd HH:mm" into a date
    sh.getRange(from, 1, sh.getLastRow() - from + 1, 7).getValues().forEach(r => {
      const id = str_(r[3]).replace(/^'/, ""), st = ms(r[4]), en = ms(r[5]), min = Number(r[6]) || 0;
      if (!id || isNaN(st) || st < since) return; (out[id] = out[id] || []).push([st, en, min]); }); }
  try { const js = JSON.stringify(out); if (js.length < 95000) cache.put("duty_sum", js, 3600); } catch (e) {}
  return out;
}
function dutyMine_(id, cur) {
  const s = (getConfig_().settings || {}), g = s.duty || {}, goalH = Number(g.goalHours) || 8, goalD = Number(g.goalDays) || 14, now = Date.now();
  const L = (dutySums_()[id] || []).slice().sort((a, b) => b[0] - a[0]), ws = (s.hours || {}).weekStart, wk0 = parseYmd_(weekOf_(new Date(), ws == null ? 1 : ws)); wk0.setHours(0, 0, 0, 0);
  const sum = from => L.filter(x => x[0] >= from).reduce((t, x) => t + x[2], 0), live = cur ? Math.round((now - cur[0]) / 60000) : 0;
  return { last: L[0] ? { start: L[0][0], end: L[0][1], minutes: L[0][2] } : null, week: sum(wk0.getTime()) + live, window: sum(now - goalD * 864e5) + live, live: live, goalMinutes: goalH * 60, goalDays: goalD };
}
// who's on duty right now (for the MDT and admin)
// on-duty lists: highest rank first, then callsign order (L-401 before L-402)
function dutyOrder_(a, b) { const n = c => { const m = /(\d+)/.exec(str_(c)); return m ? Number(m[1]) : 1e9; }; return ((b.ri == null ? -1 : b.ri) - (a.ri == null ? -1 : a.ri)) || (n(a.callsign) - n(b.callsign)); }
function dpOnDuty_() {
  const DS = dpState_(), now = Date.now(); if (!DS.full || now - DS.full > 25 * 60e3) return null;
  const c = CacheService.getScriptCache(), hit = c.get("dp_onduty"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const sh = ss_().getSheetByName(DP_OFF_); if (!sh || sh.getLastRow() < 2) return null;
  const list = sh.getRange(2, 1, sh.getLastRow() - 1, 8).getValues().filter(r => /on duty/i.test(str_(r[3]))).map(r => {
    const raw = str_(r[2]), parts = raw.split("|").map(x => x.trim()), cs = /^[A-Z]{1,4}-?\d{1,5}$/i.test(parts[0] || "") ? parts[0] : callsignIn_(raw) || "";
    const mid = parts.length >= 2 ? parts[1] : raw, m = /^([A-Z]{2,5})\s+(.+)$/.exec(mid), id = str_(r[1]).replace(/^'/, "");
    const w = id ? (dutyWho_(id) || {}) : {}, rank = w.rank || (m ? m[1] : ""), ri = rankIndex_(rank);
    const since = isDate_(r[6]) ? r[6].getTime() : (isDate_(r[7]) ? r[7].getTime() : now);
    return { id: id, name: w.name || (m ? m[2] : mid), callsign: w.callsign || cs, rank: rank, ri: ri, sup: ri >= 4, since: since, minutes: Math.max(0, Math.round((now - since) / 60000)) };
  }).sort(dutyOrder_);
  const out = { on: true, src: "dp", every: 10, checkedAt: DS.full, list: list, supervisors: list.filter(o => o.sup).length };
  try { c.put("dp_onduty", JSON.stringify(out), 60); } catch (e) {}
  return out;
}
function dutyBoard_() {
  try { const dp = dpOnDuty_(); if (dp) return dp; } catch (e) {}
  const cfg = dutyCfg_(); if (!cfg.on || !cfg.roleId) return null;
  const state = dutyState_(), now = Date.now();
  let last = {}; try { last = JSON.parse(PROPS_.getProperty("DUTY_LAST") || "{}"); } catch (e) {}
  const list = Object.keys(state).map(id => { const w = dutyWho_(id), ri = rankIndex_(w.rank);
      return { id: id, name: w.name, callsign: w.callsign, rank: w.rank, ri: ri, sup: ri >= 4, since: state[id][0], minutes: Math.round((now - state[id][0]) / 60000) }; })
    .sort(dutyOrder_);
  return { on: true, every: DUTY_EVERY_MIN_, checkedAt: last.t || 0, list: list, supervisors: list.filter(o => o.sup).length };
}
function officerHome_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  mark_("session"); const person = rosterPerson_(acct.id); mark_("roster"); const prof = acctProfile_(acct); mark_("profile"); const s = getConfig_().settings || {};
  const out = { ok: true, profile: prof, sop: str_(s.sopUrl) || SOP_URL_DEFAULT_ };
  out.paths = myPaths_(person); mark_("paths");
  out.fleet = fleetFor_(person && person.rank, person && person.onboarding); mark_("fleet");
  out.board = mdtBoard_(acct, prof, person); mark_("board");
  out.forms = myForms_(acct, prof); mark_("forms");
  out.ladder = (() => { try { return promoReqParse_(false); } catch (e) { return null; } })(); mark_("ladder");
  out.promoMe = promoMine_(acct); mark_("promo");
  try { const A = pbAccess_(acct); out.pb = A.view ? { hc: A.hc, nominate: A.nominate, editor: A.editor } : null; } catch (e) { out.pb = null; }
  out.cdOwner = cdOwner_(acct);
  try { out.ftoLb = lbCanView_(acct); } catch (e) { out.ftoLb = false; }
  try { out.myDivs = myDivisions_(acct.id); } catch (e) { out.myDivs = []; }
  // suspended / not cleared to activate in any of their divisions (fresh from the division records)
  try { const E = out.myDivs.length ? discAll_() : []; out.duties = out.myDivs.map(m => { const x = dutyOf_(E.filter(y => y.div === m.id), acct.id);
    return x ? { div: m.id, name: m.name, color: m.color, lvl: x.lvl, label: x.label, until: x.until, reason: x.reason } : null; }).filter(Boolean); } catch (e) { out.duties = []; }
  try { out.notif = { unread: notifUnread_(acct.id) }; } catch (e) { out.notif = { unread: 0 }; }
  out.race = officerRace_(acct); mark_("race");
  try { const b = dutyBoard_(); if (b) { const cur = dutyState_()[acct.id]; b.linked = dlinkHas_(acct.id); b.me = b.src === "dp" ? b.list.some(o => o.id === acct.id) : !!cur; b.mine = dutyMine_(acct.id, cur); out.duty = b; } } catch (e) {} mark_("duty");
  return out;
}

// =====================================================================
// SIGN-IN VOICE: ElevenLabs clips, stitched in the browser
//   "Good morning," + "Sergeant Duzen." + "You're signed on."
// The greeting and closing are recorded once for everyone; each officer's rank + last name is
// recorded once and reused, and only recorded again when the rank (or the spoken name) changes.
// Clips live in the "Voice Clips" tab (small MP3s as text), with a cache in front.
// =====================================================================
const VOICE_SHEET_ = "Voice Clips", VOICE_MODELS_ = ["eleven_multilingual_v2", "eleven_flash_v2_5"];
const VOICE_GREET_ = { morning: "Good morning.", afternoon: "Good afternoon.", evening: "Good evening." };   // full sentences: the model finishes every word
const VOICE_CLOSE_ = "You're signed on.";
const VOICE_ERR_ = { v: "" };
function voiceCfg_() {
  return { key: PROPS_.getProperty("ELEVEN_KEY") || "", voice: PROPS_.getProperty("ELEVEN_VOICE") || "", voiceName: PROPS_.getProperty("ELEVEN_VOICE_NAME") || "",
    model: PROPS_.getProperty("ELEVEN_MODEL") || VOICE_MODELS_[0], on: PROPS_.getProperty("ELEVEN_ON") === "1" };
}
function voiceStatus_() { const c = voiceCfg_(); return { hasKey: !!c.key, voiceId: c.voice, voiceName: c.voiceName, model: c.model, enabled: c.on && !!c.key && !!c.voice, models: VOICE_MODELS_ }; }
// roster rank -> how you'd address them ("Police Officer II" -> "Officer"); same rules as the sign-on page
function voiceTitle_(rank) {
  // full words and the usual roster abbreviations (Sgt., Cpl, Lt, SSgt, PO II…); the most senior match wins
  const r = " " + str_(rank).toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim() + " ";
  if (!r.trim()) return "";
  const T = [[/ (sergeant major|sgt ?maj|sgm|sgtmaj) /, "Sergeant Major"], [/ (assistant chief|asst chief|aoc|a c o p) /, "Assistant Chief"], [/ (deputy chief|dep chief|doc) /, "Deputy Chief"],
    [/ (division chief|div chief) /, "Division Chief"], [/ (chief|cop) /, "Chief"], [/ (commander|cmdr|cdr) /, "Commander"], [/ (major|maj) /, "Major"], [/ (captain|capt|cpt) /, "Captain"],
    [/ (lieutenant|lieut|lt|1st lt|2nd lt) /, "Lieutenant"], [/ (staff sergeant|staff sgt|ssgt|s sgt) /, "Staff Sergeant"], [/ (sergeant|sgt) /, "Sergeant"],
    [/ (corporal|cpl) /, "Corporal"], [/ (detective|det) /, "Detective"],
    [/ (officer|ofc|off|po|po ?i+|po ?[123]|recruit|cadet|trainee|probationary|probie|rookie) /, "Officer"]];
  for (let i = 0; i < T.length; i++) if (T[i][0].test(r)) return T[i][1];
  // plural section headings ("SERGEANTS", "CORPORALS")
  const pl = r.replace(/s /g, " ");
  if (pl !== r) for (let i = 0; i < T.length; i++) if (T[i][0].test(pl)) return T[i][1];
  return "";
}
function voiceTitleFor_(person) {
  if (!person) return "";
  if (person.onboarding) return "Probationary Officer";     // everyone on the LSPD Onboarding Roster
  return voiceTitle_(person.rank) || voiceTitle_(person.section);
}
function voiceLast_(n) {
  n = cleanName_(n).replace(/["“”'(\[].*?["“”')\]]/g, " ").trim();
  if (n.indexOf(",") > 0) return n.split(",")[0].trim().split(/\s+/).pop();
  const parts = n.split(/\s+/).filter(w => !/^(jr|sr|ii|iii|iv)\.?$/i.test(w) && !/^[A-Za-z]\.?$/.test(w));
  return parts.length ? parts[parts.length - 1] : n;
}
// what the voice says for this officer: "Sergeant Duzen." (Say Name As replaces the last name)
function voiceNameText_(acct, person) {
  const name = (person && person.name) || acct.name || acct.username || "";
  const last = str_(acct.sayAs) || voiceLast_(name);
  return ((str_(acct.rankAs) || voiceTitleFor_(person) || "Officer") + (last ? " " + last : "")).replace(/[^A-Za-z0-9 '\-]/g, "").trim() + ".";
}
const VOICE_RECIPE_ = "r3";             // bump when the recording settings change, so clips are recorded again
function voiceHash_(s) { s = VOICE_RECIPE_ + "|" + s; return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8).slice(0, 9).map(b => ((b + 256) % 256).toString(16).padStart(2, "0")).join(""); }
// a clip = what to say + the words around it (ElevenLabs uses them so the pieces flow as one sentence)
function voiceKey_(kind, when) {
  const c = voiceCfg_();
  if (kind === "greet") { const t = VOICE_GREET_[when] || VOICE_GREET_.evening; return { key: "g" + voiceHash_(c.voice + "|" + c.model + "|" + t), text: t }; }
  return { key: "c" + voiceHash_(c.voice + "|" + c.model + "|" + VOICE_CLOSE_), text: VOICE_CLOSE_ };
}
function voiceNameKey_(text) { const c = voiceCfg_(); return { key: "n" + voiceHash_(c.voice + "|" + c.model + "|" + text), text: text }; }   // recorded on its own, like the others
function voiceSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(VOICE_SHEET_);
  if (!sh) { sh = ss.insertSheet(VOICE_SHEET_); sh.appendRow(["Key", "Says", "Voice", "Recorded", "Audio (MP3, base64)"]); sh.setFrozenRows(1); sh.getRange(1, 1, 1, 5).setFontWeight("bold"); }
  return sh;
}
function voiceFind_(key) {
  const sh = voiceSheet_(), last = sh.getLastRow(); if (last < 2) return null;
  const keys = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < keys.length; i++) if (str_(keys[i][0]) === key) return { row: i + 2, b64: str_(sh.getRange(i + 2, 5).getValue()) };
  return null;
}
function eleven_(clip) {
  const c = voiceCfg_(); VOICE_ERR_.v = "";
  // steady, identical settings + a fixed seed so every clip lands on the same pitch and tone (they're joined in the browser)
  const body = { text: clip.text, model_id: c.model, seed: 4242, voice_settings: { stability: 0.8, similarity_boost: 0.8, style: 0, use_speaker_boost: true, speed: 1 } };
  if (clip.prev) body.previous_text = clip.prev;
  if (clip.next) body.next_text = clip.next;
  const r = UrlFetchApp.fetch("https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(c.voice) + "?output_format=mp3_22050_32",
    { method: "post", contentType: "application/json", headers: { "xi-api-key": c.key, Accept: "audio/mpeg" }, payload: JSON.stringify(body), muteHttpExceptions: true });
  const code = r.getResponseCode();
  if (code !== 200) {
    let msg = "", st = ""; try { const j = JSON.parse(r.getContentText()); st = str_(j.detail && j.detail.status); msg = (j.detail && j.detail.message) || j.message || ""; } catch (e) {}
    const why = (st ? "[" + st + "] " : "") + (msg || ""), quota = /quota_exceeded|insufficient|credits? (remaining|left)|character limit/i.test(why);
    VOICE_ERR_.v = (quota ? "ElevenLabs says this key is out of credits. If your account still has characters, the key itself may have a credit limit set (ElevenLabs → Developers → API Keys → edit the key)." : code === 401 ? "ElevenLabs refused the request." : "ElevenLabs error " + code + ".") + (why ? " ElevenLabs said: " + clip_(why, 300) : "");
    return "";
  }
  return Utilities.base64Encode(r.getBlob().getBytes());
}
// the clip's audio: cache -> sheet -> record it now (and keep it)
function voiceClip_(clip) {
  const cache = CacheService.getScriptCache(), ck = "vc_" + clip.key;
  const hit = cache.get(ck); if (hit) return hit;
  const f = voiceFind_(clip.key); if (f && f.b64) { try { cache.put(ck, f.b64, 21600); } catch (e) {} return f.b64; }
  const b64 = eleven_(clip); if (!b64) return "";
  withLock_(() => { if (!voiceFind_(clip.key)) voiceSheet_().appendRow([clip.key, clip.text, voiceCfg_().voiceName || voiceCfg_().voice, new Date(), b64]); return { ok: true }; });
  try { cache.put(ck, b64, 21600); } catch (e) {}
  return b64;
}
function voiceForget_(text) {
  const k = voiceNameKey_(text).key, f = voiceFind_(k);
  CacheService.getScriptCache().remove("vc_" + k);
  if (f) withLock_(() => { voiceSheet_().deleteRow(f.row); return { ok: true }; });
}
// signed-in device asks for its greeting; the browser keeps clips it already has (d.have)
function voiceForDevice_(d) {
  const c = voiceCfg_(); if (!c.on || !c.key || !c.voice) return { ok: true, on: false };
  const dv = offRead_(d.device, "DEV"); if (!dv) return { ok: false, error: "AUTH" };
  const acct = acctFind_(dv.id); if (!acct || acct.locked) return { ok: false, error: "AUTH" };
  const have = {}; (Array.isArray(d.have) ? d.have : []).slice(0, 60).forEach(k => { have[str_(k)] = 1; });
  const nk = voiceNameKey_(voiceNameText_(acct, rosterPerson_(acct.id))), ck = voiceKey_("close");
  const plan = { greet: {}, name: nk.key, close: ck.key, says: nk.text }, audio = {}, need = [ck, nk];
  Object.keys(VOICE_GREET_).forEach(w => { const k = voiceKey_("greet", w); plan.greet[w] = k.key; need.push(k); });
  for (let i = 0; i < need.length; i++) { if (have[need[i].key]) continue; const b = voiceClip_(need[i]); if (!b) return { ok: true, on: false, error: VOICE_ERR_.v }; audio[need[i].key] = b; }
  return { ok: true, on: true, plan: plan, audio: audio };
}
function voiceUsage_() {
  const c = voiceCfg_(); if (!c.key) return null;
  try { const r = UrlFetchApp.fetch("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": c.key }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) return null; const j = JSON.parse(r.getContentText());
    return { used: Number(j.character_count) || 0, limit: Number(j.character_limit) || 0, resets: j.next_character_count_reset_unix ? new Date(j.next_character_count_reset_unix * 1000).toISOString() : "", tier: str_(j.tier) };
  } catch (e) { return null; }
}
function voiceVoices_() {
  const c = voiceCfg_(); if (!c.key) throw new Error("Paste the ElevenLabs API key first.");
  const r = UrlFetchApp.fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": c.key }, muteHttpExceptions: true });
  if (r.getResponseCode() === 401) throw new Error("ElevenLabs refused the API key. Make sure the key has Voices (read) access.");
  if (r.getResponseCode() !== 200) throw new Error("ElevenLabs error " + r.getResponseCode() + ".");
  const voices = (JSON.parse(r.getContentText()).voices || []).map(v => ({ id: str_(v.voice_id), name: str_(v.name), preview: str_(v.preview_url), premade: str_(v.category) === "premade", category: str_(v.category),
    about: [v.labels && v.labels.gender, v.labels && v.labels.accent, v.labels && (v.labels.description || v.labels.descriptive), v.labels && (v.labels.use_case || v.labels.use_case)].filter(Boolean).join(" · ") }));
  voices.sort((x, y) => (y.premade - x.premade) || x.name.localeCompare(y.name));
  return { voices: voices, usage: voiceUsage_(), voice: voiceStatus_() };
}

// =====================================================================
// DISCORD HELPERS
// =====================================================================
function addListFields_(fields, name, lines) {
  if (!lines.length) { fields.push({ name: name, value: "*None recorded.*", inline: false }); return; }
  let buf = "", part = 0;
  const flush = () => { fields.push({ name: clip_(part ? name + " (cont.)" : name, 256), value: buf, inline: false }); part++; buf = ""; };
  lines.forEach(line => {
    line = clip_(line, 1000);
    if (buf && buf.length + 1 + line.length > 1024) flush();
    buf += (buf ? "\n" : "") + line;
  });
  if (buf) flush();
}

function packEmbeds_(fields, title, color, description, extras) {
  const out = [];
  let cur = Object.assign({ title: title, color: color }, description ? { description: clip_(description, 4096) } : {}, extras || {}, { fields: [] });
  let size = title.length + (cur.description || "").length + ((cur.footer && cur.footer.text) || "").length;
  fields.forEach(f => {
    const fs = f.name.length + f.value.length;
    if (cur.fields.length >= 25 || size + fs > 5800) {
      out.push(cur);
      cur = { title: clip_(title + " (cont.)", 256), color: color, fields: [] };
      size = cur.title.length;
    }
    cur.fields.push(f); size += fs;
  });
  out.push(cur);
  return out;
}

function chunk_(text, max) {
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.substring(0, cut));
    rest = rest.substring(cut).replace(/^\s+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

// ---- pictures sent with a report (web-link boxes with "upload": true) ----
// The page sends them as d.pics [{ f: fieldId, d: base64 JPEG }]. They are posted right under the report through the
// form's own webhook; the sheet and My reports only keep "2 pictures attached".
const PIC_MARK_ = /^\d{1,2} pictures? attached$/;
function picPrep_(fields, values, d, editing) {
  const pics = [], count = {};
  const list = Array.isArray(d.pics) ? d.pics : [];
  if (list.length > 10) return { error: "A report can carry up to 10 pictures." };
  for (const p of list) {
    const f = fields.find(x => x.id === str_(p && p.f) && x.type === "link" && x.upload), b64 = p && typeof p.d === "string" ? p.d : "";
    if (!f) continue;                                                             // a box that isn't part of this report type
    if (!b64 || b64.length > 1500000) return { error: "One of the pictures is too big. Remove it and paste it again." };
    let bytes; try { bytes = Utilities.base64Decode(b64); } catch (e) { return { error: "One of the pictures didn't come through. Remove it and paste it again." }; }
    if ((bytes[0] & 255) !== 0xFF || (bytes[1] & 255) !== 0xD8) return { error: "Only pictures can be attached." };
    count[f.id] = (count[f.id] || 0) + 1;
    pics.push({ label: cleanLabel_(f.label || f.id), n: count[f.id], blob: Utilities.newBlob(bytes, "image/jpeg", "picture-" + (pics.length + 1) + ".jpg") });
  }
  fields.forEach(f => {                                                           // the count is only believed when the pictures are really here (or went out earlier)
    if (f.type !== "link" || !f.upload) return;
    if (PIC_MARK_.test(str_(values[f.id])) && !editing && !count[f.id]) values[f.id] = "";
    if (count[f.id] && !str_(values[f.id])) values[f.id] = count[f.id] + (count[f.id] === 1 ? " picture" : " pictures") + " attached";
  });
  pics.forEach(p => { p.many = pics.filter(x => x.label === p.label).length > 1; });
  return { pics: pics };
}
function postPics_(url, threadId, pics, color, note) {   // { warning: "" when they all posted, sent: [{ m: message id, l: [labels] }] }
  const groups = []; let g = [], size = 0;                 // a few at a time, so one post never gets too big
  pics.forEach(p => { const n = p.blob.getBytes().length; if (g.length && (g.length >= 4 || size + n > 3500000)) { groups.push(g); g = []; size = 0; } g.push(p); size += n; });
  if (g.length) groups.push(g);
  let lost = 0, why = ""; const sent = [];
  groups.forEach((list, gi) => {
    const name = p => "📸 " + p.label + (p.many ? " " + p.n : ""), files = list.map(p => p.blob), text = gi === 0 && note ? clip_(note, 1000) : "";
    const send = body => { Utilities.sleep(400); try { return discordPost_(url, Object.assign({ allowed_mentions: { parse: [] } }, body), threadId, files); } catch (e) { return { ok: false, error: errMsg_(e) }; } };
    const cards = { embeds: list.map(p => ({ title: clip_(name(p), 256), color: color, image: { url: "attachment://" + p.blob.getName() } })) }; if (text) cards.content = text;
    let r = send(cards);
    if (!r.ok) { Utilities.sleep(1200); r = send(cards); }
    // Discord's answer shows what it kept: every card has to have come back with a real picture address
    if (r.ok && r.body && (r.body.embeds || []).filter(e => e.image && /^https?:/.test(str_(e.image.url))).length === list.length) { sent.push({ m: str_(r.body.id), l: list.map(p => p.label) }); return; }
    if (r.ok && r.body && r.body.id) { try { UrlFetchApp.fetch(url.split("?")[0] + "/messages/" + r.body.id + (threadId ? "?thread_id=" + threadId : ""), { method: "delete", muteHttpExceptions: true }); } catch (e) {} }   // take the empty cards back down
    r = send({ content: clip_((text ? text + "\n" : "") + list.map(name).join(" · "), 1900) });                      // second way: as plain attachments
    if (r.ok && r.body && (r.body.attachments || []).length >= list.length) { sent.push({ m: str_(r.body.id), l: list.map(p => p.label) }); return; }
    lost += list.length; why = r.ok ? "Discord took the post but not the picture" : r.error;
  });
  const warning = lost ? "the report posted, but " + (lost === 1 ? "a picture" : lost + " pictures") + " didn't. Add " + (lost === 1 ? "it" : "them") + " as a reply in Discord. (" + clip_(why, 160) + ")" : "";
  return { warning: warning, sent: sent };
}
// Fresh links to a report's pictures. Discord's picture links stop working after about a day, so they're looked up when the report is opened.
function reportPics_(r, data) {
  const list = data && Array.isArray(data.pics) ? data.pics.slice(0, 20) : []; if (!list.length) return [];
  const cache = CacheService.getScriptCache(), key = "rpics_" + r.id + "_" + list.map(x => str_(x.m).slice(-6)).join(""), hit = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const wh = webhookById_(r.webhookId); if (!wh) return [];
  const out = [], base = wh.url.split("?")[0], tq = r.threadId ? "?thread_id=" + r.threadId : "";
  list.forEach(x => { try {
    if (!/^\d{5,25}$/.test(str_(x.m))) return;
    const res = UrlFetchApp.fetch(base + "/messages/" + x.m + tq, { muteHttpExceptions: true }); if (res.getResponseCode() !== 200) return;
    const m = JSON.parse(res.getContentText()), urls = (m.embeds || []).map(e => e.image && e.image.url).concat((m.attachments || []).map(a => a.url)).filter(u => /^https:/.test(str_(u)));
    urls.filter((u, i) => urls.indexOf(u) === i).forEach((u, i) => out.push({ label: str_((x.l || [])[i]) || "Picture", url: u }));
  } catch (e) {} });
  if (out.length) { try { cache.put(key, JSON.stringify(out), 3600); } catch (e) {} }
  return out;
}

// The upload is put together by hand: Apps Script's own version of it reached Discord without the pictures.
function multipart_(payload, files) {
  const B = "----LSPD" + Utilities.getUuid().replace(/-/g, ""), NL = "\r\n", parts = [];
  const text = s => Utilities.newBlob(s).getBytes();
  const body = Object.assign({}, payload, { attachments: files.map((f, i) => ({ id: i, filename: f.getName() })) });
  parts.push(text("--" + B + NL + 'Content-Disposition: form-data; name="payload_json"' + NL + "Content-Type: application/json" + NL + NL + JSON.stringify(body) + NL));
  files.forEach((f, i) => {
    parts.push(text("--" + B + NL + 'Content-Disposition: form-data; name="files[' + i + ']"; filename="' + f.getName() + '"' + NL + "Content-Type: " + f.getContentType() + NL + NL), f.getBytes(), text(NL));
  });
  parts.push(text("--" + B + "--" + NL));
  const bytes = []; parts.forEach(p => { for (let i = 0; i < p.length; i++) bytes.push(p[i]); });
  return { contentType: "multipart/form-data; boundary=" + B, bytes: bytes };
}
function discordPost_(webhookUrl, payload, threadId, file) {
  let url = webhookUrl + (webhookUrl.indexOf("?") !== -1 ? "&" : "?") + "wait=true";
  if (threadId) url += "&thread_id=" + threadId;
  const opts = { method: "post", muteHttpExceptions: true };
  if (file) {
    const mp = multipart_(payload, [].concat(file)); opts.contentType = mp.contentType; opts.payload = mp.bytes;   // message + attachment(s) in one post
  } else {
    opts.contentType = "application/json";
    opts.payload = JSON.stringify(payload);
  }
  const res = UrlFetchApp.fetch(url, opts);
  const code = res.getResponseCode();
  if (code !== 200 && code !== 201 && code !== 204) return { ok: false, error: "Discord (" + code + "): " + clip_(res.getContentText(), 300) };
  let body = null;
  try { body = JSON.parse(res.getContentText()); } catch (e) {}
  return { ok: true, body: body };
}

// =====================================================================
// ADMIN ACCOUNTS + SESSIONS
// =====================================================================
function adminsSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(ADMINS_SHEET_);
  if (!sh) {
    sh = ss.insertSheet(ADMINS_SHEET_);
    sh.appendRow(["Username", "Role", "Salt", "Password Hash", "Created", "Last Login", "Signed Out"]);
    sh.setFrozenRows(1);
    sh.hideSheet();
  }
  return sh;
}
// the admin list is read on every admin request (to check the session), so it's kept in the cache
function adminsDirty_() { CacheService.getScriptCache().remove("admins_list"); }
function getAdmins_() {
  const cache = CacheService.getScriptCache(), hit = cache.get("admins_list");
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const list = readAdmins_().map(a => Object.assign({}, a, { created: isDate_(a.created) ? a.created.toISOString() : a.created || "", lastLogin: isDate_(a.lastLogin) ? a.lastLogin.toISOString() : a.lastLogin || "" }));
  try { cache.put("admins_list", JSON.stringify(list), 21600); } catch (e) {}
  return list;
}
function readAdmins_() {
  const data = adminsSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < data.length; i++) {
    if (!str_(data[i][0])) continue;
    out.push({ row: i + 1, username: str_(data[i][0]), role: str_(data[i][1]) || "admin", salt: str_(data[i][2]), hash: str_(data[i][3]), created: data[i][4], lastLogin: data[i][5],
      signedOut: data[i][6] instanceof Date ? data[i][6].getTime() : Number(data[i][6]) || 0 });
  }
  return out;
}
function findAdmin_(username) {
  const u = str_(username).toLowerCase();
  return getAdmins_().find(a => a.username.toLowerCase() === u) || null;
}
function hashPw_(pw, salt) {
  let h = salt + "|" + pw;
  for (let i = 0; i < 500; i++) {
    h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + "|" + salt, Utilities.Charset.UTF_8));
  }
  return h;
}
function checkPwRules_(pw) {
  if (String(pw || "").length < 8) throw new Error("Password must be at least 8 characters.");
}
function setAdmin_(username, password, role) {
  username = str_(username);
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new Error("Username: 3-32 letters, numbers, dot, dash or underscore.");
  checkPwRules_(password);
  if (role !== "owner" && role !== "admin" && role !== "leader") role = "admin";
  const salt = Utilities.getUuid();
  const hash = hashPw_(password, salt);
  const sh = adminsSheet_(), existing = findAdmin_(username);
  if (existing) { sh.getRange(existing.row, 2, 1, 3).setValues([[role, salt, hash]]); sh.getRange(existing.row, 7).setValue(Date.now()); }   // new password signs out every device
  else sh.appendRow([username, role, salt, hash, new Date(), ""]);
  adminsDirty_();
}

// Sessions are signed tokens (username|expires|issued + HMAC), so they survive cache resets and can last days ("keep me signed in").
// Signing out, or a password change, stamps "Signed Out" on the admin row, which ends every older token for that admin.
const REMEMBER_MS_ = 14 * 864e5, SHORT_MS_ = 12 * 3600e3;
function sessSecret_() {
  let k = PROPS_.getProperty("SESSION_SECRET");
  if (!k) { k = Utilities.getUuid() + Utilities.getUuid(); PROPS_.setProperty("SESSION_SECRET", k); }
  return k;
}
function sessSign_(payload) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, sessSecret_())).replace(/=+$/, ""); }
function newSession_(admin, remember) {
  const now = Date.now();
  const payload = Utilities.base64EncodeWebSafe(admin.username + "|" + (now + (remember ? REMEMBER_MS_ : SHORT_MS_)) + "|" + now, Utilities.Charset.UTF_8).replace(/=+$/, "");
  return payload + "." + sessSign_(payload);
}
function sessionAdmin_(token) {
  const t = str_(token);
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) {
    const parts = t.split(".");
    if (sessSign_(parts[0]) !== parts[1]) return null;
    let raw; try { raw = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0] + "===".slice((parts[0].length + 3) % 4))).getDataAsString(); } catch (e) { return null; }
    const bits = raw.split("|"), exp = Number(bits[1]), issued = Number(bits[2]);
    if (!(exp > Date.now())) return null;
    const admin = findAdmin_(bits[0]);
    if (!admin || (admin.signedOut && issued < admin.signedOut)) return null;
    return admin;
  }
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const cache = CacheService.getScriptCache();
  const username = cache.get("sess_" + token);
  if (!username) return null;
  const admin = findAdmin_(username);           // removed admins lose access immediately
  if (!admin) { cache.remove("sess_" + token); return null; }
  cache.put("sess_" + token, username, SESSION_SECONDS_); // sliding expiry
  return admin;
}

function logAdmin_(user, action, detail, when) {
  const ss = ss_();
  let sh = ss.getSheetByName(LOG_SHEET_);
  if (!sh) { sh = ss.insertSheet(LOG_SHEET_); sh.appendRow(["When", "Admin", "Action", "Detail"]); sh.setFrozenRows(1); }
  const at = when ? new Date(when) : new Date(), text = cellSafe_(clip_(detail || "", 1000));
  sh.appendRow([at, user, action, text]);
  const cache = CacheService.getScriptCache(), hit = cache.get("admin_log");   // keep the cached copy current
  if (hit) { try { const list = JSON.parse(hit); list.unshift({ when: at.toISOString(), user: user, action: action, detail: text }); list.sort((a, b) => String(b.when).localeCompare(String(a.when))); cache.put("admin_log", JSON.stringify(list.slice(0, 200)), 21600); } catch (e) { cache.remove("admin_log"); } }
}
function readLog_(n) {
  const cache = CacheService.getScriptCache(), pending = deferred_().map(x => ({ when: x.when, user: x.user, action: "login", detail: "" }));
  let list = null;
  const hit = cache.get("admin_log");
  if (hit) { try { list = JSON.parse(hit); } catch (e) {} }
  if (!list) {
    const sh = ss_().getSheetByName(LOG_SHEET_);
    if (!sh || sh.getLastRow() < 2) list = [];
    else {
      const count = Math.min(200, sh.getLastRow() - 1);
      list = sh.getRange(sh.getLastRow() - count + 1, 1, count, 4).getValues().reverse()
        .map(r => ({ when: isDate_(r[0]) ? r[0].toISOString() : String(r[0]), user: r[1], action: r[2], detail: r[3] }));
    }
    try { cache.put("admin_log", JSON.stringify(list), 21600); } catch (e) {}
  }
  return pending.concat(list).slice(0, n);
}
// sign-in bookkeeping waits in a small queue and is written by the next save or the 10-minute trigger
function deferred_() { try { return JSON.parse(CacheService.getScriptCache().get("defer_logins") || "[]"); } catch (e) { return []; } }
function deferLogin_(user) {
  const q = deferred_(); q.unshift({ user: user, when: new Date().toISOString() });
  CacheService.getScriptCache().put("defer_logins", JSON.stringify(q.slice(0, 100)), 21600);
}
function flushDeferred_() {
  const q = deferred_(); if (!q.length) return;
  CacheService.getScriptCache().remove("defer_logins");
  const sh = adminsSheet_(), admins = readAdmins_(), latest = {};
  q.slice().reverse().forEach(x => { logAdmin_(x.user, "login", "", x.when); latest[x.user.toLowerCase()] = x.when; });
  admins.forEach(a => { const w = latest[a.username.toLowerCase()]; if (w) sh.getRange(a.row, 6).setValue(new Date(w)); });
  adminsDirty_();
}

// =====================================================================
// ADMIN API
// =====================================================================
function allPayload_(me) {
  if (me.role === "leader") return { ok: true, me: { username: me.username, role: me.role }, backend: BACKEND_VERSION, leader: true, divisions: divList_() };
  const cfg = getConfig_(), missing = [], isOwner = me.role === "owner";
  try { ensureWarmTrigger_(); } catch (e) {}
  const rosters = rostersFor_(cfg.forms, { cacheOnly: true, missing: missing });   // instant; anything not cached loads after sign-in
  return {
    ok: true,
    me: { username: me.username, role: me.role },
    backend: BACKEND_VERSION,
    config: cfg,
    rosters: rosters, rostersMissing: missing,
    roster: (() => { try { return usesOldRoster_(cfg.forms) ? rosterForPickers_() : []; } catch (e) { return []; } })(),
    webhooks: maskWebhooks_(),
    admins: (isOwner ? getAdmins_() : getAdmins_().filter(x => x.username === me.username)).map(x => {
      const p = deferred_().find(q => q.user.toLowerCase() === x.username.toLowerCase());
      return { username: x.username, role: x.role, created: x.created ? new Date(x.created).toISOString() : "", lastLogin: p ? p.when : x.lastLogin ? new Date(x.lastLogin).toISOString() : "" };
    }),
    log: readLog_(200),
    snapshot: snapshotStatus_(),
    cidCommand: !!PROPS_.getProperty("CID_CMD_HASH")
  };
}
function handleAdmin_(d) {
  const a = d.action;

  if (a === "login") {
    const username = str_(d.username), cache = CacheService.getScriptCache();
    const failKey = "fail_" + username.toLowerCase();
    const fails = Number(cache.get(failKey) || 0);
    if (fails >= MAX_LOGIN_FAILS_) return { ok: false, error: "Too many failed attempts. Try again in 15 minutes." };
    const admin = findAdmin_(username);
    if (!admin || hashPw_(String(d.password || ""), admin.salt) !== admin.hash) {
      cache.put(failKey, String(fails + 1), 900);
      return { ok: false, error: "Wrong username or password." };
    }
    cache.remove(failKey);
    deferLogin_(admin.username);                         // "last login" + activity line are written later, so signing in is quick
    admin.lastLogin = new Date().toISOString();
    return Object.assign(allPayload_(admin), { ok: true, token: newSession_(admin, d.remember !== false) });   // one trip: sign in + load the portal
  }

  if (/^cid(Mine|List|Review)$/.test(a)) return cidHandle_(d);
  if (a === "divMine") return divMine_(d);
  if (a === "myReportOpen") return myReportOpen_(d);
  if (/^acct(DiscordUrl|Discord|SetPin|Pin|Me|Out)$/.test(a)) return acctHandle_(d);
  if (a === "acctVoice") return voiceForDevice_(d);
  if (a === "officerHome") return officerHome_(d);
  if (a === "promoBoard" || a === "promoCheck") return promoTrack_(d);
  if (/^pb(Board|Nominate|Remove|Approve|Check|Rules|DiscordDone|DiscordRetry|DpPush|AnnTest|DpRetry|Preview|Push|SyncKey|SyncKeys|SyncRevoke|PunRefresh)$/.test(a)) return pbHandle_(d);
  if (a === "dpSync") return dpSync_(d);
  if (a === "rbReport") return rbReport_(d);
  if (a === "dpCadets") return cdScanSave_(d);
  if (a === "dpIds") return idScanSave_(d);
  if (a === "dpJobs" || a === "dpJob") return dpJobsApi_(d);
  if (/^ob(Board|Add|Unlist|Preview|Push|TestDm)$/.test(a)) return obHandle_(d);
  if (/^cd(Board|Scan|Apply)$/.test(a)) return cdHandle_(d);
  if (/^id(Board|Scan|Fix)$/.test(a)) return idHandle_(d);
  if (/^rq(Board|Check|Dms|Welcome|Accept|Deny)$/.test(a)) return rqHandle_(d);
  if (a === "builderLog") return builderLog_(d);
  if (/^unit(View|Kudos|Award|AwardBulk|AwardRemove|AwardsClear|Session|Join|SessionClose|CheckSave|CheckStart|CheckTake|CheckClose|CheckScores)$/.test(a) || a === "deptRoster" || a === "lbView" || a === "trainRec" || a === "signoffs" || a === "signOff") return unitAct_(d);
  if (a === "notifList" || a === "notifMark") { const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" }; return a === "notifList" ? notifList_(acct) : notifMark_(d, acct); }
  if (a === "mdtBriefPost" || a === "mdtBriefAck") return mdtBrief_(d);
  if (a === "recordsSearch") return recordsSearch_(d);
  if (a === "quickRef") return quickRef_(d);
  if (a === "mdtNoticePost" || a === "mdtNoticeClose") return mdtNotice_(d);

  if (d.session && (/^div(View|Report|Grade|Overview|Disc|DiscIssue|DiscRevoke|Remove|Gear|GearSave|GearDel|Slots|Move|Certs|CertSet|CertDef|People|Add)$/.test(a) || /^hq(Post|Ack|Reply|Pin|Delete|Goal)$/.test(a))) return divOfficer_(d);
  if (a === "myCerts") { const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" }; return myCerts_(acct); }
  if (a === "myDivision") { const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" }; return myDivision_(acct, str_(d.division)); }
  if (a === "gearMdt") { const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" }; return { ok: true, divisions: gearForMdt_() }; }

  const me = sessionAdmin_(d.token);
  if (!me) return { ok: false, error: "AUTH", message: "Your session expired. Please log in again." };
  const isOwner = me.role === "owner";
  const ownerOnly = () => { if (!isOwner) throw new Error("Only an owner can manage admin accounts."); };
  // division leaders: the Division Command page only (no forms, settings, webhooks or accounts)
  if (me.role === "leader" && !LEADER_ACTIONS_[a]) throw new Error("Division leader accounts can only use the Division Command page.");
  if (a === "divView") return divView_(d, me);
  if (a === "divOverview") return divOverview_(null, { username: me.username, role: me.role, key: "admin:" + me.username });
  if (/^hq(Post|Ack|Reply|Pin|Delete|Goal)$/.test(a)) { const hm = { username: me.username, role: me.role === "leader" ? "leader" : "admin", key: "admin:" + me.username }; const r = hqAct_(d, hm, me.role === "leader" ? [] : null); return r.ok ? divOverview_(null, hm) : r; }
  if (a === "divReport") return divReport_(d);
  if (a === "divGrade") return withLock_(() => divGrade_(d, me));
  if (/^div(Disc|DiscIssue|DiscRevoke|Remove|Gear|GearSave|GearDel|Slots|Move|Certs|CertSet|CertDef|People|Add)$/.test(a)) return divExtra_(d, { id: "", name: me.username, role: me.role === "leader" ? "leaderacct" : me.role });

  switch (a) {
    case "logout":
      CacheService.getScriptCache().remove("sess_" + d.token);
      if (d.everywhere) { adminsSheet_().getRange(me.row, 7).setValue(Date.now()); adminsDirty_(); }
      return { ok: true };

    case "getAll": return allPayload_(me);

    case "snapshotSetup": {      // owner pastes a GitHub token: the site then loads from its own copy
      ownerOnly();
      const tok = str_(d.githubToken), repo = str_(d.repo) || SNAP_REPO_DEFAULT_;
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Repository should look like owner/name.");
      if (tok) PROPS_.setProperty("GITHUB_TOKEN", tok);
      if (d.off) PROPS_.deleteProperty("GITHUB_TOKEN");
      PROPS_.setProperty("SNAP_REPO", repo);
      PROPS_.deleteProperty("SNAP_HASH"); PROPS_.deleteProperty("SNAP_SHA");
      logAdmin_(me.username, "fast loading", d.off ? "turned off" : "set up for " + repo);
      const r = d.off ? { ok: true } : publishSnapshot_(true);
      return { ok: r.ok, error: r.error, snapshot: snapshotStatus_() };
    }
    case "divImport": {         // put reports filed before Division Command existed into its log
      const r = divImport_();
      logAdmin_(me.username, "division logs", "imported " + r.added + " past reports");
      return Object.assign({ ok: true }, r);
    }
    case "previewPeople": {      // Admin → MDT Preview: everyone on the rosters, by rank
      if (["owner", "admin"].indexOf(me.role) === -1) return { ok: false, error: "Only an owner or admin can preview the MDT." };
      const accts = {}; acctAll_().forEach(a => accts[a.id] = a);
      const ppl = promoPeople_().map(o => { const a = accts[o.id]; return { id: o.id, callsign: o.callsign, name: o.name, rank: o.rank, idx: o.idx, trainee: !!o.trainee, acct: !!a, level: acctLevel_(a || {}, { trainee: o.trainee }) }; });
      return { ok: true, people: ppl, levels: LEVELS_.filter(l => l !== "owner") };
    }
    case "previewStart": {
      if (["owner", "admin"].indexOf(me.role) === -1) return { ok: false, error: "Only an owner or admin can preview the MDT." };
      const id = str_(d.discordId).replace(/\D/g, ""), lv = LEVELS_.indexOf(str_(d.level)) !== -1 && d.level !== "owner" ? str_(d.level) : "";
      if (!id) return { ok: false, error: "Pick an officer to preview." };
      logAdmin_(me.username, "MDT preview", "viewed the MDT as " + id + (lv ? " (" + lv + ")" : ""));
      return { ok: true, session: offToken_("PV", id + ":" + lv + ":" + me.username, 3600e3) };
    }
    case "acctList": return { ok: true, accounts: acctList_(), discord: discordStatus_(), voice: voiceStatus_(), signon: signonCfg_(), divisionList: divList_() };
    case "acctDivisions": {      // which divisions a Leader runs in Division Command
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can assign divisions.");
      const acct = acctFind_(d.discordId); if (!acct) throw new Error("Account not found.");
      const all = divList_().map(x => x.id), ids = (Array.isArray(d.divisions) ? d.divisions : []).map(str_).filter(id => all.indexOf(id) !== -1);
      withLock_(() => { acctSheet_().getRange(acct.row, 15).setValue(ids.join(", ")); return { ok: true }; });
      logAdmin_(me.username, "officer account", "divisions " + str_(d.discordId) + " -> " + (ids.join(", ") || "none"));
      return { ok: true, accounts: acctList_() };
    }
    case "signonSetup": {        // owner/admin: make the sign-on screen the front door
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      if (d.required && !signonCfg_().ready) throw new Error("Set up Sign in with Discord first, otherwise nobody could get in.");
      PROPS_.setProperty("SIGNON_REQUIRED", d.required ? "1" : ""); PROPS_.setProperty("SIGNON_PIN_EVERY", d.pinEvery ? "1" : "");
      logAdmin_(me.username, "sign-on screen", (d.required ? "required" : "off") + (d.pinEvery ? ", PIN every visit" : ""));
      return { ok: true, signon: signonCfg_() };
    }
    case "acctSayAs": case "voiceRedo": {      // how the voice says an officer's name / record their clip again
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change the sign-in voice.");
      const acct = acctFind_(d.discordId); if (!acct) throw new Error("Account not found.");
      if (a === "acctSayAs") withLock_(() => { const sh = acctSheet_(); sh.getRange(acct.row, 13).setValue(cellSafe_(clip_(str_(d.sayAs), 60)));
        if (d.rankAs != null) sh.getRange(acct.row, 14).setValue(cellSafe_(clip_(str_(d.rankAs).replace(/[^A-Za-z '\-]/g, "").trim(), 40))); return { ok: true }; });
      else voiceForget_(voiceNameText_(acct, rosterPerson_(acct.id)));
      logAdmin_(me.username, "sign-in voice", (a === "acctSayAs" ? "say name as '" + str_(d.sayAs) + "' for " : "re-record ") + str_(d.discordId));
      return { ok: true, accounts: acctList_() };
    }
    case "voiceSetup": {         // owner: ElevenLabs API key, voice and model
      ownerOnly();
      if (str_(d.apiKey)) PROPS_.setProperty("ELEVEN_KEY", str_(d.apiKey));
      if (d.voiceId != null) PROPS_.setProperty("ELEVEN_VOICE", str_(d.voiceId));
      if (d.voiceName != null) PROPS_.setProperty("ELEVEN_VOICE_NAME", clip_(str_(d.voiceName), 80));
      if (d.model != null) PROPS_.setProperty("ELEVEN_MODEL", VOICE_MODELS_.indexOf(str_(d.model)) !== -1 ? str_(d.model) : VOICE_MODELS_[0]);
      if (d.enabled != null) PROPS_.setProperty("ELEVEN_ON", d.enabled ? "1" : "");
      if (d.clear) ["ELEVEN_KEY", "ELEVEN_VOICE", "ELEVEN_VOICE_NAME", "ELEVEN_ON"].forEach(k => PROPS_.deleteProperty(k));
      logAdmin_(me.username, "sign-in voice", d.clear ? "removed" : "settings saved");
      return { ok: true, voice: voiceStatus_() };
    }
    case "fleetAdmin": {         // owner/admin: every vehicle and outfit read from the sheet, with photo links
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can manage Fleet & Uniforms.");
      const f = fleetParse_(!!d.fresh), s = getConfig_().settings || {};
      return { ok: true, fleet: f, photos: s.fleetPhotos || {}, sop: str_(s.sopUrl) || SOP_URL_DEFAULT_, ladder: (() => { try { return promoReqParse_(!!d.fresh); } catch (e) { return { tab: "", ranks: [], notes: [], error: errMsg_(e) }; } })() };
    }
    case "promoDocSet": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      const u = str_(d.url); if (u && !promoDocId_(u)) throw new Error("Paste the Google Doc's link (docs.google.com/document/d/…).");
      withLock_(() => { const cfg = getConfig_(); cfg.settings = cfg.settings || {}; cfg.settings.promoDocUrl = u; cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true }; });
      logAdmin_(me.username, "promotion guidelines doc", u || "(default)");
      try { CacheService.getScriptCache().remove("promoreq_v2"); } catch (e) {}
      return { ok: true, ladder: promoReqParse_(true) };
    }
    case "promoReqImport": {       // pull the current Promotion Guidelines doc into the portal so it can be edited here
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      const url = promoDocUrl_(), id = promoDocId_(url); if (!id) throw new Error("No Promotion Guidelines doc link is set to import from.");
      let parsed; try { parsed = promoParseLines_(promoLines_(id)); } catch (e) { throw new Error("Couldn't read the doc: " + errMsg_(e)); }
      withLock_(() => {
        const cfg = getConfig_(); cfg.settings = cfg.settings || {};
        cfg.settings.promoReq = { on: true, ranks: (parsed.ranks || []).map(r => ({ idx: r.idx, label: r.label, group: r.group, tig: r.tig, draft: r.draft, note: r.note, reqs: (r.reqs || []).map(q => ({ t: q.t, d: q.d, star: q.star })) })), notes: parsed.notes || [] };
        cfg.settings.promo = cfg.settings.promo || {}; cfg.settings.promo.on = false;   // retire the duplicate CPL→SGT program (programs system)
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true };
      });
      try { CacheService.getScriptCache().remove("promoreq_v2"); } catch (e) {} promoClearCache_(); snapshotSoon_();
      logAdmin_(me.username, "promotion requirements", "imported from doc into the portal");
      return { ok: true, ladder: promoReqParse_(true) };
    }
    case "promoReqSave": {          // save the edited requirements (keeps the officer board, auto-credit and sign-offs working)
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      withLock_(() => {
        const cfg = getConfig_(); cfg.settings = cfg.settings || {};
        const pr = cfg.settings.promoReq || { ranks: [], notes: [] }; pr.on = true;
        pr.ranks = (Array.isArray(d.ranks) ? d.ranks : []).map(r => ({ idx: Number(r.idx), label: clip_(str_(r.label), 80), group: clip_(str_(r.group || ""), 60), tig: Number(r.tig) || 0, draft: !!r.draft, note: clip_(str_(r.note || ""), 400),
          reqs: (Array.isArray(r.reqs) ? r.reqs : []).filter(q => str_(q.t)).map(q => ({ t: clip_(str_(q.t), 400), d: clip_(str_(q.d || ""), 900), star: !!q.star })) })).filter(r => !isNaN(r.idx) && r.idx >= 0);
        pr.notes = (Array.isArray(d.notes) ? d.notes : []).map(n => clip_(str_(n), 400)).filter(Boolean);
        cfg.settings.promoReq = pr; cfg.settings.promo = cfg.settings.promo || {}; cfg.settings.promo.on = false;
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true };
      });
      try { CacheService.getScriptCache().remove("promoreq_v2"); } catch (e) {} promoClearCache_(); snapshotSoon_();
      logAdmin_(me.username, "promotion requirements", "edited in the portal");
      return { ok: true, ladder: promoReqParse_(true) };
    }
    case "promoReqSource": {        // switch between the portal-edited requirements and the Google Doc
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      withLock_(() => {
        const cfg = getConfig_(); cfg.settings = cfg.settings || {};
        const pr = cfg.settings.promoReq || { ranks: [], notes: [] }; pr.on = !!d.portal; cfg.settings.promoReq = pr;
        cfg.settings.promo = cfg.settings.promo || {}; cfg.settings.promo.on = d.portal ? false : cfg.settings.promo.on;
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true };
      });
      try { CacheService.getScriptCache().remove("promoreq_v2"); } catch (e) {} promoClearCache_(); snapshotSoon_();
      return { ok: true, ladder: promoReqParse_(true) };
    }
    case "fleetPhoto": case "sopSet": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      return withLock_(() => {
        const cfg = getConfig_(); cfg.settings = cfg.settings || {};
        if (a === "sopSet") { const u = str_(d.url); if (u && !/^https:\/\//.test(u)) throw new Error("Use an https:// link."); cfg.settings.sopUrl = u; }
        else { const u = str_(d.url), k = str_(d.key); if (!k) throw new Error("Missing card."); if (u && !/^https:\/\//.test(u)) throw new Error("Use an https:// image link (imgur works well).");
          cfg.settings.fleetPhotos = cfg.settings.fleetPhotos || {}; if (u) cfg.settings.fleetPhotos[k] = clip_(u, 500); else delete cfg.settings.fleetPhotos[k]; }
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username);
        logAdmin_(me.username, a === "sopSet" ? "SOP link" : "fleet photo", a === "sopSet" ? str_(d.url) : str_(d.key));
        return { ok: true, photos: cfg.settings.fleetPhotos || {}, sop: str_(cfg.settings.sopUrl) || SOP_URL_DEFAULT_ };
      });
    }
    case "builderStatus": return { ok: true, builder: builderStatus_() };
    case "extrasStatus": return { ok: true, dm: { on: PROPS_.getProperty("DM_ON") === "1", hasToken: !!PROPS_.getProperty("BOT_TOKEN") }, digest: { on: PROPS_.getProperty("DIGEST_ON") === "1", hasHook: !!PROPS_.getProperty("DIGEST_WEBHOOK_URL") } };
    case "extrasSetup": {        // owner: weekly digest webhook/switch, Discord DM bot token/switch
      ownerOnly();
      if (d.digestHook != null && str_(d.digestHook)) { if (!/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\//.test(str_(d.digestHook))) throw new Error("That isn't a Discord webhook link."); PROPS_.setProperty("DIGEST_WEBHOOK_URL", str_(d.digestHook)); }
      if (d.digestOn != null) { PROPS_.setProperty("DIGEST_ON", d.digestOn ? "1" : ""); digestTrigger_(!!d.digestOn); }
      if (d.botToken != null && str_(d.botToken)) { PROPS_.setProperty("BOT_TOKEN", str_(d.botToken)); CacheService.getScriptCache().remove("bot_info"); }
      if (d.dmOn != null) PROPS_.setProperty("DM_ON", d.dmOn ? "1" : "");
      if (d.clearBot) { PROPS_.deleteProperty("BOT_TOKEN"); PROPS_.setProperty("DM_ON", ""); CacheService.getScriptCache().remove("bot_info"); }
      logAdmin_(me.username, "extras", "digest " + (PROPS_.getProperty("DIGEST_ON") ? "on" : "off") + " · DMs " + (PROPS_.getProperty("DM_ON") ? "on" : "off"));
      return { ok: true, dm: { on: PROPS_.getProperty("DM_ON") === "1", hasToken: !!PROPS_.getProperty("BOT_TOKEN") }, digest: { on: PROPS_.getProperty("DIGEST_ON") === "1", hasHook: !!PROPS_.getProperty("DIGEST_WEBHOOK_URL") } };
    }
    case "digestTest": { ownerOnly(); return digestPost_(true); }
    case "botInfo": { ownerOnly(); return botInfo_(!!d.fresh); }
    case "builderSetup": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      return builderSetup_(me, d.on == null ? null : !!d.on);
    }
    case "formAccess": {         // owner/admin: who can file a form (Permissions page)
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change permissions.");
      return withLock_(() => {
        const cfg = getConfig_(), f = cfg.forms.find(x => x.id === str_(d.formId)); if (!f) throw new Error("Form not found.");
        const lv = str_(d.minLevel); f.minLevel = ["officer", "fto", "leader", "command", "admin"].indexOf(lv) === -1 ? "" : lv;
        if (Array.isArray(d.accessTabs)) f.accessTabs = d.accessTabs.filter(t => t && !isNaN(Number(t.id))).slice(0, 12).map(t => ({ id: Number(t.id), name: clip_(str_(t.name), 100) }));
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username);
        logAdmin_(me.username, "permissions", f.title + " -> " + (f.minLevel || "everyone") + ((f.accessTabs || []).length ? " · " + f.accessTabs.map(t => t.name).join(", ") : ""));
        return { ok: true, config: cfg };
      });
    }
    case "voiceVoices": {        // owner: list the account's voices + characters used
      ownerOnly();
      return Object.assign({ ok: true }, voiceVoices_());
    }
    case "voiceTest": {          // owner/admin: hear "Good evening, Sergeant Duzen. You're signed on."
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can test the voice.");
      const c = voiceCfg_(); if (!c.key || !c.voice) throw new Error("Add the ElevenLabs API key and pick a voice first.");
      const nameText = clip_(str_(d.text) || "Sergeant Duzen", 60).replace(/[.!?]*$/, ".");
      const keys = [voiceKey_("greet", str_(d.when) || "evening"), voiceNameKey_(nameText), voiceKey_("close")];
      const audio = {}; keys.forEach(k => { const b = voiceClip_(k); if (!b) throw new Error(VOICE_ERR_.v || "ElevenLabs didn't return audio."); audio[k.key] = b; });
      return { ok: true, keys: keys.map(k => k.key), audio: audio, usage: voiceUsage_() };
    }
    case "acctReset": case "acctLock": case "acctSignOut": case "acctLevel": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can manage officer accounts.");
      const r = acctAdmin_(a, d, me); logAdmin_(me.username, "officer account", a.replace("acct", "") + " " + str_(d.discordId) + (d.level ? " -> " + d.level : "") + (d.locked != null ? " -> " + (d.locked ? "locked" : "unlocked") : ""));
      return r;
    }
    case "dutySetup": {          // On Duty role from the server's own bot -> automatic duty hours
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      const rid = str_(d.roleId), sid = str_(d.sopRoleId), bad = x => x && !/^\d{15,21}$/.test(x);
      if (bad(rid) || bad(sid)) throw new Error("A role ID is a long number (Discord Developer Mode → right-click the role → Copy Role ID).");
      if (d.on && !rid && !sid) throw new Error("Paste the On Duty role ID first.");
      if (d.on && !discordStatus_().guildId) throw new Error("Add the LSPD Discord server ID under Sign in with Discord first.");
      const r = withLock_(() => { const cfg = getConfig_(); cfg.settings = cfg.settings || {};
        cfg.settings.duty = { on: !!d.on, roleId: rid, roleName: clip_(str_(d.roleName), 40), sopRoleId: sid };
        cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true }; });
      if (!r.ok) return r;
      try { dutyTrigger_(!!d.on); } catch (e) { return { ok: true, duty: dutyAdmin_(), warn: "Saved, but Google hasn't approved the background timer yet. In Apps Script, run authorizeAll once and press Allow." }; }
      logAdmin_(me.username, "duty tracking", (d.on ? "on" : "off") + (rid ? " role " + rid : ""));
      return { ok: true, duty: dutyAdmin_() };
    }
    case "dutyAdmin": return { ok: true, duty: dutyAdmin_() };
    case "checkLock": {          // lock / unlock a knowledge check: locked ones only an admin or owner can archive
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can do this.");
      const hits = rows_("Knowledge Checks", CHECKS_).filter(y => (str_(d.id) && str_(y.r[0]) === str_(d.id)) || (str_(d.title) && str_(y.r[2]) === str_(d.title) && !(y.r[6] === true || str_(y.r[6]).toUpperCase() === "TRUE")));
      if (!hits.length) throw new Error("No open test with that name.");
      withLock_(() => { const sh = tab_("Knowledge Checks", CHECKS_); if (str_(sh.getRange(1, 9).getValue()) !== "Locked") sh.getRange(1, 9).setValue("Locked").setFontWeight("bold"); hits.forEach(y => sh.getRange(y.row, 9).setValue(!!d.locked)); return { ok: true }; });
      logAdmin_(me.username, "knowledge check", (d.locked ? "locked " : "unlocked ") + hits.map(y => str_(y.r[2])).join(", "));
      return { ok: true, count: hits.length };
    }
    case "checkImport": {        // a knowledge check with a question bank (Training tab); draw = questions per attempt
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can do this.");
      const qs = (Array.isArray(d.questions) ? d.questions : []).slice(0, 200).map(q => ({ q: clip_(str_(q.q), 300), options: (Array.isArray(q.options) ? q.options : []).map(o => clip_(str_(o), 160)).filter(Boolean).slice(0, 6), answer: Number(q.answer) || 0 }))
        .filter(q => q.q && q.options.length >= 2 && q.answer >= 0 && q.answer < q.options.length);
      if (!str_(d.title) || !qs.length) throw new Error("Give it a title and questions.");
      const old = rows_("Knowledge Checks", CHECKS_).filter(y => str_(y.r[2]) === str_(d.title) && !(y.r[6] === true || str_(y.r[6]).toUpperCase() === "TRUE"));
      if (d.replace) old.forEach(y => tab_("Knowledge Checks", CHECKS_).getRange(y.row, 7).setValue(true));   // close the old version
      const id = checkAdd_(clip_(str_(d.title), 100), clip_(str_(d.by) || "LSPD Training", 60), qs, d.pass, d.draw, !!d.locked);
      logAdmin_(me.username, "knowledge check", str_(d.title) + " · " + qs.length + " questions, " + (Number(d.draw) || "all") + " per attempt");
      return { ok: true, id: id, questions: qs.length };
    }
    case "roleMapAdmin": if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can see this."); return { ok: true, roles: roleSuggest_(), ranks: RANKS_, tabs: divTabs_(), connected: Object.keys(dmemAll_()).length };
    case "promoRolesAdmin": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can see this.");
      const out = { ok: true, ranks: RANKS_, abbr: PB_ABBR_, cfg: pbPromoRoles_(), roles: [], mapped: pbRankRoles_().byRank, hasToken: !!PROPS_.getProperty("BOT_TOKEN") };
      if (out.hasToken) { const g = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/roles"); if (g.c === 200 && g.j) out.roles = g.j.filter(r => str_(r.id) !== RQ_GUILD_).sort((a, b) => (b.position || 0) - (a.position || 0))
        .map(r => ({ id: str_(r.id), name: str_(r.name), color: Number(r.color) || 0, managed: !!r.managed })); else out.why = g.why; }
      return out;
    }
    case "promoRolesSave": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      const inp = d.cfg || {}, out = {}, ids = L => (Array.isArray(L) ? L : []).map(str_).filter(x => /^\d{15,21}$/.test(x)).filter((x, i, a) => a.indexOf(x) === i).slice(0, 25);
      Object.keys(inp).forEach(k => { const i = Number(k); if (!(i >= 0 && i < RANKS_.length)) return; const a = ids((inp[k] || {}).add), r = ids((inp[k] || {}).remove).filter(x => a.indexOf(x) === -1); if (a.length || r.length) out[i] = { add: a, remove: r }; });
      PROPS_.setProperty("PROMO_ROLES", JSON.stringify(out)); logAdmin_(me.username, "promotion roles", Object.keys(out).length + " ranks set");
      return { ok: true, cfg: out };
    }
    case "roleMapSave": {
      if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can change this.");
      const inMap = d.map || {}, out = {}, tabs = divTabs_();
      Object.keys(inMap).forEach(rid => { if (!/^\d{15,21}$/.test(rid)) return; const v = inMap[rid] || {};
        if (v.kind === "rank" && Number(v.rank) >= 0 && Number(v.rank) < RANKS_.length) out[rid] = { kind: "rank", rank: Number(v.rank) };
        else if (v.kind === "div") { const t = tabs.find(x => String(x.id) === String(v.tab)); if (t) out[rid] = { kind: "div", tab: t.id, name: t.name }; }
        else if (v.kind === "lspd" || v.kind === "ignore") out[rid] = { kind: v.kind }; });
      const r = withLock_(() => { const cfg = getConfig_(); cfg.settings = cfg.settings || {}; cfg.settings.roleMap = out; cfg.version = (Number(cfg.version) || 0) + 1; writeConfig_(cfg, me.username); return { ok: true }; });
      if (!r.ok) return r;
      logAdmin_(me.username, "Discord role map", Object.keys(out).length + " roles");
      return { ok: true, roles: roleSuggest_(), ranks: RANKS_, tabs: divTabs_(), connected: Object.keys(dmemAll_()).length };
    }
    case "discordAudit": if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can see this."); return Object.assign({ ok: true }, discordAudit_());
    case "dutyCheckNow": { if (["owner", "admin"].indexOf(me.role) === -1) throw new Error("Only an owner or admin can do this."); dutyPoll(); return { ok: true, duty: dutyAdmin_() }; }
    case "discordSetup": {       // owner pastes the Discord app's Client ID + Secret (sign in with Discord)
      ownerOnly();
      if (str_(d.clientId) && !/^\d{15,21}$/.test(str_(d.clientId))) throw new Error("The Client ID is the long number on the app's OAuth2 page.");
      if (str_(d.clientId)) PROPS_.setProperty("DISCORD_CLIENT_ID", str_(d.clientId));
      if (str_(d.clientSecret)) PROPS_.setProperty("DISCORD_CLIENT_SECRET", str_(d.clientSecret));
      PROPS_.setProperty("DISCORD_REDIRECT", str_(d.redirect));
      PROPS_.setProperty("DISCORD_GUILD", /^\d{15,21}$/.test(str_(d.guildId)) ? str_(d.guildId) : "");
      logAdmin_(me.username, "Discord sign-in", "settings saved");
      return { ok: true, discord: discordStatus_() };
    }
    case "cidSetPassword": {    // the CID Command review page password
      ownerOnly();
      const pw = String(d.password || "");
      if (pw.length < 6) throw new Error("Use at least 6 characters.");
      const salt = Utilities.getUuid();
      PROPS_.setProperty("CID_CMD_SALT", salt); PROPS_.setProperty("CID_CMD_HASH", hashPw_(pw, salt));
      logAdmin_(me.username, "CID command password", "changed");
      return { ok: true };
    }
    case "snapshotPublish": {
      const r = publishSnapshot_(true);
      return { ok: r.ok, error: r.error, snapshot: snapshotStatus_() };
    }

    case "saveConfig": {
      const cur = getConfig_();
      if (Number(d.baseVersion) !== Number(cur.version)) {
        return { ok: false, error: "CONFLICT", message: (cur.updatedBy || "Another admin") + " saved changes since you loaded the page. Reload to get their version (your unsaved edits will be lost)." };
      }
      const next = validateConfig_(d.config);
      CacheService.getScriptCache().remove("warm_trigger_ok");
      next.version = Number(cur.version) + 1;
      writeConfig_(next, me.username);
      CacheService.getScriptCache().removeAll(["portal_roster", "roster_calls2"]);
      const tabKeys = []; next.forms.forEach(f => (f.blocks || []).forEach(b => (b.fields || []).forEach(fd => { if (fd.rosterTabId != null && fd.rosterTabId !== "") tabKeys.push("roster_tab6_" + fd.rosterTabId); })));
      if (tabKeys.length) CacheService.getScriptCache().removeAll(tabKeys);
      promoClearCache_();                                  // progression setup may have changed
      divClearCache_();                                    // division setup may have changed
      logAdmin_(me.username, "save config", diffSummary_(cur, next));
      try { ensureWarmTrigger_(); } catch (e) {}
      snapshotSoon_();
      return { ok: true, config: next };
    }

    case "webhookSave": {
      const w = d.webhook || {};
      const name = clip_(str_(w.name), 60);
      if (!name) throw new Error("Give the webhook a name.");
      const kind = w.kind === "text" ? "text" : "forum";
      const list = getWebhooks_();
      let item = w.id ? list.find(x => x.id === w.id) : null;
      if (!item && w.id && LEGACY_WEBHOOK_KEYS_[w.id] && PROPS_.getProperty(LEGACY_WEBHOOK_KEYS_[w.id])) {
        item = { id: w.id, url: PROPS_.getProperty(LEGACY_WEBHOOK_KEYS_[w.id]) }; // adopt an old-setup webhook
        list.push(item);
      }
      const url = str_(w.url);
      if (!item && !url) throw new Error("Paste the webhook URL.");
      let channelInfo = "";
      if (url) {
        if (!WEBHOOK_RE_.test(url)) throw new Error("That isn't a Discord webhook URL (it should start with https://discord.com/api/webhooks/).");
        const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
        if (res.getResponseCode() !== 200) throw new Error("Discord rejected that webhook (" + res.getResponseCode() + "). It may have been deleted or regenerated.");
        channelInfo = JSON.parse(res.getContentText()).name || "";
      }
      if (!item) {
        let id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "webhook";
        let n = 2, base = id;
        while (list.some(x => x.id === id)) id = base + "-" + n++;
        item = { id: id };
        list.push(item);
      }
      item.name = name; item.kind = kind;
      if (url) item.url = url;
      saveWebhooks_(list);
      logAdmin_(me.username, w.id ? "edit webhook" : "add webhook", name + (url ? " (URL " + (w.id ? "replaced" : "set") + ")" : ""));
      return { ok: true, webhooks: maskWebhooks_(), discordName: channelInfo };
    }

    case "webhookDelete": {
      const cfg = getConfig_();
      const users = cfg.forms.filter(f => f.webhookId === d.id || (f.leaderboard && f.leaderboard.enabled && f.leaderboard.webhookId === d.id)).map(f => f.title);
      if (users.length) throw new Error("Still used by: " + users.join(", ") + ". Switch those forms to another webhook first.");
      const list = getWebhooks_().filter(x => x.id !== d.id);
      saveWebhooks_(list);
      if (LEGACY_WEBHOOK_KEYS_[d.id]) PROPS_.deleteProperty(LEGACY_WEBHOOK_KEYS_[d.id]);
      logAdmin_(me.username, "delete webhook", d.id);
      return { ok: true, webhooks: maskWebhooks_() };
    }

    case "webhookTest": {
      const w = webhookById_(d.id);
      if (!w) throw new Error("Webhook not found.");
      const res = UrlFetchApp.fetch(w.url, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) return { ok: true, valid: false, message: "Discord says this webhook is invalid (" + res.getResponseCode() + "). Replace its URL." };
      const info = JSON.parse(res.getContentText());
      if (d.send) {
        const p = { content: "✅ Test message from the LSPD Portal (sent by " + me.username + ").", allowed_mentions: { parse: [] } };
        if (w.kind !== "text") p.thread_name = "Portal webhook test";
        const r = discordPost_(w.url, p, null);
        if (!r.ok) return { ok: true, valid: true, message: "Webhook is valid, but the test post failed: " + r.error };
        logAdmin_(me.username, "test webhook", w.name);
        return { ok: true, valid: true, message: "Test message posted by \"" + info.name + "\"." };
      }
      return { ok: true, valid: true, message: "Valid: posts as \"" + info.name + "\"." };
    }

    case "rosterPreview": {
      callsignMap_(true);
      const r = getRosterTab_(d.tabId, true);
      return { ok: true, preview: r };
    }

    case "callsignTest": {
      const m = callsignMap_(true);
      return { ok: true, calls: m ? { count: m.count, tab: m.tab, error: m.error, sample: Object.keys(m.byId).slice(0, 5).map(k => m.byId[k]) } : null };
    }

    case "rosterTabs": {
      const r = (getConfig_().settings || {}).roster || {};
      const url = str_(d.url !== undefined ? d.url : r.url);
      let book;
      try { book = url ? SpreadsheetApp.openByUrl(url) : ss_(); }
      catch (e) { return { ok: false, error: "Couldn't open that sheet: " + errMsg_(e) }; }
      const system = [CONFIG_SHEET_, ADMINS_SHEET_, LOG_SHEET_, LB_SHEET_, HOURS_SHEET_, PROMO_SHEET_];
      const tabs = book.getSheets().filter(sh => url || system.indexOf(sh.getName()) === -1)
        .map(sh => ({ name: sh.getName(), id: sh.getSheetId(), hidden: sh.isSheetHidden(), rows: Math.max(0, sh.getLastRow() - 1) }));
      return { ok: true, book: book.getName(), tabs: tabs };
    }

    case "rosterTest": {
      const r = getRoster_(true);
      return { ok: true, roster: r, shown: rosterForPickers_().length };
    }

    case "leaderboardArchive": {   // post last month's (or this month's so far) final standings now
      const form = getConfig_().forms.find(f => f.id === d.formId);
      if (!form || !form.leaderboard || !form.leaderboard.enabled) throw new Error("That form has no leaderboard turned on.");
      const now = new Date(), cur = d.which === "current", y = cur ? now.getFullYear() : (now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear()), m = cur ? now.getMonth() : (now.getMonth() + 11) % 12;
      const r = lbArchive_(form, y, m); if (!cur) PROPS_.setProperty("LB_ARCH_" + form.id, y + "-" + (m + 1));
      logAdmin_(me.username, "post leaderboard results", form.title + " " + r.month);
      return r;
    }
    case "leaderboardRefresh": {
      const form = getConfig_().forms.find(f => f.id === d.formId);
      if (!form || !form.leaderboard || !form.leaderboard.enabled) throw new Error("That form has no leaderboard turned on.");
      updateLeaderboard_(form);
      logAdmin_(me.username, "refresh leaderboard", form.title);
      return { ok: true };
    }

    case "rosters": {   // the roster tabs getAll didn't have cached yet
      return { ok: true, rosters: rostersFor_(getConfig_().forms) };
    }

    case "promoAdmin": {
      const pid = progId_(d.program);
      return { ok: true, promo: promoView_(true, pid), settings: promoCfg_(null, pid), programs: programs_().map(p => ({ id: p.id, title: p.title, on: p.on })) };
    }
    case "promoCredit": {        // add a completion by hand
      const pid = progId_(d.program), c = promoFind_(d.key, pid), t = promoTask_(d.taskId, pid);
      const n = Math.max(1, Math.min(10, parseInt(d.count, 10) || 1));
      promoAppend_([{ type: "credit", c: c, task: taskKey_(pid, t.id), count: n, form: "", report: "", date: str_(d.date) || ymd_(new Date()), note: clip_(str_(d.note), 300), by: me.username }]);
      logAdmin_(me.username, "progression credit", promoCfg_(null, pid).title + " · " + (c.callsign ? c.callsign + " " : "") + c.name + " · " + t.title + (n > 1 ? " ×" + n : ""));
      return d.quick ? { ok: true } : { ok: true, promo: promoView_(true, pid) };
    }
    case "promoRemove": {        // take a completion back off (kept in the sheet, marked removed)
      const pid = progId_(d.program), sh = promoSheet_(), data = sh.getDataRange().getValues();
      const i = data.findIndex((r, j) => j && str_(r[0]) === str_(d.rowId));
      if (i < 1) throw new Error("That entry no longer exists.");
      sh.getRange(i + 1, 14).setValue("removed by " + me.username + " " + ymd_(new Date()));
      promoClearCache_();
      logAdmin_(me.username, "progression credit removed", str_(data[i][4]) + " " + str_(data[i][5]) + " · " + str_(data[i][6]));
      return d.quick ? { ok: true } : { ok: true, promo: promoView_(true, pid) };
    }
    case "promoExcuse": {
      const pid = progId_(d.program), c = promoFind_(d.key, pid), t = promoTask_(d.taskId, pid);
      promoAppend_([{ type: d.on ? "excuse" : "unexcuse", c: c, task: taskKey_(pid, t.id), count: 0, note: clip_(str_(d.note), 300), by: me.username }]);
      logAdmin_(me.username, d.on ? "progression requirement excused" : "progression excuse removed", (c.callsign || c.name) + " · " + t.title);
      return d.quick ? { ok: true } : { ok: true, promo: promoView_(true, pid) };
    }
    case "promoSince": {         // date they started the grade (time in grade)
      const pid = progId_(d.program), c = promoFind_(d.key, pid);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(str_(d.date))) throw new Error("Pick a date.");
      promoAppend_([{ type: metaType_(pid, "since"), c: c, task: "", count: 0, date: str_(d.date), by: me.username }]);
      logAdmin_(me.username, "progression start date set", (c.callsign || c.name) + " → " + d.date);
      return { ok: true, promo: promoView_(true, pid) };
    }

    case "hoursReport": {
      return { ok: true, hours: hoursSummary_(/^\d{4}-\d{2}-\d{2}$/.test(str_(d.week)) ? str_(d.week) : "") };
    }

    case "hoursRefresh": {
      const cfg = getConfig_();
      if (!cfg.settings.hours || !cfg.settings.hours.board) throw new Error("Turn on the weekly hours board in Portal Settings first.");
      updateHoursBoard_(cfg);
      logAdmin_(me.username, "refresh hours board", "");
      return { ok: true };
    }

    case "changePassword": {
      if (hashPw_(String(d.current || ""), me.salt) !== me.hash) throw new Error("Current password is wrong.");
      setAdmin_(me.username, d.next, me.role);
      logAdmin_(me.username, "change own password", "");
      Utilities.sleep(5);                                   // the new token must be issued after the "signed out" stamp
      return { ok: true, token: newSession_(findAdmin_(me.username), true) };   // other devices are signed out; this one stays in
    }

    case "adminAdd": {
      ownerOnly();
      if (findAdmin_(d.username)) throw new Error("That username already exists.");
      setAdmin_(d.username, d.password, d.role);
      logAdmin_(me.username, "add admin", str_(d.username) + " (" + d.role + ")");
      return { ok: true };
    }
    case "adminReset": {
      ownerOnly();
      const t = findAdmin_(d.username);
      if (!t) throw new Error("Admin not found.");
      setAdmin_(t.username, d.password, t.role);
      logAdmin_(me.username, "reset password", t.username);
      return { ok: true };
    }
    case "adminRole": {
      ownerOnly();
      const t = findAdmin_(d.username);
      if (!t) throw new Error("Admin not found.");
      if (t.role === "owner" && d.role !== "owner" && getAdmins_().filter(x => x.role === "owner").length < 2) throw new Error("There must always be at least one owner.");
      adminsSheet_().getRange(t.row, 2).setValue(["owner", "leader"].indexOf(d.role) !== -1 ? d.role : "admin"); adminsDirty_();
      logAdmin_(me.username, "change role", t.username + " -> " + d.role);
      return { ok: true };
    }
    case "adminRemove": {
      ownerOnly();
      const t = findAdmin_(d.username);
      if (!t) throw new Error("Admin not found.");
      if (t.username === me.username) throw new Error("You can't remove yourself.");
      if (t.role === "owner" && getAdmins_().filter(x => x.role === "owner").length < 2) throw new Error("There must always be at least one owner.");
      adminsSheet_().deleteRow(t.row); adminsDirty_();
      logAdmin_(me.username, "remove admin", t.username);
      return { ok: true };
    }
  }
  return { ok: false, error: "Unknown action." };
}

function maskWebhooks_() {
  const list = getWebhooks_().map(w => ({ id: w.id, name: w.name, kind: w.kind, hint: w.url ? "…" + w.url.slice(-6) : "", set: !!w.url }));
  Object.keys(LEGACY_WEBHOOK_KEYS_).forEach(id => {
    const url = PROPS_.getProperty(LEGACY_WEBHOOK_KEYS_[id]);
    if (url && !list.some(w => w.id === id)) list.push({ id: id, name: id + " (old setup)", kind: id === "leaderboard" ? "text" : "forum", hint: "…" + url.slice(-6), set: true });
  });
  return list;
}

// Server-side checks so a broken or malicious save can't wreck the live portal.
function validateConfig_(c) {
  if (!c || !Array.isArray(c.forms)) throw new Error("Invalid config.");
  const FIELD_TYPES = ["text", "number", "date", "time", "select", "discord_id", "case_number", "static", "officers", "officer", "link"];
  const BLOCK_TYPES = ["banner", "fields", "strip", "text", "checklist", "repeater", "longtext"];
  const formIds = {};
  const out = { settings: {}, forms: [] };
  const s = c.settings || {};
  out.settings = {
    portalName: clip_(str_(s.portalName) || "LSPD", 40),
    portalSub: clip_(str_(s.portalSub), 60),
    heroTag: clip_(str_(s.heroTag), 60),
    heroText: clip_(str_(s.heroText), 300),
    footer: clip_(str_(s.footer), 120),
    heroLogo: s.heroLogo == null ? "img/lspd-patch.png" : str_(s.heroLogo),
    announcement: { text: clip_(str_(s.announcement && s.announcement.text), 500), style: (s.announcement && s.announcement.style) === "warning" ? "warning" : "info" },
    maintenance: { on: !!(s.maintenance && s.maintenance.on), message: clip_(str_(s.maintenance && s.maintenance.message), 300) },
    roster: { url: clip_(str_(s.roster && s.roster.url), 300), tab: s.roster && Array.isArray(s.roster.tabs) ? "" : clip_(str_(s.roster && s.roster.tab), 300),
      tabs: (s.roster && Array.isArray(s.roster.tabs) ? s.roster.tabs : []).map(t => String(t == null ? "" : t).substring(0, 100)).filter(t => t.trim()).slice(0, 60),   // exact names, spaces kept
      tabIds: (s.roster && Array.isArray(s.roster.tabIds) ? s.roster.tabIds : []).map(Number).filter(n => isFinite(n)).slice(0, 60),
      callsigns: (() => { const c = (s.roster && s.roster.callsigns) || {};
        return { on: !!c.on, tabId: c.tabId != null && isFinite(Number(c.tabId)) ? Number(c.tabId) : null, tabName: String(c.tabName || "").substring(0, 100),
          col: /^[A-Za-z]{1,2}$/.test(str_(c.col)) ? str_(c.col).toUpperCase() : "D", idCol: /^[A-Za-z]{1,2}$/.test(str_(c.idCol)) ? str_(c.idCol).toUpperCase() : "" }; })(),
      verify: { on: !!(s.roster && s.roster.verify && s.roster.verify.on), tab: String((s.roster && s.roster.verify && s.roster.verify.tab) || "").substring(0, 100),
        tabId: s.roster && s.roster.verify && s.roster.verify.tabId != null && isFinite(Number(s.roster.verify.tabId)) ? Number(s.roster.verify.tabId) : null,
        url: clip_(str_(s.roster && s.roster.verify && s.roster.verify.url), 300) }, requireId: !(s.roster && s.roster.requireId === false),
      exclude: s.roster && s.roster.exclude !== undefined ? clip_(str_(s.roster.exclude), 500) : ROSTER_EXCLUDE_DEFAULT },
    hours: { weekStart: s.hours && Number(s.hours.weekStart) === 0 ? 0 : 1, board: !!(s.hours && s.hours.board),
      webhookId: str_(s.hours && s.hours.webhookId), title: clip_(str_(s.hours && s.hours.title), 120) }
  };
  out.settings.promo = cleanPromo_(s.promo);
  out.settings.programs = cleanPrograms_(s.programs);
  out.settings.divisions = cleanDivisions_(s.divisions, Array.isArray(c.forms) ? c.forms : []);
  out.settings.sopUrl = /^https:\/\//.test(str_(s.sopUrl)) ? clip_(str_(s.sopUrl), 500) : "";
  out.settings.fleetPhotos = {}; Object.keys(s.fleetPhotos || {}).slice(0, 300).forEach(k => { const u = str_(s.fleetPhotos[k]); if (/^[uv]:/.test(k) && /^https:\/\//.test(u)) out.settings.fleetPhotos[clip_(k, 120)] = clip_(u, 500); });
  if (out.settings.hours.board && !out.settings.hours.webhookId) throw new Error("Weekly hours board: pick which webhook it posts to (or turn it off).");
  if (out.settings.roster.verify.on && !out.settings.roster.verify.tab.trim() && out.settings.roster.verify.tabId == null) throw new Error("Roster: pick which tab is the main personnel roster (or turn the two-way check off).");
  if (out.settings.roster.verify.url && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(out.settings.roster.verify.url)) throw new Error("Main roster link must be a Google Sheets link.");
  if (out.settings.roster.url && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(out.settings.roster.url)) throw new Error("Roster sheet link must be a Google Sheets link (https://docs.google.com/spreadsheets/d/...).");
  if (out.settings.heroLogo && !IMG_RE.test(out.settings.heroLogo)) throw new Error("Home page logo must be a file like img/logo.png or an https:// link.");
  c.forms.forEach(f => {
    const id = str_(f.id);
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(id)) throw new Error("Form ID \"" + id + "\" must be 2-31 lowercase letters, numbers or dashes, starting with a letter.");
    if (formIds[id]) throw new Error("Two forms share the ID \"" + id + "\".");
    formIds[id] = 1;
    if (!str_(f.title)) throw new Error("Form \"" + id + "\" needs a title.");
    const keys = {};
    const key = (k, where) => {
      k = str_(k);
      if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) throw new Error(f.title + ": ID \"" + k + "\" (" + where + ") must start with a letter and use only letters, numbers or _.");
      if (keys[k]) throw new Error(f.title + ": the ID \"" + k + "\" is used twice. Every field, list and checklist needs its own ID.");
      keys[k] = 1;
      return k;
    };
    (f.blocks || []).forEach((b, bi) => {
      if (BLOCK_TYPES.indexOf(b.type) === -1) throw new Error(f.title + ": unknown block type " + b.type);
      if (b.when) { if (str_(b.when.field)) b.when = { field: str_(b.when.field), is: (Array.isArray(b.when.is) ? b.when.is : []).map(x => clip_(str_(x), 120)).filter(Boolean).slice(0, 20) }; else delete b.when; }
      if (b.type === "fields" || b.type === "strip") {
        const max = b.type === "fields" ? 2 : 4;
        if (!(b.fields || []).length || b.fields.length > max) throw new Error(f.title + ": block " + (bi + 1) + " must have 1-" + max + " fields.");
        b.fields.forEach(fd => {
          if (FIELD_TYPES.indexOf(fd.type) === -1) fd.type = "text";
          fd.id = key(fd.id, fd.label || "field");
          if (fd.type === "select" && !(fd.options || []).length) throw new Error(f.title + ": dropdown \"" + (fd.label || fd.id) + "\" has no options.");
          if (fd.rosterTabId != null && fd.rosterTabId !== "") { fd.rosterTabId = Number(fd.rosterTabId); if (!isFinite(fd.rosterTabId)) delete fd.rosterTabId; }
          if (fd.callCol !== undefined) { fd.callCol = /^[A-Za-z]{1,2}$/.test(str_(fd.callCol)) ? str_(fd.callCol).toUpperCase() : ""; if (!fd.callCol) delete fd.callCol; }
          if (fd.onlyCol !== undefined || fd.onlyMatch !== undefined) {
            fd.onlyCol = /^[A-Za-z]{1,2}$/.test(str_(fd.onlyCol)) ? str_(fd.onlyCol).toUpperCase() : ""; fd.onlyMatch = clip_(str_(fd.onlyMatch), 40);
            if (!fd.onlyCol || !fd.onlyMatch) { delete fd.onlyCol; delete fd.onlyMatch; }
          }
          if (fd.pairCol || fd.pairFill) {                       // "also fill <box> from roster column <J>"
            fd.pairCol = /^[A-Za-z]{1,2}$/.test(str_(fd.pairCol)) ? str_(fd.pairCol).toUpperCase() : "";
            fd.pairFill = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(str_(fd.pairFill)) ? str_(fd.pairFill) : "";
            if (!fd.pairCol || !fd.pairFill) { delete fd.pairCol; delete fd.pairFill; }
          }
        });
      }
      if (b.type === "checklist") { b.id = key(b.id, b.title || "checklist"); b.items = (b.items || []).filter(it => str_(it.topic)); }
      if (b.type === "repeater") {
        b.id = key(b.id, b.title || "list");
        if (!(b.columns || []).length || b.columns.length > 5) throw new Error(f.title + ": list \"" + b.title + "\" needs 1-5 columns.");
        const ck = {};
        b.columns.concat(b.check && b.check.id ? [b.check] : []).forEach(col => {
          if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(str_(col.id)) || ck[col.id]) throw new Error(f.title + ": list \"" + b.title + "\" has a missing or repeated column ID.");
          if (col.rosterTabId != null && col.rosterTabId !== "") { col.rosterTabId = Number(col.rosterTabId); if (!isFinite(col.rosterTabId)) delete col.rosterTabId; }
          ck[col.id] = 1;
        });
      }
      if (b.type === "longtext") { b.id = key(b.id, b.title || "text box"); b.maxLength = Math.min(Math.max(Number(b.maxLength) || 1000, 50), 8000); }
    });
    if (f.status === "live" && !(f.blocks || []).length) throw new Error(f.title + " is set to Live but has no blocks.");
    if (f.hours && f.hours.on) {
      ["dateField", "startField", "endField"].forEach(k => { if (!keys[str_(f.hours[k])]) throw new Error(f.title + ": hours tracking needs its " + k.replace("Field", "") + " field picked."); });
      f.hours.people = (f.hours.people || []).filter(k => keys[k]);
      if (!f.hours.people.length) throw new Error(f.title + ": hours tracking needs at least one officer box to count.");
    }
    if (f.leaderboard && f.leaderboard.enabled) {
      if (!f.leaderboard.countField || !keys[f.leaderboard.countField]) throw new Error(f.title + ": pick which Discord ID field the leaderboard counts.");
      f.leaderboard.checkFields = (Array.isArray(f.leaderboard.checkFields) ? f.leaderboard.checkFields : []).filter(k => keys[k] && k !== f.leaderboard.countField).slice(0, 10);
    }
    f.signoff = { enabled: !!(f.signoff && f.signoff.enabled) };
    f.status = ["live", "soon", "hidden"].indexOf(f.status) === -1 ? "hidden" : f.status;
    f.minLevel = ["officer", "fto", "leader", "command", "admin"].indexOf(str_(f.minLevel)) === -1 ? "" : str_(f.minLevel);
    f.accessTabs = (Array.isArray(f.accessTabs) ? f.accessTabs : []).filter(t => t && t.id !== "" && t.id != null && !isNaN(Number(t.id))).slice(0, 12).map(t => ({ id: Number(t.id), name: clip_(str_(t.name), 100) }));   // only officers on these roster tabs (divisions) can file it   // who can file it (blank = everyone, trainees included)
    f.section = clip_(str_(f.section), 40);
    f.discordStyle = ["classic", "record", "log", "grid"].indexOf(f.discordStyle) !== -1 ? f.discordStyle : "";
    f.discordEmoji = !!f.discordEmoji;
    f.cidApp = !!f.cidApp;
    f.forumTagOptions = (Array.isArray(f.forumTagOptions) ? f.forumTagOptions : []).filter(t => t && /^\d{15,21}$/.test(str_(t.id)) && str_(t.label)).slice(0, 25).map(t => ({ id: str_(t.id), label: clip_(str_(t.label), 40) }));
    f.theme = /^[a-z][a-z0-9-]{1,20}$/.test(str_(f.theme)) ? str_(f.theme) : "sheet"; // any look the website offers
    f.watermark = ["cid", "custom"].indexOf(f.watermark) === -1 ? "" : f.watermark;
    if (f.watermark === "custom" && !IMG_RE.test(str_(f.watermarkUrl))) throw new Error(f.title + ": the watermark image must be a file like img/logo.png or an https:// link (no spaces or quotes).");
    f.discordThumb = str_(f.discordThumb);
    if (f.discordThumb && !/^https:\/\/[^\s"'<>]+$/.test(f.discordThumb)) throw new Error(f.title + ": the Discord logo must be an https:// image link.");
    f.logoUrl = str_(f.logoUrl);
    if (f.logoUrl && !IMG_RE.test(f.logoUrl)) throw new Error(f.title + ": the header logo must be a file like img/logo.png or an https:// link (no spaces or quotes).");
    out.forms.push(f);
  });
  return out;
}

function diffSummary_(a, b) {
  const parts = [];
  const ai = {}, bi = {};
  a.forms.forEach(f => ai[f.id] = f);
  b.forms.forEach(f => bi[f.id] = f);
  b.forms.forEach(f => { if (!ai[f.id]) parts.push("added " + f.title); else if (JSON.stringify(ai[f.id]) !== JSON.stringify(f)) parts.push("edited " + f.title); });
  a.forms.forEach(f => { if (!bi[f.id]) parts.push("deleted " + f.title); });
  if (JSON.stringify(a.settings) !== JSON.stringify(b.settings)) parts.push("portal settings");
  if (a.forms.map(f => f.id).join() !== b.forms.map(f => f.id).join() && !parts.some(p => /added|deleted/.test(p))) parts.push("reordered forms");
  return parts.join(", ") || "no changes";
}

// =====================================================================
// SHEET MENU (for the sheet owner: first admin account + emergency resets)
// =====================================================================
function onOpen() {
  SpreadsheetApp.getUi().createMenu("🚔 LSPD Portal")
    .addItem("Create / reset admin account", "menuCreateAdmin")
    .addItem("Check webhooks", "menuCheckWebhooks")
    .addSeparator()
    .addItem("Reset forms to defaults (keeps webhooks + admins)", "menuResetForms")
    .addToUi();
}

function menuCreateAdmin() {
  const ui = SpreadsheetApp.getUi();
  const u = ui.prompt("Admin account", "Username (new, or existing to reset its password):", ui.ButtonSet.OK_CANCEL);
  if (u.getSelectedButton() !== ui.Button.OK) return;
  const p = ui.prompt("Admin account", "Password for " + u.getResponseText().trim() + " (at least 8 characters):", ui.ButtonSet.OK_CANCEL);
  if (p.getSelectedButton() !== ui.Button.OK) return;
  try {
    const existing = findAdmin_(u.getResponseText());
    setAdmin_(u.getResponseText(), p.getResponseText(), existing ? existing.role : "owner");
    logAdmin_("sheet owner", existing ? "reset password (sheet menu)" : "create admin (sheet menu)", u.getResponseText().trim());
    ui.alert("✅ " + (existing ? "Password reset for " : "Owner account created: ") + u.getResponseText().trim() + "\n\nLog in at your site's /admin.html");
  } catch (e) {
    ui.alert("❌ " + errMsg_(e));
  }
}

function menuCheckWebhooks() {
  const list = maskWebhooks_();
  const lines = list.length ? list.map(w => {
    const full = webhookById_(w.id);
    const res = UrlFetchApp.fetch(full.url, { muteHttpExceptions: true });
    return (res.getResponseCode() === 200 ? "✅ " : "❌ ") + w.name + (res.getResponseCode() === 200 ? "" : " — invalid (" + res.getResponseCode() + ")");
  }) : ["No webhooks yet. Add them in admin.html > Webhooks."];
  SpreadsheetApp.getUi().alert("Webhook status\n\n" + lines.join("\n"));
}

function menuResetForms() {
  const ui = SpreadsheetApp.getUi();
  if (ui.alert("Reset forms?", "This replaces ALL forms and portal settings with the original Academy + CID versions. Submissions, webhooks and admins are kept.", ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  const cur = getConfig_();
  const cfg = defaultConfig_();
  cfg.version = Number(cur.version || 0) + 1;
  writeConfig_(cfg, "sheet owner");
  logAdmin_("sheet owner", "reset forms to defaults", "");
  ui.alert("✅ Forms reset.");
}

// =====================================================================
// DEFAULT FORMS (used the first time, and by "Reset forms to defaults")
// =====================================================================
// Charge list (all 278 criminal charges from the LSPD report builder) and vehicle colours. Edit freely in admin.html afterwards.
const CHARGES_ = [
  "Driving a boat under the influence of alcohol or drugs (Misdemeanor, 4 Months - $1,000 Fine)",
  "Violating boating safety regulations (Misdemeanor, 4 Months - $1,000 Fine)",
  "No Wake Zone (Misdemeanor, $1,750 Fine)",
  "Operating a vessel without the proper registration (Infraction, $250 Fine)",
  "Speed Limits and Reckless Operation for a vessel (Infraction, $250 Fine)",
  "Driving Without a Commercial Driver's License (Misdemeanor, 4 Months - $1,000 Fine)",
  "Failure to Submit Vehicle to Inspection (Misdemeanor, 4 Months - $2,250 Fine)",
  "Overweight Vehicle (Infraction, $250 Fine)",
  "Defective Equipment (Infraction, $250 Fine)",
  "Inadequate Safety Inspections (Infraction, $250 Fine)",
  "Failure to Maintain Logbooks (Infraction, $250 Fine)",
  "Improper Transport of Hazardous Materials (Infraction, $250 Fine)",
  "Failure to Carry Proper Documentation (Infraction, $250 Fine)",
  "Driving Without Proper Permits (Infraction, $250 Fine)",
  "Hours of Service Violation (Infraction, $250 Fine)",
  "Medical Certificate Violation (Infraction, $250 Fine)",
  "Improper Load Securement (Infraction, $250 Fine)",
  "Online Harassment (Misdemeanor, 4 Months - $1,000 Fine)",
  "Phishing (Felony, 7 Months - $3,000 Fine)",
  "Unauthorized Access to Computer Systems (Felony, 7 Months - $3,000 Fine)",
  "Possession of Controlled Substances (Misdemeanor, 4 Months - $1,000 Fine)",
  "Public Drug Use (Misdemeanor, 4 Months - $1,000 Fine)",
  "Drug Trafficking (Felony, 15 Months - $6,000 Fine)",
  "Driving Under Drug Influence (Felony, 7 Months - $3,000 Fine)",
  "Cultivation of Illegal Drugs (Felony, 7 Months - $3,000 Fine)",
  "Drug Manufacturing (Felony, 7 Months - $3,000 Fine)",
  "Prescription Fraud (Felony, 7 Months - $3,000 Fine)",
  "Possession with Intent to Distribute (Felony, 7 Months - $3,000 Fine)",
  "Operating a Drug House (Felony, 7 Months - $3,000 Fine)",
  "Public Sale of Drugs (Felony, 7 Months - $3,000 Fine)",
  "Possession of Drug Paraphernalia (Felony, 7 Months - $3,000 Fine)",
  "Illegal Dumping (Misdemeanor, 4 Months - $1,000 Fine)",
  "Overfishing (Infraction, $250 Fine)",
  "Illegal Logging (Felony, 7 Months - $3,000 Fine)",
  "Endangered Species Trafficking (Felony, 15 Months - $6,000 Fine)",
  "Illegal Mining (Felony, 7 Months - $3,000 Fine)",
  "Poaching (Felony, 7 Months - $3,000 Fine)",
  "Careless or Reckless Aircraft Operation (Misdemeanor, 5 Months - $1,000 Fine)",
  "Operating Without a Pilot Certificate (Misdemeanor, 5 Months - $1,000 Fine)",
  "Consuming Personal Alcohol Aboard an Aircraft (Misdemeanor, 5 Months - $2,500 Fine)",
  "Boarding While Intoxicated (Misdemeanor, 5 Months - $1,500 Fine)",
  "Undeclared Hazardous Materials (Misdemeanor, 5 Months - $1,000 Fine)",
  "Falsification of FAA Records (Felony, 10 Months - $2,500 Fine)",
  "Violation of a Temporary Flight Restriction (Felony, 5 Months - $3,500 Fine)",
  "Operating an Aircraft to Facilitate Drug Trafficking (Felony, 20 Months - $5,000 Fine)",
  "Assault Aboard an Aircraft (Felony, 15 Months - $2,500 Fine)",
  "Carrying a Weapon Aboard an Aircraft (Felony, 15 Months - $5,000 Fine)",
  "Carrying an Explosive or Incendiary Device Aboard (Felony, 20 Months - $5,000 Fine)",
  "Aircraft Hijacking (Felony, 20 Months - $5,000 Fine)",
  "Criminal Transportation of Hazardous Materials (Felony, 15 Months - $2,500 Fine)",
  "Failure to Declare an Item (Misdemeanor, 5 Months - $1,000 Fine)",
  "Importing Prohibited Agricultural Items (Misdemeanor, 5 Months - $1,000 Fine)",
  "Failure to Declare a Firearm (Misdemeanor, 5 Months - $1,000 Fine)",
  "Failure to Declare Prescription Medication (Misdemeanor, 5 Months - $1,000 Fine)",
  "Improper Entry (Felony, 15 Months - $5,000 Fine)",
  "Illegal Re-entry (Felony, 20 Months - $5,000 Fine)",
  "Alien Smuggling (Felony, 15 Months - $5,000 Fine)",
  "Attempted Human Smuggling (Felony, 15 Months - $2,500 Fine)",
  "Conspiracy to Commit Human Trafficking (Felony, 15 Months - $5,000 Fine)",
  "Visa or Immigration-Document Fraud (Felony, 15 Months - $5,000 Fine)",
  "Unlawful Transportation (Felony, 15 Months - $2,500 Fine)",
  "Bringing a Person Through an Unauthorized Location (Felony, 15 Months - $3,500 Fine)",
  "Passport Forgery or False Use (Felony, 15 Months - $2,500 Fine)",
  "High-Speed Flight From an Immigration Checkpoint (Felony, 10 Months - $2,500 Fine)",
  "Forcibly Resisting or Impeding a Federal Agent (Felony, 10 Months - $500 Fine)",
  "Aggravated Assault on a Federal Agent (Felony, 15 Months - $2,000 Fine)",
  "False Statements to a Federal Agent (Felony, 5 Months - $500 Fine)",
  "Possession of Contraband at a Checkpoint (Felony, 10 Months - $1,000 Fine)",
  "Alien Smuggling Discovered at a Checkpoint (Felony, 15 Months - $2,000 Fine)",
  "False Customs Declaration (Felony, 10 Months - $2,500 Fine)",
  "Smuggling Goods Into the United States (Felony, 10 Months - $1,000 Fine)",
  "Undeclared Currency or Monetary Instruments (Felony, 15 Months - $2,000 Fine)",
  "Illegal Importation of a Firearm (Felony, 7 Months - $1,000 Fine)",
  "Firearm Smuggling (Felony, 15 Months - $5,000 Fine)",
  "Drug Smuggling Through Concealment (Felony, 20 Months - $5,000 Fine)",
  "Filing a False Police Report (Misdemeanor, 4 Months - $1,000 Fine)",
  "Resisting Arrest (Misdemeanor, 4 Months - $1,000 Fine)",
  "Failure to Appear in Court (Misdemeanor, 4 Months - $1,000 Fine)",
  "Failure to Report a Crime (Misdemeanor, 4 Months - $1,000 Fine)",
  "Providing False Identification (Misdemeanor, 4 Months - $1,000 Fine)",
  "Violation Of Probation (Misdemeanor, 4 Months - $1,000 Fine)",
  "False 911 Call (Misdemeanor, 4 Months - $1,000 Fine)",
  "Resisting Without Violence (Misdemeanor, 4 Months - $1,000 Fine)",
  "Failure to Comply (Misdemeanor, 4 Months - $1,000 Fine)",
  "Obstruction (Misdemeanor, 4 Months - $1,000 Fine)",
  "Trespassing on Government Property (Misdemeanor, 4 Months - $1,000 Fine)",
  "Criminal Threats (Misdemeanor, 4 Months - $1,000 Fine)",
  "Sightseeing at the Scene of an Emergency (Misdemeanor, 6 Months - $1,200 Fine)",
  "Unlawful Assembly (Infraction, $250 Fine)",
  "Littering (Infraction, $250 Fine)",
  "Perjury (Felony, 7 Months - $3,000 Fine)",
  "Impersonating a Police Officer (Felony, 7 Months - $3,000 Fine)",
  "Escaping Custody (Felony, 7 Months - $3,000 Fine)",
  "Aiding and Abetting (Felony, 7 Months - $3,000 Fine)",
  "Impersonating a Peace Officer (Felony, 7 Months - $3,000 Fine)",
  "Involuntary Manslaughter (Felony, 15 Months - $6,000 Fine)",
  "Marked Bills (Felony, 9 Months - $3,000 Fine)",
  "Vehicle Burglary (Felony, 7 Months - $3,000 Fine)",
  "Grave Robbery (Felony, 15 Months - $3,000 Fine)",
  "Vandalism (Misdemeanor, 3 Months - $1,000 Fine)",
  "Shoplifting (Misdemeanor, 3 Months - $1,000 Fine)",
  "Petty Theft (Misdemeanor, 3 Months - $1,000 Fine)",
  "Possession of Stolen Property (Misdemeanor, 3 Months - $1,000 Fine)",
  "Graffiti (Misdemeanor, 3 Months - $1,000 Fine)",
  "Piracy (Misdemeanor, 3 Months - $1,000 Fine)",
  "Unauthorized Use of a Vehicle (Misdemeanor, 3 Months - $1,000 Fine)",
  "Illegal Squatting (Misdemeanor, 3 Months - $1,000 Fine)",
  "Destruction of Property (Misdemeanor, 3 Months - $1,000 Fine)",
  "Trespassing (Infraction, $250 Fine)",
  "Burglary (Felony, 11 Months - $6,000 Fine)",
  "Arson (Felony, 14 Months - $10,000 Fine)",
  "Credit Card Fraud (Felony, 5 Months - $3,000 Fine)",
  "Breaking and Entering (Felony, 5 Months - $3,000 Fine)",
  "Identity Theft (Felony, 5 Months - $3,000 Fine)",
  "Theft of Public Property (Felony, 5 Months - $3,000 Fine)",
  "Extortion (Felony, 5 Months - $3,000 Fine)",
  "Attempted Robbery (Felony, 8 Months - $3,000 Fine)",
  "Disorderly Conduct (Misdemeanor, 4 Months - $1,000 Fine)",
  "Public Intoxication (Misdemeanor, 4 Months - $1,000 Fine)",
  "Indecent Exposure (Misdemeanor, 4 Months - $1,000 Fine)",
  "Criminal Mischief (Misdemeanor, 4 Months - $1,000 Fine)",
  "Harassment (Misdemeanor, 4 Months - $1,000 Fine)",
  "Aiding & Abetting (Misdemeanor) (Misdemeanor, 4 Months - $1,000 Fine)",
  "Failure to Identify (Misdemeanor, 4 Months - $1,000 Fine)",
  "Loitering (Infraction, $250 Fine)",
  "Disturbing the Peace (Infraction, $250 Fine)",
  "Illegal Protests (Infraction, $250 Fine)",
  "Rioting (Felony, 7 Months - $3,000 Fine)",
  "Bribery (Felony, 7 Months - $3,000 Fine)",
  "Inciting a Riot (Felony, 7 Months - $3,000 Fine)",
  "Illegal Immigration (Felony, 7 Months - $3,000 Fine)",
  "Reckless Driving (Misdemeanor, 4 Months - $1,000 Fine)",
  "Driving Without a License (Misdemeanor, 4 Months - $1,000 Fine)",
  "Road Rage Incident (Misdemeanor, 4 Months - $1,000 Fine)",
  "Attempted Grand Theft Auto (Misdemeanor, 7 Months - $3,000 Fine)",
  "Leaving the Scene of a Vehicle Accident (Misdemeanor, 4 Months - $1,000 Fine)",
  "Careless Driving (Misdemeanor, 4 Months - $1,000 Fine)",
  "Operating a Vehicle with Suspended License (Misdemeanor)",
  "Driving a Motorcycle Without a Motorcycle License (Misdemeanor, $500 Fine)",
  "Speeding (Infraction, $250 Fine)",
  "Running a Red Light (Infraction, $250 Fine)",
  "Driving Without Insurance (Infraction, $250 Fine)",
  "Failure to Yield (Infraction, $250 Fine)",
  "Illegal U-Turn (Infraction, $250 Fine)",
  "Driving Without Headlights (Infraction, $250 Fine)",
  "Driving in the Wrong Direction (Infraction, $250 Fine)",
  "Illegal Parking in Handicap Zones (Infraction, $250 Fine)",
  "Excessive Window Tinting (Infraction, $250 Fine)",
  "Failure to Maintain Lanes (Infraction, $250 Fine)",
  "Unsafe Passing (Infraction, $250 Fine)",
  "Failure to Yield to an Emergency Vehicle (Infraction, $250 Fine)",
  "Obstructed License Plate (Infraction, $250 Fine)",
  "Unsafe Hauling (Infraction, $250 Fine)",
  "Parking in a Fire Zone (Infraction, $250 Fine)",
  "Failure to Yield to a Traffic Device (Infraction, $250 Fine)",
  "Improper Vehicle Safety Equipment (Infraction, $250 Fine)",
  "Operating an Unroadworthy Vehicle on a Public Roadway (Infraction, $250 Fine)",
  "Lighting Violation (Infraction, $250 Fine)",
  "Improper Parking, Stopping, or Standing (Infraction, $250 Fine)",
  "Unsafe Lane Changes (Infraction, $250 Fine)",
  "Operating a Motorcycle Without a Helmet (Infraction, $250 Fine)",
  "Impeding Traffic (Infraction, $250 Fine)",
  "Using a Handheld Device While Driving (Infraction, $250 Fine)",
  "Improper Use of Horn (Infraction, $250 Fine)",
  "Failure to Yield to Pedestrian in Crosswalk (Infraction, $250 Fine)",
  "Crossing a Double Yellow Line (Infraction, $250 Fine)",
  "Passing on the Shoulder (Infraction, $250 Fine)",
  "Towing Without a License (Infraction, $500 Fine)",
  "Move Over Law (Infraction, $250 Fine)",
  "Illegally Parked in a No Parking Zone (Infraction, $250 Fine)",
  "Failure to Pay for Parking Meter (Infraction, $250 Fine)",
  "Blocking a Driveway (Infraction, $250 Fine)",
  "Blocking a Crosswalk (Infraction, $250 Fine)",
  "Facing the Wrong Way (Infraction, $250 Fine)",
  "Bus Stop Violation (Infraction, $250 Fine)",
  "Blocking an Intersection (Infraction, $250 Fine)",
  "Parking Within 15 Feet of a Fire Station Driveway (Infraction, $250 Fine)",
  "Blocking Railroad Crossing (Infraction, $250 Fine)",
  "Parking on a Sidewalk Median or Divider (Infraction, $250 Fine)",
  "Unregistered Vehicle (Infraction, $250 Fine)",
  "Towing Without a Valid Operator's License (Infraction, $500 Fine)",
  "Failure to Signal (Infraction, $250 Fine)",
  "Failure to Yield to Pedestrians (Infraction, $250 Fine)",
  "Blocking Emergency Access Lanes (Infraction, $250 Fine)",
  "Expired Insurance (Infraction, $250 Fine)",
  "Fictitious Plate (Infraction, $250 Fine)",
  "Prohibited Underglow Lighting (Infraction, $250 Fine)",
  "Tailgating (Infraction, $250 Fine)",
  "Plate Violation (Infraction, $250 Fine)",
  "Operating a Vehicle While Using a Miscellaneous Object (Infraction, $500 Fine)",
  "Occupying a Side of the Freeway (Infraction, $250 Fine)",
  "Parking in an Alley Way (Infraction, $250 Fine)",
  "Unlawful Riding in a Vehicle (Infraction, $500 Fine)",
  "Driving Under the Influence (DUI) (Felony, 7 Months - $3,000 Fine)",
  "Hit and Run (Felony, 7 Months - $3,000 Fine)",
  "Street Racing (Felony, 7 Months - $3,000 Fine)",
  "Fleeing/Attempting to Elude (Felony, 7 Months - $3,000 Fine)",
  "Possession of a Stolen Vehicle (Felony, 7 Months - $3,000 Fine)",
  "Felony Speeding (Felony, 9 Months - $6,000 Fine)",
  "Grand Theft Auto (Felony, 7 Months - $6,000 Fine)",
  "Assault (Misdemeanor, 7 Months - $3,000 Fine)",
  "Battery (Misdemeanor, 7 Months - $3,000 Fine)",
  "Reckless Endangerment (Misdemeanor, 4 Months - $1,000 Fine)",
  "Stalking (Misdemeanor, 7 Months - $3,000 Fine)",
  "Robbery (Felony, 15 Months - $6,000 Fine)",
  "Homicide (Felony, 18 Months - $10,000 Fine)",
  "Domestic Violence (Felony, 15 Months - $6,000 Fine)",
  "Kidnapping (Felony, 18 Months - $10,000 Fine)",
  "Aggravated Assault (Felony, 18 Months - $10,000 Fine)",
  "Terroristic Threats (Felony, 7 Months - $3,000 Fine)",
  "Vehicular Manslaughter (Felony, 18 Months - $10,000 Fine)",
  "Attempted Murder of a Government Official (Felony, 18 Months - $6,000 Fine)",
  "Brandishing a Firearm in Public (Felony, 15 Months - $6,000 Fine)",
  "Assault of a Peace Officer (Felony, 15 Months - $6,000 Fine)",
  "Attempted Murder (Felony, 18 Months - $10,000 Fine)",
  "Armed Robbery (Felony, 18 Months - $9,000 Fine)",
  "Aggravated Battery (Felony, 15 Months - $6,000 Fine)",
  "Battery on a Law Enforcement Officer (Felony, 15 Months - $6,000 Fine)",
  "Second-Degree Murder (Felony, 15 Months - $6,000 Fine)",
  "Capital Murder (Felony, 15 Months - $6,000 Fine)",
  "Carjacking (Felony, 15 Months - $6,000 Fine)",
  "Solicitation to Commit Murder (Felony, 9 Months - $10,000 Fine)",
  "Obstructing Justice (Felony, 7 Months - $3,000 Fine)",
  "Possession of Assault Weapon (Felony, 7 Months - $2,250 Fine)",
  "Brandishing a Weapon (Misdemeanor, 7 Months - $3,000 Fine)",
  "Using a Weapon While Intoxicated (Misdemeanor, 7 Months - $3,000 Fine)",
  "Failure to Secure a Firearm (Misdemeanor, 7 Months - $3,000 Fine)",
  "Carrying a Loaded Firearm in Public (Misdemeanor, 7 Months - $3,000 Fine)",
  "Negligent Use of a Weapon (Misdemeanor, 7 Months - $3,000 Fine)",
  "Possession of a Firearm Without a License (Misdemeanor, 7 Months - $3,000 Fine)",
  "Failure to Report Lost/Stolen Firearm (Misdemeanor, 4 Months - $1,000 Fine)",
  "Firearm in a Restricted Zone (Misdemeanor, 4 Months - $1,000 Fine)",
  "Carrying a Concealed Weapon Without Permit (Felony, 15 Months - $6,000 Fine)",
  "Illegal Sale of Firearms (Felony, 15 Months - $6,000 Fine)",
  "Unlawful Discharge of a Firearm (Felony, 15 Months - $6,000 Fine)",
  "Possession of a Prohibited Weapon (Felony, 15 Months - $6,000 Fine)",
  "Possession of a Weapon in a Restricted Area (Felony, 15 Months - $6,000 Fine)",
  "Trafficking Illegal Firearms (Felony, 15 Months - $6,000 Fine)",
  "Modifying a Firearm Illegally (Felony, 15 Months - $6,000 Fine)",
  "Possession of a Firearm Without a Serial Number (Felony, 15 Months - $6,000 Fine)",
  "Possession of a Stolen Firearm (Felony, 15 Months - $6,000 Fine)",
  "Felon in Possession of a Firearm (Felony, 15 Months - $6,000 Fine)",
  "Open Carry (Felony, 7 Months - $3,000 Fine)",
  "Reckless Firearm Discharge (Felony, 15 Months - $6,000 Fine)",
  "Felon in Possession of Deadly Weapon (Felony, 15 Months - $6,000 Fine)",
  "Discharge of a Firearm in City Limits (Felony, 15 Months - $6,000 Fine)",
  "Unserialized (\"Ghost\") Firearm (Felony, 15 Months - $6,000 Fine)",
  "Carrying Firearm While Masked (Felony, 15 Months - $6,000 Fine)",
  "Undetectable Firearm (Felony, 15 Months - $6,000 Fine)",
  "Sale to Prohibited Person (Felony, 15 Months - $6,000 Fine)",
  "Straw Purchase of Firearm (Felony, 15 Months - $6,000 Fine)",
  "Possession of an Unregistered Firearm (Felony, 9 Months)",
  "Illegal Transfer of a Firearm (Felony, 12 Months - $6,000 Fine)",
  "Possession of Ammunition by a Felon (Felony, 9 Months - $4,000 Fine)",
  "Possession of Explosive Device(s) (Felony, 18 Months - $8,000 Fine)",
  "Carrying a Firearm While Being Underage (Felony, 9 Months - $2,000 Fine)",
  "Possession of a Weapon in Commission of a Crime (Felony, 12 Months - $6,000 Fine)",
  "Possession of an Illegal Firearm Modification (Felony, 12 Months - $1,200 Fine)",
  "Embezzlement (Felony, 11 Months - $6,000 Fine)",
  "Fraud (Felony, 5 Months - $3,000 Fine)",
  "Tax Evasion (Felony, 5 Months - $3,000 Fine)",
  "Money Laundering (Felony, 5 Months - $3,000 Fine)",
  "Insider Trading (Felony, 5 Months - $3,000 Fine)",
  "Forgery (Felony, 5 Months - $3,000 Fine)",
  "Cybercrime (Felony, 5 Months - $3,000 Fine)",
  "Healthcare Fraud (Felony, 5 Months - $3,000 Fine)",
  "Ponzi Scheme (Felony, 5 Months - $3,000 Fine)",
  "Counterfeiting (Felony, 5 Months - $3,000 Fine)",
  "Corporate Espionage (Felony, 5 Months - $3,000 Fine)",
  "Animal Abuse and Cruelty (Misdemeanor, 4 Months - $1,000 Fine)",
  "Possession of Illegally Taken Wildlife (Misdemeanor, 4 Months - $1,000 Fine)",
  "Importation of Restricted Animals (Misdemeanor, 4 Months - $1,000 Fine)",
  "Exceeding Daily Catch Limits (Misdemeanor, 4 Months - $1,000 Fine)",
  "Hunting Out of Season or in Protected Areas (Misdemeanor, 4 Months - $1,000 Fine)",
  "Sale of Illegally Taken Fish (Misdemeanor, 4 Months - $1,000 Fine)",
  "Endangered Species Violation (Misdemeanor, 4 Months - $1,000 Fine)",
  "Using Illegal Fishing Gear or Methods (Misdemeanor, 4 Months - $1,000 Fine)",
  "Hunting Without a License (Infraction, $250 Fine)"
  ];
const VEHICLE_COLORS_ = ["White", "Black", "Silver", "Gray", "Red", "Blue", "Green", "Yellow", "Orange", "Brown", "Beige", "Gold", "Purple", "Maroon"];

function defaultConfig_() {
  const items = arr => arr.map(x => ({ topic: x[0], standard: x[1] }));
  return {
    settings: {
      portalName: "LSPD",
      portalSub: "LOS SANTOS POLICE DEPT.",
      heroTag: "OFFICIAL FORMS PORTAL",
      heroText: "Select a form below to file an official record to Discord.",
      footer: "LOS SANTOS POLICE DEPARTMENT · INTERNAL USE ONLY",
      heroLogo: "img/lspd-patch.png",
      roster: { url: "", tab: "Roster", requireId: true },
      announcement: { text: "", style: "info" },
      maintenance: { on: false, message: "The forms portal is down for maintenance. Please try again shortly." }
    },
    forms: [
      {
        id: "academy", status: "live", icon: "🎓", title: "Academy Evaluation", discordStyle: "classic",
        description: "1-hour 30-minute mandatory academy training checklist and FTO sign-off.",
        submitLabel: "Submit Official Record to Discord", copyText: false,
        webhookId: "academy-forum", color: "#3498db",
        embedTitle: "🚔 LSPD Academy Evaluation Record", threadTitle: "{traineeCallsign}",
        archiveSheet: "Academy Records",
        tags: {
          base: ["1451941367843393679"],
          rules: [
            { field: "finalResult", op: "contains", value: "PASS", tag: "1441894255034630226" },
            { field: "finalResult", op: "contains", value: "FAIL", tag: "1441894292082655263" },
            { field: "finalResult", op: "contains", value: "HALF", tag: "1490237728963690496" },
            { field: "cadCheck", op: "contains", value: "Misdemeanor", tag: "1498495293719580753" },
            { field: "cadCheck", op: "contains", value: "Felony", tag: "1498495293719580753" },
            { field: "cadCheck", op: "contains", value: "Felony", tag: "1544810175238508714" }
          ]
        },
        leaderboard: {
          enabled: true, countField: "ftoDiscordId", webhookId: "leaderboard", messageId: "1545068576946397295",
          title: "LSPD Academy - Monthly Leaderboard",
          heading: "📊 **Ride Along - FTO Submission Tracker** 📊\n*Tracking total academy sign-offs for this month. Resets automatically on the 1st.*"
        },
        blocks: [
          { type: "banner", title: "LSPD - 1-HOUR 30-MINUTE MANDATORY ACADEMY TRAINING CHECKLIST", subtitle: "Streamlined Single-Session Academy: Covers CAD, Traffic Stops, Code 5, Investigation, Medical, and SOPs." },
          { type: "fields", fields: [
            { id: "traineeCallsign", label: "Trainee callsign (L-8XX | J. Doe ):", type: "text", required: true, roster: true, fillId: "traineeDiscordId" },
            { id: "traineeDiscordId", label: "Trainee Discord ID:", type: "discord_id" } ] },
          { type: "fields", fields: [
            { id: "ftoCallsign", label: "Instructor Callsign: ( L-XXX | J. Doe )", type: "text", roster: true, fillId: "ftoDiscordId" },
            { id: "ftoDiscordId", label: "Instructor Discord ID:", type: "discord_id", required: true } ] },
          { type: "strip", fields: [
            { id: "sessionName", label: "Training Session", type: "static", text: "1-Hour 30-Min Combined Academy Session" },
            { id: "dateCompleted", label: "Date Completed", type: "date", defaultToday: true },
            { id: "finalResult", label: "Final Result", type: "select", options: ["- PASSED", "- FAILED", "- Half Way Completed"] } ] },
          { type: "text", style: "heading", text: "FTO GOLDEN RULES" },
          { type: "text", style: "warning", text: "Fingerprint all Trainee and Check profile record.\n  - if felon, do not continue training. Mark on drop down and submit this form" },
          { type: "fields", fields: [
            { id: "cadCheck", label: "CAD - Trainee Name Check:", type: "select", options: ["✅ Clear - No Record", "🟡 Record - Misdemeanor only", "❌ No Go - Has Felony"] } ] },
          SOP_CHECK_TEXT_, SOP_CHECK_BLOCK_,
          { type: "text", style: "rule", text: "Rule #1 (Embrace Live Chaos): Active server calls take priority. Use them as live teaching moments. Do not penalize for server unpredictability." },
          { type: "text", style: "rule", text: "Rule #2 (Keep Moving): Except during Module 1, never stay parked for more than 3 minutes. Teach while on patrol." },
          { type: "text", style: "rule", text: "Rule #3 (Action Required): Need at least 1 arrest and 1 citation." },
          { type: "checklist", id: "module1", title: "MODULE 1: SOP, USE OF FORCE & CASE LAW (20 MIN)", colTopic: "Training Topic", colStandard: "Core Requirement & Standard", colCheck: "Check-Off", items: items([
            ["Ethics & Chain of Command", "Covers Integrity, Respect, Selfless Service, and proper reporting hierarchy."],
            ["Use of Force Continuum", "Governed by Reasonableness, Necessity, Proportionality. Covers 5 Tiers: Presence, Verbalization, Empty-Hand, Less-Lethal (Taser/Beanbag), and Lethal Force (IMMEDIATE THREAT)."],
            ["California State Law Scope", "This city we enforce California Law - if it's a law in California we must follow as well."],
            ["Supreme Court Case Law", "Brief review of Terry v. Ohio (Stop & Frisk), Carroll v. Ohio (Auto Exception), Mapp v. Ohio (Exclusionary Rule), and Tennessee v. Garner (IMMEDIATE THREAT standard). Refer to DOC file for further explanation."],
            ["Bodycam & 3rd-Party Recording", "Mandatory on-duty bodycam usage (/bodycam) or mandatory 3rd-party recording software (strictly required for OIS)."]]) },
          { type: "checklist", id: "module2", title: "MODULE 2: CAD, RADIO & TRAFFIC STOPS (25 MIN)", colTopic: "Training Topic", colStandard: "Core Requirement & Standard", colCheck: "Check-Off", items: items([
            ["CAD & MDT System Mastery", "Navigating CAD tabs, running profiles, vehicles, and weapon serial numbers; filing Reports vs. Cases."],
            ["Radio Protocols & Ten-Codes", "RTO discipline, callsign formatting, 10-41/10-8, and military phonetics for plate checks."],
            ["Traffic Stops (10-11) & Radar", "Cruiser positioning (1.5-2 car lengths, 40° offset for Officer's Alleyway), safe B-post approach, Teach and avoid the Deadly Zone, and Wraith ARS 2X radar operation."],
            ["Citations & Ticketing", "Drafting and issuing citations using /citation, inventory physical handoff, unpaid fine rules (5-day doubling under Postal 388), and tag DMV registration Postal 697, 745, or 040."]]) },
          { type: "checklist", id: "module3", title: "MODULE 3: INVESTIGATION, ARREST WORKFLOW & MEDICAL (30 MIN)", colTopic: "Training Topic", colStandard: "Core Requirement & Standard", colCheck: "Check-Off", items: items([
            ["Evidence Gathering", "Using flashlights/cameras for evidence (Casing, Blood, Vehicle fragments), talk about how to do vehicle fingerprint sweeps, and serial number checks."],
            ["5-Day Felon Rule & Weapons", "Teach correctly seizing weapons tied to felonies vs. returning Civ firearms under the 5-day felon rules. If the weapon is illegal, always seized."],
            ["Complete Arrest Pipeline", "Lawful detention, probable cause, searching, cuffing, transport, booking photo, CAD Case creation, automated fees/sentences (max limits: 55 mos / $60,000 fine), state jail transfer."],
            ["Miranda & Report Writing", "Talk about when you are required to read the suspect their Miranda Rights. Talk about the LSPD Standard for report writing."],
            ["Medical Menu & Triage", "Teach how to use the medical menu. Always check for SAFR on channel 9."]]) },
          { type: "checklist", id: "module4", title: "MODULE 4: TACTICAL CODE 5 & FINAL CATCH-UP (15 MIN)", colTopic: "Training Topic", colStandard: "Core Requirement & Standard", colCheck: "Check-Off", items: items([
            ["Catch-Up & Review Block", "Finish covering any material not yet reviewed. Find a quiet place and complete all unchecked requirements."],
            ["Code 5 Formation & Roles", "Three-car felony stop formation, officer roles (C1-C4), verbal commands, and suspect prone positioning."],
            ["Pursuits & Scene Control", "10-80 / 10-70 callouts, primary/secondary radio handoffs, P.I.T. requests, and cone/flare taper layouts."]]) },
          { type: "longtext", id: "notes", title: "INSTRUCTOR PERFORMANCE NOTES & FEEDBACK", hint: "Note any areas of improvement, strengths, or remediation required below:", maxLength: 1000, required: false, followUp: false }
        ]
      },
      {
        id: "cid", status: "live", icon: "🕵️", title: "CID Report Builder",
        description: "Detective case file: involved persons, evidence log, charges, checklist and narrative.",
        submitLabel: "Submit Case Report to Discord", copyText: true,
        theme: "hud", logoUrl: "img/cid-logo.png", watermark: "custom", watermarkUrl: "img/cid-logo.png", watermarkOpacity: 11, watermarkMode: "single",
        webhookId: "cid-forum", color: "#eab308",
        embedTitle: "🕵️ LSPD CID Case Report — {cidCaseNo}", threadTitle: "{cidCaseNo} | {cidType}",
        archiveSheet: "CID Records",
        tags: { base: [], rules: [] },
        leaderboard: { enabled: false, countField: "", webhookId: "", messageId: "", title: "", heading: "" },
        blocks: [
          { type: "banner", title: "LSPD - CRIMINAL INVESTIGATION DIVISION (CID) CASE REPORT", subtitle: "Detective case file: involved persons, evidence chain, charges, investigative checklist, and narrative." },
          { type: "fields", fields: [
            { id: "cidCaseNo", label: "CID Case Number:", type: "case_number", prefix: "CID", required: true },
            { id: "cidCadNo", label: "CAD Case #:", type: "text" } ] },
          { type: "fields", fields: [
            { id: "cidLead", label: "Lead Detective:", type: "officer", required: true, fillId: "cidLeadId" },
            { id: "cidLeadId", label: "Lead Detective Discord ID:", type: "discord_id", required: true } ] },
          { type: "fields", fields: [
            { id: "cidAssist", label: "Assisting Detectives:", type: "officers" },
            { id: "cidSupervisor", label: "Supervisor Notified:", type: "text", roster: true } ] },
          { type: "strip", fields: [
            { id: "cidType", label: "Case Type", type: "select", required: true, options: ["Homicide", "Attempted Murder", "Armed Robbery", "Bank / Store Robbery", "Burglary", "Grand Theft Auto", "Narcotics", "Weapons Trafficking", "Assault / Battery", "Kidnapping", "Fraud / Forgery", "Gang Activity", "Officer-Involved Shooting", "Other"] },
            { id: "cidDate", label: "Incident Date", type: "date", defaultToday: true },
            { id: "cidLocation", label: "Location / Postal", type: "text", placeholder: "Postal 388" },
            { id: "cidStatus", label: "Case Status", type: "select", required: true, options: ["🟢 Open - Active", "🟡 Pending Warrant", "🔵 Closed - Arrest", "⚪ Closed - Cleared", "⚫ Cold Case"] } ] },
          { type: "repeater", id: "persons", title: "INVOLVED PERSONS", addLabel: "+ Add Person",
            columns: [ { id: "role", label: "Role", type: "select", options: ["Suspect", "Victim", "Witness", "Person of Interest", "Complainant"] },
                       { id: "name", label: "Name / DOB", type: "text", placeholder: "John Doe · 01/01/1990" },
                       { id: "notes", label: "Notes (State ID, ties, injuries)", type: "text" } ],
            check: { id: "profileRun", label: "Profile Run" } },
          { type: "repeater", id: "evidence", title: "EVIDENCE LOG", addLabel: "+ Add Evidence",
            columns: [ { id: "type", label: "Type", type: "select", options: ["Shell Casing", "Blood Sample", "Fingerprint", "Firearm", "Narcotics", "Vehicle / Fragment", "Bodycam / Video", "Photograph", "Document", "Other"] },
                       { id: "desc", label: "Description", type: "text" },
                       { id: "serial", label: "Serial # / Where Found", type: "text" } ],
            check: { id: "logged", label: "Logged in CAD" } },
          { type: "repeater", id: "vehicles", title: "VEHICLES INVOLVED", addLabel: "+ Add Vehicle",
            columns: [ { id: "plate", label: "Plate / Tag", type: "text", placeholder: "46EEK572" },
                       { id: "color", label: "Color", type: "select", options: VEHICLE_COLORS_ },
                       { id: "makeModel", label: "Make / Model", type: "text", placeholder: "Bravado Buffalo" } ],
            check: { id: "plateRun", label: "Plate Run" } },
          { type: "repeater", id: "charges", title: "CHARGES", addLabel: "+ Add Charge",
            groupBy: "suspect", totals: { on: true, col: "charge", countCol: "count" },
            columns: [ { id: "suspect", label: "Suspect", type: "link", source: "persons", sourceCol: "name", filterCol: "role", filterValue: "Suspect" },
                       { id: "charge", label: "Charge (type to search)", type: "search", options: CHARGES_, placeholder: "Start typing, e.g. robbery" },
                       { id: "count", label: "Counts", type: "text", placeholder: "1", width: "narrow" } ],
            check: { id: "warrant", label: "Warrant Req." } },
          { type: "checklist", id: "cidChecklist", title: "INVESTIGATIVE CHECKLIST", colTopic: "Task", colStandard: "Standard", colCheck: "Done", items: items([
            ["Scene Secured & Documented", "Perimeter set, scene photographed, bodycam running from arrival."],
            ["Evidence Collected & Logged", "Casings, blood, prints and fragments collected and entered into CAD evidence."],
            ["Prints & Serials Run", "Fingerprints run through CAD; weapon and vehicle serial numbers checked."],
            ["Statements Taken", "Victim and witness statements obtained and summarised in the narrative."],
            ["Suspect Profiles Checked", "All suspects run in CAD for priors, open warrants and the 5-day felon rule."],
            ["Footage Reviewed", "Own and assisting units' bodycam / recordings reviewed and referenced."],
            ["Warrant / Arrest Action", "Warrant requested or arrest made where probable cause exists."],
            ["Supervisor Notified", "CID supervisor briefed on case status and next steps."]]) },
          { type: "longtext", id: "cidNarrative", title: "CASE NARRATIVE", hint: "Who, what, when, where, how. Write in first person, chronological order, per the LSPD report-writing standard.", maxLength: 8000, required: true, followUp: true,
            guide: {
              on: true,
              steps: [
                { label: "Call / Dispatch", help: "How did you get involved? When, where, and who sent you?", starter: "On {cidDate} at approximately [time] hours, I [was dispatched / responded] to {cidLocation} regarding a reported {cidType}." },
                { label: "Arrival", help: "What did you see, hear and smell when you arrived? Who was there?", starter: "Upon arrival, I observed [describe the scene, the people present and anything out of place]." },
                { label: "Contacts & statements", help: "Who did you speak to and what did they tell you? Quote key words exactly.", starter: "I made contact with {persons.name?role=Victim}, who stated \"[their words]\"." },
                { label: "Investigation", help: "What did you do to find out what happened? CAD checks, prints, serials, footage, canvassing.", starter: "During my investigation, I [ran / checked / reviewed] [what you did], which showed [what you found]." },
                { label: "Evidence", help: "What did you collect, where exactly was it found, and was it logged in CAD?", starter: "I located [evidence] at [where it was found]. I collected it and logged it into CAD evidence." },
                { label: "Suspect & arrest", help: "How was the suspect identified? What was your probable cause? When was Miranda read?", starter: "I identified {persons.name?role=Suspect} as the suspect(s) based on [probable cause]. I placed {persons.name?role=Suspect} under arrest at approximately [time] hours and read Miranda rights at [time] hours." },
                { label: "Outcome", help: "How did it end? Transport, booking, and what is still open.", starter: "{persons.name?role=Suspect} was transported to [location] and booked. This case remains [open / closed] pending [next steps]." }
              ],
              tips: [
                "Write in first person and past tense: \"I observed\", not \"Officer observed\" or \"I observe\".",
                "Tell it in the order it happened, with times (e.g. 2315 hours).",
                "Stick to facts you saw, heard, or were told. Leave out opinions like \"he looked guilty\".",
                "Quote important statements word for word in \"quotation marks\".",
                "Say how you know each fact: \"I saw\", \"the victim stated\", \"CAD showed\".",
                "Explain your probable cause for every stop, search and arrest.",
                "Note when Miranda rights were read if anyone was questioned in custody.",
                "Re-read it once: would someone who wasn't there understand exactly what happened?"
              ],
              mention: [
                { label: "Names every suspect", ref: "{persons.name?role=Suspect}" },
                { label: "Mentions the location", ref: "{cidLocation}" }
              ],
              keywords: [
                { label: "Probable cause explained", words: ["probable cause", "based on", "because"] },
                { label: "Miranda noted", words: ["miranda"] }
              ]
            } },
          { type: "longtext", id: "cidFollowup", title: "FOLLOW-UP / NEXT STEPS", hint: "Outstanding leads, pending warrants, evidence awaiting results, who owns the next action.", maxLength: 1000, required: false, followUp: false }
        ]
      },
      { id: "ridealong", status: "soon", icon: "🚓", title: "Ride-Along Report", description: "Coming soon.", webhookId: "", color: "#3498db", tags: { base: [], rules: [] }, leaderboard: { enabled: false }, blocks: [] },
      { id: "incident", status: "soon", icon: "📋", title: "Incident Report", description: "Coming soon.", webhookId: "", color: "#3498db", tags: { base: [], rules: [] }, leaderboard: { enabled: false }, blocks: [] },
      { id: "arrest", status: "soon", icon: "🚨", title: "Arrest Report", description: "Coming soon.", webhookId: "", color: "#3498db", tags: { base: [], rules: [] }, leaderboard: { enabled: false }, blocks: [] },
      { id: "citation", status: "soon", icon: "🧾", title: "Citation Log", description: "Coming soon.", webhookId: "", color: "#3498db", tags: { base: [], rules: [] }, leaderboard: { enabled: false }, blocks: [] },
      { id: "discipline", status: "soon", icon: "⚖️", title: "Commendation / Discipline", description: "Coming soon.", webhookId: "", color: "#3498db", tags: { base: [], rules: [] }, leaderboard: { enabled: false }, blocks: [] }
    ]
  };
}

// =====================================================================================================================
// ---- Promotion board (MDT → Promotion board) ----
// Left: every Personnel officer with their next rank and what's still open. The terminal counts what it can
// (on-duty hours and reports in the last 14 days, time in grade, trainings/RAs, SOP); command signs off the rest.
// LT – Commander nominate officers into the right column; High Command (L-101 – L-107) approves and pushes.
// A push moves each officer into the first open slot of their next rank on the LSPD Personnel Roster
// (name + Discord ID copied into E/F, G = promotion date, old row's E:G cleared), highest ranks first so the
// slots they leave are free for the people coming up behind them.
// Discord names/roles can't be changed without a bot: each promotion leaves a short "Discord to-do" instead.
// =====================================================================================================================
const PB_SHEET_ = "Promotion Board";
const PB_HEAD_ = ["Entry", "Discord ID", "Officer", "Callsign", "From", "To", "From #", "Status", "Nominated by", "Nominated at", "Note", "Approved by", "Approved at", "Promoted at", "New callsign", "Result", "Discord done"];
const PB_HC_RE_ = /^L10[1-7]$/;          // High Command callsigns: Chief of Police … Watch Commander
const PB_TOP_ = 10;                       // the board promotes up to Commander; High Command billets are appointed by hand
const PB_ABBR_ = ["PO", "PO2", "PO3", "CPL", "SGT", "SSGT", "SGM", "LT", "CPT", "MJR", "CMDR", "DC", "AC", "COP"];
const PB_DEF_ = { hours: 8, weekMin: 4, reports: 5, days: 14 };
function pbSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(PB_SHEET_);
  if (!sh) { sh = ss.insertSheet(PB_SHEET_); sh.appendRow(PB_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, PB_HEAD_.length).setFontWeight("bold"); sh.getRange("B:B").setNumberFormat("@"); }
  return sh;
}
function pbEntries_() {
  const sh = pbSheet_(), n = sh.getLastRow(); if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, PB_HEAD_.length).getValues().map((r, i) => ({ row: i + 2, entry: str_(r[0]), id: str_(r[1]).replace(/^'/, ""), officer: str_(r[2]), callsign: str_(r[3]),
    from: str_(r[4]), to: str_(r[5]), fromIdx: Number(r[6]), status: str_(r[7]), by: str_(r[8]), at: isDate_(r[9]) ? r[9].getTime() : 0, note: str_(r[10]),
    apBy: str_(r[11]), apAt: isDate_(r[12]) ? r[12].getTime() : 0, doneAt: isDate_(r[13]) ? r[13].getTime() : 0, newCs: str_(r[14]), result: str_(r[15]), discord: str_(r[16]) })).filter(x => x.entry);
}
// rules per rank (what an officer at that rank needs before moving up), editable in the MDT by High Command and chosen editors
function pbRules_() {
  let r = {}; try { r = JSON.parse(PROPS_.getProperty("PB_RULES") || "{}") || {}; } catch (e) {}
  r.ranks = r.ranks || {}; r.editors = Array.isArray(r.editors) ? r.editors : []; r.webhookId = str_(r.webhookId);
  return r;
}
function pbRule_(R, idx) { const x = R.ranks[String(idx)] || {}; const n = (v, d) => v === "" || v == null || isNaN(Number(v)) ? d : Number(v);
  return { hours: n(x.hours, PB_DEF_.hours), weekMin: n(x.weekMin, PB_DEF_.weekMin), reports: n(x.reports, PB_DEF_.reports), days: n(x.days, PB_DEF_.days), extra: (x.extra || []).map(str_).filter(Boolean) }; }
function pbWho_(prof) { return ((prof.title || "") + " " + voiceLast_(prof.name || "")).trim() + (prof.callsign ? " (" + prof.callsign + ")" : ""); }
function pbAccess_(acct) {
  const prof = acctProfile_(acct), person = rosterPerson_(acct.id) || {}, cs = person.callsign || prof.callsign || "", idx = rankIndex_(person.rank || "");
  const hc = PB_HC_RE_.test(callKey_(cs)) || prof.level === "owner";
  const R = pbRules_(), ed = R.editors.some(e => e && (e === acct.id || (callKey_(e) && callKey_(e) === callKey_(cs))));
  const nominate = hc || (idx >= 7 && idx <= PB_TOP_);
  return { prof: prof, idx: idx, callsign: cs, hc: hc, nominate: nominate, editor: hc || ed, view: nominate || ed, who: pbWho_(prof) };
}
// everyone the board can promote: Onboarding officers (PO → PO II) and the Personnel roster from PO II up to Major (→ Commander), not Honorary
function pbOfficers_() { return promoPeople_().filter(o => (o.trainee ? o.idx === 0 : o.idx >= 1) && o.idx < PB_TOP_ && !promoExempt_(o.rank)); }
function pbExtraKey_(idx, t) { return "pbx" + reqKey_(idx, t); }
// Promotions are every Friday. The duty week runs Friday 2:00 PM Eastern → the next Friday 2:00 PM.
// The board counts the weeks ending at the coming Friday cutoff; for the 24 hours after a cutoff (promotion day)
// it keeps counting the weeks that just closed, so High Command reviews exactly the period that ended.
const PB_TZ_ = "America/New_York", PB_DOW_ = 5, PB_HOUR_ = 14, PB_REVIEW_H_ = 24;
function pbCutoffOn_(ymd) {   // 2:00 PM Eastern on that calendar day, as a timestamp (DST-correct)
  const off = Utilities.formatDate(new Date(Date.parse(ymd + "T19:00:00Z")), PB_TZ_, "XXX");
  return Date.parse(ymd + "T" + (PB_HOUR_ < 10 ? "0" : "") + PB_HOUR_ + ":00:00" + off);
}
function pbYmdPlus_(ymd, days) { const d = new Date(Date.parse(ymd + "T12:00:00Z") + days * 864e5); return d.toISOString().slice(0, 10); }
function pbPeriod_(now, days) {
  const ymd = Utilities.formatDate(new Date(now), PB_TZ_, "yyyy-MM-dd"), dow = Number(Utilities.formatDate(new Date(now), PB_TZ_, "u")) % 7;   // 0 = Sunday … 5 = Friday
  let fri = pbYmdPlus_(ymd, -((dow - PB_DOW_ + 7) % 7));
  if (pbCutoffOn_(fri) > now) fri = pbYmdPlus_(fri, -7);
  const last = pbCutoffOn_(fri), review = now - last < PB_REVIEW_H_ * 3600e3;
  const endYmd = review ? fri : pbYmdPlus_(fri, 7), weeks = Math.max(1, Math.round((days || 14) / 7)), bounds = [];
  for (let w = 0; w <= weeks; w++) bounds.push(pbCutoffOn_(pbYmdPlus_(endYmd, -7 * w)));
  return { end: bounds[0], start: bounds[weeks], bounds: bounds, review: review, next: pbCutoffOn_(pbYmdPlus_(fri, 7)), last: last };
}
function pbEval_(o, R, L, checks, duty, rep, now) {
  const rule = pbRule_(R, o.idx), items = [], P = pbPeriod_(now, rule.days);
  // on-duty hours: total in the promotion period, and each Friday-to-Friday week of it (a light week is flagged but doesn't fail the total)
  const SR = duty(o.id), ses = SR.list, from = P.start, mins = t0 => ses.filter(x => x[0] >= t0[0] && x[0] < t0[1]).reduce((a, x) => a + (Number(x[2]) || 0), 0);
  const total = mins([P.start, P.end]), weeks = [];
  for (let w = 0; w < P.bounds.length - 1; w++) { const b = [P.bounds[w + 1], P.bounds[w]]; weeks.push({ from: b[0], to: b[1], min: mins(b), cur: b[0] <= now && now < b[1] }); }
  const done = w => w.to <= now;   // a week still in progress isn't "light" yet
  const low = rule.weekMin > 0 ? weeks.filter(w => done(w) && w.min < rule.weekMin * 60) : [];
  const rrH = (L.ranks || []).find(x => x.idx === o.idx), docHours = !!(rrH && rrH.reqs.some(q => q.auto && q.auto.type === "hours"));
  if (rule.hours > 0 && !docHours) items.push({ key: "pb:hours", t: rule.hours + " hours on duty in the " + weeks.length + " weeks before promotion day" + (rule.weekMin ? " (" + rule.weekMin + "+ each week)" : ""), auto: "hours", need: rule.hours * 60, have: total, done: total >= rule.hours * 60, src: SR.src,
    weeks: weeks.map(w => ({ from: w.from, to: w.to, min: w.min, cur: w.cur, low: rule.weekMin > 0 && done(w) && w.min < rule.weekMin * 60 })), warn: total >= rule.hours * 60 && low.length ? low.length + " week" + (low.length > 1 ? "s were" : " was") + " under " + rule.weekMin + " hours" : "" });
  const rr0 = (L.ranks || []).find(x => x.idx === o.idx), docReports = !!(rr0 && rr0.reqs.some(q => q.auto && q.auto.type === "reports"));
  if (rule.reports > 0 && !docReports) {   // reports they filed themselves: MDT forms + Data Link, a report in both counted once (same officer, within 90 min)
    const inP = t => t >= from && t < P.end, m = (rep.mdt[o.id] || []).filter(x => inP(x.at)), dp = (rep.dp[o.id] || []).filter(x => inP(x.at)), rb = ((rep.rb || {})[o.id] || []).filter(x => inP(x.at));
    // the same report showing up from more than one place (Report Builder copy -> CAD/Data Link -> MDT) counts once: same officer, within 90 min, different sources
    const ev = m.map(x => ({ at: x.at, s: "mdt" })).concat(dp.map(x => ({ at: x.at, s: "dp" })), rb.map(x => ({ at: x.at, s: "rb" }))).sort((a, b) => a.at - b.at), G = [];
    ev.forEach(x => { const g = G.find(g0 => !g0.s[x.s] && Math.abs(g0.at - x.at) <= 90 * 60000); if (g) g.s[x.s] = 1; else { const s0 = {}; s0[x.s] = 1; G.push({ at: x.at, s: s0 }); } });
    const n = G.length, both = m.length + dp.length + rb.length - n;
    items.push({ key: "pb:reports", t: rule.reports + " reports they filed in the same " + weeks.length + " weeks", auto: "reports14", need: rule.reports, have: n, done: n >= rule.reports,
      split: { mdt: m.length, dp: dp.length, rb: rb.length, both: both }, list: m.map(x => ({ at: x.at, t: x.title, src: "MDT" })).concat(dp.map(x => ({ at: x.at, t: x.title, src: "Data Link" })), rb.map(x => ({ at: x.at, t: x.title, src: "Report Builder" }))).sort((a, b) => b.at - a.at).slice(0, 12) }); }
  // the rank's requirements from the Promotion Guidelines doc (time in grade, trainings, SOP… and command sign-offs)
  const rr = (L.ranks || []).find(x => x.idx === o.idx);
  promoEval_(Object.assign({}, o, { pbWin: [P.start, P.end], pbHours: { total: total, weeks: weeks, weekMin: rule.weekMin, src: SR.src } }), rr, checks).items.forEach(x => items.push(Object.assign({}, x, { doc: true })));
  rule.extra.forEach(t => { const k = pbExtraKey_(o.idx, t), c = (checks || {})[k]; items.push({ key: k, t: t, auto: "", need: 0, have: null, done: !!c, by: c ? c.by : "", at: c ? c.at : 0, manual: !!c, extra: true }); });
  const autos = items.filter(x => x.auto), manual = items.filter(x => !x.auto);
  return { items: items, done: items.filter(x => x.done).length, total: items.length, terminal: autos.length > 0 && autos.every(x => x.done),
    openManual: manual.filter(x => !x.done).length, ready: items.length > 0 && items.every(x => x.done), hoursMin: total, lowWeeks: low.length };
}
// the Personnel roster as slots: one per row that has a rank in column B (section headings have [x/y] in them)
// where things are on the LSPD Personnel Roster, read from its header row (Billet · Unit · Name · Discord ID · Promo Date), so
// added or moved columns don't break promotions. Falls back to B / D / F / G / H (0-based 1, 3, 5, 6, 7).
function persCols_(d) {
  const C = { billet: 1, cs: 3, name: 5, id: 6, date: 7, hr: -1 };
  for (let i = 0; i < Math.min(20, d.length); i++) { const h = d[i].map(x => str_(x).toLowerCase().trim());
    const id = h.findIndex(x => /discord/.test(x)), nm = h.findIndex(x => /^(officer'?s? )?name$/.test(x)); if (id < 0 || nm < 0) continue;
    const f = re => h.findIndex(x => re.test(x));
    C.hr = i; C.id = id; C.name = nm;
    const b = f(/^(billet|rank)$/); if (b >= 0) C.billet = b;
    const u = f(/^(unit|callsign|call sign)$/); if (u >= 0) C.cs = u;
    const dt = f(/promo/); if (dt >= 0) C.date = dt; break; }
  return C;
}
function pbSlots_() {
  const sh = rosterBook_().getSheetByName(PERSONNEL_TAB_); if (!sh) throw new Error("The \"" + PERSONNEL_TAB_ + "\" tab wasn't found in the roster sheet.");
  const n = sh.getLastRow(), W = Math.min(sh.getLastColumn(), 30), rng = sh.getRange(1, 1, n, W), v = rng.getValues(), d = rng.getDisplayValues(), F = rng.getFormulas(), C = persCols_(d);
  const rows = [];
  for (let i = Math.max(0, C.hr + 1); i < n; i++) { const b = str_(d[i][C.billet]).trim(); if (!b || /\[/.test(b)) continue; const idx = rankIndex_(b); if (idx < 0) continue;
    rows.push({ r: i + 1, billet: b, idx: idx, head: /^head\b/i.test(b), cs: str_(d[i][C.cs]).trim(), name: str_(d[i][C.name]).trim(), id: str_(d[i][C.id]).replace(/\D/g, ""), nameRaw: v[i][C.name], idRaw: v[i][C.id],
      fx: !!(F[i][C.name] || F[i][C.id]), fxG: !!F[i][C.date] }); }
  // LSPD Onboarding Roster: A callsign, C name, D Discord ID, I status, J training status, K date (PO → PO II comes from here)
  const ob = rosterBook_().getSheetByName(ONBOARD_TAB_), onb = [];
  if (ob) { const m = ob.getLastRow(), orng = ob.getRange(1, 1, m, 11), ov = orng.getValues(), od = orng.getDisplayValues();
    for (let i = 0; i < m; i++) { const id = str_(od[i][3]).replace(/\D/g, ""); if (id.length < 15) continue;
      onb.push({ r: i + 1, cs: str_(od[i][0]).trim(), name: str_(od[i][2]).trim(), id: id, nameRaw: ov[i][2], idRaw: ov[i][3], idx: 0, billet: "Police Officer (Onboarding)" }); } }
  return { sh: sh, rows: rows, ob: ob, onb: onb, C: C };
}
// the drop-down's own spelling of an option (matched ignoring case), so the reset value is always a valid choice
function pbDropOpt_(cell, want) {
  try { const v = cell.getDataValidation(); if (v && v.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) {
    const hit = (v.getCriteriaValues()[0] || []).find(x => str_(x).trim().toLowerCase() === want.toLowerCase()); if (hit != null) return str_(hit); } } catch (e) {}
  return want;
}
function pbOpenSlot_(S, idx) { return S.rows.find(x => x.idx === idx && !x.head && !x.name && !x.id && !x.fx); }
function pbView_(acct, A) {
  const now = Date.now(), R = pbRules_(), L = promoLadderKeys_(), checks = pchkAll_(), duty = dutySums_(); SOP_MEMO_ = sopIds_();
  // reports each officer FILED on the MDT (the form's own officer box / lead officer), and the Data Link's
  REP_MEMO_ = null; const DS = dpState_(), dpOn = !!DS.at, dps = dpOn ? dpShifts_() : {}, rep = repSources_();
  const dpIds = {}; if (dpOn) { const P0 = dpPids_(); Object.keys(P0).forEach(k => dpIds[P0[k]] = 1); }
  // hours: Data Link shifts where we have them (every officer, exact clock-in/out); before its first known shift, the On Duty role log
  const role = duty, dutyOf = id => { const d0 = dps[id] || [], r0 = role[id] || [];
    if (!d0.length) return { list: r0, src: dpIds[id] ? "dp" : r0.length ? "role" : "none" };
    const first = Math.min.apply(null, d0.map(x => x[0])); return { list: r0.filter(x => x[0] < first).concat(d0), src: "dp" }; };
  const E = pbEntries_(), active = {}; E.forEach(e => { if (e.status === "nominated" || e.status === "approved") active[e.id] = e; });
  // who has signed in to the portal with Discord (only they can be duty-tracked until there's a bot)
  const links = {}; Object.keys(PROPS_.getProperties()).forEach(k => { const m = /^DLINK_(\d+)$/.exec(k); if (m) links[m[1]] = 1; });
  const unlinked = promoPeople_().filter(o => !links[o.id] && !dpIds[o.id] && !promoExempt_(o.rank)).map(o => ({ callsign: o.callsign, name: o.name, rank: o.trainee ? "Police Officer (Onboarding)" : o.rank, idx: o.idx }))
    .sort((a, b) => b.idx - a.idx || String(a.callsign).localeCompare(String(b.callsign)));
  let PUN = { ok: false, by: {} }; try { PUN = punAll_(false); } catch (e0) { PUN = { ok: false, why: errMsg_(e0), by: {} }; }
  const officers = pbOfficers_().map(o => {
    const ev = pbEval_(o, R, L, checks[o.id], dutyOf, rep, now), e = active[o.id];
    // punishments from the LSPD Utility posts: anything active or from the last 60 days; an active strike makes them not eligible
    const pl = ((PUN.by || {})[o.id] || []).filter(x => x.active || now - x.at < 60 * 864e5), stk = pl.filter(x => x.active && x.strike);
    if (PUN.ok) { ev.items.unshift({ key: "pb:strike", t: "No active strike", auto: "strike", need: 0, have: stk.length, done: !stk.length, list: pl });
      ev.done = ev.items.filter(x => x.done).length; ev.total = ev.items.length; ev.ready = ev.items.every(x => x.done); ev.terminal = ev.items.filter(x => x.auto).every(x => x.done); }
    ev.pun = pl; ev.strike = stk.length ? stk[0] : null;
    return Object.assign({ id: o.id, callsign: o.callsign, name: o.name, rank: o.rank, idx: o.idx, next: RANKS_[o.idx + 1], tigDays: o.tigDays, linked: !!links[o.id] || !!dpIds[o.id], dp: !!dpIds[o.id],
      canNominate: A.hc || o.idx + 1 < A.idx, entry: e ? { entry: e.entry, status: e.status, by: e.by, at: e.at, note: e.note, apBy: e.apBy, apAt: e.apAt } : null }, ev);
  });
  let open = {}, slotErr = "";
  const sc = CacheService.getScriptCache(), sHit = sc.get("pb_open");
  if (sHit) open = JSON.parse(sHit);
  else try { const S = pbSlots_(); S.rows.forEach(x => { if (!x.head && !x.name && !x.id && !x.fx) open[x.idx] = (open[x.idx] || 0) + 1; }); sc.put("pb_open", JSON.stringify(open), 300); } catch (e) { slotErr = errMsg_(e); }
  const ranks = []; for (let i = 0; i < PB_TOP_; i++) { const ru = pbRule_(R, i); ranks.push({ idx: i, name: RANKS_[i], next: RANKS_[i + 1], abbr: PB_ABBR_[i], open: open[i + 1] || 0, rule: ru,
    doc: ((L.ranks || []).find(x => x.idx === i) || { reqs: [] }).reqs.map(q => ({ t: q.t, auto: q.auto ? q.auto.type : "" })) }); }
  const JOBS = {}; dpJobsAll_().forEach(j => JOBS[j.id] = j);
  const DR = pbDr_();
  const recent = E.filter(e => e.status === "promoted" && e.doneAt > now - 30 * 864e5).sort((a, b) => b.doneAt - a.doneAt).slice(0, 40)
    .map(e => ({ entry: e.entry, id: e.id, officer: e.officer, from: e.from, to: e.to, fromIdx: e.fromIdx, at: e.doneAt, newCs: e.newCs, oldCs: e.callsign, result: e.result, discord: e.discord, todo: pbTodo_(e), dpJob: dpJobPub_(JOBS[e.entry]), auto: DR[e.entry] ? { n: DR[e.entry].n, max: PB_DR_MAX_, at: DR[e.entry].at, why: DR[e.entry].why, live: !e.discord && DR[e.entry].n < PB_DR_MAX_ && e.doneAt > now - 3 * 864e5 } : null }));
  const PP = pbPeriod_(now, PB_DEF_.days);
  const punInfo = { ok: !!PUN.ok, at: PUN.at || 0, why: PUN.why || "", stale: !!PUN.stale, partial: !!PUN.partial, days: PUN.days || PUN_DAYS_ };
  return { ok: true, pun: punInfo, dp: dpOn ? { at: DS.at, full: DS.full || 0, by: DS.by || "", officers: DS.officers || 0, onDuty: DS.onDuty || 0, matched: Object.keys(dpIds).length } : null, unlinked: unlinked, period: { start: PP.start, end: PP.end, review: PP.review, next: PP.next, last: PP.last }, me: { hc: A.hc, nominate: A.nominate, editor: A.editor, idx: A.idx, callsign: A.callsign, dpOwner: (() => { const own = PROPS_.getProperty("DP_OWNER"); return own ? own === acct.id : A.hc && dpKeys_().some(k => k.by === A.who); })() }, officers: officers, ranks: ranks, recent: recent, slotError: slotErr,
    editors: A.editor ? R.editors : [], webhookId: A.editor ? R.webhookId : "", webhooks: A.editor ? getWebhooks_().map(w => ({ id: w.id, name: w.name })) : [], doc: L.doc, at: now };
}
// ---- the Discord side of a promotion push (the MDT bot): nickname "L-### | ABBR Name | LSPD", old rank role off, new one on.
//      Which role is which rank comes from Admin -> Discord -> Role map (kind "rank").
function pbNick_(todoNick, e) {
  if (todoNick.length <= 32) return todoNick;
  const toIdx = rankIndex_(e.to), nm = cleanName_(str_(e.officer).replace(/^.*\|\s*/, "")), pre = (e.newCs ? e.newCs + " | " : "") + (PB_ABBR_[toIdx] || "") + " ", post = " | LSPD";
  return (pre + nm.slice(0, Math.max(3, 32 - pre.length - post.length)) + post).slice(0, 32);
}
function pbRankRoles_() {   // { rankIdx: [roleId, …] } and { roleId: rankIdx }
  const map = roleMap_(), byRank = {}, rankOf = {};
  Object.keys(map).forEach(r => { if (map[r] && map[r].kind === "rank" && map[r].rank != null) { const k = Number(map[r].rank); (byRank[k] = byRank[k] || []).push(r); rankOf[r] = k; } });
  return { byRank: byRank, rankOf: rankOf };
}
// Admin -> Discord -> Promotion roles: { rankIdx: { add: [roleId], remove: [roleId] } } for "promoted TO this rank".
// No roles set for a rank = the Role map's rank role. Other ranks' roles from the Role map always come off.
function pbPromoRoles_() { try { return JSON.parse(PROPS_.getProperty("PROMO_ROLES") || "{}") || {}; } catch (e) { return {}; } }
function pbRolesFor_(toIdx, held, RR, PR) {
  const c = PR[toIdx] || {}, add = (c.add && c.add.length ? c.add : RR.byRank[toIdx] || []).slice();
  const rm = held.filter(r => add.indexOf(r) === -1 && ((c.remove || []).indexOf(r) !== -1 || (RR.rankOf[r] != null && RR.rankOf[r] !== toIdx)));
  return { add: add, remove: rm, custom: !!(c.add && c.add.length) };
}
function pbDiscordPlan_(plan) {
  if (!PROPS_.getProperty("BOT_TOKEN")) return { ok: false, why: "no MDT bot token is saved", people: [] };
  const RR = pbRankRoles_(), PR = pbPromoRoles_(), names = {}, out = { ok: true, people: [], mapped: Object.keys(RR.rankOf).length + Object.keys(PR).length };
  const gr = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/roles"); if (gr.c === 200 && gr.j) gr.j.forEach(r => names[str_(r.id)] = str_(r.name));
  const nm = id => names[id] ? "@" + names[id] : id;
  plan.forEach(p => {
    const toIdx = rankIndex_(p.to), base = pbRolesFor_(toIdx, [], RR, PR), x = { id: p.id, officer: p.officer, from: p.from, to: p.to, nick: pbNick_(pbTodo_(p).nick, p), add: base.add.map(r => ({ id: r, name: nm(r) })), remove: [] };
    if (!x.add.length) x.warn = "No roles are set for " + p.to + " (Admin → Discord → Promotion roles).";
    const m = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/members/" + p.id);
    if (m.c === 404) x.skip = "not in the Discord server"; else if (m.c !== 200) x.skip = m.why;
    else { const R = (m.j.roles || []).map(String); x.cur = str_(m.j.nick || (m.j.user && (m.j.user.global_name || m.j.user.username)) || "");
      x.remove = pbRolesFor_(toIdx, R, RR, PR).remove.map(r => ({ id: r, name: nm(r) }));
      x.add.forEach(a => { if (R.indexOf(a.id) !== -1) a.has = true; }); }
    out.people.push(x);
  });
  return out;
}
function pbDiscordApply_(done, A) {
  const RR = pbRankRoles_(), PR = pbPromoRoles_(), why = "Promotion pushed by " + A.who, res = [];
  done.forEach(p => {
    const toIdx = rankIndex_(p.to), x = { id: p.id, officer: p.officer, nick: pbNick_(pbTodo_(p).nick, p), notes: [], removed: 0, added: 0 };
    const m = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/members/" + p.id);
    if (m.c !== 200) { x.notes.push(m.c === 404 ? "not in the Discord server" : m.why); res.push(x); return; }
    const R = (m.j.roles || []).map(String);
    // 1) nickname  2) roles (only once the nickname is done)  3) the Data Link move (pbPush_, only once both are done)
    const nk = rqApi_("patch", "/guilds/" + RQ_GUILD_ + "/members/" + p.id, { nick: x.nick }, why); x.nickOk = nk.c === 200 || nk.c === 204;
    if (!x.nickOk) { x.notes.push("nickname: " + nk.why + " (roles and the Data Link wait until it's fixed)"); res.push(x); Utilities.sleep(900); return; }
    const RF = pbRolesFor_(toIdx, R, RR, PR);
    RF.remove.forEach(r => { const q = rqApi_("delete", "/guilds/" + RQ_GUILD_ + "/members/" + p.id + "/roles/" + r, null, why); if (q.c === 204 || q.c === 200) x.removed++; else x.notes.push("remove role: " + q.why); });
    const add = RF.add; if (!add.length) x.notes.push("no roles are set for " + p.to + " in Promotion roles");
    add.forEach(r => { if (R.indexOf(r) !== -1) { x.added++; return; } const q = rqApi_("put", "/guilds/" + RQ_GUILD_ + "/members/" + p.id + "/roles/" + r, null, why); if (q.c === 204 || q.c === 200) x.added++; else x.notes.push("add role: " + q.why); });
    x.ok = x.nickOk && add.length > 0 && !x.notes.length; res.push(x); Utilities.sleep(900);
  });
  return res;
}
// ---- the promotion announcement the MDT bot posts (Components V2: the letterhead banner + the list), channel #promotions ----
const ANN_ARROW_ = "<a:55607redarrowright:1441883493574508665>";   // the server's red arrow emoji (the bot is in the LSPD server, so it can use it)
const ANN_CH_ = "1177953788515057754", ANN_ROLE_ = "1176588748016848957", ANN_TICKET_CH_ = "1428779501055246498";
const ANN_ABBR_ = ["PO", "PO2", "PO3", "CPL", "SGT", "SSGT", "SGM", "LT", "CPT", "MJR", "CMDR", "DC", "AC", "COP"];
const ANN_LBL_ = ["PO", "PO2", "PO3", "CPL", "SGT", "SSGT", "SGM", "Lieutenant", "Captain", "Major", "Commander", "Deputy Chief", "Assistant Chief", "Chief of Police"];
// original closing lines (one per post, never the same one twice in a row); the last two are the department's own
const ANN_QUOTES_ = [
  ["Rank is not a reward for what you have done.", "It is trust placed in what you will do next."],
  ["A new rank changes your title.", "How you carry it is what changes the department."],
  ["Lead from the front, and the standard follows you.", ""],
  ["Every stripe is earned on the street and kept through character.", ""],
  ["The badge opens the door. Your conduct decides how far you go.", ""],
  ["Leadership is not about being in charge.", "It is about taking care of the people in your charge."],
  ["Promotion is the department's way of saying: we trust you with more.", ""],
  ["The higher you rise, the more people are watching how you serve.", ""],
  ["Good officers follow the standard. Great ones set it.", ""],
  ["Authority is given. Respect is earned, one shift at a time.", ""],
  ["Your rank tells people where you stand.", "Your example tells them why."],
  ["Integrity is how you work when the radio is quiet.", ""],
  ["The best supervisors were once the officers everyone wanted to work beside.", ""],
  ["Wear the new rank with pride, and carry its weight with humility.", ""],
  ["Leaders are measured by the officers they help build.", ""],
  ["Stand ready, stay humble, and lift others as you climb.", ""],
  ["A promotion is not the finish line. It is the next call for service.", ""],
  ["Consistency earns the rank. Character keeps it.", ""],
  ["Command is not a privilege. It is a responsibility to everyone below you on the roster.", ""],
  ["The uniform looks the same. The expectations do not.", ""],
  ["Hard work gets noticed. Integrity gets remembered.", ""],
  ["You were chosen because you showed up, stepped up, and never let the standard slip.", ""],
  ["Leadership in this department isn't defined by a badge or a stripe,", "but by the standards you hold when no one is watching."],
  ["Earn it every day: the rank, the trust, and the respect.", ""],
  ["Keep setting the bar, stay hungry, and lead from the front.", ""],
  ["Protect with courage, serve with honor, and lead with heart.", ""],
  ["Your next rank is built on how you handle this one.", ""],
  ["The department rises when its officers do.", ""],
  ["Serve the city, support your team, and let your work speak for you.", ""]
];
function annQuotePick_() { const last = Number(PROPS_.getProperty("ANN_LASTQ")); let i = Math.floor(Math.random() * ANN_QUOTES_.length); if (i === last) i = (i + 1) % ANN_QUOTES_.length; return i; }
// list: [{ fromIdx, oldCs, officer, id }] -> { msgs: [[component, …] per message], users }
function annBuild_(list, kind, qi) {
  const nm = o => str_(o.officer).replace(/^.*\|\s*/, "").trim().replace(/([a-z])\s?R[AM]$/, "$1"), num = c => { const m = /(\d+)/.exec(c || ""); return m ? +m[1] : 1e9; };
  const line = o => (o.oldCs ? o.oldCs + " | " : "") + (ANN_ABBR_[o.fromIdx] || "") + " " + nm(o) + " | LSPD  " + ANN_ARROW_ + "  " + (o.id ? "<@" + o.id + ">" : "");
  const Q = ANN_QUOTES_[qi] || ANN_QUOTES_[0], quote = "> **" + Q[0] + "**" + (Q[1] ? "\n> *" + Q[1] + "*" : "");
  const T = c => ({ type: 10, content: c }), SEP = { type: 14, divider: true, spacing: 1 };
  const GAP = "\n-# \u200b\n";   // a small gap between officers (an empty line of Discord's small text)
  let head = [], secs = [], foot = [];
  if (kind === "prob") {
    const po = list.filter(o => o.fromIdx === 0).sort((a, b) => num(a.oldCs) - num(b.oldCs));
    head = [T("**Congratulations to the following officer" + (po.length === 1 ? "" : "s") + " for successfully completing all training requirements!**")];
    secs = [T("### Probationary Move Up\n-# PO  →  PO2\n" + po.map(line).join(GAP))];
    foot = [T(quote), T("**Welcome to full duty!**\nEveryone (<@&" + ANN_ROLE_ + ">), please join us in congratulating them and wishing them the best as they hit the streets. Stay safe out there!"), T("*__Signed,__*\n**LSPD FTO Command**")];
  } else {
    const cats = [["Command Promotions", i => i >= 7], ["Supervisory Promotions", i => i >= 4 && i <= 6], ["Supervisor in Training", i => i === 3], ["Officer Promotions", i => i <= 2]];
    head = [T("Congratulations to all the officers below that have dedicated time and effort to our department. Your efforts do not go unnoticed, and I am extremely happy to see you continue moving up the ranks. These promotions and your new ranks mean increased responsibilities, and the standards to which you are being held accountable also go up.\n\n**All, join me in congratulating these officers on their well-deserved promotions!**")];
    cats.forEach(([title, test]) => { const C = list.filter(o => test(o.fromIdx + 1)); if (!C.length) return;
      const steps = [...new Set(C.map(o => o.fromIdx))].sort((a, b) => b - a);
      secs.push(T("### " + title + "\n" + steps.map(f => "-# " + String(ANN_LBL_[f] || "").toUpperCase() + "  →  " + String(ANN_LBL_[f + 1] || "").toUpperCase() + "\n" + C.filter(o => o.fromIdx === f).sort((a, b) => num(a.oldCs) - num(b.oldCs)).map(line).join(GAP)).join("\n\n"))); });
    foot = [T(quote), T("-# If you think that you have met the requirements but we might have missed you, or forgot to log the reports on Discord, please open a <#" + ANN_TICKET_CH_ + "> and one of our COMMAND+ members will gladly assist you (Supervisor+ open a High Command Ticket). Before you do that, make sure you review the Promotion Guidelines."),
      T("<@&" + ANN_ROLE_ + ">\n\n*__Signed,__*\n**__LSPD Executive Oversight High Command Team & Command Team__**")];
  }
  // Discord allows about 4,000 characters of text per message: a long list carries on in a second message (the banner stays on the first)
  const len = L => L.reduce((n, c) => n + (c.content ? c.content.length : 0), 0), msgs = []; let cur = [{ type: 12, items: [{ media: { url: "attachment://promotion-banner.jpg" } }] }].concat(head, [SEP]);
  secs.forEach((sec, i) => { if (len(cur) + sec.content.length > 3600 && cur.some(c => c.type === 10)) { msgs.push(cur); cur = []; } cur.push(sec); if (i < secs.length - 1) cur.push(SEP); });
  if (len(cur) + len(foot) > 3900) { msgs.push(cur); cur = []; } else cur.push(SEP);
  cur = cur.concat(foot); msgs.push(cur);
  return { msgs: msgs.map(m => [{ type: 17, accent_color: 0x1F3A6E, components: m }]), users: list.map(o => o.id).filter(Boolean) };
}
function annPost_(built, bannerB64, ch, test, wide) {
  const tok = PROPS_.getProperty("BOT_TOKEN"); if (!tok) return { ok: false, error: "no MDT bot token is saved" };
  ch = ch || ANN_CH_;
  const am = test ? { parse: [] } : { parse: [], users: built.users.slice(0, 100), roles: [ANN_ROLE_] }; let first = "";
  if (test) built.msgs[0][0].components.splice(1, 0, { type: 10, content: "-# 🧪 TEST COPY: only you got this, and nobody was pinged. The real post goes to #promotions when you push." });
  // full width: the same parts without the framed panel, so the text runs the whole width of the channel
  if (wide) built.msgs = built.msgs.map(m => m[0].components);
  const top = i => (built.msgs[i][0] && built.msgs[i][0].type === 17) ? built.msgs[i][0].components : built.msgs[i];
  for (let i = 0; i < built.msgs.length; i++) {
    const body = { flags: 32768, components: built.msgs[i], allowed_mentions: am };
    let c, txt;
    if (i === 0 && bannerB64) {
      body.attachments = [{ id: 0, filename: "promotion-banner.jpg" }];
      const send = () => botFetch_("/channels/" + ch + "/messages", { method: "post", headers: { Authorization: "Bot " + tok }, payload: { payload_json: JSON.stringify(body), "files[0]": Utilities.newBlob(Utilities.base64Decode(str_(bannerB64).replace(/^data:[^,]*,/, "")), "image/jpeg", "promotion-banner.jpg") } });
      let r = send(); c = r.getResponseCode(); txt = r.getContentText();
      if (c === 429) { let w = 2; try { w = Number(JSON.parse(txt).retry_after) || 2; } catch (e) {} if (w <= 8) { Utilities.sleep(Math.ceil(w * 1000) + 250); r = send(); c = r.getResponseCode(); txt = r.getContentText(); } else return { ok: false, rate: Math.ceil(w), error: "Discord is rate limiting the bot (wait " + Math.ceil(w) + " s)", url: first }; }
    } else {
      if (i === 0) { const L0 = top(0).filter(x => x.type !== 12); if (built.msgs[0][0] && built.msgs[0][0].type === 17) built.msgs[0][0].components = L0; else { built.msgs[0] = L0; body.components = L0; } }
      const r = rqApi_("post", "/channels/" + ch + "/messages", body); c = r.c; txt = JSON.stringify(r.j || {}); if (c !== 200) return { ok: false, error: r.why, url: first };
    }
    let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (c === 429) return { ok: false, rate: Math.ceil(Number(j && j.retry_after) || 30), error: "Discord is rate limiting the bot", url: first };
    if (c !== 200) return { ok: false, error: "Discord said " + c + (j && j.message ? ": " + j.message : ""), url: first };
    if (!first && j && j.id) first = "https://discord.com/channels/" + (test ? "@me" : RQ_GUILD_) + "/" + ch + "/" + j.id;
    Utilities.sleep(400);
  }
  return { ok: true, url: first };
}
// ---- automatic Discord retries for promotions the push couldn't finish (rate limits, Discord hiccups) ----
// the 10-minute timer tries again, up to PB_DR_MAX_ times over the next 3 days; done -> ticked off + Data Link move starts
const PB_DR_MAX_ = 6;
function pbDr_() { try { return JSON.parse(PROPS_.getProperty("PB_DRETRY") || "{}") || {}; } catch (e) { return {}; } }
function pbDrPut_(R) { const now = Date.now(); Object.keys(R).forEach(k => { if (now - (R[k].at || 0) > 7 * 864e5) delete R[k]; }); PROPS_.setProperty("PB_DRETRY", JSON.stringify(R)); }
function pbDrNote_(entries, res) { const R = pbDr_(), now = Date.now(); res.forEach(x => { const e = entries.find(p => p.id === x.id); if (!e) return; const k = e.entry; if (x.ok) { delete R[k]; return; } R[k] = { n: ((R[k] || {}).n || 0) + 1, at: now, why: clip_((x.notes || []).join(", "), 160) }; }); pbDrPut_(R); }
function pbDiscordAuto_(A) {
  if (!PROPS_.getProperty("BOT_TOKEN")) return 0;
  const R = pbDr_(), now = Date.now(), who = A ? A.who : "the MDT (automatic retry)";
  const E = pbEntries_().filter(e => e.status === "promoted" && !e.discord && e.doneAt > now - 3 * 864e5 && (R[e.entry] ? R[e.entry].n < PB_DR_MAX_ && now - (R[e.entry].at || 0) > 8 * 60e3 : now - e.doneAt < 864e5)).slice(0, 8);   // (pushes from the last day that never got a try are picked up too)
  if (!E.length) return 0;
  const list = E.map(e => ({ id: e.id, entry: e.entry, officer: e.officer, from: e.from, to: e.to, newCs: e.newCs, oldCs: e.callsign })), res = pbDiscordApply_(list, A || { who: who });
  pbDrNote_(list, res);
  const ok = res.filter(x => x.ok).map(x => x.id);
  if (ok.length) withLock_(() => { const E2 = pbEntries_(), pb = pbSheet_(); list.filter(p => ok.indexOf(p.id) !== -1).forEach(p => { const e = E2.find(y => y.entry === p.entry); if (!e) return;
    pb.getRange(e.row, 17).setValue(cellSafe_("Done by the MDT bot (automatic retry)")); try { dpJobAdd_(e, who); } catch (e2) {} }); return { ok: true }; });
  return ok.length;
}
function pbTodo_(e) {
  const toIdx = rankIndex_(e.to), nm = cleanName_(e.officer.replace(/^.*\|\s*/, ""));
  return { nick: (e.newCs ? e.newCs + " | " : "") + (PB_ABBR_[toIdx] || "") + " " + nm + " | LSPD", add: e.to, remove: e.from };
}
function pbHandle_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const A = pbAccess_(acct), a = d.action;
  if (!A.view) return { ok: false, error: "The promotion board is for Lieutenants and above." };
  const id = str_(d.id), stamp = () => new Date(), clear = () => { try { CacheService.getScriptCache().removeAll(["promo_people", "rp_" + id]); } catch (e) {} };
  const find = () => pbOfficers_().find(o => o.id === id);
  if (a === "pbPunRefresh") { const P = punAll_(true); return { ok: !!P.ok, error: P.ok ? "" : "Couldn't read the punishment posts: " + P.why + "." }; }
  if (a === "pbNominate") {
    if (!A.nominate) return { ok: false, error: "Only Lieutenants and above can put officers up for promotion." };
    const o = find(); if (!o) return { ok: false, error: "That officer isn't on the Personnel roster (or can't be promoted here)." };
    if (!A.hc && !(o.idx + 1 < A.idx)) return { ok: false, error: "You can only put officers up to a rank below your own. High Command can do this one." };
    let stk = null; try { stk = ((punAll_(false).by || {})[id] || []).find(x => x.active && x.strike); } catch (e) {}
    if (stk && !(A.hc && d.force)) return { ok: false, strike: true, error: o.name + " has an active " + stk.what + (stk.no ? " (case " + stk.no + ")" : "") + ", so they aren't eligible for promotion" + (A.hc ? "." : ". High Command can still put them up.") };
    const r = withLock_(() => {
      if (pbEntries_().some(e => e.id === id && (e.status === "nominated" || e.status === "approved"))) return { ok: false, error: "Already on the promotion list." };
      const en = Utilities.getUuid().slice(0, 8);
      pbSheet_().appendRow([en, "'" + id, cellSafe_((o.callsign ? o.callsign + " | " : "") + o.name), o.callsign, RANKS_[o.idx], RANKS_[o.idx + 1], o.idx, "nominated", cellSafe_(A.who), stamp(), cellSafe_(clip_(str_(d.note), 300)), "", "", "", "", "", ""]);
      return { ok: true, entry: { entry: en, status: "nominated", by: A.who, at: Date.now(), note: clip_(str_(d.note), 300) } };
    }); return r;
  } else if (a === "pbRemove" || a === "pbApprove") {
    const r = withLock_(() => {
      const e = pbEntries_().find(x => x.id === id && (x.status === "nominated" || x.status === "approved")); if (!e) return { ok: false, error: "They're not on the promotion list any more." };
      const sh = pbSheet_();
      if (a === "pbApprove") {
        if (!A.hc) return { ok: false, error: "Only High Command can approve promotions." };
        sh.getRange(e.row, 8).setValue(d.on === false ? "nominated" : "approved");
        sh.getRange(e.row, 12, 1, 2).setValues(d.on === false ? [["", ""]] : [[cellSafe_(A.who), stamp()]]);
        return { ok: true, apBy: d.on === false ? "" : A.who };
      } else {
        if (!A.hc && e.by !== A.who) return { ok: false, error: "Only High Command or the person who nominated them can take them off the list." };
        sh.getRange(e.row, 8).setValue("returned"); sh.getRange(e.row, 16).setValue(cellSafe_("Returned by " + A.who + (str_(d.reason) ? ": " + clip_(str_(d.reason), 200) : "")));
      }
      return { ok: true };
    }); return r;
  } else if (a === "pbCheck") {
    if (!A.nominate) return { ok: false, error: "Only command can sign off requirements." };
    const o = find(); if (!o) return { ok: false, error: "That officer isn't on the roster any more." };
    const L = promoLadderKeys_(), rr = (L.ranks || []).find(x => x.idx === o.idx), q = rr && rr.reqs.find(x => x.key === str_(d.key));
    const ex = pbRule_(pbRules_(), o.idx).extra.find(t => pbExtraKey_(o.idx, t) === str_(d.key));
    if (!q && !ex) return { ok: false, error: "That requirement changed. Refresh the board." };
    if (q && q.auto) return { ok: false, error: "The terminal counts this one itself." };
    withLock_(() => { const sh = pchkSheet_(), have = (pchkAll_()[o.id] || {})[str_(d.key)];
      if (d.on && !have) sh.appendRow(["'" + o.id, cellSafe_((o.callsign ? o.callsign + " | " : "") + o.name), cellSafe_(RANKS_[o.idx]), str_(d.key), cellSafe_(q ? q.t : ex), cellSafe_(A.who), stamp()]);
      if (!d.on && have) sh.deleteRow(have.row); return { ok: true }; });
    clear(); return { ok: true, by: d.on ? A.who : "" };
  } else if (a === "pbRules") {
    if (!A.editor) return { ok: false, error: "Only High Command and the people they pick can change requirements." };
    const R = pbRules_(), inR = d.rules || {}, num = (v, lo, hi) => v === "" || v == null ? "" : Math.max(lo, Math.min(hi, Math.round(Number(v) * 10) / 10 || 0));
    const ranks = {}; Object.keys(inR.ranks || {}).forEach(k => { const i = Number(k); if (!(i >= 0 && i < PB_TOP_)) return; const x = inR.ranks[k] || {};
      ranks[String(i)] = { hours: num(x.hours, 0, 200), weekMin: num(x.weekMin, 0, 100), reports: num(x.reports, 0, 200), days: num(x.days, 7, 60) || PB_DEF_.days,
        extra: (Array.isArray(x.extra) ? x.extra : []).map(t => clip_(str_(t), 200)).filter(Boolean).slice(0, 12) }; });
    R.ranks = ranks;
    if (A.hc) { R.editors = (Array.isArray(inR.editors) ? inR.editors : []).map(x => clip_(str_(x), 40)).filter(Boolean).slice(0, 20); R.webhookId = str_(inR.webhookId); }
    PROPS_.setProperty("PB_RULES", JSON.stringify(R));
  } else if (a === "pbSyncKey") {
    if (!dpIsOwner_(acct, A)) return { ok: false, error: "Only the portal owner can set up the Data Link sync." };
    return { ok: true, key: dpNewKey_(A), keys: dpKeyList_() };
  } else if (a === "pbSyncKeys" || a === "pbSyncRevoke") {
    if (!dpIsOwner_(acct, A)) return { ok: false, error: "Only the portal owner can manage sync keys." };
    if (a === "pbSyncRevoke") withLock_(() => { PROPS_.setProperty("DP_KEYS", JSON.stringify(dpKeys_().filter(k => k.h.slice(0, 10) !== str_(d.id)))); return { ok: true }; });
    return { ok: true, keys: dpKeyList_() };
  } else if (a === "pbDiscordDone") {
    if (!A.editor && !A.hc) return { ok: false, error: "Only High Command can tick these off." };
    return withLock_(() => { const e = pbEntries_().find(x => x.entry === str_(d.entry)); if (e) pbSheet_().getRange(e.row, 17).setValue(d.on === false ? "" : cellSafe_("Done by " + A.who));
      const job = !e ? null : d.on === false ? dpJobPub_(dpJobsAll_().find(x => x.id === e.entry)) : dpJobAdd_(e, A.who);   // Discord finished by hand -> the Data Link move starts; un-ticking never cancels one
      return { ok: true, dpJob: job }; });
  } else if (a === "pbDiscordRetry") {   // run the Discord part again (nickname, then roles) for officers it didn't finish; done -> ticked off + Data Link move starts
    if (!A.editor && !A.hc) return { ok: false, error: "Only High Command can do this." };
    if (!PROPS_.getProperty("BOT_TOKEN")) return { ok: false, error: "No MDT bot token is saved." };
    const want = (Array.isArray(d.entries) ? d.entries : [str_(d.entry)]).map(str_).filter(Boolean).slice(0, 20);
    const E = pbEntries_(), list = want.map(en => E.find(x => x.entry === en)).filter(e => e && e.status === "promoted" && !e.discord);
    if (!list.length) return { ok: true, results: [] };
    const L2 = list.map(e => ({ id: e.id, entry: e.entry, officer: e.officer, from: e.from, to: e.to, newCs: e.newCs, oldCs: e.callsign })), res = pbDiscordApply_(L2, A), out = []; try { pbDrNote_(L2, res); } catch (e) {}
    withLock_(() => { const E2 = pbEntries_(), pb = pbSheet_(); res.forEach(x => { const e = E2.find(y => y.id === x.id && list.some(l => l.entry === y.entry)); if (!e) return;
      let job = null; if (x.ok) { pb.getRange(e.row, 17).setValue(cellSafe_("Done by the MDT bot (retried by " + A.who + ")")); try { job = dpJobAdd_(e, A.who); } catch (e2) {} }
      out.push({ entry: e.entry, ok: !!x.ok, notes: x.notes || [], nick: x.nick, dpJob: job }); }); return { ok: true }; });
    return { ok: true, results: out };
  } else if (a === "pbAnnTest") {   // DM the announcement, exactly as it would post, to whoever asks (High Command)
    if (!A.hc && !A.editor) return { ok: false, error: "Only High Command can do this." };
    if (!PROPS_.getProperty("BOT_TOKEN")) return { ok: false, error: "No MDT bot token is saved (Admin → Officer Accounts → MDT Discord bot)." };
    const P = pbPlan_(); if (!P.ok) return P;
    const L = P.plan.filter(p => !p.error).map(p => ({ fromIdx: rankIndex_(p.from), oldCs: p.oldCs, officer: p.officer, id: p.id })); if (!L.length) return { ok: false, error: "Nobody is ready to push, so there's nothing to show." };
    const qi = Number(d.q) >= 0 && Number(d.q) < ANN_QUOTES_.length ? Number(d.q) : 0, kind = d.kind === "prob" && L.some(o => o.fromIdx === 0) ? "prob" : "fri";
    const dm = rqApi_("post", "/users/@me/channels", { recipient_id: acct.id }); if (dm.c !== 200 || !dm.j) return { ok: false, error: "Couldn't open a DM with you: " + dm.why + "." };
    const r = annPost_(annBuild_(L, kind, qi), d.banner || "", str_(dm.j.id), true, d.wide === true);
    if (!r.ok && /50007|Cannot send messages/i.test(r.error || "")) return { ok: false, error: "Discord won't let the bot DM you. Turn on Direct Messages from server members for the LSPD server (Privacy Settings) and try again." };
    return r.ok ? { ok: true, url: r.url } : { ok: false, rate: r.rate || (/rate limit/i.test(r.error || "") ? 30 : 0), error: "Couldn't send it: " + r.error + "." };
  } else if (a === "pbDpPush") {   // the green light: queue the Data Link roster moves for these promotions
    if (!A.editor && !A.hc) return { ok: false, error: "Only High Command can push to the Data Link." };
    if (!dpKeys_().length) return { ok: false, error: "The Data Link sync isn't set up yet (make a sync key on the promotion board first)." };
    const want = (Array.isArray(d.entries) ? d.entries : []).map(str_).slice(0, 60);
    return withLock_(() => { const E = pbEntries_(), jobs = {}; want.forEach(en => { const e = E.find(x => x.entry === en); if (!e || e.status !== "promoted") return; const j = dpJobAdd_(e, A.who); if (j) jobs[en] = j; });
      return { ok: true, jobs: jobs, queued: Object.keys(jobs).length }; });
  } else if (a === "pbDpRetry") {
    if (!A.editor && !A.hc) return { ok: false, error: "Only High Command can do this." };
    return withLock_(() => { const J = dpJobsAll_(), j = J.find(x => x.id === str_(d.entry)); if (!j) return { ok: false, error: "That Data Link update isn't in the queue any more." };
      j.st = "queued"; j.msg = ""; j.tries = 0; j.at = Date.now(); dpJobsPut_(J); return { ok: true, dpJob: dpJobPub_(j) }; });
  } else if (a === "pbPreview" || a === "pbPush") {
    if (!A.hc) return { ok: false, error: "Only High Command can push promotions." };
    if (a === "pbPush") return pbPush_(A, d.discord !== false, d.ann || null);
    const P = pbPlan_(); if (P.ok) { try { P.discord = pbDiscordPlan_(P.plan.filter(p => !p.error)); } catch (e) { P.discord = { ok: false, why: errMsg_(e), people: [] }; }
      const L = P.plan.filter(p => !p.error).map(p => ({ fromIdx: rankIndex_(p.from), oldCs: p.oldCs, officer: p.officer, id: p.id })), qi = annQuotePick_();
      P.ann = { kind: L.length && L.every(o => o.fromIdx === 0) ? "prob" : "fri", q: qi, quotes: ANN_QUOTES_, fri: annBuild_(L, "fri", qi), prob: L.some(o => o.fromIdx === 0) ? annBuild_(L, "prob", qi) : null, channel: ANN_CH_, bot: !!PROPS_.getProperty("BOT_TOKEN") }; }
    return P;
  }
  return pbView_(acct, A);
}
// what a push would do: approved officers, highest rank first, each into the first open slot of their next rank
function pbPlan_(S) {
  S = S || pbSlots_();
  const csNum = c => { const m = /(\d+)/.exec(str_(c)); return m ? Number(m[1]) : 1e9; };
  // highest ranks first (they free the slots below them), then callsign order within a rank: L-701, L-702…
  const list = pbEntries_().filter(e => e.status === "approved").sort((a, b) => b.fromIdx - a.fromIdx || csNum(a.callsign) - csNum(b.callsign));
  const freed = {}, taken = {}, plan = [];
  list.forEach(e => {
    const onb = e.fromIdx === 0, cur = onb ? (S.onb || []).find(x => x.id === e.id) : S.rows.find(x => x.id === e.id && !freed[x.r]);
    if (!cur) { plan.push({ entry: e.entry, officer: e.officer, from: e.from, to: e.to, error: "Not found on the " + (onb ? "Onboarding" : "Personnel") + " roster by Discord ID." }); return; }
    if (cur.idx !== e.fromIdx) { plan.push({ entry: e.entry, officer: e.officer, from: e.from, to: e.to, error: "The roster now shows them as " + cur.billet + ". Return and re-nominate them." }); return; }
    const slot = S.rows.find(x => x.idx === e.fromIdx + 1 && !x.head && !x.fx && !taken[x.r] && ((!x.name && !x.id) || freed[x.r]));
    if (!slot) { plan.push({ entry: e.entry, officer: e.officer, from: e.from, to: e.to, error: "No open " + RANKS_[e.fromIdx + 1] + " slot on the roster." }); return; }
    taken[slot.r] = 1; if (!onb) freed[cur.r] = 1;
    plan.push({ entry: e.entry, id: e.id, officer: e.officer, name: cur.name, from: e.from, to: e.to, fromRow: cur.r, toRow: slot.r, oldCs: cur.cs, newCs: slot.cs, billet: slot.billet, fxG: slot.fxG, onb: onb });
  });
  return { ok: true, plan: plan };
}
function pbPush_(A, discord, ann) {
  const out = withLock_(() => {
    const S = pbSlots_(), P = pbPlan_(S).plan, sh = S.sh, pb = pbSheet_(), E = pbEntries_(), tz = Session.getScriptTimeZone();
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const done = [];
    P.forEach(p => {
      const e = E.find(x => x.entry === p.entry); if (!e) return;
      if (p.error) { pb.getRange(e.row, 16).setValue(cellSafe_("Not pushed: " + p.error)); return; }
      const src = p.onb ? S.onb.find(x => x.r === p.fromRow) : S.rows.find(x => x.r === p.fromRow);
      const PC = S.C;   // the Personnel roster's Name / Discord ID / Promo Date columns (0-based)
      sh.getRange(p.toRow, PC.id + 1).setNumberFormat("@");                           // Discord IDs are too long to be numbers
      sh.getRange(p.toRow, PC.name + 1).setValue(src.nameRaw);                        // name + Discord ID into the new slot (values only)
      sh.getRange(p.toRow, PC.id + 1).setValue(typeof src.idRaw === "number" ? src.id : str_(src.idRaw));
      if (!p.fxG) sh.getRange(p.toRow, PC.date + 1).setValue(today);                  // time in grade starts today
      if (p.onb) {   // PO → PO II: empty their Onboarding row (name, Discord ID, date); Status back to Good, Training Status back to BPA Needed
        S.ob.getRange(p.fromRow, 3, 1, 2).clearContent(); S.ob.getRange(p.fromRow, 11).clearContent(); S.ob.getRange(p.fromRow, 9, 1, 2).setValues([[pbDropOpt_(S.ob.getRange(p.fromRow, 9), "GOOD"), pbDropOpt_(S.ob.getRange(p.fromRow, 10), "BPA NEEDED")]]);
      } else [PC.name, PC.id, PC.date].forEach(c => { const cell = sh.getRange(p.fromRow, c + 1); if (!cell.getFormula()) cell.clearContent(); });   // old slot: name, Discord ID, promo date emptied
      pb.getRange(e.row, 8).setValue("promoted"); pb.getRange(e.row, 14, 1, 3).setValues([[new Date(), p.newCs, cellSafe_((p.onb ? "From Onboarding row " + p.fromRow + " to" : "Moved to") + " Personnel row " + p.toRow + " (" + p.newCs + ") by " + A.who)]]);
      done.push(Object.assign({}, p, { at: Date.now() }));
    });
    SpreadsheetApp.flush();
    return { ok: true, done: done, plan: P };
  });
  if (!out.ok) return out;
  // fresh roster everywhere: nameplates, fleet/uniform ranks, the tracker
  try { const c = CacheService.getScriptCache(); c.removeAll(["promo_people", "roster_calls2", "pb_open"].concat(out.done.map(p => "rp_" + p.id))); } catch (e) {}
  // (callsigns first, so the re-read roster shows the new ones; the other roster copies are dropped and rebuilt on next use)
  try { callsignMap_(true); const tid = rosterTabByName_(PERSONNEL_TAB_); if (tid != null) {
    CacheService.getScriptCache().removeAll(["roster_tab6_" + tid + "_" + RANK_COL_ + "_all", "roster_tab6_" + tid, "roster_tab6_" + tid + "_" + RANK_COL_, "roster_tab6_" + tid + "_" + RANK_COL_ + TIG_COL_, "roster_tab6_" + tid + "_" + RANK_COL_ + TIG_COL_ + "_all"]);
    getRosterTab_(tid, true, [RANK_COL_, TIG_COL_], false, true); }
    const oid = rosterTabByName_(ONBOARD_TAB_); if (oid != null && out.done.some(p => p.onb)) {
      CacheService.getScriptCache().removeAll(["roster_tab6_" + oid + "_" + RANK_COL_ + "_all", "roster_tab6_" + oid, "roster_tab6_" + oid + "_" + RANK_COL_, "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_, "roster_tab6_" + oid + "_all", "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_ + "_all", "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_ + OB_DATE_COL_ + "_all"]);
      getRosterTab_(oid, true, [RANK_COL_, TIG_COL_], false, true); } } catch (e) {}
  // the announcement (if High Command picked a channel)
  let warning = "";
  const R = pbRules_(), wh = R.webhookId && webhookById_(R.webhookId), botAnn = !!(ann && (ann.kind === "fri" || ann.kind === "prob") && PROPS_.getProperty("BOT_TOKEN"));
  if (out.done.length && wh && !botAnn && !(ann && ann.kind === "none")) {
    const lines = out.done.map(p => "🎖️ **" + cleanName_(p.name) + "** <@" + p.id + ">\n" + p.from + " → **" + p.to + "**" + (p.newCs ? "  ·  `" + (p.oldCs || "—") + " → " + p.newCs + "`" : ""));
    const payload = { content: out.done.map(p => "<@" + p.id + ">").join(" "), allowed_mentions: { parse: [], users: out.done.map(p => p.id).slice(0, 100) },
      embeds: [{ title: "📣 LSPD Promotions", description: clip_(lines.join("\n\n"), 4000), color: 0xE8B54A, footer: { text: "Approved by High Command · pushed by " + A.who }, timestamp: new Date().toISOString() }] };
    if (wh.kind !== "text") payload.thread_name = clip_("Promotions · " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "MMM d, yyyy"), 100);
    const r = discordPost_(wh.url, payload); if (!r.ok) warning = "Roster updated, but the Discord announcement failed: " + r.error;
  }
  // Discord: nickname + rank roles by the MDT bot; anyone fully updated is ticked off the Discord to-do
  let dres = null;
  if (discord && out.done.length && PROPS_.getProperty("BOT_TOKEN")) {
    try { dres = pbDiscordApply_(out.done, A); } catch (e) { dres = [{ id: "", officer: "", notes: ["Discord: " + errMsg_(e)] }]; }
  }
  // the announcement, after the nicknames changed (so each @mention already shows the new name tag)
  let annRes = null;
  if (botAnn && out.done.length) {
    try { const L = out.done.map(p => ({ fromIdx: rankIndex_(p.from), oldCs: p.oldCs, officer: p.officer, id: p.id })), qi = Number(ann.q) >= 0 && Number(ann.q) < ANN_QUOTES_.length ? Number(ann.q) : annQuotePick_();
      const kind = ann.kind === "prob" && L.some(o => o.fromIdx === 0) ? "prob" : "fri";
      annRes = annPost_(annBuild_(L, kind, qi), ann.banner || "", ANN_CH_, false, ann.wide === true); if (annRes.ok) PROPS_.setProperty("ANN_LASTQ", String(qi)); else warning = "The announcement didn't post: " + annRes.error;
    } catch (e) { annRes = { ok: false, error: errMsg_(e) }; warning = "The announcement didn't post: " + errMsg_(e); }
  }
  // anyone Discord rate-limited gets one quick second try right away; anything still unfinished is retried by the 10-minute timer
  if (dres) { const rl = dres.filter(x => !x.ok && x.id && /rate limit/i.test((x.notes || []).join(" ")));
    if (rl.length) { Utilities.sleep(6000); const again = pbDiscordApply_(out.done.filter(p => rl.some(x => x.id === p.id)), A); dres = dres.map(x => again.find(y => y.id === x.id) || x); }
    try { pbDrNote_(out.done, dres.filter(x => x.id)); } catch (e) {} }
  // anyone whose nickname AND roles are done: ticked off the Discord to-do and their Data Link move starts by itself
  const okIds = (dres || []).filter(x => x.ok).map(x => x.id), jobs = {};
  if (okIds.length) try { withLock_(() => { const E = pbEntries_(), pb = pbSheet_(); out.done.forEach(p => { if (okIds.indexOf(p.id) === -1) return; const e = E.find(x => x.entry === p.entry); if (!e) return;
    pb.getRange(e.row, 17).setValue(cellSafe_("Done by the MDT bot (pushed by " + A.who + ")")); try { jobs[p.entry] = dpJobAdd_(e, A.who); } catch (e2) {} }); return { ok: true }; }); } catch (e) {}
  // small reply: the MDT shows the result straight away and reloads the board in the background
  const v = { ok: true, pushed: out.done.length, done: out.done.map(p => ({ id: p.id, entry: p.entry, officer: p.officer, from: p.from, to: p.to, fromIdx: rankIndex_(p.from) === -1 ? null : rankIndex_(p.from), oldCs: p.oldCs, newCs: p.newCs, at: p.at,
    todo: pbTodo_({ officer: p.officer, to: p.to, from: p.from, newCs: p.newCs }), discordDone: !!(dres && dres.some(x => x.id === p.id && x.ok)), dpJob: jobs[p.entry] || null })), skipped: out.plan.filter(p => p.error).map(p => ({ officer: p.officer, error: p.error })), discord: dres, ann: annRes };
  if (warning) v.warning = warning;
  return v;
}

// =====================================================================================================================
// ---- Data Link sync (portal.vanitydesigns.cloud) ----
// The server's Data Link tracks every officer's in-game shifts and reports. It has no API, so a small browser add-on
// (site/tools/lspd-duty-sync.user.js) reads it in a command member's own logged-in browser and posts what it sees here.
// Auth is a sync key made on the promotion board (stored hashed). Nothing here can log in to the Data Link.
// =====================================================================================================================
const DP_SHIFTS_ = "Duty Portal Shifts", DP_SHIFTS_HEAD_ = ["Discord ID", "Officer", "Start", "Minutes", "Key", "Synced"];
const DP_REPS_ = "Duty Portal Reports", DP_REPS_HEAD_ = ["Discord ID", "Officer", "At", "Approx", "Type", "Title", "Report ID", "Key", "Synced"];
const DP_OFF_ = "Duty Portal Officers", DP_OFF_HEAD_ = ["Portal ID", "Discord ID", "Officer", "Status", "Total h", "7d h", "Last seen", "Updated"];
function dpSheet_(name, head) {
  const ss = ss_(); let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); sh.getRange(1, 1, 1, head.length).setFontWeight("bold"); sh.getRange("A:B").setNumberFormat("@"); }
  return sh;
}
function dpHash_(k) { return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, "dpsync|" + str_(k), Utilities.Charset.UTF_8).map(b => ((b + 256) % 256).toString(16).padStart(2, "0")).join(""); }
function dpKeys_() { try { return JSON.parse(PROPS_.getProperty("DP_KEYS") || "[]") || []; } catch (e) { return []; } }
function dpState_() { try { return JSON.parse(PROPS_.getProperty("DP_STATE") || "{}") || {}; } catch (e) { return {}; } }
function dpPids_() { try { return JSON.parse(PROPS_.getProperty("DP_PIDS") || "{}") || {}; } catch (e) { return {}; } }
// ---- Data Link roster jobs: after a promotion is marked done, the add-on updates the Data Link roster for us ----
//  "assign" (PO -> PO II): Main roster -> the new callsign's spot -> Assign -> the officer; then Cadets roster -> their old spot -> Clear assignment
//  "move"   (everyone else): Main roster -> their spot -> Move spot -> the new callsign
function dpJobsAll_() { try { return JSON.parse(PROPS_.getProperty("DP_JOBS") || "[]") || []; } catch (e) { return []; } }
function dpJobsPut_(J) { const keep = J.filter(j => j.st === "queued" || j.st === "working" || Date.now() - (j.at || 0) < 14 * 864e5).slice(-80); PROPS_.setProperty("DP_JOBS", JSON.stringify(keep)); }
function dpJobPub_(j) { return j ? { st: j.st, msg: j.msg || "", at: j.at || 0, kind: j.kind, step: j.step || "", tries: j.tries || 0 } : null; }
function dpJobAdd_(e, who) {
  if (!dpKeys_().length || !e.newCs || !e.id) return null;   // no Data Link sync set up, or nothing to move
  const J = dpJobsAll_(); let j = J.find(x => x.id === e.entry);
  if (j && (j.st === "done" || j.st === "working")) return dpJobPub_(j);
  if (!j) { j = { id: e.entry }; J.push(j); }
  Object.assign(j, { kind: e.fromIdx === 0 ? "assign" : "move", discord: e.id, name: e.officer.replace(/^.*\|\s*/, ""), from: e.callsign, to: e.newCs, st: "queued", msg: "", by: who, at: Date.now(), tries: 0 });
  dpJobsPut_(J); return dpJobPub_(j);
}
function dpJobDrop_(entry) { const J = dpJobsAll_(), j = J.find(x => x.id === entry); if (j && j.st !== "done" && j.st !== "working") { dpJobsPut_(J.filter(x => x !== j)); return null; } return dpJobPub_(j); }
// the add-on asks for work (dpJobs) and reports each result (dpJob)
function dpJobsApi_(d) {
  const who = dpKeys_().find(k => k.h === dpHash_(d.key));
  if (!str_(d.key) || !who) return { ok: false, error: "This sync key isn't valid." };
  if (d.action === "dpJobs") {
    const J = dpJobsAll_(), now = Date.now(); let changed = false;
    J.forEach(j => { if (j.st === "working" && now - (j.at || 0) > 10 * 60000) { const where = j.step ? " (last step: " + j.step + ")" : ""; j.st = j.tries >= 2 ? "failed" : "queued"; j.msg = "The add-on went quiet for 10 minutes" + where + (j.st === "failed" ? ". Keep the Data Link tab in front (a background tab gets slowed down by the browser), then press Retry." : ", trying again."); j.step = ""; changed = true; } });
    const cdOk = Number(d.v || 0) >= 150;   // cadet roster jobs only go to add-on 1.5.0+ (older ones don't know them)
    const idOk = Number(d.v || 0) >= 160;   // the Discord ID check needs add-on 1.6.0+
    // 3 times a day (every 8 hours): read the Data Link's Main + Cadets rosters for LOA (add-on 1.7.0+), unless one is already waiting or just ran / failed
    if (Number(d.v || 0) >= 170) { const mt = JSON.parse(PROPS_.getProperty("DP_IDS_META") || "{}"), lj = J.find(x => x.id === "loascan"), EVERY = 8 * 3600e3;
      if (now - (mt.at || 0) > EVERY && !(lj && (lj.st === "queued" || lj.st === "working" || now - (lj.at || 0) < (lj.st === "failed" ? 3600e3 : EVERY))) && !J.some(x => x.id === "idscan" && (x.st === "queued" || x.st === "working"))) {
        const nj = { id: "loascan", kind: "idscan", name: "LOA check", st: "queued", msg: "", step: "", at: now, tries: 0, by: "auto" };
        withLock_(() => { const J2 = dpJobsAll_().filter(x => x.id !== "loascan"); J2.push(nj); dpJobsPut_(J2); });
        const i = J.findIndex(x => x.id === "loascan"); if (i !== -1) J.splice(i, 1); J.push(Object.assign({}, nj)); } }
    try { const hb = JSON.parse(PROPS_.getProperty("DP_ADDON") || "{}"); if (now - (hb.at || 0) > 20000 || hb.v !== Number(d.v || 0)) PROPS_.setProperty("DP_ADDON", JSON.stringify({ v: Number(d.v || 0), at: now })); } catch (e) {}
    const todo = J.filter(j => j.st === "queued" && (cdOk || !/^cd/.test(j.kind || "")) && (idOk || j.kind !== "idscan") && !(j.op && j.op.type === "release" && Number(d.v || 0) < 180)).sort((a, b) => (a.at || 0) - (b.at || 0)).slice(0, 8);
    if (todo.length) { todo.forEach(j => { j.st = "working"; j.at = now; j.step = "picked up by the add-on"; j.tries = (j.tries || 0) + 1; }); changed = true; }
    if (changed) withLock_(() => { const cur = dpJobsAll_(); J.forEach(j => { const i = cur.findIndex(x => x.id === j.id); if (i !== -1) cur[i] = j; }); dpJobsPut_(cur); return { ok: true }; });
    const out = { ok: true, jobs: todo.map(j => ({ id: j.id, kind: j.kind, discord: j.discord, name: j.name, from: j.from, to: j.to, op: j.op || null })) };
    // current members (Personnel + Onboarding rosters) so the add-on can tell a real member from a ghost occupying a spot
    if (todo.some(j => j.kind === "move" || j.kind === "assign" || j.kind === "cdop")) {
      try { out.rosterIds = Array.from(new Set(promoPeople_().map(x => str_(x.id)).filter(id => /^\d{15,20}$/.test(id)))); } catch (e) {}
    }
    return out;
  }
  return withLock_(() => { const J = dpJobsAll_(), j = J.find(x => x.id === str_(d.id)); if (!j) return { ok: true };
    if (d.st === "working") { if (j.st === "working") { j.step = clip_(str_(d.msg), 160); j.at = Date.now(); dpJobsPut_(J); } return { ok: true }; }   // progress: which step it's on (also keeps the job from timing out)
    j.st = d.st === "done" ? "done" : "failed"; j.msg = clip_(str_(d.msg), 300); j.step = ""; j.at = Date.now(); dpJobsPut_(J);
    try { CacheService.getScriptCache().remove("pb_view"); } catch (e) {}
    return { ok: true }; });
}
// the add-on's post: { key, officers:[{pid,name,status,total,week,seen}], profiles:[{pid,discord,name,shifts:[{s,m}],reports:[{id,at,approx,type,title}]}] }
function dpSync_(d) {
  const K = dpKeys_(), h = dpHash_(d.key), who = K.find(k => k.h === h);
  if (!str_(d.key) || !who) return { ok: false, error: "This sync key isn't valid. Make a new one on the MDT promotion board (⚙ Requirements → Data Link sync)." };
  const now = Date.now(), officers = Array.isArray(d.officers) ? d.officers.slice(0, 600) : null, profiles = Array.isArray(d.profiles) ? d.profiles.slice(0, 200) : [];
  return withLock_(() => {
    const pids = dpPids_(); let nS = 0, nR = 0;
    profiles.forEach(p => { const pid = str_(p.pid).slice(0, 60), id = str_(p.discord).replace(/\D/g, ""); if (pid && id.length >= 15) pids[pid] = id; });
    PROPS_.setProperty("DP_PIDS", JSON.stringify(pids));
    // shifts: one row per officer + start minute; a shift seen again (e.g. still growing) updates its minutes
    const ssh = dpSheet_(DP_SHIFTS_, DP_SHIFTS_HEAD_), have = {}, n0 = ssh.getLastRow();
    if (n0 > 1) { const from = Math.max(2, n0 - 6000 + 1); ssh.getRange(from, 5, n0 - from + 1, 2).getValues().forEach((r, i) => { have[str_(r[0])] = { row: from + i, m: Number(r[1]) }; }); }
    const addS = [];
    profiles.forEach(p => { const id = str_(p.discord).replace(/\D/g, ""); if (id.length < 15) return;
      (Array.isArray(p.shifts) ? p.shifts.slice(0, 40) : []).forEach(s => { const st = Number(s.s), m = Math.max(0, Math.round(Number(s.m) || 0)); if (!(st > 1.6e12 && st < now + 864e5)) return;
        const key = id + "|" + Math.round(st / 60000), h0 = have[key];
        if (h0) { if (m > h0.m) { ssh.getRange(h0.row, 6).setValue(m); h0.m = m; nS++; } return; }
        have[key] = { row: -1, m: m }; addS.push(["'" + id, cellSafe_(clip_(str_(p.name), 80)), new Date(st), m, key, new Date()]); nS++; }); });
    if (addS.length) ssh.getRange(ssh.getLastRow() + 1, 1, addS.length, addS[0].length).setValues(addS);
    // reports: by the Data Link's report id (else title) per officer
    const rsh = dpSheet_(DP_REPS_, DP_REPS_HEAD_), haveR = {}, r0 = rsh.getLastRow();
    if (r0 > 1) { const from = Math.max(2, r0 - 6000 + 1); rsh.getRange(from, 8, r0 - from + 1, 1).getValues().forEach(r => { haveR[str_(r[0])] = 1; }); }
    const addR = [];
    profiles.forEach(p => { const id = str_(p.discord).replace(/\D/g, ""); if (id.length < 15) return;
      (Array.isArray(p.reports) ? p.reports.slice(0, 20) : []).forEach(x => { const at = Number(x.at); if (!(at > 1.6e12 && at < now + 864e5)) return;
        const key = id + "|" + (str_(x.id) ? "id:" + clip_(str_(x.id), 80) : "t:" + clip_(str_(x.title), 120)); if (haveR[key]) return; haveR[key] = 1;
        addR.push(["'" + id, cellSafe_(clip_(str_(p.name), 80)), new Date(at), x.approx ? "yes" : "", cellSafe_(clip_(str_(x.type), 20)), cellSafe_(clip_(str_(x.title), 200)), cellSafe_(clip_(str_(x.id), 80)), key, new Date()]); nR++; }); });
    if (addR.length) rsh.getRange(rsh.getLastRow() + 1, 1, addR.length, addR[0].length).setValues(addR);
    // the officer list snapshot (status, total hours) — replaced whole on each full read
    if (officers && d.partial) {   // light check from the add-on: only who's on duty now; everyone else on the snapshot goes off duty
      const osh = dpSheet_(DP_OFF_, DP_OFF_HEAD_), n = osh.getLastRow(), cur = n > 1 ? osh.getRange(2, 1, n - 1, DP_OFF_HEAD_.length).getValues() : [], on = {};
      officers.forEach(o => { on[str_(o.pid).slice(0, 60)] = o; });
      const rows = cur.map(r => { const o = on[str_(r[0])]; if (o) { delete on[str_(r[0])];
          return [r[0], pids[r[0]] ? "'" + pids[r[0]] : r[1], cellSafe_(clip_(str_(o.name) || str_(r[2]), 80)), "On Duty", Number(o.total) || r[4], Number(o.week) || r[5], Number(o.seenAt) > 1.6e12 ? new Date(Number(o.seenAt)) : r[6], new Date()]; }
        return [r[0], r[1], r[2], /on duty/i.test(str_(r[3])) ? "Off Duty" : r[3], r[4], r[5], r[6], r[7]]; });
      Object.keys(on).forEach(pid => { const o = on[pid]; rows.push([pid, pids[pid] ? "'" + pids[pid] : "", cellSafe_(clip_(str_(o.name), 80)), "On Duty", Number(o.total) || 0, Number(o.week) || 0, Number(o.seenAt) > 1.6e12 ? new Date(Number(o.seenAt)) : "", new Date()]); });
      if (rows.length) osh.getRange(2, 1, rows.length, DP_OFF_HEAD_.length).setValues(rows);
    } else if (officers && officers.length) {
      const osh = dpSheet_(DP_OFF_, DP_OFF_HEAD_), rows = officers.map(o => { const pid = str_(o.pid).slice(0, 60);
        return [pid, pids[pid] ? "'" + pids[pid] : "", cellSafe_(clip_(str_(o.name), 80)), cellSafe_(clip_(str_(o.status), 20)), Number(o.total) || 0, Number(o.week) || 0, (Number(o.seenAt) > 1.6e12 ? new Date(Number(o.seenAt)) : cellSafe_(clip_(str_(o.seen), 30))), new Date()]; });
      if (osh.getLastRow() > 1) osh.getRange(2, 1, osh.getLastRow() - 1, DP_OFF_HEAD_.length).clearContent();
      osh.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
    }
    if (!who.used || now - who.used > 5 * 60e3) { who.used = now; PROPS_.setProperty("DP_KEYS", JSON.stringify(K)); }
    const st = dpState_(); st.at = now; st.by = who.label || who.by || ""; if (officers) { st.full = now; if (!d.partial) st.officers = officers.length; st.onDuty = officers.filter(o => /on duty/i.test(str_(o.status))).length; }
    if (!st.first) st.first = now;
    PROPS_.setProperty("DP_STATE", JSON.stringify(st));
    try { CacheService.getScriptCache().removeAll(["dp_shifts", "dp_reps", "dp_onduty"]); } catch (e) {}
    return { ok: true, shifts: nS, reports: nR, officers: officers ? officers.length : 0, at: now };
  });
}
// shifts per Discord ID as [start, end, minutes] (same shape as the On Duty role log), last 40 days
function dpShifts_() {
  const c = CacheService.getScriptCache(), hit = c.get("dp_shifts"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = {}, sh = ss_().getSheetByName(DP_SHIFTS_), since = Date.now() - 40 * 864e5;
  if (sh && sh.getLastRow() > 1) { const n = sh.getLastRow(), from = Math.max(2, n - 6000 + 1);
    sh.getRange(from, 1, n - from + 1, 4).getValues().forEach(r => { const id = str_(r[0]).replace(/^'/, ""), st = isDate_(r[2]) ? r[2].getTime() : 0, m = Number(r[3]) || 0;
      if (id && st >= since) (out[id] = out[id] || []).push([st, st + m * 60000, m]); }); }
  try { const js = JSON.stringify(out); if (js.length < 95000) c.put("dp_shifts", js, 600); } catch (e) {}
  return out;
}
// ---- the Chief's Report Builder (Netlify): each report an officer copies there is sent here by report-link.js ----
const RB_REPS_ = "Report Builder Reports", RB_REPS_HEAD_ = ["Discord ID", "Callsign", "Officer", "At", "Type", "Title", "Hash", "Report"];
function rbReport_(d) {
  const body = str_(d.body).trim(), badge = str_(d.badge).trim(), name = str_(d.name).trim();
  if (body.length < 60 || body.length > 20000) return { ok: false, error: "That doesn't look like a report." };
  const ck = callKey_(badge); if (!ck) return { ok: false, error: "No callsign on the report." };
  const c = CacheService.getScriptCache(), hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body.replace(/\s+/g, " ")).map(b => ("0" + (b & 255).toString(16)).slice(-2)).join("").slice(0, 20);
  if (c.get("rb_h_" + hash)) return { ok: true, dup: true };
  const day = Utilities.formatDate(new Date(), "America/New_York", "yyyyMMdd"), rk = "rb_n_" + ck + day, n = Number(c.get(rk) || 0);
  if (n >= 40) return { ok: false, error: "Too many reports from one callsign today." };
  const o = promoPeople_().find(x => x.callsign && callKey_(x.callsign) === ck);
  const id = o && (!name || !nameKey_(name) || sameName_(name, o.name) || nameKey_(name).indexOf(nameKey_(o.name)) !== -1 || nameKey_(o.name).indexOf(nameKey_(name)) !== -1) ? o.id : "";   // callsign + name have to agree
  return withLock_(() => {
    const sh = dpSheet_(RB_REPS_, RB_REPS_HEAD_), last = sh.getLastRow();
    if (last > 1) { const from = Math.max(2, last - 400 + 1); if (sh.getRange(from, 7, last - from + 1, 1).getValues().some(r => str_(r[0]) === hash)) { c.put("rb_h_" + hash, "1", 21600); return { ok: true, dup: true }; } }
    sh.appendRow([id ? "'" + id : "", cellSafe_(clip_(badge, 20)), cellSafe_(clip_(name, 60)), new Date(), cellSafe_(clip_(str_(d.type), 40)), cellSafe_(clip_(str_(d.header), 150)), hash, cellSafe_(clip_(body, 4000))]);
    c.put("rb_h_" + hash, "1", 21600); c.put(rk, String(n + 1), 86400); c.remove("rb_reps");
    return { ok: true, matched: !!id };
  });
}
function rbReports_() {
  const c = CacheService.getScriptCache(), hit = c.get("rb_reps"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = {}, sh = ss_().getSheetByName(RB_REPS_), since = Date.now() - 40 * 864e5;
  if (sh && sh.getLastRow() > 1) { const n = sh.getLastRow(), from = Math.max(2, n - 6000 + 1);
    sh.getRange(from, 1, n - from + 1, 6).getValues().forEach(r => { const id = str_(r[0]).replace(/^'/, ""), at = isDate_(r[3]) ? r[3].getTime() : 0;
      if (id && at >= since) (out[id] = out[id] || []).push({ at: at, type: str_(r[4]), title: clip_(str_(r[5]), 90) }); }); }
  try { const js = JSON.stringify(out); if (js.length < 95000) c.put("rb_reps", js, 600); } catch (e) {}
  return out;
}
function dpReports_() {
  const c = CacheService.getScriptCache(), hit = c.get("dp_reps"); if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const out = {}, sh = ss_().getSheetByName(DP_REPS_), since = Date.now() - 40 * 864e5;
  if (sh && sh.getLastRow() > 1) { const n = sh.getLastRow(), from = Math.max(2, n - 6000 + 1);
    sh.getRange(from, 1, n - from + 1, 6).getValues().forEach(r => { const id = str_(r[0]).replace(/^'/, ""), at = isDate_(r[2]) ? r[2].getTime() : 0;
      if (id && at >= since) (out[id] = out[id] || []).push({ at: at, type: str_(r[4]), title: clip_(str_(r[5]), 90) }); }); }
  try { const js = JSON.stringify(out); if (js.length < 95000) c.put("dp_reps", js, 600); } catch (e) {}
  return out;
}
function dpKeyList_() { return dpKeys_().map(k => ({ id: k.h.slice(0, 10), by: k.by || "", at: k.at || 0, used: k.used || 0 })).reverse(); }
// Data Link sync setup belongs to one person (the portal owner). It's claimed by whoever made the existing keys
// (or, before any key exists, whoever makes the first one); change DP_OWNER in Script Properties to hand it over.
function dpIsOwner_(acct, A) {
  const own = PROPS_.getProperty("DP_OWNER");
  if (own) return own === acct.id;
  const K = dpKeys_();
  if (!K.length || K.some(k => k.by && k.by === A.who)) { PROPS_.setProperty("DP_OWNER", acct.id); return true; }
  return false;
}
// make a sync key (shown once) for the add-on
function dpNewKey_(A) {
  const key = "lspd-" + Utilities.getUuid().replace(/-/g, "").slice(0, 24), K = dpKeys_().slice(-9);
  K.push({ h: dpHash_(key), by: A.who, label: A.who, at: Date.now() });
  PROPS_.setProperty("DP_KEYS", JSON.stringify(K));
  return key;
}

// =====================================================================================================================
// ---- Onboarding removals (MDT → Onboarding removals) ----
// Left: everyone on the LSPD Onboarding Roster with their onboarding deadline (out of time first).
// Right: the removal list. LT+ add people; High Command pushes. A push, for each person:
//   copies A–D of their Onboarding Roster row (values) to "Onboarding Terminations" — each push starts one blank line
//   below the last entry — puts today's date in E, then empties the onboarding row (C, D, K) and resets the
//   Status (I) to Good and Training Status (J) to BPA Needed, the same as PO → PO II.
// =====================================================================================================================
const OBR_SHEET_ = "Onboarding Removals", OBR_HEAD_ = ["Entry", "Callsign", "Officer", "Discord ID", "Reason", "Status", "Added by", "Added at", "Removed at", "Result"];
const OB_TERM_TAB_ = "Onboarding Terminations";
function obrSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(OBR_SHEET_);
  if (!sh) { sh = ss.insertSheet(OBR_SHEET_); sh.appendRow(OBR_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, OBR_HEAD_.length).setFontWeight("bold"); sh.getRange("D:D").setNumberFormat("@"); }
  return sh;
}
function obrEntries_() {
  const sh = obrSheet_(), n = sh.getLastRow(); if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, OBR_HEAD_.length).getValues().map((r, i) => ({ row: i + 2, entry: str_(r[0]), callsign: str_(r[1]), officer: str_(r[2]), id: str_(r[3]).replace(/^'/, ""), reason: str_(r[4]),
    status: str_(r[5]), by: str_(r[6]), at: isDate_(r[7]) ? r[7].getTime() : 0, doneAt: isDate_(r[8]) ? r[8].getTime() : 0, result: str_(r[9]) })).filter(e => e.entry);
}
// the Onboarding Roster as rows: A callsign, B forced nickname, C name, D Discord ID, I status, J training status, K date
// ---- Cadet roster check (owner only): the Google Sheet's Onboarding roster is the truth, the Data Link's Cadets roster is fixed to match ----
//  the add-on reads the Cadets roster (cadetScan), the owner reviews the differences here, then the add-on makes each change (cadet jobs)
const DPC_SHEET_ = "Duty Portal Cadets", DPC_HEAD_ = ["Callsign", "Holder", "Discord ID", "State", "Seen"];
function cdOwner_(acct) {   // the Data Link add-on's owner (DP_OWNER), or, before that's recorded, whoever made the add-on's sync keys
  if (!acct) return false; const own = PROPS_.getProperty("DP_OWNER"); if (own) return own === acct.id;
  try { const K = dpKeys_(), who = pbAccess_(acct).who; if (K.length && who && K.some(k => k.by && k.by === who)) { PROPS_.setProperty("DP_OWNER", acct.id); return true; } } catch (e) {}
  return false;
}
function cdSheetRows_() {   // every L-8## spot on the Onboarding roster, filled or empty
  const ob = rosterBook_().getSheetByName(ONBOARD_TAB_); if (!ob) throw new Error("The \"" + ONBOARD_TAB_ + "\" tab wasn't found in the roster sheet.");
  const d = ob.getRange(1, 1, ob.getLastRow(), 4).getDisplayValues(), out = [];
  d.forEach(r => { const cs = str_(r[0]).trim(); if (!/^L-?8\d\d$/i.test(cs)) return; const nm = str_(r[2]).trim(); out.push({ cs: cs.toUpperCase(), name: /^name$/i.test(nm) ? "" : nm, id: str_(r[3]).replace(/\D/g, "") }); });
  return out;
}
function cdScanSave_(d) {   // from the add-on: what the Data Link's Cadets roster shows right now
  const who = dpKeys_().find(k => k.h === dpHash_(d.key)); if (!str_(d.key) || !who) return { ok: false, error: "This sync key isn't valid." };
  const rows = (Array.isArray(d.rows) ? d.rows : []).slice(0, 300).map(r => [cellSafe_(clip_(str_(r.cs).toUpperCase(), 10)), cellSafe_(clip_(str_(r.who), 80)), str_(r.id).replace(/\D/g, "") ? "'" + str_(r.id).replace(/\D/g, "") : "", clip_(str_(r.st), 12), new Date()]);
  return withLock_(() => { const sh = dpSheet_(DPC_SHEET_, DPC_HEAD_); if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, DPC_HEAD_.length).clearContent();
    if (rows.length) sh.getRange(2, 1, rows.length, DPC_HEAD_.length).setValues(rows);
    PROPS_.setProperty("DP_CADETS_META", JSON.stringify({ at: Date.now(), n: rows.length, menu: (d.menu || []).slice(0, 12).map(x => clip_(str_(x), 40)), fmenu: (d.fmenu || []).slice(0, 12).map(x => clip_(str_(x), 40)) }));
    return { ok: true }; });
}
function cdScan_() {
  const sh = ss_().getSheetByName(DPC_SHEET_), out = {}; if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues().forEach(r => { const cs = str_(r[0]).toUpperCase(); if (cs) out[cs] = { cs: cs, who: str_(r[1]), id: str_(r[2]).replace(/\D/g, ""), st: str_(r[3]) }; });
  return out;
}
function cdPlan_(sheet, scan) {
  const byId = {}; Object.keys(scan).forEach(k => { const x = scan[k]; if (x.id) (byId[x.id] = byId[x.id] || []).push(k); });
  const want = {}; sheet.forEach(s => { if (s.id) want[s.id] = s.cs; });
  const rows = [], ops = [];
  sheet.forEach(s => {
    const dp = scan[s.cs] || null, row = { cs: s.cs, sheet: { name: s.name, id: s.id }, dp: dp ? { who: dp.who, id: dp.id, st: dp.st } : null, ok: false, ops: [] };
    const add = (type, extra, why) => { const op = Object.assign({ id: type + ":" + s.cs, type: type, cs: s.cs, why: why }, extra); row.ops.push(op.id); ops.push(op); };
    if (!dp) { row.note = Object.keys(scan).length ? "Not on the Data Link's Cadets roster" : ""; rows.push(row); return; }
    if (s.id) {
      if (dp.id === s.id) { row.ok = true; if (s.name && dp.who && nameKey_(dp.who).indexOf(nameKey_(s.name.replace(/^.*\|\s*/, ""))) === -1 && !sameName_(dp.who, s.name)) row.note = "Same person; the Data Link shows their Discord name"; rows.push(row); return; }
      if (dp.id && !want[dp.id]) add("clear", { discord: dp.id, name: dp.who }, "Wrong person in " + s.cs + " (" + (dp.who || dp.id) + "), not on the Onboarding roster");
      else if (dp.id) row.note = (dp.who || dp.id) + " is moved out to " + want[dp.id] + " first";
      const other = (byId[s.id] || []).find(k => k !== s.cs);
      if (other) add("move", { from: other, discord: s.id, name: s.name }, s.name + " is in " + other + " on the Data Link: move them to " + s.cs);
      else add("assign", { discord: s.id, name: s.name }, "Assign " + s.name + " to " + s.cs + " (if they're not in the Data Link, the spot is put on hold)");
    } else if (s.name) {
      if (!/hold|reserv/i.test(dp.st)) add("hold", { name: s.name }, s.name + " has no Discord ID on the sheet: hold " + s.cs);
      else row.ok = true;
    } else if (dp.id && want[dp.id]) { row.note = (dp.who || dp.id) + " is moved from here to " + want[dp.id];
    } else if (dp.id) {
      add("clear", { discord: dp.id, name: dp.who }, s.cs + " is empty on the sheet but the Data Link has " + (dp.who || dp.id));
    } else if (/hold|reserv/i.test(dp.st)) {
      add("release", {}, s.cs + " has no name on the Onboarding sheet but is on hold in the Data Link: remove the hold");
    } else row.ok = true;
    rows.push(row);
  });
  const order = { release: 0, clear: 0, move: 1, assign: 2, hold: 3 }; ops.sort((a, b) => order[a.type] - order[b.type]);
  return { rows: rows, ops: ops };
}
// ---- Discord ID check (owner only): the Data Link's Main + Cadets rosters say whose Discord ID sits in each callsign;
//  the roster sheet's Personnel / Onboarding tabs (and then every division tab, by name) are corrected to match ----
const DPI_SHEET_ = "Duty Portal IDs", DPI_HEAD_ = ["Tab", "Callsign", "Holder", "Discord ID", "Seen", "LOA"];
function idScanSave_(d) {   // from the add-on: every filled spot on the Data Link's Main and Cadets rosters
  const who = dpKeys_().find(k => k.h === dpHash_(d.key)); if (!str_(d.key) || !who) return { ok: false, error: "This sync key isn't valid." };
  const R0 = (Array.isArray(d.rows) ? d.rows : []).slice(0, 800).filter(r => str_(r.id).replace(/\D/g, ""));
  const rows = R0.map(r => [clip_(str_(r.tab), 10), cellSafe_(clip_(str_(r.cs).toUpperCase(), 10)), cellSafe_(clip_(str_(r.who), 80)), "'" + str_(r.id).replace(/\D/g, ""), new Date(), r.loa ? "LOA" : ""]);
  const res = withLock_(() => { const sh = dpSheet_(DPI_SHEET_, DPI_HEAD_); if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, Math.max(DPI_HEAD_.length, sh.getLastColumn())).clearContent();
    if (rows.length) sh.getRange(2, 1, rows.length, DPI_HEAD_.length).setValues(rows);
    PROPS_.setProperty("DP_IDS_META", JSON.stringify({ at: Date.now(), n: rows.length })); return { ok: true }; });
  // keep the roster's LOA in step with the Data Link (only from a full read with both rosters in it)
  try { if (R0.some(r => r.tab === "main") && R0.length >= 20) res.loa = loaSync_(R0.map(r => ({ tab: str_(r.tab), id: str_(r.id).replace(/\D/g, ""), loa: !!r.loa, cs: str_(r.cs).toUpperCase(), who: str_(r.who) }))); } catch (e) { res.loaError = errMsg_(e); }
  return res;
}
// LOA from the Data Link → the roster sheet: Personnel "Activity" (LOA / back to Active) and the Onboarding LOA tick box (column H)
const LOA_LOG_ = "LOA Sync", LOA_LOG_HEAD_ = ["When", "Tab", "Callsign", "Officer", "Discord ID", "Change"];
function loaSync_(R) {
  const book = rosterBook_(), log = [], now = new Date(), main = {}, cad = {};
  R.forEach(r => { if (!r.id) return; if (r.tab === "cadets") cad[r.id] = r; else main[r.id] = r; });
  withLock_(() => {
    const sh = book.getSheetByName(PERSONNEL_TAB_);
    if (sh && sh.getLastRow() > 1) { const W = Math.min(30, sh.getLastColumn()), D = sh.getRange(1, 1, sh.getLastRow(), W).getDisplayValues(), C = persCols_(D);
      const ac = C.hr >= 0 ? D[C.hr].findIndex(h => /^activity$/i.test(str_(h).trim())) : -1;
      if (ac >= 0) for (let i = C.hr + 1; i < D.length; i++) { const id = str_(D[i][C.id]).replace(/\D/g, ""), x = main[id]; if (!x) continue;
        const cur = str_(D[i][ac]).trim(), isLoa = /^(loa|leave of absence|on leave)$/i.test(cur);
        if (x.loa && !isLoa) { const cell = sh.getRange(i + 1, ac + 1); cell.setValue(pbDropOpt_(cell, "LOA")); log.push([now, "Personnel", D[i][C.cs], D[i][C.name], "'" + id, (cur || "blank") + " → LOA"]); }
        else if (!x.loa && isLoa) { const cell = sh.getRange(i + 1, ac + 1); cell.setValue(pbDropOpt_(cell, "ACTIVE")); log.push([now, "Personnel", D[i][C.cs], D[i][C.name], "'" + id, "LOA → Active (back from leave)"]); } } }
    const ob = book.getSheetByName(ONBOARD_TAB_);
    if (ob && ob.getLastRow() > 1 && Object.keys(cad).length) { const v = ob.getRange(1, 1, ob.getLastRow(), 8).getValues(), dv = ob.getRange(1, 1, ob.getLastRow(), 8).getDisplayValues();
      for (let i = 0; i < v.length; i++) { const id = str_(dv[i][3]).replace(/\D/g, ""), x = cad[id] || main[id]; if (!x || id.length < 15) continue;
        const cur = v[i][7] === true; if (typeof v[i][7] !== "boolean") continue;   // only the LOA tick box
        if (x.loa !== cur) { ob.getRange(i + 1, 8).setValue(x.loa); log.push([now, "Onboarding", dv[i][0], dv[i][2], "'" + id, x.loa ? "LOA ticked" : "LOA unticked (back from leave)"]); } } }
    // every division roster tab: its Status / Activity column follows the same LOA (only people the Data Link was read for)
    ((getConfig_().settings || {}).divisions || []).forEach(dv => { if (dv.rosterTabId == null) return; let L; try { L = divLayout_(dv); } catch (e) { return; }
      if (L.error || L.cols.status < 0) return; const col = L.cols.status + 1;
      L.rows.forEach(r => { const x = r.id && (main[r.id] || cad[r.id]); if (!x) return;
        const cell = L.sh.getRange(r.row, col), cur = str_(cell.getDisplayValue()).trim(), isLoa = /^(loa|leave of absence|on leave)$/i.test(cur);
        if (/high command|exempt|honorary/i.test(cur)) return;   // positions that don't track activity
        if (x.loa && !isLoa) { cell.setValue(pbDropOpt_(cell, "LOA")); log.push([now, dv.name, r.unit, r.name, "'" + r.id, (cur || "blank") + " → LOA"]); }
        else if (!x.loa && isLoa) { cell.setValue(pbDropOpt_(cell, "Active")); log.push([now, dv.name, r.unit, r.name, "'" + r.id, "LOA → Active (back from leave)"]); } });
      myDivBust_(dv); });
    if (log.length) { const L = dpSheet_(LOA_LOG_, LOA_LOG_HEAD_); L.getRange(L.getLastRow() + 1, 1, log.length, LOA_LOG_HEAD_.length).setValues(log.map(r => r.map(c => cellSafe_(c)))); }
  });
  if (log.length) try { CacheService.getScriptCache().removeAll(["loa_ids", "roster_calls2", "promo_people"]); } catch (e) {}
  return log.length;
}
function idScan_() {
  const sh = ss_().getSheetByName(DPI_SHEET_), out = {}; if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues().forEach(r => { const cs = str_(r[1]).toUpperCase(); if (cs) out[cs] = { tab: str_(r[0]), cs: cs, who: str_(r[2]), id: str_(r[3]).replace(/\D/g, "") }; });
  return out;
}
// Personnel: D callsign, E name, F Discord ID · Onboarding: A callsign, C name, D Discord ID
function idSheetRows_() {
  const book = rosterBook_(), out = [];
  [[PERSONNEL_TAB_, 3, 5, 6], [ONBOARD_TAB_, 0, 2, 3]].forEach(t => { const sh = book.getSheetByName(t[0]); if (!sh || sh.getLastRow() < 2) return;
    const D0 = sh.getRange(1, 1, sh.getLastRow(), Math.min(sh.getLastColumn(), 30)).getDisplayValues();
    if (t[0] === PERSONNEL_TAB_) { const C = persCols_(D0); t = [t[0], C.cs, C.name, C.id]; }
    D0.forEach((r, i) => { const cs = str_(r[t[1]]).trim().toUpperCase(), nm = str_(r[t[2]]).trim();
      if (!/^[A-Z]{1,3}-?\d{2,4}$/.test(cs) || !nm || /^name$/i.test(nm)) return;
      out.push({ tab: t[0] === PERSONNEL_TAB_ ? "Personnel" : "Onboarding", sheet: t[0], row: i + 1, col: t[3] + 1, cs: cs, name: nm, id: str_(r[t[3]]).replace(/\D/g, "") }); }); });
  return out;
}
function idPlan_() {
  // step 1: the Main roster (Personnel tab) against the Data Link's Main roster. The Onboarding tab isn't checked against the
  // Data Link (not every cadet is on it yet); its IDs are only used to recognize people on the division tabs in step 2
  const scan = idScan_(), all = idSheetRows_(), dept = all.filter(x => x.tab === "Personnel"), onb = all.filter(x => x.tab === "Onboarding"), items = [], cnt = {}; dept.forEach(x => { if (x.id) cnt[x.id] = (cnt[x.id] || 0) + 1; });
  const dpBy = {}; Object.keys(scan).forEach(k => { dpBy[scan[k].id] = scan[k]; });
  const finalId = {}, held = {};   // department row → the ID it will have after the fixes; rows waiting on a look

  dept.forEach(x => {
    const dp = scan[x.cs]; finalId[x.tab + x.row] = x.id;
    if (!dp) { if (Object.keys(scan).length) items.push({ key: "n:" + x.tab + x.row, tab: "Main roster", cs: x.cs, name: x.name, from: x.id, to: "", st: "missing", why: "Nobody in " + x.cs + " on the Data Link's Main roster" }); return; }
    if (dp.id === x.id) return;
    const other = dept.find(y => y !== x && y.id === dp.id), named = idNameOk_(dp.who, x.name), twin = dept.filter(y => y !== x && idNameOk_(y.name, x.name));
    let st = "fix", why = "";
    if (other && !idNameOk_(other.name, x.name)) { st = "review"; why = "The Data Link has " + (dp.who || dp.id) + " in " + x.cs + ", but that ID is " + other.name + "'s (" + other.cs + ") on the sheet"; }
    else if (!x.id) why = "No Discord ID on the sheet";
    else if (cnt[x.id] > 1) why = "The sheet's ID is on " + cnt[x.id] + " rows (copied by mistake)";
    else if (named && twin.length) { st = "review"; why = "Two officers named " + x.name + " on the Main roster (" + [x.cs].concat(twin.map(y => y.cs)).join(", ") + ") — check the Data Link holder is this one"; }
    else if (named) why = "Same name on the Data Link (" + (dp.who || "") + "), different ID";
    else { st = "review"; why = "The Data Link shows " + (dp.who || "someone") + " in " + x.cs + " — check it's the same person"; }
    items.push({ key: "d:" + x.tab + x.row, tab: "Main roster", sheet: x.sheet, row: x.row, col: x.col, cs: x.cs, name: x.name, from: x.id, to: dp.id, dpWho: dp.who, st: st, why: why });
    if (st === "fix") finalId[x.tab + x.row] = dp.id; else held[x.tab + x.row] = 1;
  });
  // division tabs: match each member to the department roster by name; their ID should be the department's
  // step 2: every division tab, matched by name to the (corrected) Main roster, then the Onboarding roster
  const people = dept.map(x => ({ name: x.name, cs: x.cs, id: finalId[x.tab + x.row], held: !!held[x.tab + x.row] })).concat(onb.filter(x => !dept.some(y => y.id && y.id === x.id)).map(x => ({ name: x.name, cs: x.cs, id: x.id }))).filter(x => x.id);
  ((getConfig_().settings || {}).divisions || []).forEach(dv => { if (dv.rosterTabId == null) return; let L; try { L = divLayout_(dv); } catch (e) { return; } if (L.error) return;
    L.rows.forEach(r => { if (!r.name) return; const rn = idCleanName_(r.name);
      // 1) the ID already there belongs to someone with a matching name ("A. GarciaRM" on the Main roster = "A. Garcia"): fine
      if (r.id && people.some(p => p.id === r.id && idNameOk_(p.name, rn))) return;
      // 2) every officer whose name matches (exact or initial + last name); two different people never get guessed between
      const m = people.filter(p => idNameOk_(p.name, rn));
      let uniq = m.filter((p, i) => m.findIndex(q => q.id === p.id) === i);
      if (!uniq.length) { if (r.id && !people.some(p => p.id === r.id)) items.push({ key: "x:" + dv.id + r.row, tab: dv.name, cs: r.unit, name: r.name, from: r.id, to: "", st: "missing", why: "Not on the Main or Onboarding roster by that name" }); return; }
      if (uniq.length > 1) { if (!uniq.some(p => p.id === r.id)) items.push({ key: "a:" + dv.id + r.row, tab: dv.name, cs: r.unit, name: r.name, from: r.id, to: "", st: "review", why: "Same name as more than one officer (" + uniq.map(p => p.cs + " " + p.name).join(", ") + ") — check which one this is" }); return; }
      if (uniq[0].id === r.id) return;
      if (uniq[0].held) { items.push({ key: "h:" + dv.id + r.row, tab: dv.name, cs: r.unit, name: r.name, from: r.id, to: "", st: "review", why: "Waiting on " + uniq[0].cs + " on the Main roster — sort that one out first, then check again" }); return; }
      items.push({ key: "v:" + dv.id + ":" + r.row, tab: dv.name, div: dv.id, row: r.row, col: L.cols.id + 1, cs: r.unit, name: r.name, from: r.id, to: uniq[0].id, st: "fix", why: r.id ? "Different from " + uniq[0].cs + "'s ID on the Main roster" : "No Discord ID on the division tab" }); }); });
  return items;
}
// "J. Brown | CRU", "L-412 | C. Thornton", "1704 | L. Watkins" → the part that's the person's name
function idCleanName_(n) {
  const parts = str_(n).split("|").map(x => x.trim()).filter(x => x && !/^[A-Z]{0,4}-?\d{1,4}[A-Z]?$/i.test(x) && !/^[A-Z0-9&]{2,5}$/.test(x));
  return parts.sort((a, b) => b.length - a.length)[0] || str_(n).trim();
}
// could these be the same person's name? same first initial, and the last names match (or one is the other plus a tag, "GarciaRM")
function idNameOk_(a, b) {
  const x = nameKey_(idCleanName_(a)).split(" ").filter(Boolean), y = nameKey_(idCleanName_(b)).split(" ").filter(Boolean); if (!x.length || !y.length) return false;
  const lx = x[x.length - 1], ly = y[y.length - 1], last = lx === ly || (Math.min(lx.length, ly.length) >= 4 && (lx.indexOf(ly) === 0 || ly.indexOf(lx) === 0));
  return last && (x.length < 2 || y.length < 2 || x[0][0] === y[0][0]);
}
function idHandle_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  if (!cdOwner_(acct)) return { ok: false, error: "The Discord ID check is for the portal owner only." };
  const a = d.action;
  if (a === "idScan") return withLock_(() => { const J2 = dpJobsAll_(); let j = J2.find(x => x.id === "idscan");
    if (j && (j.st === "queued" || j.st === "working")) return { ok: true, queued: true };
    if (!j) { j = { id: "idscan" }; J2.push(j); } Object.assign(j, { kind: "idscan", name: "Discord ID check", st: "queued", msg: "", step: "", at: Date.now(), tries: 0, by: acct.username || "" });
    dpJobsPut_(J2); return { ok: true, queued: true }; });
  if (a === "idFix") {
    const pick = {}; (d.keys || []).forEach(k => pick[str_(k)] = 1);
    const todo = idPlan_().filter(x => pick[x.key] && x.to && x.row && x.col); if (!todo.length) return { ok: false, error: "Nothing picked to fix." };
    const res = withLock_(() => { const book = rosterBook_(), done = [], skipped = [];
      todo.forEach(x => { let sh; if (x.div) { const dv = ((getConfig_().settings || {}).divisions || []).find(v => v.id === x.div); sh = dv ? book.getSheets().find(z => z.getSheetId() === Number(dv.rosterTabId)) || null : null; } else sh = book.getSheetByName(x.sheet);
        if (!sh) { skipped.push(x.name + ": tab not found"); return; }
        const cell = sh.getRange(x.row, x.col), cur = str_(cell.getDisplayValue()).replace(/\D/g, "");
        if (cur !== x.from) { skipped.push(x.name + " (" + x.tab + "): the cell changed since the check"); return; }
        cell.setNumberFormat("@").setValue(x.to); done.push(x.tab + " " + (x.cs || "") + " " + x.name); });
      SpreadsheetApp.flush(); return { ok: true, done: done, skipped: skipped }; });
    try { const c = CacheService.getScriptCache(); c.removeAll(["promo_people", "roster_calls2", "pb_open"]);
      rosterBook_().getSheets().forEach(sh => { const t = sh.getSheetId(); c.removeAll(["roster_tab6_" + t, "roster_tab6_" + t + "_all", "roster_tab6_" + t + "_" + RANK_COL_, "roster_tab6_" + t + "_" + RANK_COL_ + "_all", "roster_tab6_" + t + "_" + RANK_COL_ + TIG_COL_, "roster_tab6_" + t + "_" + RANK_COL_ + TIG_COL_ + "_all"]); });
      ((getConfig_().settings || {}).divisions || []).forEach(dv => { myDivBust_(dv); c.removeAll(["div_view9_" + dv.id + "_n", "div_top2_" + dv.id, "mydiv_certs_" + dv.id]); }); } catch (e) {}
    return res;
  }
  // idBoard
  const meta = JSON.parse(PROPS_.getProperty("DP_IDS_META") || "{}"), J = dpJobsAll_().find(x => x.id === "idscan");
  let items = [], err = ""; if (meta.at) { try { items = idPlan_(); } catch (e) { err = errMsg_(e); } }
  let addon = {}; try { addon = JSON.parse(PROPS_.getProperty("DP_ADDON") || "{}"); } catch (e) {}
  return { ok: true, error: err, scan: meta, items: items, job: J ? dpJobPub_(J) : null, sync: dpKeys_().length > 0, addon: addon, backend: BACKEND_VERSION };
}
function cdHandle_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  if (!cdOwner_(acct)) return { ok: false, error: "The cadet roster check is for the portal owner only." };
  const a = d.action, J = dpJobsAll_(), mine = J.filter(j => /^cd/.test(j.kind || ""));
  if (a === "cdScan") return withLock_(() => { const J2 = dpJobsAll_(); let j = J2.find(x => x.id === "cdscan");
    if (j && (j.st === "queued" || j.st === "working")) return { ok: true, queued: true };
    if (!j) { j = { id: "cdscan" }; J2.push(j); } Object.assign(j, { kind: "cdscan", name: "Cadets roster", st: "queued", msg: "", step: "", at: Date.now(), tries: 0, by: acct.username || "" });
    dpJobsPut_(J2); return { ok: true, queued: true }; });
  if (a === "cdApply") {
    let sheet; try { sheet = cdSheetRows_(); } catch (e) { return { ok: false, error: errMsg_(e) }; }
    const plan = cdPlan_(sheet, cdScan_()), pick = {}; (d.ops || []).forEach(x => pick[str_(x)] = 1);
    const ops = plan.ops.filter(o => pick[o.id]); if (!ops.length) return { ok: false, error: "Nothing picked to change." };
    return withLock_(() => { const J2 = dpJobsAll_(), now = Date.now();
      ops.forEach((o, i) => { const id = "cd:" + o.id; let j = J2.find(x => x.id === id); if (j && (j.st === "queued" || j.st === "working")) return;
        if (!j) { j = { id: id }; J2.push(j); } Object.assign(j, { kind: "cdop", op: o, name: o.name || o.cs, to: o.cs, from: o.from || "", discord: o.discord || "", st: "queued", msg: "", step: "", at: now + i, tries: 0, by: acct.username || "" }); });
      let sc = J2.find(x => x.id === "cdscan"); if (!sc) { sc = { id: "cdscan" }; J2.push(sc); }   // check again once the changes are made
      Object.assign(sc, { kind: "cdscan", name: "Cadets roster", st: "queued", msg: "", step: "", at: now + 100, tries: 0 });
      dpJobsPut_(J2); return { ok: true, queued: ops.length }; });
  }
  // cdBoard
  let sheet = [], err = ""; try { sheet = cdSheetRows_(); } catch (e) { err = errMsg_(e); }
  const meta = JSON.parse(PROPS_.getProperty("DP_CADETS_META") || "{}"), plan = cdPlan_(sheet, cdScan_()), jobs = {};
  mine.forEach(j => jobs[j.id] = dpJobPub_(j));
  return { ok: true, error: err, scan: meta, rows: plan.rows, ops: plan.ops, jobs: jobs, sync: dpKeys_().length > 0 };
}
function obRows_() {
  const ob = rosterBook_().getSheetByName(ONBOARD_TAB_); if (!ob) throw new Error("The \"" + ONBOARD_TAB_ + "\" tab wasn't found in the roster sheet.");
  const n = ob.getLastRow(), rng = ob.getRange(1, 1, n, 11), v = rng.getValues(), d = rng.getDisplayValues(), rows = [];
  for (let i = 0; i < n; i++) { const cs = str_(d[i][0]).trim(), nm = str_(d[i][2]).trim(); if (!callKey_(cs) || !nm || /^name$/i.test(nm)) continue;
    rows.push({ r: i + 1, cs: cs, name: nm, id: str_(d[i][3]).replace(/\D/g, ""), raw: v[i].slice(0, 4), disp: d[i].slice(0, 4), status: str_(d[i][8]), training: str_(d[i][9]), date: str_(d[i][10]) }); }
  return { sh: ob, rows: rows };
}
function obView_(A) {
  const P = promoView_(false, "onboard"), cand = {}; (P.candidates || []).forEach(c => { if (c.callsign) cand[callKey_(c.callsign)] = c; });
  let rows = [], err = ""; try { rows = obRows_().rows; } catch (e) { err = errMsg_(e); }
  const E = obrEntries_(), listed = {}; E.forEach(e => { if (e.status === "listed") listed[callKey_(e.callsign)] = e; });
  const officers = rows.map(r => { const c = cand[callKey_(r.cs)] || {}, dl = c.deadline || null, e = listed[callKey_(r.cs)];
    return { callsign: r.cs, name: r.name, id: r.id, status: r.status, training: r.training, since: c.since || r.date, done: c.done || 0, total: c.total || 0, complete: !!c.complete,
      deadline: dl ? { date: dl.date, left: dl.left, state: dl.state, extended: dl.extended } : null,
      entry: e ? { entry: e.entry, by: e.by, at: e.at, reason: e.reason } : null }; })
    .sort((a, b) => ((a.deadline ? a.deadline.left : 999) - (b.deadline ? b.deadline.left : 999)) || String(a.callsign).localeCompare(String(b.callsign)));
  const recent = E.filter(e => e.status === "removed" && e.doneAt > Date.now() - 30 * 864e5).sort((a, b) => b.doneAt - a.doneAt).slice(0, 60)
    .map(e => ({ callsign: e.callsign, officer: e.officer, reason: e.reason, at: e.doneAt, result: e.result }));
  return { ok: true, me: { hc: A.hc, nominate: A.nominate, callsign: A.callsign }, officers: officers, recent: recent, error: err || P.error || "", deadlineDays: P.deadlineDays || 0 };
}
function obHandle_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  const A = pbAccess_(acct), a = d.action;
  if (!A.view) return { ok: false, error: "Onboarding removals are for Lieutenants and above." };
  const cs = str_(d.callsign);
  if (a === "obAdd") {
    if (!A.nominate) return { ok: false, error: "Only Lieutenants and above can add people to the removal list." };
    return withLock_(() => {
      const r = obRows_().rows.find(x => callKey_(x.cs) === callKey_(cs)); if (!r) return { ok: false, error: "They're not on the Onboarding Roster any more." };
      if (obrEntries_().some(e => e.status === "listed" && callKey_(e.callsign) === callKey_(cs))) return { ok: true };
      const en = Utilities.getUuid().slice(0, 8);
      obrSheet_().appendRow([en, r.cs, cellSafe_(r.name), "'" + r.id, cellSafe_(clip_(str_(d.reason) || "Onboarding time ran out", 200)), "listed", cellSafe_(A.who), new Date(), "", ""]);
      return { ok: true, entry: { entry: en, by: A.who, at: Date.now(), reason: clip_(str_(d.reason) || "Onboarding time ran out", 200) } };
    });
  }
  if (a === "obUnlist") {
    return withLock_(() => { const e = obrEntries_().find(x => x.status === "listed" && callKey_(x.callsign) === callKey_(cs)); if (!e) return { ok: true };
      if (!A.hc && e.by !== A.who) return { ok: false, error: "Only High Command or whoever added them can take them off the list." };
      obrSheet_().getRange(e.row, 6).setValue("returned"); obrSheet_().getRange(e.row, 10).setValue(cellSafe_("Taken off the list by " + A.who)); return { ok: true }; });
  }
  if (a === "obTestDm") { if (!A.hc) return { ok: false, error: "Only High Command can push removals." }; return obTestDm_(acct, d); }
  if (a === "obPreview" || a === "obPush") {
    if (!A.hc) return { ok: false, error: "Only High Command can push removals." };
    if (a === "obPush") return obPush_(A, d.discord !== false);
    const P = obPlan_(); if (P.ok) P.discord = obDiscordPlan_(P.plan); return P;
  }
  return obView_(A);
}
// The lists on Onboarding Terminations: blocks of filled rows (A–E) separated by one blank line. Lists more than
// 42 days old (column F, or worked out from the date in E) are cleared out on the next push and the newer lists
// move up (columns A–E only; the formulas from F on are never touched), keeping the one-line gaps.
const OB_KEEP_DAYS_ = 42;
function obTermBlocks_(tm) {
  const n = tm.getLastRow(); if (n < 2) return { blocks: [], first: 3 };
  const rng = tm.getRange(1, 1, n, 6), d = rng.getDisplayValues(), v = rng.getValues();
  const hdr = d.findIndex(r => /^unit$/i.test(str_(r[0]).trim()) || /^name$/i.test(str_(r[2]).trim())), first = (hdr === -1 ? 1 : hdr + 1) + 1;   // first data row (1-based)
  const blocks = []; let cur = null; const today = new Date(); today.setHours(0, 0, 0, 0);
  for (let i = first - 1; i < n; i++) {
    const filled = d[i].slice(0, 5).some(x => str_(x).trim());
    if (filled) { if (!cur) { cur = { from: i + 1, to: i + 1, age: null }; blocks.push(cur); } cur.to = i + 1;
      if (cur.age == null) { const f = Number(str_(d[i][5]).replace(/[^\d.-]/g, "")); const e = v[i][4];
        cur.age = str_(d[i][5]).trim() !== "" && !isNaN(f) ? f : isDate_(e) ? Math.floor((today - new Date(e.getFullYear(), e.getMonth(), e.getDate())) / 864e5) : null; } }
    else cur = null;
  }
  return { blocks: blocks, first: first };
}
function obTermExpired_(B) { return B.blocks.filter(b => b.age != null && b.age > OB_KEEP_DAYS_); }
// clear the old lists: only columns A–E change. The lists that stay are rewritten higher up as plain values
// (one blank line between lists) and the rows left over at the bottom are emptied. Columns F onward are never
// touched, so each row's formulas keep pointing at their own row.
function obTermCleanup_(tm) {
  const B = obTermBlocks_(tm), old = obTermExpired_(B); if (!old.length) return { lists: 0, people: 0 };
  const lastRow = tm.getLastRow(), n = lastRow - B.first + 1; if (n < 1) return { lists: 0, people: 0 };
  const rng = tm.getRange(B.first, 1, n, 5), vals = rng.getValues(), fmts = rng.getNumberFormats();
  const out = [], outF = [], blank = ["", "", "", "", ""];
  B.blocks.filter(b => old.indexOf(b) === -1).forEach((b, i) => {
    if (i) { out.push(blank.slice()); outF.push(fmts[0].map(() => "General")); }
    for (let r = b.from; r <= b.to; r++) { out.push(vals[r - B.first].slice()); outF.push(fmts[r - B.first].slice()); }
  });
  while (out.length < n) { out.push(blank.slice()); outF.push(fmts[0].map(() => "General")); }
  rng.setNumberFormats(outF); rng.setValues(out);
  return { lists: old.length, people: old.reduce((k, b) => k + b.to - b.from + 1, 0) };
}
// where the next list starts once the old ones are gone (for the preview)
function obTermStartAfter_(tm) {
  const B = obTermBlocks_(tm), keep = B.blocks.filter(b => obTermExpired_(B).indexOf(b) === -1);
  let at = B.first, end = 0; keep.forEach(b => { end = at + (b.to - b.from); at = end + 2; });
  return { start: keep.length ? end + 2 : B.first, lists: B.blocks.length - keep.length, people: B.blocks.filter(b => keep.indexOf(b) === -1).reduce((n, b) => n + b.to - b.from + 1, 0) };
}
function obTermStart_(tm) {   // first row of the next batch: one blank line below the last entry
  const n = tm.getLastRow(); if (n < 1) return 3;
  const d = tm.getRange(1, 1, n, 5).getDisplayValues(); let last = 0;
  for (let i = d.length - 1; i >= 0; i--) if (d[i].some(x => str_(x).trim())) { last = i + 1; break; }
  return last + 2;
}
function obPlan_(R) {
  R = R || obRows_();
  const book = rosterBook_(), tm = book.getSheetByName(OB_TERM_TAB_); if (!tm) return { ok: false, error: "The \"" + OB_TERM_TAB_ + "\" tab wasn't found in the roster sheet." };
  const csNum = c => { const m = /(\d+)/.exec(str_(c)); return m ? Number(m[1]) : 1e9; };
  const after = obTermStartAfter_(tm);
  const list = obrEntries_().filter(e => e.status === "listed").sort((a, b) => csNum(a.callsign) - csNum(b.callsign)), start = after.start, plan = []; let at = start;   // callsign order: L-801, L-802…
  list.forEach(e => { const r = R.rows.find(x => callKey_(x.cs) === callKey_(e.callsign));
    if (!r) { plan.push({ entry: e.entry, callsign: e.callsign, officer: e.officer, error: "Not on the Onboarding Roster any more." }); return; }
    if (e.id && r.id && e.id !== r.id) { plan.push({ entry: e.entry, callsign: e.callsign, officer: e.officer, error: "That slot now holds someone else (" + r.name + "). Take them off the list." }); return; }
    plan.push({ entry: e.entry, callsign: r.cs, officer: r.name, id: r.id, fromRow: r.r, toRow: at++ }); });
  return { ok: true, plan: plan, start: start, cleanup: { lists: after.lists, people: after.people, days: OB_KEEP_DAYS_ } };
}
// ---- the Discord side of an onboarding removal (done by the MDT bot): nickname "Name | Terminated" and the
//      Terminated role for 14 days (the MDT takes it off again). The /punishment inactive case itself is LSPD Utility's
//      own command, which another bot can't run, so the page hands High Command everything to paste into it.
const OB_TERM_ROLE_ = "1342390912512294984", OB_TERM_DAYS_ = 14;
const OB_TERM_REASON_ = "Failure to complete your probationary training within the allotted amount of time.";
function obNick_(name) { const n = cleanName_(str_(name).replace(/^.*\|\s*/, "")).trim() || str_(name).trim(); return (n + " | Terminated").slice(0, 32); }
function obDiscordPlan_(plan) {
  const out = { ok: true, role: { id: OB_TERM_ROLE_, name: "", days: OB_TERM_DAYS_ }, reason: OB_TERM_REASON_, people: [] };
  if (!PROPS_.getProperty("BOT_TOKEN")) return { ok: false, why: "no MDT bot token is saved", people: [], role: out.role, reason: OB_TERM_REASON_ };
  const roles = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/roles"); if (roles.c === 200 && roles.j) { const r = roles.j.find(x => str_(x.id) === OB_TERM_ROLE_); out.role.name = r ? str_(r.name) : ""; if (!r) out.roleMissing = true; }
  else out.why = roles.why;
  (plan || []).filter(p => !p.error).forEach(p => {
    const x = { callsign: p.callsign, officer: p.officer, id: p.id || "", nick: obNick_(p.officer) };
    if (!x.id) { x.skip = "no Discord ID on the roster"; out.people.push(x); return; }
    const m = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/members/" + x.id);
    if (m.c === 404) x.skip = "not in the Discord server any more"; else if (m.c !== 200) x.skip = m.why;
    else { x.cur = str_(m.j.nick || (m.j.user && (m.j.user.global_name || m.j.user.username)) || ""); x.has = (m.j.roles || []).map(String).indexOf(OB_TERM_ROLE_) !== -1; }
    out.people.push(x);
  });
  return out;
}
const TR_SHEET_ = "Temp Roles", TR_HEAD_ = ["Discord ID", "Name", "Role ID", "Added", "Until", "By", "Status", "Note"];
function trSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(TR_SHEET_);
  if (!sh) { sh = ss.insertSheet(TR_SHEET_); sh.appendRow(TR_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, TR_HEAD_.length).setFontWeight("bold"); sh.getRange("A:A").setNumberFormat("@"); sh.getRange("C:C").setNumberFormat("@"); }
  return sh;
}
// every 10 minutes: take off temp roles whose time is up
function trSweep_() {
  const sh = ss_().getSheetByName(TR_SHEET_); if (!sh || sh.getLastRow() < 2) return 0;
  const v = sh.getRange(2, 1, sh.getLastRow() - 1, TR_HEAD_.length).getValues(), now = Date.now(); let n = 0;
  v.forEach((r, i) => { if (str_(r[6]) !== "active" || !isDate_(r[4]) || r[4].getTime() > now) return;
    const id = str_(r[0]).replace(/\D/g, ""), role = str_(r[2]).replace(/\D/g, ""), x = rqApi_("delete", "/guilds/" + RQ_GUILD_ + "/members/" + id + "/roles/" + role, null, "Temp role ended (" + clip_(str_(r[7]), 60) + ")");
    const st = x.c === 204 || x.c === 200 ? "removed" : x.c === 404 ? "removed (not in the server)" : ""; if (!st) return;
    sh.getRange(i + 2, 7, 1, 2).setValues([[st, cellSafe_(clip_(str_(r[7]) + " · ended " + Utilities.formatDate(new Date(), PB_TZ_, "M/d/yyyy h:mm a"), 200))]]); n++; });
  return n;
}
// a test copy of the termination notice, DMed by the MDT bot to whoever presses the button, with the two letters attached
function obTestDm_(acct, d) {
  const tok = PROPS_.getProperty("BOT_TOKEN"); if (!tok) return { ok: false, error: "No MDT bot token is saved (Admin → Officer Accounts → MDT Discord bot)." };
  const ch = rqApi_("post", "/users/@me/channels", { recipient_id: acct.id }); if (ch.c !== 200 || !ch.j) return { ok: false, error: "Couldn't open a DM with you: " + ch.why + "." };
  const now = Math.floor(Date.now() / 1000), name = clip_(str_(d.name) || "Officer", 60);
  const msg = { content: "You have received a disciplinary record:\n-# 🧪 TEST from the LSPD MDT: this is how the termination notice should look. It is not a real punishment.",
    embeds: [{ title: "Disciplinary Notice", color: 0xFEE75C, description: "Hello " + name + ",\n\nThis is a notice regarding a disciplinary record on your account.",
      fields: [{ name: "Action", value: "TERMINATION", inline: true }, { name: "Record ID", value: "`(made by LSPD Utility)`", inline: true }, { name: "Issued", value: "<t:" + now + ":F>", inline: true },
        { name: "Reason", value: clip_(str_(d.reason) || OB_TERM_REASON_, 1000) }], footer: { text: "Preview only · LSPD MDT" } }],
    components: [{ type: 1, components: [{ type: 2, style: 3, label: "Acknowledge", emoji: { name: "✅" }, custom_id: "mdt_test_ack", disabled: true }] }], attachments: [] };
  const pay = {}, files = [["e1", "termination-letter.png"], ["e2", "termination-letter-page-2.png"]];
  files.forEach((f, i) => { const b = str_(d[f[0]]).replace(/^data:[^,]*,/, ""); if (!b) return; if (b.length > 11e6) return;
    pay["files[" + i + "]"] = Utilities.newBlob(Utilities.base64Decode(b), "image/png", f[1]); msg.attachments.push({ id: i, filename: f[1] }); });
  pay.payload_json = JSON.stringify(msg);
  try {
    const r = botFetch_("/channels/" + str_(ch.j.id) + "/messages", { method: "post", headers: { Authorization: "Bot " + tok }, payload: pay }), c = r.getResponseCode();
    if (c === 200) return { ok: true };
    let j = null; try { j = JSON.parse(r.getContentText()); } catch (e) {}
    return { ok: false, error: Number(j && j.code) === 50007 ? "Discord won't let the bot DM you. Turn on Direct Messages from server members for the LSPD server (Privacy Settings) and try again." : "Discord said " + c + (j && j.message ? ": " + j.message : "") + "." };
  } catch (e) { return { ok: false, error: "Couldn't send it: " + errMsg_(e) }; }
}
function obDiscordApply_(done, A) {
  const res = [], until = new Date(Date.now() + OB_TERM_DAYS_ * 864e5), why = "Onboarding removal by " + A.who;
  done.forEach(p => {
    const x = { callsign: p.callsign, officer: p.officer, id: p.id || "", nick: obNick_(p.officer), notes: [] };
    if (!x.id) { x.notes.push("no Discord ID, skipped"); res.push(x); return; }
    const nk = rqApi_("patch", "/guilds/" + RQ_GUILD_ + "/members/" + x.id, { nick: x.nick }, why);
    x.nickOk = nk.c === 200 || nk.c === 204; if (!x.nickOk) x.notes.push(nk.c === 404 ? "not in the server" : "nickname: " + nk.why);
    if (nk.c !== 404) { const rl = rqApi_("put", "/guilds/" + RQ_GUILD_ + "/members/" + x.id + "/roles/" + OB_TERM_ROLE_, null, why);
      x.roleOk = rl.c === 204 || rl.c === 200; if (!x.roleOk) x.notes.push("role: " + rl.why);
      if (x.roleOk) try { trSheet_().appendRow(["'" + x.id, cellSafe_((p.callsign ? p.callsign + " | " : "") + p.officer), "'" + OB_TERM_ROLE_, new Date(), until, cellSafe_(A.who), "active", "Onboarding termination"]); } catch (e) { x.notes.push("couldn't save the 14-day timer: " + errMsg_(e)); } }
    res.push(x); Utilities.sleep(250);
  });
  return { until: until.getTime(), people: res };
}
function obPush_(A, discord) {
  const out = withLock_(() => {
    const R = obRows_(), tm0 = rosterBook_().getSheetByName(OB_TERM_TAB_); if (!tm0) return { ok: false, error: "The \"" + OB_TERM_TAB_ + "\" tab wasn't found in the roster sheet." };
    const P0 = obPlan_(R); if (!P0.ok) return P0;
    const cleaned = P0.plan.some(p => !p.error) ? obTermCleanup_(tm0) : { lists: 0, people: 0 };   // old lists out first, then the new one goes in
    SpreadsheetApp.flush();
    const P = obPlan_(R); if (!P.ok) return P;
    const tm = tm0, ob = R.sh, log = obrSheet_(), E = obrEntries_(), today = new Date(); today.setHours(0, 0, 0, 0);
    const go = P.plan.filter(p => !p.error), done = [];
    if (go.length) {
      // the formulas the sheet uses after E (days, dates…) follow the last entry down
      go.forEach(p => {
        const r = R.rows.find(x => x.r === p.fromRow);
        tm.getRange(p.toRow, 4).setNumberFormat("@");
        tm.getRange(p.toRow, 1, 1, 4).setValues([[r.raw[0], r.raw[1], r.raw[2], r.id || str_(r.raw[3])]]);   // A–D as values
        tm.getRange(p.toRow, 5).setValue(today);
        // empty their onboarding row; drop-downs back to their starting values
        ob.getRange(p.fromRow, 3, 1, 2).clearContent(); ob.getRange(p.fromRow, 11).clearContent();
        ob.getRange(p.fromRow, 9, 1, 2).setValues([[pbDropOpt_(ob.getRange(p.fromRow, 9), "GOOD"), pbDropOpt_(ob.getRange(p.fromRow, 10), "BPA NEEDED")]]);
        const e = E.find(x => x.entry === p.entry); if (e) { log.getRange(e.row, 6).setValue("removed"); log.getRange(e.row, 9, 1, 2).setValues([[new Date(), cellSafe_("Terminations row " + p.toRow + " · by " + A.who)]]); }
        done.push(p);
      });
    }
    P.plan.filter(p => p.error).forEach(p => { const e = E.find(x => x.entry === p.entry); if (e) log.getRange(e.row, 10).setValue(cellSafe_("Not moved: " + p.error)); });
    SpreadsheetApp.flush();
    return { ok: true, done: done, skipped: P.plan.filter(p => p.error), cleaned: cleaned };
  });
  if (!out.ok) return out;
  try { const c = CacheService.getScriptCache(); c.removeAll(["promo_people", "promo_view_onboard", "roster_calls2"]); const oid = rosterTabByName_(ONBOARD_TAB_);
    if (oid != null) { c.removeAll(["roster_tab6_" + oid + "_" + RANK_COL_ + "_all", "roster_tab6_" + oid, "roster_tab6_" + oid + "_" + RANK_COL_, "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_, "roster_tab6_" + oid + "_all", "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_ + "_all", "roster_tab6_" + oid + "_" + RANK_COL_ + TIG_COL_ + OB_DATE_COL_ + "_all"]); } } catch (e) {}
  let dres = null; if (discord && out.done.length && PROPS_.getProperty("BOT_TOKEN")) { try { dres = obDiscordApply_(out.done, A); } catch (e) { dres = { error: errMsg_(e), people: [] }; } }
  return { ok: true, removed: out.done.length, cleaned: out.cleaned, discord: dres, ids: out.done.map(p => p.id).filter(Boolean), reason: OB_TERM_REASON_, done: out.done.map(p => ({ callsign: p.callsign, officer: p.officer, toRow: p.toRow, id: p.id || "" })), skipped: out.skipped.map(p => ({ callsign: p.callsign, officer: p.officer, error: p.error })) };
}


// =====================================================================================================================
// ---- Callsign requests (portal owner only): the "LSPD Roster Request" posts LSPD Utility makes in Discord ----
//  The page reads the channel with the MDT bot token. Approve = an open L-8## spot on the Onboarding roster is filled in
//  (name, Discord ID, today's date), then the Discord post is marked accepted and the officer's nickname is set.
//  Before that, the person is looked up on every roster tab (Main, Onboarding, terminations, blacklist) and in the punishment posts.
//  Deny = the Discord post is marked denied. Every decision is also kept in the "Roster Requests" tab, so a request is
//  never handled twice even when Discord can't be updated.
// =====================================================================================================================
const RQ_CHANNEL_ = "1514645807608102942", RQ_GUILD_ = "1176588747991699536";
const RQ_SHEET_ = "Roster Requests", RQ_HEAD_ = ["Message ID", "Discord ID", "Name", "Decision", "Callsign", "Reason", "By", "At", "Discord"];
// the Discord roles every accepted officer gets
const RQ_ROLES_ = [{ id: "1176623196494118973", name: "Police Officer" }, { id: "1177062719845826590", name: "Needs Training" }, { id: "1309766939455000578", name: "Needs RA" }, { id: "1176588748016848957", name: "LSPD" }];
const RQ_BY_RE_ = /\b(accepted|approved|denied|declined|rejected)\s+by\b/i;
function rqApi_(method, path, body, why) {   // why = who did it, shown as the reason in Discord's audit log
    // one Discord call as the MDT bot: { c: http code, j: parsed answer, why: plain-words problem }
  const tok = PROPS_.getProperty("BOT_TOKEN"); if (!tok) return { c: 0, j: null, why: "no MDT bot token is saved (Admin → Officer Accounts → MDT Discord bot)" };
  try {
    const o = { method: method, headers: { Authorization: "Bot " + tok }, muteHttpExceptions: true }; if (body) { o.contentType = "application/json"; o.payload = JSON.stringify(body); }
    if (why) o.headers["X-Audit-Log-Reason"] = encodeURIComponent(clip_(why, 160)).slice(0, 500).replace(/%[^%]{0,1}$/, "");
    let r = botFetch_(path, o), c = r.getResponseCode(), j = null; try { j = JSON.parse(r.getContentText()); } catch (e) {}
    if (c === 429) { const w = Math.min(8, Number(j && j.retry_after) || 2); Utilities.sleep(Math.ceil(w * 1000) + 250); r = botFetch_(path, o); c = r.getResponseCode(); j = null; try { j = JSON.parse(r.getContentText()); } catch (e) {} }   // Discord said "slow down": wait what it asks (up to 8 s) and try once more
    return { c: c, j: j, why: c >= 200 && c < 300 ? "" : Number(j && j.code) === 40333 ? "Discord's network turned the call away before checking any permissions" : c === 401 ? "Discord says the saved bot token isn't valid" : c === 429 ? "Discord is rate limiting the bot, try again in a minute" : "Discord said " + c + (j && j.message ? " (" + clip_(str_(j.message), 120) + ")" : "") };
  } catch (e) { return { c: 0, j: null, why: "Discord couldn't be reached: " + errMsg_(e) }; }
}
// all the words in a post, whichever way the bot built it (plain text, embeds, or the newer containers)
function rqText_(m) {
  const out = [str_(m.content)];
  (m.embeds || []).forEach(e => { out.push(str_(e.title), str_(e.description)); (e.fields || []).forEach(f => out.push(str_(f.name).replace(/[:\s]+$/, "") + ": " + str_(f.value))); });
  const walk = L => (L || []).forEach(c => { if (!c) return; if (c.type === 10) out.push(str_(c.content)); walk(c.components); });
  walk(m.components); return out.filter(Boolean).join("\n");
}
function rqParse_(m) {   // a Discord message -> a request, or null when it's something else
  const t = rqText_(m).replace(/[*`]/g, ""); if (!/roster request/i.test(t)) return null;
  const line = re => { const x = re.exec(t); return x ? x[1].trim() : ""; };
  const id = line(/^\W*discord id\s*:[^\d\n]*(\d{15,21})/im) || line(/^\W*discord\s*:\s*<@!?(\d{15,21})>/im); if (!id) return null;
  const by = /\b(accepted|approved|denied|declined|rejected)\s+by\b[^\n]*?<@!?(\d{15,21})>/i.exec(t) || /\b(accepted|approved|denied|declined|rejected)\s+by()\s*:\s*([^\n]+)/i.exec(t);
  return { msg: str_(m.id), id: id, name: clip_(line(/^\W*name[ \t]*:[ \t]*([^\n]+)/im), 60), at: Date.parse(m.timestamp) || 0,
    st: by || RQ_BY_RE_.test(t) ? (/accept|approv/i.test(by ? by[1] : RQ_BY_RE_.exec(t)[1]) ? "accepted" : "denied") : "waiting", byId: by ? str_(by[2]) : "", by: by ? clip_(str_(by[3]), 60) : "" };
}
// "Naylani C." or "Naylani Cruz" -> the roster's own style, "C. Naylani" / "N. Cruz" (only a suggestion; it can be edited before approving)
function rqName_(n) {
  const p = str_(n).replace(/\s+/g, " ").trim().split(" "), cap = s => s.charAt(0).toUpperCase() + s.slice(1); if (p.length < 2) return cap(p[0] || "");
  const f = p[0], l = p[p.length - 1], ini = s => /^[a-z]\.?$/i.test(s);
  if (ini(l) && !ini(f)) return l.charAt(0).toUpperCase() + ". " + cap(f);
  return f.charAt(0).toUpperCase() + ". " + cap(l);
}
function rqSheet_() {
  const ss = ss_(); let sh = ss.getSheetByName(RQ_SHEET_);
  if (!sh) { sh = ss.insertSheet(RQ_SHEET_); sh.appendRow(RQ_HEAD_); sh.setFrozenRows(1); sh.getRange(1, 1, 1, RQ_HEAD_.length).setFontWeight("bold"); sh.getRange("A:B").setNumberFormat("@"); }
  return sh;
}
function rqLog_() {   // message ID -> the latest decision made here
  const sh = ss_().getSheetByName(RQ_SHEET_), out = {}; if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, RQ_HEAD_.length).getValues().forEach(r => { const k = str_(r[0]).replace(/^'/, ""); if (k) out[k] = { st: str_(r[3]), cs: str_(r[4]), reason: str_(r[5]), by: str_(r[6]), at: isDate_(r[7]) ? r[7].getTime() : 0 }; });
  return out;
}
function rqSpots_() {   // every L-8## spot on the Onboarding roster; open = no name, no Discord ID and no formula in either
  const sh = rosterBook_().getSheetByName(ONBOARD_TAB_); if (!sh) throw new Error("The \"" + ONBOARD_TAB_ + "\" tab wasn't found in the roster sheet.");
  const rng = sh.getRange(1, 1, sh.getLastRow(), 4), d = rng.getDisplayValues(), F = rng.getFormulas(), rows = [];
  d.forEach((r, i) => { const cs = str_(r[0]).toUpperCase(); if (!/^L-?8\d\d$/.test(cs)) return;
    const nm = str_(r[2]), id = str_(r[3]).replace(/\D/g, ""); rows.push({ r: i + 1, cs: cs, name: nm, id: id, open: !nm && !str_(r[3]) && !F[i][2] && !F[i][3] }); });
  return { sh: sh, rows: rows };
}
function rqOnRoster_(spots) {   // Discord ID -> { cs, name, tab } on the Personnel or Onboarding roster, read fresh
  const out = {}; spots.rows.forEach(x => { if (x.id) out[x.id] = { cs: x.cs, name: x.name, tab: "Onboarding" }; });
  idSheetRows_().forEach(x => { if (x.id && x.tab === "Personnel") out[x.id] = { cs: x.cs, name: x.name, tab: "Personnel" }; });
  return out;
}
// "C. Naylani" as typed, or a full name turned into first initial + last name
function rqRosterName_(n) { n = str_(n).replace(/\s+/g, " ").replace(/\|/g, "").trim(); const m = /^([a-z])\.\s*(\S.*)$/i.exec(n); return clip_(m ? m[1].toUpperCase() + ". " + m[2] : rqName_(n), 40); }
// L-XXX | PO F. Last | LSPD — Discord allows 32 characters, so a long last name is shortened, never the callsign or LSPD
function rqNick_(cs, name) { return cs + " | PO " + name.slice(0, 32 - (cs + " | PO  | LSPD").length).trim() + " | LSPD"; }
// the drop-down's own spelling of an option, for lists typed into the rule and lists taken from a range
function rqDrop_(cell, want) {
  try { const v = cell.getDataValidation(); if (v && v.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_RANGE) {
    const hit = [].concat.apply([], v.getCriteriaValues()[0].getDisplayValues()).find(x => str_(x).toLowerCase() === want.toLowerCase()); if (hit) return hit; } } catch (e) {}
  return pbDropOpt_(cell, want);
}
// every terminations / blacklist tab in the roster sheet, read once: [{ tab, kind, rows }]
function rqPast_() {
  return rosterBook_().getSheets().map(sh => { const n = sh.getName(), kind = /black\s*-?\s*list/i.test(n) ? "black" : /terminat/i.test(n) ? "term" : ""; if (!kind || sh.getLastRow() < 1) return null;
    return { tab: n, kind: kind, rows: sh.getRange(1, 1, sh.getLastRow(), Math.min(sh.getLastColumn(), 20)).getDisplayValues() }; }).filter(Boolean);
}
// where else is this person? sure = same Discord ID, otherwise only the name matches
function rqLookup_(id, name, past, dept) {
  const out = [], same = t => { t = str_(t); return /^[a-z][a-z.'’ -]{2,40}$/i.test(t.replace(/^.*\|\s*(?=[^|]*$)/, "")) && /[\s.]/.test(t) && idNameOk_(t, name); };
  (dept || []).forEach(x => { if (x.id !== id && idNameOk_(x.name, name)) out.push({ kind: "roster", tab: x.tab + " roster", sure: false, info: x.cs + " · " + x.name }); });
  past.forEach(p => { let named = null, hit = null;
    p.rows.forEach((r, i) => { const byId = r.some(c => str_(c).replace(/\D/g, "") === id || (str_(c).match(/\d{15,21}/g) || []).indexOf(id) !== -1); if (!byId && (hit || named || !r.some(same))) return;
      const x = { kind: p.kind, tab: p.tab, sure: byId, row: i + 1, info: clip_(r.map(str_).filter(c => c && c.replace(/\D/g, "") !== id && !/^(true|false)$/i.test(c)).slice(0, 7).join(" · "), 220) };
      // when it happened, how long it lasts and its case number, wherever they are in the row
      const all = r.map(str_).join(" | "), dt = r.map(c => /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2}|\d{4})$/.exec(str_(c))).find(m => m && m[1] <= 12 && m[2] <= 31), dy = /(\d+)\s*-?\s*days?\b/i.exec(all), cs = /\bcase\W{1,3}([A-Z0-9]{6,12})\b/i.exec(all);
      if (dt) x.when = new Date((dt[3].length === 2 ? 2000 : 0) + Number(dt[3]), dt[1] - 1, Number(dt[2])).getTime(); if (dy) x.days = Number(dy[1]); if (cs) x.no = cs[1].toUpperCase(); if (/\bperm|indefinite|lifetime/i.test(all)) x.perm = true;
      if (!byId) named = x; else if (!hit || (x.when || 0) >= (hit.when || 0)) hit = x; });
    if (hit || named) out.push(hit || named); });
  return out.sort((a, b) => (b.sure - a.sure) || ((b.kind === "black") - (a.kind === "black")));
}
// ---- punishments: another bot's slash command can't be run from here, so the posts LSPD Utility leaves in Discord are searched ----
function rqSearch_(qs) {
  let r = null; for (let i = 0; i < 2; i++) { r = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/messages/search?limit=25&" + qs); if (r.c !== 202 && r.c !== 429) break;
    if (!i) Utilities.sleep(Math.min(4, Math.max(1, Number(r.j && r.j.retry_after) || 1)) * 1000); }
  if (r.c !== 200 || !r.j) return { ok: false, why: r.c === 202 ? "Discord is still indexing the server, try again shortly" : r.c === 403 ? r.why + "; the bot needs Read Message History and the Message Content intent" : r.why };
  const par = {}; (r.j.threads || []).forEach(t => { if (t && t.id) par[str_(t.id)] = str_(t.parent_id); });
  return { ok: true, total: Number(r.j.total_results) || 0, list: [].concat.apply([], r.j.messages || []), par: par };
}
// the real punishment record: the case posts LSPD Utility makes in the Punishments forum (one thread per case).
// Bot messages anywhere else that mention a punishment word (e.g. the 14-day blacklist role after a termination) don't count.
const PUN_FORUM_ = "1414095710030139534";
function punInForum_(m, par) {
  const ch = str_(m.channel_id); if (ch === PUN_FORUM_ || (par && par[ch] === PUN_FORUM_)) return true;
  if (par && par[ch] != null) return false;
  const c = CacheService.getScriptCache(), k = "chpar_" + ch, hit = c.get(k); if (hit != null) return hit === PUN_FORUM_;
  const r = rqApi_("get", "/channels/" + ch); if (r.c !== 200 || !r.j) return false;
  const pid = str_(r.j.parent_id); try { c.put(k, pid, 21600); } catch (e) {} return pid === PUN_FORUM_;
}
const RQ_PUN_RE_ = /lspd punishment|punishment issued|disciplinary (notice|record)|record id\b|\bblacklist(ed)?\b|\[(verbal|written|strike|suspen|demot|terminat|blacklist|warning)/i;
function rqPunParse_(m, id) {   // a found post -> a punishment about this person, or null (e.g. they only issued it)
  const t = rqText_(m).replace(/[*`_]/g, ""); if (!RQ_PUN_RE_.test(t) || t.indexOf(id) === -1) return null;
  const labels = []; t.replace(/^\W*(member|officer|user|subject|issued by|issuer|supervisor|reviewed by|moderator|staff)\b/gim, (x, l, at) => { labels.push([at, l.toLowerCase()]); return x; });
  let about = !labels.length, at = -1; while ((at = t.indexOf(id, at + 1)) !== -1) { const l = labels.filter(x => x[0] < at).pop(); if (!l || /member|officer|user|subject/.test(l[1])) about = true; } if (!about) return null;
  const f = re => { const x = re.exec(t); return x ? clip_(x[1].replace(/<@!?\d+>/g, "").trim(), 160) : ""; };
  return { no: f(/\bcase\W{1,3}([A-Za-z0-9]{6,12})\b/i) || f(/record id\W{1,4}([\w-]+)/i), what: f(/punishment issued\W{1,4}([^\n]+)/i) || f(/\baction\W{1,4}([^\n]+)/i) || f(/\[([A-Z_ ]{4,30})\]/) || "Punishment",
    reason: f(/^\W*reason\W{1,4}([^\n]+)/im), len: f(/active for\W{1,4}([^\n]+)/i), at: Date.parse(m.timestamp) || 0, exp: (() => { const e = /^\W*expires?\W{1,4}([^\n]+)/im.exec(t), x = e ? e[1] : "", ts = /<?t:(\d{9,11})(?::\w)?>/.exec(x); if (ts) return Number(ts[1]) * 1000; if (!x || /acknowledg/i.test(x)) return 0; const d = Date.parse(x.replace(/\bat\b/i, " ")); return d > 0 ? d : 0; })(), url: "https://discord.com/channels/" + RQ_GUILD_ + "/" + m.channel_id + "/" + m.id };
}
function rqPunish_(id) {
  // first: can the bot see punishment posts at all? Without this, "nothing found" would look like a clean record
  const c = CacheService.getScriptCache(); if (c.get("rq_punsee") !== "1") {
    const t = rqSearch_("author_type=bot&content=" + encodeURIComponent("LSPD Punishment Case")); if (!t.ok) return { ok: false, why: t.why };
    if (!t.list.some(m => RQ_PUN_RE_.test(rqText_(m)) && punInForum_(m, t.par))) return { ok: false, why: "the MDT bot can't see the Punishments forum, so it needs View Channel and Read Message History there" };
    c.put("rq_punsee", "1", 3600); }
  const a = rqSearch_("content=" + id), b = rqSearch_("mentions=" + id); if (!a.ok) return { ok: false, why: a.why }; if (!b.ok) return { ok: false, why: b.why };
  const par = Object.assign({}, a.par, b.par);
  const seen = {}, list = a.list.concat(b.list).filter(m => !seen[m.id] && (seen[m.id] = 1) && m.author && m.author.bot && punInForum_(m, par)).map(m => rqPunParse_(m, id)).filter(Boolean), nos = {};
  return { ok: true, list: list.sort((x, y) => y.at - x.at).filter(x => !x.no || !nos[x.no] && (nos[x.no] = 1)).slice(0, 12), more: Math.max(a.total, b.total) > 25 };
}
// ---- every recent LSPD Utility punishment post, by member (the promotion board: an active strike = not eligible) ----
// Read with Discord's message search as the MDT bot (newest first, last 120 days), cached 30 min and kept warm by the 10-minute timer.
const PUN_DAYS_ = 120;
function punMember_(m, t) {   // whose punishment is it: the Member line, else the old "[TYPE] Name - ID" title, else the first person mentioned
  const line = /^\W*(member|officer|user|subject)\W{1,4}([^\n]*)/im.exec(t), id = x => { const k = /<@!?(\d{15,21})>|\b(\d{17,21})\b/.exec(str_(x)); return k ? (k[1] || k[2]) : ""; };
  if (line && id(line[2])) return id(line[2]);
  const ttl = /\[[A-Z_ ]{4,30}\][^\n]*?\b(\d{17,21})\b/.exec(t); if (ttl) return ttl[1];
  const men = (m.mentions || []).map(x => str_(x.id)); return men[0] || "";
}
function punParse_(m, now) {
  const t = rqText_(m).replace(/[*`_]/g, ""); if (!RQ_PUN_RE_.test(t)) return null;
  const who = punMember_(m, t); if (!who) return null;
  const p = rqPunParse_(m, who); if (!p) return null;
  const exL = /^\W*expires?\W{1,4}([^\n]+)/im.exec(t), exS = exL ? exL[1] : "", exp = p.exp || 0;
  const pending = !exp && /acknowledg/i.test(exS);
  const body = t.split("\n").filter(l => !/^\W*(reason|notes?|update reason)\W/i.test(l)).join("\n");   // the reason's own words don't change the status
  const off = /\b(inactive|expired|revoked|overturned|voided|appealed|cleared|removed)\b/i.test(body);
  const dm = /(\d+)\s*-?\s*(day|d\b|week|w\b|month)/i.exec(p.len || ""), days = dm ? Number(dm[1]) * (/^w/i.test(dm[2]) ? 7 : /^m/i.test(dm[2]) ? 30 : 1) : 0, perm = /perm|indefinite|lifetime/i.test(p.len || "");
  const active = !off && (exp ? exp > now : pending ? true : days ? p.at + days * 864e5 > now : perm ? true : now - p.at < 30 * 864e5);
  return { id: who, no: p.no, what: p.what, reason: clip_(p.reason, 160), len: p.len, at: p.at, exp: exp, pending: pending, off: off, active: active, strike: /strike/i.test(p.what), url: p.url };
}
function snowAt_(ms) {   // the smallest Discord ID made at that time: (ms - Discord epoch) * 2^22, in exact decimal (too big for a JS number)
  let d = String(Math.max(0, Math.floor(ms) - 1420070400000)).split("").map(Number);
  for (let k = 0; k < 22; k++) { let c = 0; for (let i = d.length - 1; i >= 0; i--) { const v = d[i] * 2 + c; d[i] = v % 10; c = v > 9 ? 1 : 0; } if (c) d.unshift(1); }
  return d.join("");
}
function punAll_(fresh) {
  const key = "pun_all2", hit = bigGet_(key); let old = null; if (hit) { try { old = JSON.parse(hit); } catch (e) {} }
  if (old && !fresh && Date.now() - old.at < 30 * 60e3) return old;
  if (!PROPS_.getProperty("BOT_TOKEN")) return { ok: false, why: "no MDT bot token is saved", by: {} };
  const now = Date.now(), minId = snowAt_(now - PUN_DAYS_ * 864e5), seen = {}, by = {};
  let off = 0, total = 0, err = "";
  for (let pg = 0; pg < 12; pg++) {
    const r = rqSearch_("author_type=bot&content=" + encodeURIComponent("Punishment") + "&min_id=" + minId + "&offset=" + off);
    if (!r.ok) { err = r.why; break; }
    total = r.total; const L = r.list; if (!L.length) break;
    L.forEach(m => { if (seen[m.id]) return; seen[m.id] = 1; if (!punInForum_(m, r.par)) return; const p = punParse_(m, now); if (p) (by[p.id] = by[p.id] || []).push(p); });
    off += 25; if (off >= total || off >= 9975) break;
    Utilities.sleep(350);
  }
  if (err && !Object.keys(by).length) return old ? Object.assign(old, { stale: true, why: err }) : { ok: false, why: err, by: {} };
  Object.keys(by).forEach(k => { const nos = {}; by[k] = by[k].sort((a, b) => b.at - a.at).filter(x => !x.no || !nos[x.no] && (nos[x.no] = 1)); });
  const out = { ok: true, at: now, days: PUN_DAYS_, posts: Object.keys(seen).length, partial: !!err, why: err, by: by };
  try { bigPut_(key, JSON.stringify(out), 21600); } catch (e) {}
  return out;
}
// what the bot itself wrote to someone in a DM after their request (opening the DM sends nothing). Disciplinary DMs are left out.
function rqDms_(q) {
  const me = rqApi_("get", "/users/@me"), ch = rqApi_("post", "/users/@me/channels", { recipient_id: q.id }); if (me.c !== 200 || ch.c !== 200) return { ok: false, error: "Couldn't open the bot's DMs: " + (me.why || ch.why) + "." };
  const r = rqApi_("get", "/channels/" + ch.j.id + "/messages?limit=50"); if (r.c !== 200) return { ok: false, error: "Couldn't read the bot's DMs: " + r.why + "." };
  return { ok: true, bot: str_(me.j.global_name || me.j.username), list: r.j.filter(m => m.author && m.author.id === me.j.id && Date.parse(m.timestamp) >= q.at - 60000 && !/disciplin|punish/i.test(rqText_(m))).reverse().slice(0, 8).map(m => ({ at: Date.parse(m.timestamp), text: clip_(rqText_(m), 1800) })) };
}
// ---- the welcome DM: LSPD Utility only sends its own when Approve is pressed in Discord. For requests approved here the MDT sends the
//  same message: it finds the newest welcome the bot sent to someone, swaps in the new callsign and name, and attaches the same file(s).
//  Reading the bot's real message (instead of keeping a copy here) means wording changes made by the bot's owner carry over. ----
const RQ_WEL_RE_ = /roster request\W+accepted/i, RQ_NICK_RE_ = /L-?\d{2,4}\s*\|\s*PO\b[^|`\n]*\|\s*LSPD/;
// the backup wording (from the owner), only used when none of the bot's own welcome messages can be found
const RQ_WEL_TEXT_ = ["**Welcome to the Los Santos Police Department!** we look forward to your career and growth within LSPD. Your path to becoming an officer in the premier Law Enforcement department of Los Santos begins today.\n\nThe Police Officer and Needs training roles have been added to your list. However, we have a few requirements prior to you beginning your shift as an Officer for the LSPD:\n\n* Please change your name in FiveM, and the TNRP discord to:\n```{NAME}```\n\n* Head on over to the https://discord.com/channels/1176588747991699536/1176694970745364591 channel and follow the instructions within it prior to clicking the button.\n\n* Keep an eye out on https://discord.com/channels/1176588747991699536/1180149779532095608 to know when there will be a training! **You will have 14 DAYS to complete your training and Ride Along, or you will be terminated**\n\n* If you need any assistance, feel free to open a support ticket and a member from our supervisor team will assist you. https://discord.com/channels/1176588747991699536/1428779501055246498",
  "If you're new to FiveM/TNRP, download the attached file and place it in this file path:\n```C:\\Users\\[YOUR USER]\\AppData\\Local\\FiveM\\FiveM.app\\plugins```\nIf you're having trouble, watch this video:\nhttps://www.youtube.com/watch?v=GqlA5soDtOE",
  "# Your information:\n**Callsign:** `{CS}`\n**FiveM/Discord Name:** `{NAME}`"];
function rqWelCard_(cs, nick, face) {   // laid out like the bot's own card
  const t = x => ({ type: 10, content: x.split("{NAME}").join(nick).split("{CS}").join(cs) }), body = []; RQ_WEL_TEXT_.forEach(x => body.push({ type: 14 }, t(x)));
  return { flags: 32768, allowed_mentions: { parse: [] }, components: [{ type: 17, components: [{ type: 9, components: [t("# LSPD Roster Request - Accepted!")], accessory: { type: 11, media: { url: face } } }].concat(body) }] };
}
function rqDmOpen_(uid) { const c = rqApi_("post", "/users/@me/channels", { recipient_id: uid }); return c.c === 200 && c.j ? { ch: str_(c.j.id) } : { ch: "", why: c.why }; }
function rqDmWelcomes_(uid, meId, since) {   // the welcome messages this bot sent someone, newest first
  const o = rqDmOpen_(uid); if (!o.ch) return { ch: "", list: [], why: o.why };
  const r = rqApi_("get", "/channels/" + o.ch + "/messages?limit=50"); if (r.c !== 200) return { ch: o.ch, list: [], why: r.why };
  return { ch: o.ch, list: r.j.filter(m => m.author && m.author.id === meId && Date.parse(m.timestamp) >= (since || 0) && RQ_WEL_RE_.test(rqText_(m))) };
}
function rqTemplate_(meId, notId) {
  let k = null; try { k = JSON.parse(PROPS_.getProperty("RQ_WELCOME") || "null"); } catch (e) {}
  const good = m => RQ_NICK_RE_.test(rqText_(m));
  const r = rqApi_("get", "/channels/" + RQ_CHANNEL_ + "/messages?limit=100"), log = rqLog_(), seen = {};
  if (r.c === 200) { const L = r.j.map(rqParse_).filter(q => q && q.st === "accepted" && !log[q.msg] && q.id !== notId && !seen[q.id] && (seen[q.id] = 1)).slice(0, 6);   // accepted with the button in Discord
    for (let i = 0; i < L.length; i++) { const w = rqDmWelcomes_(L[i].id, meId), m = w.list.find(good); if (m) { PROPS_.setProperty("RQ_WELCOME", JSON.stringify({ ch: w.ch, msg: str_(m.id) })); return m; } } }
  if (k) { const g = rqApi_("get", "/channels/" + k.ch + "/messages/" + k.msg); if (g.c === 200 && good(g.j)) return g.j; }   // nobody recent: the last one that was used
  return null;
}
function rqFace_(uid) {   // someone's profile picture (server one first), or Discord's default
  const g = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/members/" + uid), j = g.c === 200 ? g.j : null, CDN = "https://cdn.discordapp.com/";
  if (j && j.avatar) return CDN + "guilds/" + RQ_GUILD_ + "/users/" + uid + "/avatars/" + j.avatar + ".png?size=256";
  if (j && j.user && j.user.avatar) return CDN + "avatars/" + uid + "/" + j.user.avatar + ".png?size=256";
  return CDN + "embed/avatars/" + (Number(uid.slice(-1)) % 6) + ".png";
}
function rqFill_(m, cs, nick, face, botId) {   // the bot's message with the new officer's callsign and name in it; null if the old name can't be fully swapped out
  const old = RQ_NICK_RE_.exec(rqText_(m))[0], oldCs = /^L-?\d{2,4}/.exec(old)[0], who = old.split("|")[1].replace(/^\s*PO\s*/, "").trim();
  const sw = t => str_(t).split(old).join(nick).split(oldCs).join(cs), files = [], name = u => decodeURIComponent(str_(u).split("?")[0].split("/").pop());
  const v2 = !!(Number(m.flags || 0) & 32768), add = (n, u, z) => { if (!files.some(f => f.name === n)) files.push({ name: n, url: str_(u), size: Number(z) || 0 }); return "attachment://" + n; };
  // in a container only files the layout points at may be attached; in a plain message all of them are
  if (!v2) (m.attachments || []).forEach(f => add(str_(f.filename), f.url, f.size));
  const pic = o => { const u = str_(o && o.url), a = /\/(?:avatars|users)\/(\d{15,21})\//.exec(u); return { url: a && a[1] !== botId ? face : /\/(ephemeral-)?attachments\//.test(u) ? add(name(u), u) : u }; };   // a person's photo becomes the new officer's; the bot's own or a fixed picture stays
  const walk = L => (L || []).map(c => { const x = Object.assign({}, c); if (x.type === 10) x.content = sw(x.content);
    if (x.type === 13 && x.file) { x.file = { url: add(str_(x.name) || name(x.file.url), x.file.url, x.size) }; delete x.name; delete x.size; }
    if (x.type === 11 && x.media) x.media = pic(x.media); if (x.type === 12) x.items = (x.items || []).map(y => Object.assign({}, y, { media: pic(y.media) }));
    if (x.accessory) x.accessory = walk([x.accessory])[0]; if (x.components) x.components = walk(x.components); return x; });
  const comps = walk(m.components), p = { allowed_mentions: { parse: [] } };
  if (v2) { p.flags = 32768; p.components = comps; }
  else { if (m.content) p.content = sw(m.content); if (comps.length) p.components = comps;
    const E = (m.embeds || []).filter(e => !e.type || e.type === "rich").map(e => ({ title: e.title && sw(e.title), description: e.description && sw(e.description), url: e.url, color: e.color, footer: e.footer && { text: e.footer.text }, thumbnail: e.thumbnail && pic(e.thumbnail), image: e.image && pic(e.image), fields: (e.fields || []).map(f => ({ name: f.name, value: sw(f.value), inline: f.inline })) }));
    if (E.length) p.embeds = E; }
  const now = rqText_({ content: p.content, embeds: p.embeds, components: p.components }); if (now.indexOf(nick) === -1 || (who && nick.indexOf(who) === -1 && now.indexOf(who) !== -1)) return null;
  return { payload: p, files: files, v2: v2 };
}
function rqDenied_(uid, reason) {   // the same "Denied" card LSPD Utility sends when Deny is pressed in Discord. "" when sent, else why not
  const o = rqDmOpen_(uid); if (!o.ch) return o.why;
  const r = rqApi_("post", "/channels/" + o.ch + "/messages", { flags: 32768, allowed_mentions: { parse: [] }, components: [{ type: 17, components: [
    { type: 10, content: "# LSPD Roster Request - Denied" }, { type: 14 },
    { type: 10, content: "Your roster request has been reviewed and unfortunately **denied**.\n\n**Reason:** " + (reason || "No reason given") + "\n\nIf you have questions, please contact a staff member." }] }] });
  return r.c === 200 ? "" : Number(r.j && r.j.code) === 50007 ? "their DMs are closed to the bot" : r.why;
}
function rqWelcome_(q, cs, nick) {   // { ok, had: they already have it, note: something to know, why: not sent }
  const me = rqApi_("get", "/users/@me"); if (me.c !== 200) return { ok: false, why: me.why };
  const mine = rqDmWelcomes_(q.id, str_(me.j.id), q.at - 60000); if (!mine.ch) return { ok: false, why: "their DM couldn't be opened: " + mine.why };
  if (mine.list.some(m => rqText_(m).indexOf(cs) !== -1)) return { ok: true, had: true };
  const face = rqFace_(q.id), src = rqTemplate_(str_(me.j.id), q.id), own = src && rqFill_(src, cs, nick, face, str_(me.j.id));
  const f = own || { payload: rqWelCard_(cs, nick, face), files: [], v2: true };
  const blobs = [], lost = []; f.files.forEach(x => { try { if (x.size > 9e6) throw 0; const r = UrlFetchApp.fetch(x.url, { muteHttpExceptions: true }); if (r.getResponseCode() !== 200) throw 0; blobs.push(r.getBlob().setName(x.name.replace(/["\r\n]/g, ""))); } catch (e) { lost.push(x.name); } });
  if (lost.length && f.v2) { const cut = L => L.filter(c => !(c.type === 13 && lost.some(n => c.file.url === "attachment://" + n))).map(c => c.components ? Object.assign({}, c, { components: cut(c.components) }) : c); f.payload.components = cut(f.payload.components); }
  let c = 0, j = null; try { const o = { method: "post", headers: { Authorization: "Bot " + PROPS_.getProperty("BOT_TOKEN") } };
    if (blobs.length) { const mp = multipart_(f.payload, blobs); o.contentType = mp.contentType; o.payload = mp.bytes; } else { o.contentType = "application/json"; o.payload = JSON.stringify(f.payload); }
    const r = botFetch_("/channels/" + mine.ch + "/messages", o); c = r.getResponseCode(); try { j = JSON.parse(r.getContentText()); } catch (e) {} } catch (e) { return { ok: false, why: errMsg_(e) }; }
  if (c !== 200) return { ok: false, why: Number(j && j.code) === 50007 ? "their DMs are closed to the bot" : "Discord said " + c + (j && j.message ? " (" + clip_(str_(j.message), 120) + ")" : "") };
  return { ok: true, note: !own || !f.files.length ? "the welcome DM went out without the FiveM plugin file (SirenSetting_Limit_Adjuster.asi), because no earlier copy of it was found. Send them the file by hand" : lost.length ? "the welcome DM went out without its file (" + lost.join(", ") + ")" : "" };
}
function rqBoard_() {
  let spots = { rows: [] }, on = {}, err = "", past = [], pastErr = ""; try { spots = rqSpots_(); on = rqOnRoster_(spots); } catch (e) { err = errMsg_(e); }
  try { past = rqPast_(); } catch (e) { pastErr = errMsg_(e); }
  const dept = Object.keys(on).map(k => Object.assign({ id: k }, on[k]));
  const log = rqLog_(), list = []; let before = "", derr = "", poster = "";
  for (let p = 0; p < 3; p++) {   // the newest 300 posts in the channel
    const r = rqApi_("get", "/channels/" + RQ_CHANNEL_ + "/messages?limit=100" + (before ? "&before=" + before : ""));
    if (r.c !== 200 || !Array.isArray(r.j)) { derr = r.why + (r.c === 404 || (r.c === 403 && Number(r.j && r.j.code) >= 50000) ? ". The MDT bot needs View Channel and Read Message History in the roster request channel." : ""); break; }
    r.j.forEach(m => { const q = rqParse_(m); if (q) { list.push(q); poster = poster || str_(m.author && m.author.id); } }); if (r.j.length < 100) break; before = str_(r.j[r.j.length - 1].id);
  }
  const removed = {}; try { obrEntries_().forEach(e => { if (e.status === "removed" && e.id) removed[e.id] = Math.max(removed[e.id] || 0, e.doneAt); }); } catch (e) {}
  const seen = {}, now = Date.now();
  const items = list.sort((a, b) => b.at - a.at).map(q => {
    const L = log[q.msg], w = on[q.id] || null;
    if (L) { q.st = L.st; q.by = L.by; q.byId = ""; q.cs = L.cs; q.reason = L.reason; q.doneAt = L.at; }
    if (q.byId && q.st !== "waiting") { const p = rosterPerson_(q.byId); q.by = p ? ((p.callsign ? p.callsign + " | " : "") + p.name) : "Discord user " + q.byId; }
    q.suggest = rqRosterName_(q.name); q.roster = w; q.dup = !!seen[q.id]; seen[q.id] = 1;
    // accepted with the button in Discord, but nobody has given them a spot yet (last 14 days, and not since removed)
    if (q.st === "accepted" && !w && !L && !q.dup && !err && now - q.at < 14 * 864e5 && !(removed[q.id] > q.at)) q.st = "needscs";
    delete q.byId; return q;
  });
  const open = q => q.st === "waiting" || q.st === "needscs", todo = items.filter(open).sort((a, b) => a.at - b.at);   // first come, first served
  // someone may have been given a callsign in their Discord nickname already ("L-841 | PO C.Naylani | LSPD"): offer that one first
  todo.filter(q => !q.roster).slice(0, 24).forEach(q => { const g = rqApi_("get", "/guilds/" + RQ_GUILD_ + "/members/" + q.id); if (g.c === 200 && g.j) { q.nick = clip_(str_(g.j.nick), 40); q.nickCs = callsignIn_(g.j.nick).toUpperCase(); if (Array.isArray(g.j.roles)) q.inLspd = g.j.roles.indexOf(RQ_ROLES_.find(x => x.name === "LSPD").id) !== -1; } else if (g.c === 404) q.left = true; });
  todo.forEach(q => { q.found = rqLookup_(q.id, q.suggest, past, dept); });
  // accepted in Discord and not on a roster means one of two things: never added yet, or added once and gone since (terminated, transferred, left)
  todo.filter(q => q.st === "needscs").forEach(q => { const why = [], day = t => Utilities.formatDate(new Date(t), Session.getScriptTimeZone(), "MMM d, yyyy");
    q.found.filter(x => x.sure && (x.kind === "black" || (x.kind === "term" && (x.when || 0) >= q.at - 864e5))).forEach(x => why.push((x.kind === "black" ? "Blacklisted" : "Terminated") + (x.when ? " " + day(x.when) : "") + " (" + x.tab + " row " + x.row + ")"));
    if (q.left) why.push("Not in the LSPD Discord any more"); else if (q.inLspd === false) why.push("Doesn't have the LSPD role any more" + (q.nick ? ", nickname is now " + q.nick : ""));
    if (why.length) { q.st = "left"; q.why = why; } });
  const bot = rqApi_("get", "/users/@me");
  return { ok: true, v: BACKEND_VERSION, error: err, discordError: derr, dms: dmOn_(), items: todo.filter(open).concat(items.filter(q => !open(q)).slice(0, 40)), open: spots.rows.filter(x => x.open).map(x => x.cs), spots: spots.rows.length,
    tabs: past.map(p => ({ name: p.tab, kind: p.kind })), tabsError: pastErr, sameBot: bot.c === 200 && poster ? str_(bot.j.id) === poster : null, bot: bot.c === 200 ? str_(bot.j.global_name || bot.j.username) : "", roles: RQ_ROLES_.map(x => x.name),
    channel: "https://discord.com/channels/" + RQ_GUILD_ + "/" + RQ_CHANNEL_, at: now };
}
// the post after a decision: old "… by" / pending lines out, the new line above the buttons, Approve and Deny greyed out (the Roster link stays)
function rqMarked_(m, line, keep) {   // keep = leave the earlier "Accepted by" line in place, so the post shows both decisions
  const drop = t => { if (keep) return str_(t); let by = false; return str_(t).split("\n").filter(x => { if (RQ_BY_RE_.test(x)) { by = true; return false; }
    return !(by && /^\W*(reason|callsign)\W*:/i.test(x)) && !/^\W*(status\W*)?(pending|awaiting|waiting)\b/i.test(x); }).join("\n").trim(); };
  const btns = L => (L || []).map(c => { const x = Object.assign({}, c); if (x.type === 2 && x.custom_id) x.disabled = true; if (x.components) x.components = btns(x.components); return x; });
  let C = btns(m.components);
  if (Number(m.flags || 0) & 32768) {   // containers (Components V2)
    const clean = L => L.map(c => c.type === 10 ? Object.assign({}, c, { content: drop(c.content) }) : c.components && c.type !== 1 ? Object.assign({}, c, { components: clean(c.components) }) : c).filter(c => c.type !== 10 || c.content);
    C = clean(C); const box = C.find(c => c.type === 17), L = box ? box.components : C, add = { type: 10, content: line };
    let i = L.map(c => c.type).lastIndexOf(1); if (i === -1) i = L.length; else if (i > 0 && L[i - 1].type === 14) i--;
    L.splice(i, 0, add); return { flags: 32768, components: C, allowed_mentions: { parse: [] } };
  }
  const E = (m.embeds || []).map(e => ({ title: e.title, description: e.description, url: e.url, color: e.color, timestamp: e.timestamp, footer: e.footer && { text: e.footer.text }, author: e.author && { name: e.author.name }, thumbnail: e.thumbnail && { url: e.thumbnail.url }, image: e.image && { url: e.image.url },
    fields: (e.fields || []).filter(f => keep || !RQ_BY_RE_.test(f.name)).map(f => ({ name: f.name, value: f.value, inline: f.inline })) }));
  if (E.length) { E[0].description = [drop(E[0].description), line].filter(Boolean).join("\n\n"); return { embeds: E, components: C, allowed_mentions: { parse: [] } }; }
  return { content: clip_([drop(m.content), line].filter(Boolean).join("\n"), 1990), components: C, allowed_mentions: { parse: [] } };
}
function rqTell_(m, line, keep) {   // mark the post; if this bot didn't write it, answer under it instead. "" when it worked, else what went wrong
  const r = rqApi_("patch", "/channels/" + RQ_CHANNEL_ + "/messages/" + m.id, rqMarked_(m, line, keep)); if (r.c === 200) return { ok: true, how: "post updated" };
  const p = rqApi_("post", "/channels/" + RQ_CHANNEL_ + "/messages", { content: clip_(line, 1900), message_reference: { message_id: str_(m.id), fail_if_not_exists: false }, allowed_mentions: { parse: [] } });
  if (p.c === 200) return { ok: true, how: "answered under the post", note: "the post itself couldn't be changed (" + r.why + "), so the answer was put under it. Its buttons still work in Discord." };
  return { ok: false, how: "not updated: " + r.why, note: "the Discord post couldn't be updated: " + r.why };
}
function rqHandle_(d) {
  const acct = officerSession_(d.session); if (!acct) return { ok: false, error: "AUTH" };
  if (!cdOwner_(acct)) return { ok: false, error: "Callsign requests are for the portal owner only." };
  const a = d.action; if (a === "rqBoard") return rqBoard_();
  const mid = str_(d.msg); if (!/^\d{15,21}$/.test(mid)) return { ok: false, error: "That request wasn't found." };
  const g = rqApi_("get", "/channels/" + RQ_CHANNEL_ + "/messages/" + mid);   // always decide on the post as it is right now
  if (g.c !== 200 || !g.j) return { ok: false, error: g.c === 404 ? "That request was deleted in Discord." : "Couldn't read the request: " + g.why + "." };
  const q = rqParse_(g.j); if (!q) return { ok: false, error: "That post isn't a roster request." };
  if (a === "rqCheck") return Object.assign({ ok: true, pun: rqPunish_(q.id) });
  if (a === "rqDms") return rqDms_(q);
  if (a === "rqWelcome") {   // send the welcome to someone already on the Onboarding roster who didn't get it
    const w = rqOnRoster_(rqSpots_())[q.id]; if (!w || w.tab !== "Onboarding") return { ok: false, error: "They need a spot on the Onboarding roster first." };
    const z = rqWelcome_(q, w.cs, rqNick_(w.cs, rqRosterName_(w.name))); return z.ok ? z : { ok: false, error: "The welcome DM wasn't sent: " + z.why + "." }; }
  const who = pbWho_(acctProfile_(acct)) || acct.username, accept = a === "rqAccept", reason = clip_(str_(d.reason).replace(/\s+/g, " "), 300), name = accept && str_(d.name) ? rqRosterName_(d.name) : "";
  const out = withLock_(() => {
    const L = rqLog_()[mid], sh = rqSheet_(), row = (dec, cs) => { sh.appendRow(["'" + mid, "'" + q.id, cellSafe_(name || q.name), dec, cs, cellSafe_(reason), cellSafe_(who), new Date(), ""]); return sh.getLastRow(); };
    if (!accept) {
      if (L ? L.st === "denied" : q.st === "denied") return { ok: false, error: "This request was already denied. Refresh the page." };
      if (L && L.st === "accepted") return { ok: false, error: "This request was already accepted here. Refresh the page." };
      if (q.st === "accepted") { const has = rqOnRoster_(rqSpots_())[q.id]; if (has) return { ok: false, error: "They're already on the " + has.tab + " roster as " + has.cs + ". Take them off through Onboarding removals instead." }; }
      return { ok: true, after: q.st === "accepted", row: row("denied", "") };
    }
    const S = rqSpots_(), have = rqOnRoster_(S)[q.id];
    if (have) {   // already on a roster: no second spot, only close the request
      if (L && L.st === "accepted") return { ok: false, error: "Already accepted: they hold " + have.cs + "." };
      return { ok: true, cs: have.cs, had: true, row: row("accepted", have.cs) };
    }
    if (!name) return { ok: false, error: "Enter the name for the roster." };
    const want = callKey_(d.callsign), spot = S.rows.find(x => callKey_(x.cs) === want); if (!want || !spot) return { ok: false, error: "Pick an open callsign." };
    if (!spot.open) return { ok: false, error: spot.cs + " was just taken" + (spot.name ? " by " + spot.name : "") + ". Refresh and pick another.", taken: spot.cs };
    const black = rqLookup_(q.id, name, rqPast_().filter(p => p.kind === "black"), []).find(x => x.sure);
    if (black && d.override !== true) return { ok: false, blacklisted: true, error: "Their Discord ID is on \"" + black.tab + "\" (row " + black.row + "). Nothing was changed." };
    const today = new Date(); today.setHours(0, 0, 0, 0); const R = S.sh, miss = [];
    R.getRange(spot.r, 4).setNumberFormat("@");   // Discord IDs are too long to be numbers
    R.getRange(spot.r, 3, 1, 2).setValues([[cellSafe_(name), q.id]]);
    // K hire date (the onboarding clock starts today), I Status, J Training Status
    try { R.getRange(spot.r, 11).setNumberFormat("m/d/yy").setValue(today); SpreadsheetApp.flush(); } catch (e) { miss.push("the hire date (column K)"); }
    [[9, "GOOD", "Status (column I)"], [10, "BPA NEEDED", "Training Status (column J)"]].forEach(x => { try { const c = R.getRange(spot.r, x[0]); c.setValue(rqDrop_(c, x[1])); SpreadsheetApp.flush(); } catch (e) { miss.push(x[2] + ", should be " + x[1]); } });
    return { ok: true, cs: spot.cs, miss: miss, nick: rqNick_(spot.cs, name), row: row("accepted", spot.cs) };
  });
  if (!out.ok) return out;
  if (accept && !out.had) try { const c = CacheService.getScriptCache(), oid = rosterTabByName_(ONBOARD_TAB_), k = "roster_tab6_" + oid;
    c.removeAll(["promo_people", "promo_view_onboard", "roster_calls2", "rp_" + q.id].concat(oid == null ? [] : [k, k + "_all", k + "_" + RANK_COL_, k + "_" + RANK_COL_ + "_all", k + "_" + RANK_COL_ + TIG_COL_, k + "_" + RANK_COL_ + TIG_COL_ + "_all", k + "_" + RANK_COL_ + TIG_COL_ + OB_DATE_COL_ + "_all"])); } catch (e) {}
  // the roster is saved; everything below is Discord, and a problem there is reported without undoing the decision
  const notes = [], line = accept ? "✅ **Accepted by:** <@" + acct.id + ">\n**Callsign:** `" + out.cs + "`" : "❌ **Denied by:** <@" + acct.id + ">" + (out.after ? " (after it was accepted)" : "") + (reason ? "\n**Reason:** " + reason : "");
  const t = rqTell_(g.j, line, out.after); if (t.note) notes.push(t.note); let how = t.how;
  const audit = "Roster request accepted in the LSPD MDT by " + who + " [" + acct.id + "]";
  if (accept && !out.had) {
    (out.miss || []).forEach(x => notes.push("the roster sheet didn't take " + x + " on " + out.cs));
    const r = rqApi_("patch", "/guilds/" + RQ_GUILD_ + "/members/" + q.id, { nick: out.nick }, audit);
    if (r.c === 200) { how += " · nickname set"; out.nickSet = out.nick; } else notes.push("the nickname wasn't changed: " + r.why + (r.c === 403 ? ", the bot needs Manage Nicknames and a role above theirs" : r.c === 404 ? ", they may have left the server" : "") + ". It should be " + out.nick);
    const bad = []; let why = ""; RQ_ROLES_.forEach(x => { const z = rqApi_("put", "/guilds/" + RQ_GUILD_ + "/members/" + q.id + "/roles/" + x.id, null, audit); if (z.c !== 204 && z.c !== 200) { bad.push(x.name); why = z.why + (z.c === 403 ? ", the bot needs Manage Roles and its own role above these" : ""); } });
    if (bad.length) notes.push("these roles weren't added: " + bad.join(", ") + " (" + why + ")"); if (bad.length < RQ_ROLES_.length) how += " · roles added: " + RQ_ROLES_.filter(x => bad.indexOf(x.name) === -1).map(x => x.name).join(", ");
  }
  if (accept && !out.had) { const w = rqWelcome_(q, out.cs, out.nick); if (!w.ok) notes.push("the welcome DM wasn't sent: " + w.why); else { how += w.had ? " · already had the welcome DM" : " · welcome DM sent"; out.dm = true; if (w.note) notes.push(w.note); } }
  if (!accept) { const bad = rqDenied_(q.id, reason); if (bad) notes.push("the denied DM wasn't sent: " + bad); else how += " · denied DM sent"; }
  try { rqSheet_().getRange(out.row, 9).setValue(cellSafe_(clip_(how + (notes.length ? " · " + notes.join("; ") : ""), 400))); } catch (e) {}
  return { ok: true, st: accept ? "accepted" : "denied", cs: out.cs || "", had: !!out.had, name: name || q.name, by: who, nick: out.nickSet || "", notes: notes };
}
