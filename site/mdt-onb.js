/* LSPD MDT — Onboarding removals (Lieutenants and up; High Command pushes).
   Left: the Onboarding Roster with each officer's onboarding deadline (out of time first).
   Right: the removal list. A push moves them to "Onboarding Terminations" and clears their onboarding row. */
(function () {
  "use strict";
  let B = null, LOADING = false, Q = "", SHOW = "over", PEND = 0;
  const M = () => window.MDT, esc = s => M().esc(s);
  const day = t => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const ymd = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || "")); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; };
  async function call(action, extra) {
    const r = await Portal.post(Object.assign({ action: action, session: M().session }, extra || {})).catch(() => ({ ok: false, error: "Couldn't reach the server." }));
    if (r && r.ok && r.officers) B = r;
    return r || { ok: false, error: "No answer from the server." };
  }
  function load() { if (LOADING) return; LOADING = true; call("obBoard").then(r => { LOADING = false; if (!r.ok) B = r; M().draw(); }); }
  function quick(action, extra, apply, undo, ok) {
    apply(); M().draw(); PEND++;
    call(action, extra).then(r => { PEND--; if (r.ok) { if (ok) ok(r); return; } undo(); M().draw(); M().toast(r.error === "AUTH" ? "Your MDT session expired. Sign on again." : r.error || "Couldn't save that. It's been put back."); });
  }
  const st = o => o.complete ? "done" : o.deadline ? o.deadline.state : "none";
  function dlChip(o) {
    const d = o.deadline; if (o.complete) return '<span class="pbx-chip ok">✓ ONBOARDING DONE</span>';
    if (!d) return '<span class="pbx-chip">No start date</span>';
    const L = d.left;
    return '<span class="pbx-chip ' + (L <= 0 ? "no" : d.state === "warn" ? "warn" : "ok") + '" title="Deadline ' + esc(d.date) + (d.extended ? " (extended)" : "") + '">' +
      (L < 0 ? "⏰ " + -L + " day" + (L === -1 ? "" : "s") + " over" : L === 0 ? "⏰ Due today" : "⏳ " + L + " day" + (L === 1 ? "" : "s") + " left") + "</span>";
  }
  function card(o, right) {
    const can = B.me.nominate && !o.entry, sd = ymd(o.since);
    return '<article class="' + (right ? "pbx-l ob-l" : "pbx-o") + (st(o) === "over" ? " ob-over" : "") + '" data-obc="' + esc(o.callsign) + '"' + (!right && can ? ' draggable="true"' : "") + '><div class="pbx-row">' +
      '<div class="ob-av">' + esc((o.callsign || "").replace(/^L-?/i, "")) + "</div>" +
      '<div class="pbx-who"><div class="pbx-nm"><code>' + esc(o.callsign) + "</code><b>" + esc(o.name) + "</b></div>" +
      '<div class="pbx-rk">' + (sd ? "Joined " + day(sd) : "Join date unknown") + " · " + o.done + "/" + o.total + " onboarding steps" + (o.training ? " · " + esc(o.training) : "") + "</div>" +
      '<div class="pbx-chips">' + dlChip(o) + "</div>" +
      (right ? '<small class="pbx-by">' + esc(o.entry.reason || "") + " · added by " + esc(o.entry.by || "") + "</small>" : "") + "</div>" +
      (!right && o.entry ? '<span class="pbx-tag">ON LIST</span>' : !right && can ? '<button class="pbx-add ob-add" data-obadd="' + esc(o.callsign) + '" title="Add to the removal list">→</button>' : "") +
      "</div>" + (right ? '<div class="pbx-acts"><button class="pbx-btn ghost" data-obun="' + esc(o.callsign) + '">↩ KEEP THEM</button></div>' : "") + "</article>";
  }
  function html() {
    let h = '<div class="h2"><div><h1>ONBOARDING REMOVALS</h1><p>Officers whose onboarding time ran out. Move them to the list, then High Command removes them from the Onboarding Roster in one go: they\'re copied to Onboarding Terminations and their slot is cleared.</p></div>' +
      '<button class="btn ghost" data-obrefresh>↻ REFRESH</button></div>';
    if (!B) { load(); return h + '<div class="boot"><i></i>READING THE ONBOARDING ROSTER…</div>'; }
    if (!B.ok) return h + '<div class="empty">' + esc(B.error === "AUTH" ? "Sign on again to open this." : B.error || "Couldn't load.") + "</div>";
    const all = B.officers, listed = all.filter(o => o.entry), over = all.filter(o => st(o) === "over"), warn = all.filter(o => st(o) === "warn");
    h += '<div class="pbx-stats ob-stats">' + [["On onboarding", all.length, ""], ["Out of time", over.length, "nl"], ["Ending soon", warn.length, "list"], ["On the list", listed.length, "ap"]]
      .map(s => '<div class="' + s[2] + '"><b>' + s[1] + "</b><small>" + s[0] + "</small></div>").join("") + "</div>";
    if (B.error) h += '<div class="pbx-alert">⚠ ' + esc(B.error) + "</div>";
    const q = Q.trim().toLowerCase();
    let left = all.filter(o => !o.entry && (!q || (o.name + " " + o.callsign).toLowerCase().indexOf(q) !== -1));
    if (SHOW === "over") left = left.filter(o => st(o) === "over"); else if (SHOW === "warn") left = left.filter(o => st(o) === "warn");
    const csN = o => { const m = /(\d+)/.exec(o.callsign || ""); return m ? +m[1] : 1e9; };
    const right = listed.slice().sort((a, b) => csN(a) - csN(b));   // the order they'll land on Onboarding Terminations
    h += '<div class="pbx">' +
      '<section class="pbx-col"><header><span class="lbl">Onboarding Roster</span><div class="pbx-tools"><input id="obQ" placeholder="Search name or callsign" value="' + esc(Q) + '">' +
      '<div class="seg">' + [["over", "OUT OF TIME"], ["warn", "ENDING SOON"], ["all", "ALL"]].map(x => '<button data-obshow="' + x[0] + '" class="' + (SHOW === x[0] ? "on" : "") + '">' + x[1] + "</button>").join("") + "</div>" +
      (B.me.nominate && SHOW === "over" && left.length ? '<button class="pbx-btn ghost" data-oball>ADD ALL ' + left.length + " →</button>" : "") + "</div></header>" +
      '<div class="pbx-body">' + (left.length ? left.map(o => card(o, false)).join("") : '<div class="empty">' + (SHOW === "over" ? "Nobody is out of time. 🎉" : "No one here.") + "</div>") + "</div></section>" +
      '<section class="pbx-col list ob-list" data-obdrop><header><span class="lbl">Removal list</span><small>' + (B.me.nominate ? "Drag officers here or press →" : "") + "</small></header>" +
      '<div class="pbx-body">' + (right.length ? right.map(o => card(o, true)).join("") : '<div class="pbx-drop"><span>🗂️</span><b>Nobody on the list</b><small>Add officers who ran out of time.</small></div>') + "</div>" +
      (B.me.hc ? '<footer><button class="btn ob-push' + (right.length ? "" : " off") + '" data-obpush>REMOVE ' + right.length + " FROM ROSTER</button><small>Copies them to Onboarding Terminations, then clears their slot.</small></footer>"
        : '<footer><small>High Command removes them from the roster.</small></footer>') + "</section></div>";
    const R = B.recent || [];
    if (R.length) h += '<div class="sect"><span class="lbl">Removed · last 30 days</span></div><div class="pbx-fu">' + R.map(r => '<div class="pbx-fr done ob-fr"><div><b>' + esc((r.callsign ? r.callsign + " · " : "") + r.officer) + "</b><small>" + esc(r.reason || "") + " · " + day(r.at) + "</small></div><small>" + esc(r.result || "") + "</small></div>").join("") + "</div>";
    return h;
  }
  function say(t, m) { M().modal('<h3 style="font:700 22px Barlow Condensed,sans-serif;letter-spacing:.04em">' + esc(t) + '</h3><p style="color:var(--mute);font-size:14px;line-height:1.5">' + esc(m) + '</p><div style="display:flex;justify-content:flex-end"><button class="btn" data-close>OK</button></div>'); }
  function add(cs) {
    const o = B.officers.find(x => x.callsign === cs); if (!o || o.entry) return;
    const reason = st(o) === "over" ? "Onboarding time ran out" : "Removed from onboarding";
    M().blip(900);
    quick("obAdd", { callsign: cs, reason: reason }, () => { o.entry = { entry: "", by: "You", at: Date.now(), reason: reason }; }, () => { o.entry = null; }, r => { if (r.entry && o.entry) Object.assign(o.entry, r.entry); });
  }
  // ---------- the Discord side of a removal ----------
  // evidence_1 = the termination letter with today's date (Eastern) written over the old one; evidence_2 = page 2 as is
  const letterDate = () => new Date().toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", timeZone: "America/New_York" });
  const imgP = src => new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => bad(new Error("Couldn't load " + src)); i.src = src; });
  async function letter1(date) {
    const im = await imgP("img/term-letter-1.png?v=1"), S = 2, c = document.createElement("canvas"); c.width = im.width * S; c.height = im.height * S;
    const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(im, 0, 0, c.width, c.height); g.scale(S, S);
    g.fillStyle = "rgb(223,223,223)"; g.fillRect(104, 286, 60, 13);   // the old "12/16/2026" (the comma after it stays)
    g.fillStyle = "#111"; g.textBaseline = "alphabetic"; g.font = "13.6px 'Times New Roman', Tinos, 'Liberation Serif', Times, serif";
    const w = g.measureText(date).width, fit = 58 / (w || 58); g.save(); g.translate(105, 297); g.scale(fit, 1); g.fillText(date, 0, 0); g.restore();
    return c.toDataURL("image/png");
  }
  async function letter2() { const im = await imgP("img/term-letter-2.png?v=1"), c = document.createElement("canvas"); c.width = im.width * 2; c.height = im.height * 2; const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(im, 0, 0, c.width, c.height); return c.toDataURL("image/png"); }
  let EV = null;   // { date, e1, e2 }
  async function evidence() { const d = letterDate(); if (!EV || EV.date !== d) EV = { date: d, e1: await letter1(d), e2: await letter2() }; return EV; }
  const copyBtn = (label, text) => '<button type="button" class="ob-cp" data-obcopy="' + esc(text) + '" data-oblabel="' + esc(label) + '"><b>' + esc(label) + "</b><span>" + esc(text.length > 90 ? text.slice(0, 90) + "…" : text) + "</span><i>COPY</i></button>";
  function cmdHTML(ids, reason, ev) {
    return '<div class="ob-sec"><h4>3 · YOU RUN THIS IN DISCORD <small>LSPD Utility\'s own command. Another bot can\'t run it for you, so everything is ready to paste.</small></h4>' +
      '<p class="ob-p">Type <code>/punishment inactive</code> in the Punishments channel, then fill each box:</p>' +
      '<div class="ob-cps">' + copyBtn("user_ids", ids.join(" ")) + copyBtn("type", "Termination") + copyBtn("reason", reason) + "</div>" +
      '<div class="ob-ev">' + [["evidence_1", ev.e1, "termination-letter-" + ev.date.replace(/\//g, "-") + ".png", "Page 1 · dated " + ev.date], ["evidence_2", ev.e2, "termination-letter-page-2.png", "Page 2"]].map(x =>
        '<figure><img src="' + x[1] + '" alt=""><figcaption><b>' + x[0] + "</b><small>" + esc(x[3]) + '</small><a class="btn ghost sm" href="' + x[1] + '" download="' + x[2] + '">⬇ DOWNLOAD</a></figcaption></figure>').join("") + "</div></div>";
  }
  function dmHTML(p, reason) {
    const first = String(p.officer || "").replace(/^.*\|\s*/, "");
    return '<div class="ob-sec"><h4>4 · WHAT LSPD UTILITY DMs THEM <small>Expected, based on the bot\'s example notice. The MDT can\'t see the bot\'s DMs, so run it on a test account once to confirm.</small></h4>' +
      '<div class="ob-dm"><p>You have received a disciplinary record:</p><div class="ob-dmc"><b>Disciplinary Notice</b><p>Hello ' + esc(first) + ",</p><p>This is a notice regarding a disciplinary record on your account.</p>" +
      '<div class="ob-dmg"><div><i>Action</i>TERMINATION</div><div><i>Record ID</i><code>(made by the bot)</code></div><div><i>Issued</i>' + esc(new Date().toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })) + "</div></div>" +
      '<div class="ob-dmg"><div style="grid-column:1/-1"><i>Reason</i>' + esc(reason) + '</div></div></div><span class="ob-ack">✅ Acknowledge</span></div><div class="ob-dmsend"><button type="button" class="btn ghost sm" data-obtestdm data-obname="' + esc(first) + '">📨 SEND THIS TO MY DISCORD</button><small>The MDT bot DMs you a test copy with both letters attached, so you can see it on your phone.</small></div></div>';
  }
  async function push() {
    if (!B.officers.some(o => o.entry)) return say("Nobody on the list", "Add the officers to remove first.");
    for (let i = 0; PEND > 0 && i < 100; i++) await new Promise(r => setTimeout(r, 150));
    const pv = await call("obPreview"); if (!pv.ok) return say("Couldn't plan the removal", pv.error === "AUTH" ? "Your MDT session expired. Sign on again." : pv.error || "No answer from the server.");
    const ok = pv.plan.filter(p => !p.error), D = pv.discord || { ok: false, why: "this needs WebApp.gs version 230", people: [] };
    let ev = null; try { ev = await evidence(); } catch (e) { ev = null; }
    const ids = ok.map(p => p.id).filter(Boolean), reason = D.reason || "Failure to complete your probationary training within the allotted amount of time.";
    const endDay = new Date(Date.now() + ((D.role && D.role.days) || 14) * 864e5).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const dsc = D.ok ? '<div class="ob-sec"><h4>2 · DISCORD (THE MDT BOT DOES THIS) <small>' + (D.role && D.role.name ? "Role <b>@" + esc(D.role.name) + "</b>" : "Role " + esc(D.role ? D.role.id : "")) + " for " + ((D.role && D.role.days) || 14) + " days. The MDT takes it off again on " + endDay + ".</small></h4>" +
        (D.roleMissing ? '<p class="ob-bad">⚠ That role wasn\'t found in the server, so adding it will fail.</p>' : "") +
        '<div class="ob-dt">' + D.people.map(x => '<div class="' + (x.skip ? "bad" : "") + '"><b>' + esc(x.callsign) + "</b><span>" + (x.skip ? "✕ " + esc(x.skip) : esc(x.cur || "(no nickname)") + " <i>→</i> <b>" + esc(x.nick) + "</b>") + "</span><em>" + (x.skip ? "" : x.has ? "already has the role" : "+ role, " + ((D.role && D.role.days) || 14) + " days") + "</em></div>").join("") + "</div>" +
        '<label class="ob-chk"><input type="checkbox" id="obDisc" checked> Change the nicknames and add the role</label></div>'
      : '<div class="ob-sec"><h4>2 · DISCORD</h4><p class="ob-bad">⚠ Nicknames and the role can\'t be done from here: ' + esc(D.why || "") + ". The roster part still works.</p></div>";
    const m = M().modal('<h3 style="font:700 24px Barlow Condensed,sans-serif;letter-spacing:.05em">🗂️ REMOVE FROM ONBOARDING · PREVIEW</h3><p style="color:var(--mute);font-size:13px;margin-top:-4px">Nothing happens until you press REMOVE. Check every part first.</p>' +
      '<div class="ob-sec"><h4>1 · ROSTER</h4>' +
      '<p style="color:var(--mute);font-size:13.5px;line-height:1.5">Each officer\'s callsign, name and Discord ID are copied to <b>Onboarding Terminations</b> (a new block starting at row ' + pv.start + ", one line below the last list) with today's date. Then their Onboarding Roster slot is emptied and its Status and Training Status are reset.</p>" +
      (pv.cleanup && pv.cleanup.lists ? '<p class="ob-clean">🧹 Also clears ' + pv.cleanup.lists + " old list" + (pv.cleanup.lists === 1 ? "" : "s") + " (" + pv.cleanup.people + " officer" + (pv.cleanup.people === 1 ? "" : "s") + ") more than " + pv.cleanup.days + " days old from Onboarding Terminations; the newer lists move up.</p>" : "") +
      '<div class="pbx-plan">' + pv.plan.map(p => '<div class="' + (p.error ? "bad" : "") + '"><b>' + esc(p.callsign + " · " + p.officer) + "</b><span>" + (p.error ? "" : "→ row " + p.toRow) + "</span>" + (p.error ? "<em>✕ " + esc(p.error) + "</em>" : "") + "</div>").join("") + "</div></div>" +
      dsc + (ev ? cmdHTML(ids, reason, ev) : '<div class="ob-sec"><p class="ob-bad">⚠ Couldn\'t build the letters.</p></div>') + (ok[0] ? dmHTML(ok[0], reason) : "") +
      '<div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;position:sticky;bottom:-1px;padding-top:10px;background:inherit"><button class="btn ghost" data-close>CANCEL</button><button class="btn ob-push" id="obGo"' + (ok.length ? "" : " disabled") + ">REMOVE " + ok.length + "</button></div>");
    m.classList.add("ob-wide");
    const b = m.querySelector("#obGo"); if (!b) return;
    b.onclick = async () => {
      b.disabled = true; b.textContent = "UPDATING THE ROSTER…";
      const dc = m.querySelector("#obDisc"), r = await call("obPush", { discord: !!(dc && dc.checked) });
      if (!r.ok) return say("The removal didn't go through", (r.error || "No answer from the server.") + " Nothing was changed unless it says otherwise.");
      const gone = {}; (r.done || []).forEach(p => gone[p.callsign] = 1);
      B.officers = B.officers.filter(o => !gone[o.callsign]); B.recent = (r.done || []).map(p => ({ callsign: p.callsign, officer: p.officer, reason: "Onboarding time ran out", at: Date.now(), result: "Terminations row " + p.toRow })).concat(B.recent || []);
      call("obBoard").then(x => { if (x.ok) M().draw(); });
      m.querySelector(".md-box").innerHTML = '<div class="pbx-done"><span>🗂️</span><h3>' + r.removed + " REMOVED</h3><p>They're on Onboarding Terminations and their slots are free." + (r.cleaned && r.cleaned.lists ? "<br>Cleared " + r.cleaned.lists + " old list" + (r.cleaned.lists === 1 ? "" : "s") + " (over 42 days)." : "") + "</p>" +
        ((r.skipped || []).length ? '<div class="pbx-plan">' + r.skipped.map(s => '<div class="bad"><b>' + esc(s.callsign + " · " + s.officer) + "</b><em>✕ " + esc(s.error) + "</em></div>").join("") + "</div>" : "") +
        (r.discord && r.discord.people ? '<div class="ob-sec" style="text-align:left"><h4>DISCORD</h4><div class="ob-dt">' + r.discord.people.map(x => '<div class="' + (x.notes.length ? "bad" : "") + '"><b>' + esc(x.callsign) + "</b><span>" + (x.nickOk ? "✓ " + esc(x.nick) : "✕ nickname") + " · " + (x.roleOk ? "✓ role until " + new Date(r.discord.until).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "✕ role") + "</span><em>" + esc(x.notes.join(" · ")) + "</em></div>").join("") + "</div></div>" : r.discord && r.discord.error ? '<p class="ob-bad">⚠ Discord: ' + esc(r.discord.error) + "</p>" : "") +
        (ev && (r.ids || []).length ? '<div style="text-align:left">' + cmdHTML(r.ids, r.reason || reason, ev).replace("3 · YOU RUN THIS IN DISCORD", "LAST STEP · RUN THIS IN DISCORD") + "</div>" : "") + '<button class="btn" data-close>DONE</button></div>';
      M().draw();
    };
  }
  let DRAG = "";
  document.addEventListener("click", e => {
    const t = e.target; if (!t.closest) return;
    if (t.closest("[data-obrefresh]")) { B = null; M().draw(); return; }
    const td = t.closest("[data-obtestdm]"); if (td) { td.disabled = true; td.textContent = "SENDING…";
      evidence().then(ev => call("obTestDm", { name: td.dataset.obname, reason: "Failure to complete your probationary training within the allotted amount of time.", e1: ev.e1, e2: ev.e2 }))
        .then(r => { td.disabled = false; td.textContent = r.ok ? "✓ SENT · CHECK YOUR DISCORD DMs" : "📨 SEND THIS TO MY DISCORD"; if (!r.ok) M().toast(r.error === "AUTH" ? "Your MDT session expired. Sign on again." : r.error || "Couldn't send it."); })
        .catch(e => { td.disabled = false; td.textContent = "📨 SEND THIS TO MY DISCORD"; M().toast(e.message); }); return; }
    const cp = t.closest("[data-obcopy]"); if (cp) { M().copy(cp.dataset.obcopy, cp.dataset.oblabel); cp.classList.add("done"); setTimeout(() => cp.classList.remove("done"), 1500); return; }
    if (!document.querySelector("[data-obdrop]")) return;
    const sw = t.closest("[data-obshow]"); if (sw) { SHOW = sw.dataset.obshow; M().draw(); return; }
    const ad = t.closest("[data-obadd]"); if (ad) { add(ad.dataset.obadd); return; }
    if (t.closest("[data-oball]")) { B.officers.filter(o => !o.entry && st(o) === "over").forEach(o => add(o.callsign)); M().toast("Added everyone who's out of time"); return; }
    const un = t.closest("[data-obun]"); if (un) { const o = B.officers.find(x => x.callsign === un.dataset.obun); if (!o) return; const was = o.entry; quick("obUnlist", { callsign: o.callsign }, () => { o.entry = null; }, () => { o.entry = was; }); M().toast(o.name + " stays on onboarding"); return; }
    if (t.closest("[data-obpush]")) { push(); return; }
  });
  document.addEventListener("input", e => { if (e.target.id === "obQ") { Q = e.target.value; const p = e.target.selectionStart; M().draw(); const n = document.getElementById("obQ"); if (n) { n.focus(); n.setSelectionRange(p, p); } } });
  document.addEventListener("dragstart", e => { const c = e.target.closest && e.target.closest("[data-obc][draggable]"); if (!c) return; DRAG = c.dataset.obc; c.classList.add("drag"); try { e.dataTransfer.setData("text/plain", DRAG); } catch (x) {} const d = document.querySelector("[data-obdrop]"); if (d) d.classList.add("hint"); });
  document.addEventListener("dragend", () => { DRAG = ""; document.querySelectorAll(".pbx-o.drag").forEach(x => x.classList.remove("drag")); const d = document.querySelector("[data-obdrop]"); if (d) d.classList.remove("hint", "over"); });
  document.addEventListener("dragover", e => { const d = e.target.closest && e.target.closest("[data-obdrop]"); if (d && DRAG) { e.preventDefault(); d.classList.add("over"); } });
  document.addEventListener("drop", e => { const d = e.target.closest && e.target.closest("[data-obdrop]"); if (!d || !DRAG) return; e.preventDefault(); d.classList.remove("over", "hint"); const cs = DRAG; DRAG = ""; add(cs); });
  window.MDTOnb = { html: html };
  if (/^#onbremove$/.test(location.hash) && window.MDT) window.MDT.draw();
})();
