/* LSPD MDT — Training records (FTO+): search every person's training reports (GOM, Academy, evaluations),
   including onboarding cadets removed within the last ~30 days. */
(function () {
  "use strict";
  let D = null, LOADING = false, Q = "", OPEN = {};
  const M = () => window.MDT, esc = s => M().esc(s);
  function load() {
    if (LOADING) return; LOADING = true;
    Portal.post({ action: "trainRec", session: M().session })
      .then(r => { LOADING = false; D = r || { ok: false, error: "No answer." }; if (M().view() === "trainrec") M().draw(); })
      .catch(() => { LOADING = false; D = { ok: false, error: "Couldn't reach the server." }; if (M().view() === "trainrec") M().draw(); });
  }
  const when = t => { const d = new Date(t); return isNaN(d) ? "" : (d.getMonth() + 1) + "/" + d.getDate() + "/" + String(d.getFullYear()).slice(2); };
  function chip(p) {
    if (p.status === "Active") return '<em class="tr-c tr-a">Active</em>';
    if (p.status === "Onboarding") return '<em class="tr-c tr-o">Onboarding</em>';
    if (p.status === "Removed") return '<em class="tr-c tr-r">Removed' + (p.days != null ? " · " + p.days + "d ago" : "") + "</em>";
    return '<em class="tr-c tr-f">Former</em>';
  }
  function recs(p) {
    if (!p.recs.length) return '<div class="tr-none">No training reports on file.</div>';
    return '<ul class="tr-recs">' + p.recs.map(r =>
      '<li><span class="tr-d">' + esc(when(r.at)) + '</span><div><b>' + esc(r.title) + "</b>" +
      (r.form && r.form !== r.title ? '<small>' + esc(r.form) + "</small>" : "") +
      (r.result ? '<i class="' + (/no\b|fail|half|incomplete/i.test(r.result) ? "tr-bad" : "tr-ok") + '">' + esc(r.result) + "</i>" : "") +
      (r.by ? '<small>graded by ' + esc(r.by) + "</small>" : "") + "</div></li>").join("") + "</ul>";
  }
  function html() {
    if (!D && !LOADING) load();
    let h = '<div class="tr-wrap"><div class="h2"><div><h1>TRAINING <span>records</span></h1><p>Search a person to see their training reports — Global Operation Manual, Academy evaluations and other evaluations. Onboarding cadets removed in the last ~30 days are kept here too.</p></div></div>';
    if (!D) return h + '<div class="empty">Loading…</div></div>';
    if (!D.ok) return h + '<div class="empty">' + esc(D.error === "AUTH" ? "Your MDT session expired. Sign on again." : D.error || "Couldn't load.") + "</div></div>";
    h += '<input id="trQ" class="tr-q" placeholder="Search by name or callsign…" value="' + esc(Q) + '" autocomplete="off" spellcheck="false">';
    const q = Q.trim().toLowerCase();
    const list = D.people.filter(p => !q || (p.name + " " + (p.cs || "")).toLowerCase().indexOf(q) !== -1);
    h += '<div class="tr-meta">' + list.length + " of " + D.people.length + " people</div>";
    if (!list.length) return h + '<div class="empty">No one matches that.</div></div>';
    h += '<div class="tr-list">' + list.map(p => {
      const key = p.id || p.name, open = !!OPEN[key];
      return '<div class="tr-p' + (open ? " open" : "") + '" data-k2="' + esc((p.name + " " + (p.cs || "")).toLowerCase()) + '">' +
        '<div class="tr-h" data-trp="' + esc(key) + '"><code>' + esc(p.cs || "—") + "</code><b>" + esc(p.name) + "</b>" + chip(p) +
        '<span class="tr-n">' + p.count + " report" + (p.count === 1 ? "" : "s") + '</span><svg class="tr-caret"><use href="#i-chev"/></svg></div>' +
        (open ? '<div class="tr-body">' + recs(p) + "</div>" : "") + "</div>";
    }).join("") + "</div>";
    return h + "</div>";
  }
  document.addEventListener("input", e => {
    if (!e.target || e.target.id !== "trQ") return;
    Q = e.target.value; const q = Q.trim().toLowerCase(); let n = 0;
    document.querySelectorAll(".tr-list .tr-p").forEach(c => { const hit = !q || (c.dataset.k2 || "").indexOf(q) !== -1; c.hidden = !hit; if (hit) n++; });
    const meta = document.querySelector(".tr-meta"); if (meta) meta.textContent = n + " of " + (D ? D.people.length : 0) + " people";
  });
  document.addEventListener("click", e => {
    const b = e.target.closest && e.target.closest("[data-trp]"); if (!b) return;
    const k = b.dataset.trp; OPEN[k] = !OPEN[k]; M().draw();
  });
  window.MDTTrain = { html: html };
})();
