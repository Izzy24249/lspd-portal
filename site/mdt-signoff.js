/* LSPD MDT — FTO sign-offs: supervisors write a few words and mark whether the officer
   who checked off with them is good to be an FTO. The result posts as a second message on
   the original report. Supervisors see their own queue; command sees everyone's. */
(function () {
  "use strict";
  let D = null, LOADING = false, BUSY = false;
  const M = () => window.MDT, esc = s => M().esc(s);
  function load() {
    if (LOADING) return; LOADING = true;
    Portal.post({ action: "signoffs", session: M().session })
      .then(r => { LOADING = false; D = r || { ok: false, error: "No answer." }; if (M().view() === "signoff") M().draw(); })
      .catch(() => { LOADING = false; D = { ok: false, error: "Couldn't reach the server." }; if (M().view() === "signoff") M().draw(); });
  }
  const when = t => { const d = new Date(t); return isNaN(d) ? "" : (d.getMonth() + 1) + "/" + d.getDate() + "/" + String(d.getFullYear()).slice(2); };
  function card(it) {
    return '<div class="so-card pend"><div class="so-top"><b>' + esc(it.cplName) + '</b>' +
      (it.mine ? "" : '<span class="so-who">checked off by ' + esc(it.supName) + "</span>") +
      '<span class="so-chip">NEEDS SIGN-OFF</span></div>' +
      '<div class="so-meta">' + esc(it.formTitle) + (it.no ? " · " + esc(it.no) : "") + " · filed " + esc(when(it.at)) +
      (it.posted ? "" : ' · <i class="so-warn">no Discord post on file</i>') + "</div>" +
      '<div class="so-lbl">A few words about ' + esc(it.cplName) + "</div>" +
      '<textarea id="so-w-' + it.row + '" placeholder="How did they do? Are they ready to instruct ' + esc(it.formTitle) + ' on their own?"></textarea>' +
      '<div class="so-btns"><button class="so-b good" data-so="' + it.row + '" data-v="good">✓ Good to be an FTO</button>' +
      '<button class="so-b not" data-so="' + it.row + '" data-v="not">Not yet</button></div></div>';
  }
  function done(it) {
    const good = /good/i.test(it.verdict);
    return '<div class="so-card done ' + (good ? "ok" : "no") + '"><div class="so-top"><b>' + esc(it.cplName) + "</b>" +
      '<span class="so-sg">' + (good ? "✓ " : "⏸ ") + esc(it.verdict) + " · " + esc(when(it.byAt || it.at)) + "</span></div>" +
      (it.words ? '<div class="so-q">"' + esc(it.words) + '"</div>' : "") +
      '<div class="so-by">— ' + esc(it.by) + (it.mine ? "" : " · " + esc(it.formTitle)) + "</div></div>";
  }
  function html() {
    if (!D && !LOADING) load();
    let h = '<div class="so-wrap"><div class="h2"><div><h1>FTO <span>sign-offs</span></h1><p>Officers who checked off with you. Write a few words and say whether they\'re good to be an FTO. Your note posts as a second message on their report.</p></div></div>';
    if (!D) return h + '<div class="empty">Loading…</div></div>';
    if (!D.ok) return h + '<div class="empty">' + esc(D.error === "AUTH" ? "Your MDT session expired. Sign on again." : D.error || "Couldn't load.") + "</div></div>";
    if (D.canCommand) h += '<div class="so-note">Command view — you can sign off on behalf of any supervisor.</div>';
    if (!D.pending.length && !D.done.length) return h + '<div class="empty">No sign-offs yet. When an officer files a report and tags the supervisor who checked them off, it shows up here.</div></div>';
    if (D.pending.length) h += '<div class="so-h">Waiting on you (' + D.pending.length + ")</div>" + D.pending.map(card).join("");
    if (D.done.length) h += '<div class="so-h">Signed off</div>' + D.done.map(done).join("");
    return h + "</div>";
  }
  document.addEventListener("click", e => {
    const b = e.target.closest && e.target.closest("[data-so]"); if (!b || BUSY) return;
    const row = b.dataset.so, verdict = b.dataset.v;
    const ta = document.getElementById("so-w-" + row), words = ta ? ta.value.trim() : "";
    if (verdict === "good" && !words) { if (ta) { ta.focus(); ta.style.borderColor = "var(--red)"; } return; }
    BUSY = true; const card = b.closest(".so-card"); if (card) card.style.opacity = ".5";
    [...document.querySelectorAll('[data-so="' + row + '"]')].forEach(x => x.disabled = true);
    Portal.post({ action: "signOff", session: M().session, row: Number(row), verdict: verdict, words: words })
      .then(r => { BUSY = false; if (r && r.ok) { if (r.warning) M().toast ? M().toast(r.warning) : 0; D = null; load(); }
        else { if (card) card.style.opacity = "1"; [...document.querySelectorAll('[data-so="' + row + '"]')].forEach(x => x.disabled = false); alert((r && r.error) || "Couldn't save that sign-off."); } })
      .catch(() => { BUSY = false; if (card) card.style.opacity = "1"; [...document.querySelectorAll('[data-so="' + row + '"]')].forEach(x => x.disabled = false); alert("Couldn't reach the server."); });
  });
  window.MDTSign = { html: html };
})();
