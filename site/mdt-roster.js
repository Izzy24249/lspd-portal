/* LSPD MDT — Department roster: everyone on the Personnel roster by rank, plus cadets from Onboarding.
   Callsign, name, badge, status (LOA in blue), division tags and a small ribbon bar by each name;
   the 🎖 button opens their full ribbon rack. No Discord IDs. */
(function () {
  "use strict";
  let R = null, LOADING = false, Q = "", OPEN = "";
  const M = () => window.MDT, esc = s => M().esc(s);
  const LS = { get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };
  try { R = JSON.parse(LS.get("mdt:droster") || "null"); } catch (e) {}
  function load() {
    if (LOADING) return; LOADING = true;
    Portal.post({ action: "deptRoster", session: M().session }).then(r => { LOADING = false; if (r && r.ok) { R = r; LS.set("mdt:droster", JSON.stringify(r)); } else if (!R) R = r || { ok: false, error: "No answer." }; if (M().view() === "roster") M().draw(); })
      .catch(() => { LOADING = false; if (!R) R = { ok: false, error: "Couldn't reach the server." }; if (M().view() === "roster") M().draw(); });
  }
  const cat = () => { const m = {}; ((R && R.ribbons) || []).forEach(g => m[g.id] = g); return m; };
  // a small one-line ribbon bar beside a name (the first few, highest first)
  function mini(rb, C) {
    const L = (rb || []).filter(x => C[x[0]]); if (!L.length) return "";
    const rows = [], first = L.length % 3 || 3; rows.push(L.slice(0, first)); for (let i = first; i < L.length; i += 3) rows.push(L.slice(i, i + 3));
    return '<span class="dr-mini" title="' + L.length + ' ribbon' + (L.length === 1 ? "" : "s") + '">' +
      rows.map(r => '<span class="dr-mrow">' + r.map(x => M().ribbonSVG(C[x[0]], x[1], 22)).join("") + "</span>").join("") + "</span>";
  }
  // the full rack, worn in rows of 3 (short row on top), with the names
  function rack(rb, C) {
    const L = (rb || []).filter(x => C[x[0]]); if (!L.length) return '<p class="dr-none">No ribbons yet.</p>';
    const rows = [], first = L.length % 3 || 3; rows.push(L.slice(0, first)); for (let i = first; i < L.length; i += 3) rows.push(L.slice(i, i + 3));
    const dev = ["", "", " · bronze oak leaf", " · silver star", " · gold star"];
    return '<div class="dr-rack"><div class="rack">' + rows.map(r => '<div class="rack-row">' + r.map(x => '<span title="' + esc(C[x[0]].name + (dev[x[1]] || "")) + '">' + M().ribbonSVG(C[x[0]], x[1], 54) + "</span>").join("") + "</div>").join("") + "</div>" +
      '<ul class="dr-rn">' + L.map(x => "<li>" + M().ribbonSVG(C[x[0]], x[1], 26) + esc(C[x[0]].name) + '<small>' + esc((dev[x[1]] || "").replace(" · ", "")) + "</small></li>").join("") + "</ul></div>";
  }
  function stCls(st) { return /loa|leave/i.test(st) ? "loa" : /semi/i.test(st) ? "semi" : /inactive|strike/i.test(st) ? "bad" : /exempt|high command|honorary/i.test(st) ? "ex" : /cadet/i.test(st) ? "cad" : "ok"; }
  function html() {
    if (!R || Date.now() - (R.at || 0) > 10 * 60e3) load();
    let h = '<div class="dr-wrap"><div class="h2"><div><h1>DEPARTMENT ROSTER</h1><p>Everyone in the LSPD by rank, with the divisions they\'re in and their ribbons. Press 🎖 next to a name to see their ribbon rack.</p></div></div>';
    if (!R) return h + '<div class="empty">Loading the roster…</div></div>';
    if (!R.ok) return h + '<div class="empty">' + esc(R.error === "AUTH" ? "Your MDT session expired. Sign on again." : R.error || "Couldn't load.") + "</div></div>";
    const C = cat(), q = Q.trim().toLowerCase(), total = R.groups.reduce((n, g) => n + g.list.length, 0), open = R.groups.reduce((n, g) => n + g.open, 0);
    h += '<div class="dr-bar"><input type="search" id="drQ" placeholder="Search a name, callsign or badge…" value="' + esc(Q) + '" autocomplete="off"><span class="dr-meta">' + total + " officers · " + open + " open spots</span></div>";
    let shown = 0;
    R.groups.forEach(g => {
      const L = g.list.filter(p => !q || (p.name + " " + p.cs + " " + p.badge + " " + p.divs.map(d => d.n).join(" ")).toLowerCase().indexOf(q) !== -1); if (q && !L.length) return; shown += L.length;
      h += '<section class="dr-g"><div class="dr-gh"><span>' + esc(g.name) + "</span><i></i><small>" + g.list.length + (g.open ? " · " + g.open + " open" : "") + "</small></div>" +
        (L.length ? L.map(p => { const k = p.cs + "|" + p.name, on = OPEN === k;
          return '<div class="dr-r' + (on ? " on" : "") + " st-" + stCls(p.st) + '"><code>' + esc(p.cs) + "</code>" +
            '<div class="dr-n"><b>' + esc(p.name) + "</b>" + mini(p.rb, C) + "</div>" +
            '<span class="dr-b">' + (p.badge ? "#" + esc(p.badge) : "") + "</span>" +
            '<span class="dr-d">' + p.divs.map(d => '<i style="--c:' + esc(d.c) + '">' + esc(d.n) + "</i>").join("") + "</span>" +
            '<span class="dr-s ' + stCls(p.st) + '">' + esc(p.st || "—") + "</span>" +
            '<button type="button" class="dr-rb" data-drrb="' + esc(k) + '" title="Ribbon rack" aria-expanded="' + on + '">🎖' + ((p.rb || []).length ? "<small>" + p.rb.length + "</small>" : "") + "</button>" +
            (on ? '<div class="dr-x"><b>' + esc(p.name) + "</b> · " + esc(g.name) + rack(p.rb, C) + "</div>" : "") + "</div>"; }).join("") : '<div class="dr-empty">No one in this rank yet.</div>') + "</section>";
    });
    if (q && !shown) h += '<div class="empty">Nobody matches "' + esc(Q) + '".</div>';
    return h + "</div>";
  }
  document.addEventListener("input", e => { if (e.target && e.target.id === "drQ") { Q = e.target.value; const pos = e.target.selectionStart; M().draw(); const n = document.getElementById("drQ"); if (n) { n.focus(); n.setSelectionRange(pos, pos); } } });
  document.addEventListener("click", e => { const b = e.target.closest && e.target.closest("[data-drrb]"); if (!b) return; OPEN = OPEN === b.dataset.drrb ? "" : b.dataset.drrb; M().draw(); });
  window.MDTRoster = { html: html };
})();
