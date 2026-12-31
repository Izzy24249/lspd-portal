/* Photos and clips open in a pop-up on the same page.
   Any link marked data-view (or a photo wall) is handled here. */
'use strict';
window.CIDView = (() => {
  const el = (t, a = {}, ...kids) => { const e = document.createElement(t); for (const [k, v] of Object.entries(a)) if (v != null) k in e && typeof v === 'function' ? e[k] = v : e.setAttribute(k, v); e.append(...kids.filter((x) => x || x === 0)); return e; };
  // What a link is, and the address to show for it
  function read(href) {
    let u; try { u = new URL(href, location.href); } catch (_) { return null; } if (!/^https?:$/.test(u.protocol)) return null; const host = u.hostname.replace(/^(www|m)\./, ''), p = u.pathname, seg = p.split('/').filter(Boolean), id = (v) => /^[\w-]{3,120}$/.test(v || '') ? v : ''; let v;
    if (host === 'i.imgur.com' && /\.gifv$/i.test(p)) return { kind: 'video', src: u.origin + p.replace(/\.gifv$/i, '.mp4'), site: 'Imgur' };
    if ((u.origin === location.origin && /^\/api\/photo\//.test(p)) || /\.(png|jpe?g|gif|webp|avif)$/i.test(p)) return { kind: 'photo', src: u.href }; if (/\.(mp4|webm|mov|m4v)$/i.test(p)) return { kind: 'video', src: u.href };
    if (host === 'youtu.be') v = id(seg[0]); else if (host === 'youtube.com') v = id(u.searchParams.get('v')) || (/^(shorts|embed|live)$/.test(seg[0]) && id(seg[1])); if (v) { const t = parseInt(u.searchParams.get('t') || u.searchParams.get('start') || '0', 10); return { kind: 'player', src: 'https://www.youtube-nocookie.com/embed/' + v + '?rel=0' + (t > 0 ? '&start=' + t : ''), site: 'YouTube' }; }
    if (host === 'medal.tv') { const i = seg.findIndex((x) => /^clips?$/.test(x)), a = i >= 0 && id(seg[i + 1]), b = i >= 0 && id(seg[i + 2]); if (a) return { kind: 'player', src: 'https://medal.tv/clip/' + a + (b ? '/' + b : '') + '?autoplay=0', site: 'Medal' }; }
    if (host === 'streamable.com' && (v = id(seg[0] === 'e' ? seg[1] : seg[0]))) return { kind: 'player', src: 'https://streamable.com/e/' + v, site: 'Streamable' };
    if ((host === 'clips.twitch.tv' && (v = id(seg[0]))) || (host === 'twitch.tv' && seg[1] === 'clip' && (v = id(seg[2])))) return { kind: 'player', src: 'https://clips.twitch.tv/embed?clip=' + v + '&parent=' + location.hostname, site: 'Twitch' };
    if (host === 'imgur.com' && seg.length) { if (/^(a|gallery|t)$/.test(seg[0])) { v = (seg[seg.length - 1].match(/[A-Za-z0-9]{5,8}$/) || [])[0]; if (v) return { kind: 'player', src: 'https://imgur.com/a/' + v + '/embed?pub=true', site: 'Imgur' }; } else if (/^[A-Za-z0-9]{5,8}$/.test(seg[0])) return { kind: 'photo', src: 'https://i.imgur.com/' + seg[0] + '.jpg', site: 'Imgur' }; }
    return { kind: 'other', src: u.href, site: host };
  }
  const label = (href) => { const r = read(href); return !r || r.kind === 'other' ? 'Open the link' : r.kind === 'photo' ? 'See the photo' : 'Play the clip'; };
  let box = null, list = [], at = 0, back = null;
  function show() {
    const it = list[at], r = read(it.href), many = list.length > 1, stage = box.querySelector('.cvs'), miss = (t) => el('div', { class: 'cvx' }, el('p', {}, t), el('a', { href: it.href, target: '_blank', rel: 'noopener noreferrer', class: 'dxb p' }, 'Open it in a new tab')); let m;
    if (r.kind === 'photo') { m = el('img', { src: r.src, alt: it.cap || 'Photo', referrerpolicy: 'no-referrer' }); const im = m, z = () => { const big = stage.classList.toggle('zoom'); im.parentNode.setAttribute('aria-label', big ? 'Fit the photo to the screen' : 'Zoom in'); if (big) { stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2; stage.scrollTop = (stage.scrollHeight - stage.clientHeight) / 2; } }; m = el('button', { type: 'button', class: 'cvz', 'aria-label': 'Zoom in', onclick: z }, im); im.onerror = () => { stage.replaceChildren(miss('This photo did not load. It may have been taken down.')); }; }
    else if (r.kind === 'video') { m = el('video', { src: r.src, controls: '', playsinline: '' }); m.onerror = () => { stage.replaceChildren(miss('This clip did not load. It may have been taken down.')); }; }
    else if (r.kind === 'player') m = el('iframe', { src: r.src, title: it.cap || r.site + ' clip', allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture', allowfullscreen: '', referrerpolicy: 'strict-origin-when-cross-origin' });
    else m = miss(r.site + ' does not let its pages show inside other sites.');
    stage.classList.remove('zoom'); stage.replaceChildren(m); box.querySelector('.cvc').textContent = it.cap || ''; box.querySelector('.cvn').textContent = many ? (at + 1) + ' of ' + list.length : ''; box.querySelectorAll('.cvp').forEach((b) => { b.hidden = !many; }); const o = box.querySelector('.cvo'); o.href = it.href; o.textContent = r.kind === 'player' ? 'Not playing? Open on ' + r.site : 'New tab';
  }
  const step = (n) => { if (list.length > 1) { at = (at + n + list.length) % list.length; show(); } };
  function close() { if (box && box.open) box.close(); }
  function make() {
    const arrow = (t, d, n) => { const b = el('button', { type: 'button', class: 'cvp ' + (n < 0 ? 'l' : 'r'), 'aria-label': t, onclick: () => step(n) }); b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + d + '"/></svg>'; return b; };
    box = el('dialog', { class: 'cv', 'aria-label': 'Photo or clip' }, el('div', { class: 'cvt' }, el('div', {}, el('b', { class: 'cvc' }), el('span', { class: 'cvn' })), el('a', { class: 'dxb cvo', target: '_blank', rel: 'noopener noreferrer' }), el('button', { type: 'button', class: 'dxb p cvq', onclick: close }, 'Close')), el('div', { class: 'cvs' }), arrow('Previous', 'M15 5l-7 7 7 7', -1), arrow('Next', 'M9 5l7 7-7 7', 1));
    box.addEventListener('click', (e) => { if (e.target === box || e.target.classList.contains('cvs')) close(); }); document.addEventListener('keydown', (e) => { if (!box.open || e.target.tagName === 'VIDEO') return; if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
    // Emptying it stops any clip that is still playing
    box.addEventListener('close', () => { box.querySelector('.cvs').replaceChildren(); document.documentElement.style.overflow = ''; if (back && back.isConnected) back.focus({ preventScroll: true }); }); document.body.append(box);
  }
  function open(items, i = 0) { list = items.filter((x) => read(x.href)); if (!list.length) return false; at = Math.min(i, list.length - 1); if (!box) make(); back = document.activeElement; document.documentElement.style.overflow = 'hidden'; if (!box.open) box.showModal(); show(); box.querySelector('.cvq').focus(); return true; }
  // Middle click and Ctrl+click still open a new tab
  document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('a[data-view]'); if (!a || e.button || e.ctrlKey || e.metaKey || e.shiftKey) return; const wall = a.closest('.pics'), l = wall ? [...wall.querySelectorAll('a[data-view]')] : [a]; if (open(l.map((x) => ({ href: x.href, cap: x.dataset.view })), l.indexOf(a))) e.preventDefault(); });
  return { open, read, label };
})();
