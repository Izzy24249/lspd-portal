/* LSPD MDT — FTO leaderboards (Corporal and up): this month, last month and a month-by-month history
   for every form that keeps a leaderboard (Global Operation Manual training, Academy evaluation…). */
(function () {
  "use strict";
  let D = null, LOADING = false, TAB = "now", HM = {};
  const M = () => window.MDT, esc = s => M().esc(s);
  const MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function load() {
    if (LOADING) return; LOADING = true;
    Portal.post({ action: "lbView", session: M().session }).then(r => { LOADING = false; D = r || { ok: false, error: "No answer." }; if (M().view() === "ftolb") M().draw(); })
      .catch(() => { LOADING = false; D = { ok: false, error: "Couldn't reach the server." }; if (M().view() === "ftolb") M().draw(); });
  }
  const mName = x => MON[x.m] + " " + x.y;
  function board(f, mo) {
    if (!mo) return '<p class="lb-none">No data for that month.</p>';
    if (!mo.rows.length) return '<p class="lb-none">No submissions in ' + esc(mName(mo)) + " yet.</p>";
    const top = mo.rows.slice(0, 3), max = Math.max(1, mo.rows[0].c), me = D.me;
    const pod = '<div class="lb-pod">' + [1, 0, 2].map(i => top[i] ? '<div class="lb-p p' + (i + 1) + (top[i].id === me ? " me" : "") + '"><span>' + ["🥇", "🥈", "🥉"][i] + "</span><b>" + (top[i].former ? "Former FTO " : "") + esc(top[i].n) + "</b><small>" + esc(top[i].cs) + "</small><em>" + top[i].c + "</em></div>" : "").join("") + "</div>";
    const list = '<ol class="lb-list">' + mo.rows.map((r, i) => '<li class="' + (r.id === me ? "me" : "") + '"><i>' + (i + 1) + "</i><code>" + esc(r.cs || "—") + "</code><b>" + (r.former ? "Former FTO " : "") + esc(r.n) + (r.id === me ? " <small>(you)</small>" : "") + '</b><span class="lb-bar"><span style="width:' + Math.max(4, Math.round(r.c / max * 100)) + '%;background:' + esc(f.color) + '"></span></span><em>' + r.c + "</em>" + (r.chk ? '<em class="lb-chk" title="Checked off">' + r.chk + ' \u2713</em>' : "") + "</li>").join("") + "</ol>";
    return '<div class="lb-tot">' + mo.total + " submission" + (mo.total === 1 ? "" : "s") + (mo.checks ? " · " + mo.checks + " check-off" + (mo.checks === 1 ? "" : "s") : "") + " · " + mo.rows.length + " " + (mo.rows.length === 1 ? "person" : "people") + "</div>" + pod + list;
  }
  function html() {
    if (!D || Date.now() - (D.at || 0) > 5 * 60e3) load();
    let h = '<div class="lb-wrap"><div class="h2"><div><h1>FTO LEADERBOARDS</h1><p>Who ran the most trainings and evaluations. The month resets on the 1st; every past month stays in History.</p></div></div>';
    if (!D) return h + '<div class="empty">Loading…</div></div>';
    if (!D.ok) return h + '<div class="empty">' + esc(D.error === "AUTH" ? "Your MDT session expired. Sign on again." : D.error || "Couldn't load.") + "</div></div>";
    if (!D.forms.length) return h + '<div class="empty">No form keeps a leaderboard yet.</div></div>';
    h += '<div class="lb-tabs">' + [["now", "This month"], ["last", "Last month"], ["hist", "History"]].map(t => '<button class="' + (TAB === t[0] ? "on" : "") + '" data-lbtab="' + t[0] + '">' + t[1] + "</button>").join("") + "</div>";
    h += '<div class="lb-grid">' + D.forms.map(f => {
      let mo, head;
      if (TAB === "now") { mo = f.months[0]; head = mo ? mName(mo) + " · live" : ""; }
      else if (TAB === "last") { mo = f.months[1]; head = mo ? mName(mo) + " · final" : ""; }
      else { const past = f.months.slice(1), pick = HM[f.id] != null ? HM[f.id] : 0; mo = past[pick];
        head = '<select data-lbm="' + esc(f.id) + '">' + past.map((x, i) => '<option value="' + i + '"' + (i === pick ? " selected" : "") + ">" + esc(mName(x)) + " — " + x.total + "</option>").join("") + "</select>"; }
      return '<section class="lb-card" style="--c:' + esc(f.color) + '"><header><span>' + esc(f.icon) + "</span><div><b>" + esc(f.title) + "</b><small>" + (TAB === "hist" ? "" : esc(head)) + "</small></div>" + (TAB === "hist" ? head : "") + "</header>" + board(f, mo) + "</section>";
    }).join("") + "</div>";
    if (TAB === "hist") h += '<div class="lb-histsum">' + D.forms.map(f => '<div><b>' + esc(f.icon + " " + f.title) + '</b><table><tr><th>Month</th><th>Total</th><th>Top</th></tr>' +
      f.months.slice(1).map(x => "<tr><td>" + esc(mName(x)) + "</td><td>" + x.total + "</td><td>" + (x.rows[0] ? "🥇 " + (x.rows[0].former ? "Former FTO " : "") + esc(x.rows[0].n) + " (" + x.rows[0].c + ")" : "—") + "</td></tr>").join("") + "</table></div>").join("") + "</div>";
    return h + "</div>";
  }
  document.addEventListener("click", e => { const b = e.target.closest && e.target.closest("[data-lbtab]"); if (b) { TAB = b.dataset.lbtab; M().draw(); } });
  document.addEventListener("change", e => { const s = e.target; if (s && s.matches && s.matches("[data-lbm]")) { HM[s.dataset.lbm] = Number(s.value); M().draw(); } });
  window.MDTLb = { html: html };
})();
