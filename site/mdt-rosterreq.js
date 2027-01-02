/* LSPD MDT — Callsign requests (portal owner only).
   Reads the "LSPD Roster Request" posts from Discord. Approve gives the officer an open L-8## spot on the
   Onboarding roster and marks the Discord post accepted; Deny marks it denied with a reason. */
(function () {
  "use strict";
  let B = null, LOADING = false, SHOW = "open", Q = "", ED = {}, BUSY = {}, PUN = {}, CHK = false;
  const M = () => window.MDT, esc = s => M().esc(s);
  const REASONS = ["Name isn't in the right format - Please provide the first and last name of your in-game character", "Not in the LSPD Discord", "Duplicate request", "Application not approved"];
  const ago = t => { if (!t) return ""; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago"; };
  async function call(action, extra) {
    const r = await Portal.post(Object.assign({ action: action, session: M().session }, extra || {})).catch(() => null);
    if (!r) return { ok: false, error: "Couldn't reach the server." };
    if (r.error === "AUTH") r.error = r.message ? "This page needs WebApp.gs version 225. Paste the new version into Apps Script and deploy it." : "Your MDT session expired. Sign on again.";
    return r;
  }
  function load() { if (LOADING) return; LOADING = true; call("rqBoard").then(r => { LOADING = false; if (r.ok || !B || !B.ok) B = r; else M().toast(r.error); redraw(); checks(); }); }
  // punishment posts are searched one person at a time, so the page is usable while the checks finish
  async function checks() {
    if (CHK || !B || !B.ok) return; CHK = true;
    for (;;) { const q = B.ok && B.items.find(x => isOpen(x) && !PUN[x.msg]); if (!q || M().view() !== "rosterreq") break; PUN[q.msg] = { wait: true }; const r = await call("rqCheck", { msg: q.msg }); PUN[q.msg] = r.ok ? r.pun : { ok: false, why: r.error }; redraw(); }
    CHK = false;
  }
  const redraw = () => { if (M().view() === "rosterreq") M().draw(); };
  const isOpen = q => q.st === "waiting" || q.st === "needscs";
  const ed = q => ED[q.msg] || (ED[q.msg] = { name: q.suggest || q.name, cs: "" });
  const key = c => String(c || "").replace(/\W/g, "").toUpperCase();
  // each waiting request is offered its own next open callsign, so two cards never suggest the same one
  // their termination / blacklist with its dates, from the roster tabs and the punishment posts. The rule: 14 days after a termination they can reapply
  const DAY = 864e5, WAIT = 14, dstr = t => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const lenOf = t => { const m = /(\d+)\s*(day|week|month|year)/i.exec(t || ""); return m ? m[1] * { day: 1, week: 7, month: 30, year: 365 }[m[2].toLowerCase()] : 0; };
  function past(q) {
    const p = PUN[q.msg], L = ((p && p.ok && p.list) || []).filter(x => /terminat|blacklist/i.test(x.what)), out = [];
    const best = no => (no && L.find(x => String(x.no).toUpperCase() === no)) || L.find(x => x.len) || L[0];
    (q.found || []).filter(x => x.sure && x.kind === "black").forEach(x => { const y = best(x.no) || {}, at = x.when || y.at || 0, days = x.days || lenOf(y.len), perm = x.perm || /perm|indef/i.test(y.len || "");
      out.push({ k: "Blacklisted", at: at, end: perm ? 0 : y.exp || (at && days ? at + days * DAY : 0), perm: perm, days: days, src: x.tab + " row " + x.row }); });
    const terms = (q.found || []).filter(x => x.sure && x.kind === "term").map(x => ({ at: x.when || 0, days: x.days || WAIT })).concat(L.filter(x => /terminat/i.test(x.what)).map(x => ({ at: x.at, days: lenOf(x.len) || WAIT })));
    if (terms.length) { const t = terms.sort((a, b) => b.at - a.at)[0]; out.push({ k: "Terminated", at: t.at, end: t.at ? t.at + t.days * DAY : 0, days: t.days }); }
    if (!out.some(x => x.k === "Blacklisted")) { const b = L.find(x => /blacklist/i.test(x.what)); if (b) { const days = lenOf(b.len) || lenOf((best(b.no) || {}).len); const perm = /perm|indef/i.test(b.len || ""); out.push({ k: "Blacklisted", at: b.at, end: perm ? 0 : b.exp || (days ? b.at + days * DAY : 0), perm: perm, days: days || (b.exp ? Math.round((b.exp - b.at) / DAY) : 0) }); } }
    out.forEach(x => { if (x.k === "Blacklisted" && x.perm) { x.k = "Permanent blacklist"; x.now = true; return; } x.now = x.k === "Blacklisted" ? !x.end || x.end > Date.now() : !!x.end && x.end > Date.now(); });
    return out;
  }
  function pastHTML(q) {
    return past(q).map(x => { const ago = x.at ? Math.max(0, Math.floor((Date.now() - x.at) / DAY)) : 0;
      if (x.perm) return '<div class="rq-past perm"><b>⛔ PERMANENT BLACKLIST</b><small>' + (x.at ? "Since " + dstr(x.at) + " · " + (ago ? ago + " day" + (ago === 1 ? "" : "s") + " ago" : "today") + ". " : "") + (x.src ? esc(x.src) + ". " : "") + "They can't reapply. Deny this request.</small></div>";
      return '<div class="rq-past ' + (x.now ? "no" : x.at ? "ok" : "unk") + '"><b>' + x.k + (x.at ? " " + dstr(x.at) + " · " + (ago ? ago + " day" + (ago === 1 ? "" : "s") + " ago" : "today") : ": date not found") + "</b><small>" +
        (x.perm ? "Permanent." : !x.end ? (x.k === "Blacklisted" ? "No end date found. Check the case before you decide." : "Check when it happened before you decide.") : x.now ? (x.days + " days are up on " + dstr(x.end) + ". They can reapply then.") : "✓ More than " + x.days + " days ago. The wait ended " + dstr(x.end) + ", so they can reapply.") + "</small></div>"; }).join("");
  }
  function barred(q) { if (q.roster) return ""; const P = past(q), x = P.find(y => y.perm) || P.find(y => y.now); return x ? (x.perm ? "permanently blacklisted" : x.k.toLowerCase()) : ""; }
  const permOf = q => !q.roster && past(q).some(y => y.perm);
  const shut = q => barred(q) && !ed(q).force;
  function picks() {
    const used = {}, out = {}; B.items.filter(q => isOpen(q) && !q.roster && !shut(q)).forEach(q => { const c = ed(q).cs; if (c && B.open.indexOf(c) !== -1) { used[c] = 1; out[q.msg] = c; } });
    B.items.filter(q => isOpen(q) && !q.roster && !shut(q) && !out[q.msg] && q.nickCs).forEach(q => { const c = B.open.find(x => key(x) === key(q.nickCs)); if (c && !used[c]) { used[c] = 1; out[q.msg] = c; } });
    B.items.filter(q => isOpen(q) && !q.roster && !shut(q) && !out[q.msg]).forEach(q => { const c = B.open.find(x => !used[x]); if (c) { used[c] = 1; out[q.msg] = c; } });
    return out;
  }
  function chip(q) {
    if (q.st === "left") return '<span class="pbx-chip">LEFT LSPD</span>';
    if (isOpen(q) && permOf(q)) return '<span class="pbx-chip no rq-perm">⛔ PERM BLACKLIST</span>' + (q.st === "waiting" ? '<span class="pbx-chip warn">WAITING</span>' : "");
    return q.re ? '<span class="pbx-chip warn">DENIED EARLIER · REOPENED</span>' : q.st === "waiting" ? '<span class="pbx-chip warn">WAITING</span>' : q.st === "needscs" ? '<span class="pbx-chip info">ACCEPTED IN DISCORD · NEEDS A CALLSIGN</span>'
      : q.st === "accepted" ? '<span class="pbx-chip ok">✓ ACCEPTED' + (q.cs ? " · " + esc(q.cs) : "") + "</span>" : '<span class="pbx-chip no">✕ DENIED</span>';
  }
  // background: one line per place that was checked. Anything that couldn't be checked says so, it never reads as clear
  function flags(q) {
    const F = q.found || [], L = [], line = (c, t, d) => L.push({ c: c, t: t, d: d || "" }), sure = k => F.filter(x => x.kind === k && x.sure), like = k => F.filter(x => x.kind === k && !x.sure);
    const show = (k, label, bad) => { if (k === "black") sure(k).filter(x => x.perm).forEach(x => line("no", "Blacklist: PERMANENT BLACKLIST (found by Discord ID)", x.tab + " row " + x.row + " · " + x.info)); sure(k).filter(x => !(k === "black" && x.perm)).forEach(x => line(past(q).some(y => y.now && y.k === (k === "black" ? "Blacklisted" : "Terminated")) || !past(q).length ? "no" : "warn", label + ": found by Discord ID", x.tab + " row " + x.row + " · " + x.info)); if (!sure(k).length) like(k).forEach(x => line("warn", label + ": same name, different or no ID", x.tab + (x.row ? " row " + x.row : "") + " · " + x.info));
      if (!sure(k).length && !like(k).length) line("ok", label + ": not found"); };
    const has = k => (B.tabs || []).some(t => t.kind === k);
    if (B.error) line("unk", "Main and Onboarding rosters: couldn't check", B.error);
    else if (q.roster) line("info", q.roster.tab + " roster: already on it", q.roster.cs + " · " + q.roster.name);
    else if (like("roster").length) like("roster").forEach(x => line("warn", "Same name on the " + x.tab, x.info)); else line("ok", "Main and Onboarding rosters: not found");
    if (has("term")) show("term", "Terminations"); else line("unk", "Terminations: couldn't check", B.tabsError || "No tab with \"Termination\" in its name");
    if (has("black")) show("black", "Blacklist"); else line("unk", "Blacklist: couldn't check", B.tabsError || "No tab with \"Blacklist\" in its name in the roster sheet");
    const p = PUN[q.msg];
    if (!p || p.wait) line("wait", "Punishments forum: checking…"); else if (!p.ok) line("unk", "Punishments forum: couldn't check", p.why);
    else if (!p.list.length) line("ok", "Punishments forum: no cases"); else line("no", "Punishments forum: " + p.list.length + " case" + (p.list.length === 1 ? "" : "s")); 
    return L;
  }
  function backHTML(q) {
    const I = { ok: "✓", no: "✕", warn: "!", unk: "?", wait: "…", info: "i" }, p = PUN[q.msg];
    return '<div class="rq-bg"><div class="rq-bgh"><span class="lbl">Background check</span><button class="rq-link" data-rqcmd data-rqm="' + esc(q.msg) + '">COPY /punishment record</button></div>' + flags(q).map(f => '<div class="rq-f ' + f.c + '"><i>' + I[f.c] + "</i><div><b>" + esc(f.t) + "</b>" + (f.d ? "<small>" + esc(f.d) + "</small>" : "") + "</div></div>").join("") +
      (p && p.ok && p.list.length ? '<div class="rq-pl">' + p.list.map(x => '<a href="' + esc(x.url) + '" target="_blank" rel="noopener"><b>' + esc(x.what) + "</b><small>" + new Date(x.at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) + (x.len ? " · " + esc(x.len) : "") + (x.no ? " · case " + esc(x.no) : "") + (x.reason ? "<br>" + esc(x.reason) : "") + '<br><span style="color:var(--cyan)">Open in Discord ↗</span></small></a>').join("") + "</div>" : "") + "</div>";
  }
  function card(q, P) {
    const e = ed(q), busy = BUSY[q.msg], open = isOpen(q), cs = P[q.msg] || "", k = ' data-rqm="' + esc(q.msg) + '"' + (busy ? " disabled" : "");
    let h = '<article class="rq-c st-' + q.st + (isOpen(q) && permOf(q) ? " perm" : "") + '"><div class="rq-top"><div><b class="rq-nm">' + esc(q.name || "No name given") + "</b><small>Discord ID " + esc(q.id) + " · " + "requested " + ago(q.at) + '</small></div><div class="rq-chips">' + chip(q) + (q.dup && open ? '<span class="pbx-chip no">OLDER DUPLICATE</span>' : "") + "</div></div>";
    if (q.st === "left") return h + '<ul class="rq-ul">' + (q.why || []).map(x => "<li>" + esc(x) + "</li>").join("") + '</ul><div class="rq-foot"><small>Accepted in Discord' + (q.by ? " by " + esc(q.by) : "") + (q.nickCs ? " · nickname still shows " + esc(q.nickCs) : "") + '. No callsign needed unless they come back.</small><button class="pbx-btn ghost" data-rqback' + k + ">GIVE A CALLSIGN</button></div></article>";
    if (!open) {
      h += '<div class="rq-foot"><small>' + (q.st === "accepted" ? "Accepted" : "Denied") + (q.by ? " by " + esc(q.by) : "") + (q.doneAt ? " · " + ago(q.doneAt) : "") + (q.reason ? " · " + esc(q.reason) : "") + (q.roster ? " · now " + esc(q.roster.cs + " " + q.roster.name) : "") + "</small>" +
        (q.st === "denied" && !q.dup ? '<button class="pbx-btn ghost" data-rqreopen' + k + ">APPROVE INSTEAD</button>" : "") + (q.st === "accepted" && Date.now() - q.at < 30 * 864e5 ? '<button class="pbx-btn ghost" data-rqdm' + k + ">SEE THE BOT'S DM</button>" + (q.roster && q.roster.tab === "Onboarding" ? '<button class="pbx-btn ghost" data-rqwel' + k + ">" + (busy ? "SENDING…" : "SEND WELCOME DM") + "</button>" : "") : "") + "</div>";
      return h + "</article>";
    }
    h += pastHTML(q) + backHTML(q);
    if (shut(q)) return h + '<p class="rq-note' + (permOf(q) ? " perm" : "") + '"><b>' + esc(q.name) + " is " + barred(q) + '</b>' + (permOf(q) ? ". They can't come back, so deny this request." : ", so no callsign is set aside for them.") + '</p><div class="rq-acts"><button class="pbx-btn rq-no big" data-rqno' + k + ">" + (busy ? "SAVING…" : "✕ DENY") + '</button><button class="pbx-btn ghost" data-rqforce' + k + ">APPROVE ANYWAY…</button></div></article>";
    if (q.roster) h += '<p class="rq-note">Already on the ' + esc(q.roster.tab) + " roster as <b>" + esc(q.roster.cs + " · " + q.roster.name) + "</b>, so no new callsign is needed.</p>";
    else h += '<div class="rq-form"><label>Name on the roster<input data-rqname maxlength="40" value="' + esc(e.name) + '"' + k + "></label>" +
      "<label>Callsign<select data-rqcs" + k + ">" + (B.open.length ? B.open.map(c => "<option" + (c === cs ? " selected" : "") + ">" + esc(c) + "</option>").join("") : "<option value=\"\">No open spots</option>") + "</select></label></div>" +
      (q.left ? '<p class="rq-note">⚠ They\'re not in the LSPD Discord right now.</p>' : q.nickCs ? '<p class="rq-note">Their Discord nickname already has <b>' + esc(q.nickCs) + "</b>" + (B.open.some(c => key(c) === key(q.nickCs)) ? "." : ", but that spot is taken on the Onboarding roster.") + "</p>" : "") +
      '<p class="rq-note">Also sets the nickname <b data-rqnk>' + esc((cs || "L-8XX") + " | PO " + e.name.trim() + " | LSPD") + "</b> and adds " + esc((B.roles || []).join(", ")) + ", then sends them the bot's welcome DM.</p>";
    return h + '<div class="rq-acts"><button class="pbx-btn go" data-rqok' + k + (!q.roster && !cs ? " disabled" : "") + ">" + (busy ? "SAVING…" : q.roster ? "✓ MARK ACCEPTED" : "✓ APPROVE" + (cs ? " AS " + esc(cs) : "")) + "</button>" +
      (!q.re && !q.roster || q.st === "waiting" ? '<button class="pbx-btn rq-no" data-rqno' + k + ">✕ DENY</button>" : "") + "</div></article>";
  }
  // the terminal redraws itself every few minutes: keep the cursor in the name box while typing
  function keepFocus() {
    const a = document.activeElement; if (!a || !a.dataset || !a.dataset.rqm || !a.matches("[data-rqname]")) return; const id = a.dataset.rqm, p = a.selectionStart;
    setTimeout(() => { const n = document.querySelector('[data-rqname][data-rqm="' + id + '"]'); if (n && n !== document.activeElement && !n.disabled) { n.focus(); n.setSelectionRange(p, p); } }, 0);
  }
  function html() {
    keepFocus();
    let h = '<div class="rq-wrap"><div class="h2"><div><h1>CALLSIGN REQUESTS</h1><p>Roster requests from Discord. Approving puts the officer in an open spot on the Onboarding roster and marks the Discord post accepted. Only you can see this page.</p></div><div class="rq-hb">' +
      (B && B.channel ? '<a class="btn ghost" href="' + esc(B.channel) + '" target="_blank" rel="noopener">OPEN IN DISCORD ↗</a>' : "") + '<button class="btn ghost" data-rqrefresh' + (LOADING ? " disabled" : "") + ">↻ REFRESH</button></div></div>";
    if (!B) { load(); return h + '<div class="boot"><i></i>READING THE REQUEST CHANNEL…</div></div>'; }
    if (!B.ok) return h + '<div class="empty">' + esc(B.error || "Couldn't load.") + "</div></div>";
    const wait = B.items.filter(q => q.st === "waiting"), need = B.items.filter(q => q.st === "needscs" && !q.re && !shut(q));
    h += '<div class="pbx-stats ob-stats"><div class="list"><b>' + wait.length + "</b><small>Waiting</small></div><div><b>" + need.length + "</b><small>Need a callsign</small></div><div" + (B.open.length ? ' class="ready"' : ' class="nl"') + "><b>" + B.open.length + "</b><small>Open callsigns</small></div><div><b>" + (B.open[0] ? esc(B.open[0]) : "—") + "</b><small>Next open</small></div></div>";
    if ((B.v || 0) < 225) h += '<div class="cd-warn">The backend is on an older version, so some of this page (like people who left LSPD, termination dates or the bot\'s DMs) may not work yet. Paste WebApp.gs version 225 into Apps Script and deploy it as a new version.</div>';
    if (B.sameBot === false) h += '<div class="cd-warn">The requests are posted by a different bot than the MDT\'s (' + esc(B.bot) + "). The MDT can't edit those posts, so its answer goes under them and their buttons keep working in Discord.</div>";
    if (B.discordError) h += '<div class="pbx-alert">Couldn\'t read the request channel: ' + esc(B.discordError) + "</div>";
    if (B.error) h += '<div class="pbx-alert">' + esc(B.error) + "</div>";
    if (!B.open.length && !B.error) h += '<div class="pbx-alert">Every onboarding callsign is taken. Free one up on Onboarding removals first.</div>';
    const q0 = Q.trim().toLowerCase(), L = B.items.filter(q => (SHOW === "open" ? isOpen(q) : !isOpen(q) && q.st === SHOW) && (!q0 || (q.name + " " + q.id + " " + (q.cs || "") + " " + (q.roster ? q.roster.cs + " " + q.roster.name : "")).toLowerCase().indexOf(q0) !== -1));
    h += '<div class="rq-bar"><div class="seg">' + [["open", "TO DO"], ["accepted", "ACCEPTED"], ["denied", "DENIED"], ["left", "LEFT LSPD"]].map(x => '<button data-rqshow="' + x[0] + '" class="' + (SHOW === x[0] ? "on" : "") + '">' + x[1] + "</button>").join("") + '</div><input type="search" id="rqQ" placeholder="Search name, callsign or Discord ID" value="' + esc(Q) + '" autocomplete="off"></div>';
    const P = picks();
    return h + (L.length ? '<div class="rq-list">' + L.map(q => card(q, P)).join("") + "</div>" : '<div class="empty">' + (q0 ? "Nothing matches your search." : B.discordError ? "No requests to show." : SHOW === "open" ? "No requests waiting. New ones show up here after a refresh." : "None yet.") + "</div>") + "</div>";
  }
  const get = el => B.items.find(q => q.msg === el.dataset.rqm);
  function finish(q, r, title) {
    delete BUSY[q.msg];
    if (r.blacklisted) { q.found = (q.found || []).concat([{ kind: "black", sure: true, tab: "Blacklist", row: "", info: r.error }]); }
    if (!r.ok) { if (r.taken) { B.open = B.open.filter(c => c !== r.taken); ED[q.msg].cs = ""; } M().toast(r.error); redraw(); return; }
    Object.assign(q, { st: r.st, by: r.by, cs: r.cs, doneAt: Date.now(), re: false }); if (r.cs) { B.open = B.open.filter(c => c !== r.cs); q.roster = q.roster || { cs: r.cs, name: r.name, tab: "Onboarding" }; }
    if (r.notes.length) M().modal('<h3 class="rq-h">' + esc(title) + '</h3><p class="rq-p">' + (r.st === "accepted" ? "The roster is saved." : "The decision is saved.") + " Part of the Discord side still needs a hand:</p><ul class=\"rq-ul\">" + r.notes.map(n => "<li>" + esc(n.charAt(0).toUpperCase() + n.slice(1)) + "</li>").join("") + '</ul><div class="rq-end"><button class="btn" data-close>OK</button></div>');
    else M().toast(title);
    redraw();
  }
  function approve(q, sure) {
    if (BUSY[q.msg]) return; const e = ed(q), cs = q.roster ? "" : picks()[q.msg] || "";
    if (!q.roster && !e.name.trim()) { M().toast("Enter the name for the roster."); return; }
    const F = q.roster ? [] : flags(q).filter(f => f.c === "no" || f.c === "unk" || f.c === "wait");
    if (F.length && !sure) {
      const m = M().modal('<h3 class="rq-h">CHECK BEFORE APPROVING</h3><p class="rq-p">' + esc(q.name) + '\'s background check isn\'t clear:</p><div class="rq-bg">' + F.map(f => '<div class="rq-f ' + f.c + '"><i>' + (f.c === "no" ? "✕" : "?") + "</i><div><b>" + esc(f.t) + "</b>" + (f.d ? "<small>" + esc(f.d) + "</small>" : "") + "</div></div>").join("") + '</div><div class="rq-end"><button class="btn ghost" data-close>GO BACK</button><button class="btn ob-push" id="rqSure">APPROVE ANYWAY</button></div>');
      m.querySelector("#rqSure").onclick = () => { m.hidden = true; approve(q, true); }; return;
    }
    e.cs = cs; BUSY[q.msg] = 1; redraw();   // hold this callsign so the next card doesn't offer it while it saves
    const known = (q.found || []).some(x => x.kind === "black" && x.sure);
    call("rqAccept", { msg: q.msg, callsign: cs, name: e.name.trim(), override: known && (!!sure || !barred(q)) }).then(r => finish(q, r, "✓ " + (r.name || q.name) + " is " + (r.cs || cs)));
  }
  function seeDm(q) {
    M().toast("Reading the bot's messages…");
    call("rqDms", { msg: q.msg }).then(r => { const L = r.list || [];
      M().modal('<h3 class="rq-h">WHAT THE BOT SENT</h3><p class="rq-p">' + (!r.ok ? esc(r.error) : L.length ? "Messages from " + esc(r.bot) + " to " + esc(q.name) + " since the request:" : esc(r.bot) + " hasn't sent " + esc(q.name) + " anything since the request." + (B.sameBot === false ? " The requests come from a different bot, and the MDT can't read that bot's DMs." : "")) + "</p>" + L.map(x => '<div class="rq-dm"><small>' + esc(new Date(x.at).toLocaleString()) + "</small>" + esc(x.text) + "</div>").join("") +
        (L.length ? '<div class="rq-end"><button class="btn ghost" id="rqDmC">COPY</button><button class="btn" data-close>CLOSE</button></div>' : '<div class="rq-end"><button class="btn" data-close>CLOSE</button></div>'));
      const c = document.getElementById("rqDmC"); if (c) c.onclick = () => navigator.clipboard.writeText(L.map(x => x.text).join("\n\n")).then(() => M().toast("Copied")); });
  }
  function welcome(q) {
    if (BUSY[q.msg]) return; BUSY[q.msg] = 1; redraw();
    call("rqWelcome", { msg: q.msg }).then(r => { delete BUSY[q.msg]; redraw();
      M().modal('<h3 class="rq-h">' + (!r.ok ? "NOT SENT" : r.had ? "ALREADY SENT" : "WELCOME DM SENT") + '</h3><p class="rq-p">' + esc(!r.ok ? r.error : r.had ? q.name + " already has the welcome message with this callsign, so it wasn't sent again." : "The bot sent " + q.name + " the welcome message with " + q.roster.cs + "." + (r.note ? " Heads up: " + r.note + "." : "")) + '</p><div class="rq-end"><button class="btn" data-close>OK</button></div>'); });
  }
  function deny(q) {
    const m = M().modal('<h3 class="rq-h">DENY ' + esc((q.name || "request").toUpperCase()) + '</h3><p class="rq-p">The bot DMs them its denied message with this reason. The reason also shows on the Discord post.' + (q.st === "needscs" ? " The post keeps who accepted it and adds your denial. Any roles or nickname they were already given in Discord stay until someone removes them." : "") + '</p><div class="rq-rs">' + REASONS.map(r => '<button type="button" class="pbx-btn ghost" data-rqr>' + esc(r) + "</button>").join("") + '</div><textarea id="rqWhy" maxlength="300" rows="3" placeholder="Reason" aria-label="Reason"></textarea><div class="rq-end"><button class="btn ghost" data-close>CANCEL</button><button class="btn ob-push" id="rqGo" disabled>DENY AND SEND</button></div>');
    const w = m.querySelector("#rqWhy"), g = m.querySelector("#rqGo"), chk = () => { g.disabled = !w.value.trim(); }; w.oninput = chk; if (permOf(q) && !w.value) { w.value = "Permanently blacklisted from the LSPD"; chk(); } w.focus();
    m.querySelectorAll("[data-rqr]").forEach(b => b.onclick = () => { w.value = b.textContent; chk(); w.focus(); });
    g.onclick = () => { const why = w.value.trim(); m.hidden = true; BUSY[q.msg] = 1; redraw(); call("rqDeny", { msg: q.msg, reason: why }).then(r => { if (r.ok) q.reason = why; finish(q, r, r.ok && !r.notes.length ? "Request denied and DM sent" : "Request denied"); }); };
  }
  document.addEventListener("click", e => {
    const t = e.target; if (!t.closest || !document.querySelector(".rq-wrap")) return; let b;
    if (t.closest("[data-rqrefresh]")) { PUN = {}; load(); redraw(); return; }
    if ((b = t.closest("[data-rqshow]"))) { SHOW = b.dataset.rqshow; redraw(); return; }
    if ((b = t.closest("[data-rqok]"))) { approve(get(b)); return; }
    if ((b = t.closest("[data-rqdm]"))) { seeDm(get(b)); return; }
    if ((b = t.closest("[data-rqback]"))) { const q = get(b); q.st = "needscs"; SHOW = "open"; redraw(); checks(); return; }
    if ((b = t.closest("[data-rqforce]"))) { ed(get(b)).force = true; redraw(); return; }
    if ((b = t.closest("[data-rqwel]"))) { welcome(get(b)); return; }
    if ((b = t.closest("[data-rqcmd]"))) { const q = get(b); navigator.clipboard.writeText("/punishment record member:" + q.id).then(() => M().toast("Copied. Paste it in Discord to run it.")); return; }
    if ((b = t.closest("[data-rqno]"))) { deny(get(b)); return; }
    if ((b = t.closest("[data-rqreopen]"))) { const q = get(b); q.st = "needscs"; q.re = true; SHOW = "open"; redraw(); checks(); }
  });
  document.addEventListener("change", e => { const t = e.target; if (!t.dataset || !t.dataset.rqm) return; const q = get(t); if (!q) return;
    if (t.matches("[data-rqcs]")) { ed(q).cs = t.value; redraw(); } });
  document.addEventListener("input", e => { const t = e.target;
    if (t.matches && t.matches("[data-rqname]")) { const q = get(t); if (q) { ed(q).name = t.value; const c = t.closest(".rq-c"), n = c.querySelector("[data-rqnk]"), cs = c.querySelector("[data-rqcs]"); if (n) n.textContent = (cs.value || "L-8XX") + " | PO " + t.value.trim() + " | LSPD"; } }
    if (t.id === "rqQ") { Q = t.value; const p = t.selectionStart; redraw(); const n = document.getElementById("rqQ"); if (n) { n.focus(); n.setSelectionRange(p, p); } } });
  window.MDTReq = { html: html };
  if (/^#rosterreq$/.test(location.hash) && window.MDT) window.MDT.draw();
})();
