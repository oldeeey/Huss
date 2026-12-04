// The version next to the app's name, the "What's new" card it opens, and the update notice in the title bar.
// The card opens by itself once after the app was updated (not on a fresh install).
import * as ui from './ui.js';

const SEEN = 'skinshot.lastSeenVersion';
export let showUpdate = () => {}; // the title-bar notice; exported so it can be checked without a real update

const newer = (a, b) => {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};
const longDate = (iso) => {
  const d = new Date(iso + 'T12:00:00');
  return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
};

export async function setupWhatsNew({ version } = {}) {
  let log = [];
  try { log = await (await fetch('changelog.json', { cache: 'no-store' })).json(); } catch { /* no notes: the chip still shows */ }
  version = version || log[0]?.version || '';
  const bar = document.getElementById('titlebar');
  if (!bar || !version) return;

  /* ---------- the card: this version only; earlier ones are on the releases page ---------- */
  const rel = log.find((r) => r.version === version) || log[0] || { version, items: [] };
  const icon = (id) => `<svg class="i"><use href="#${id}"/></svg>`;
  const close = ui.el('button', { class: 'ib wn-x', type: 'button', 'aria-label': 'Close', html: icon('close') });
  const done = ui.el('button', { class: 'pb main', type: 'button', text: 'Got it' });
  const list = ui.el('ul', { class: 'wn-items' }, (rel.items || []).map((t) => ui.el('li', {}, [
    ui.el('span', { class: 'wn-ic', html: icon('check') }), ui.el('span', { text: t }),
  ])));
  const sheet = ui.el('div', { class: 'sheet wn', role: 'dialog', 'aria-label': "What's new" }, [
    close,
    ui.el('div', { class: 'wn-head' }, [
      ui.el('span', { class: 'wn-kicker', text: "What's new" }),
      ui.el('b', { class: 'wn-title', text: 'Huss ' + rel.version }),
      ui.el('span', { class: 'wn-date', text: longDate(rel.date) }),
    ]),
    list,
    ui.el('div', { class: 'wn-foot' }, [
      ui.el('a', { class: 'wn-more', href: 'https://github.com/oldeeey/Huss/releases', target: '_blank', rel: 'noopener', html: '<span>Earlier versions</span>' + icon('chevron-right') }),
      done,
    ]),
  ]);
  const veil = ui.el('div', { id: 'whatsnew', class: 'veil', hidden: true }, [sheet]);
  (document.getElementById('stage') || document.body).append(veil);

  function open() {
    veil.hidden = false;
    list.scrollTop = 0;
    requestAnimationFrame(() => veil.classList.add('in'));
    try { localStorage.setItem(SEEN, version); } catch { /* private mode */ }
  }
  function hide() { veil.classList.remove('in'); setTimeout(() => { veil.hidden = true; }, 160); }
  close.addEventListener('click', hide);
  done.addEventListener('click', hide);
  veil.addEventListener('pointerdown', (e) => { if (e.target === veil) hide(); });
  document.addEventListener('keydown', (e) => { if (!veil.hidden && e.key === 'Escape') hide(); });

  /* ---------- the title bar ---------- */
  const chip = ui.el('button', { class: 'ver', type: 'button', title: "What's new", text: version });
  chip.addEventListener('click', open);
  bar.querySelector('.name')?.after(chip);

  const pill = ui.el('button', { class: 'upd', type: 'button', hidden: true });
  bar.append(pill);
  pill.addEventListener('click', () => { if (pill.classList.contains('ready')) { pill.disabled = true; pill.lastChild.textContent = 'Restarting…'; window.native?.update?.install(); } });
  function show(s) {
    if (!s || s.state === 'idle') { pill.hidden = true; return; }
    pill.hidden = false;
    pill.classList.toggle('ready', s.state === 'ready');
    pill.disabled = s.state !== 'ready';
    pill.title = s.state === 'ready' ? `Huss ${s.version} is ready. Restarts the app to put it in.` : `Downloading Huss ${s.version || ''}`.trim();
    pill.innerHTML = s.state === 'ready'
      ? '<svg class="i"><use href="#reset"/></svg><span>Restart to update</span>'
      : `<span class="bar"><i style="width:${Math.max(4, s.percent || 0)}%"></i></span><span>Updating ${s.percent || 0}%</span>`;
  }
  showUpdate = show;
  window.native?.update?.onState(show);
  window.native?.update?.get().then(show).catch(() => {});

  /* ---------- once after an update ---------- */
  let seen = null;
  try {
    seen = localStorage.getItem(SEEN);
    // 1.0.0 did not store this: someone who already has settings is updating, not installing
    if (seen === null && Object.keys(localStorage).some((k) => k.startsWith('skinshot.'))) seen = '1.0.0';
  } catch { /* private mode */ }
  if (seen === null) { try { localStorage.setItem(SEEN, version); } catch { /* */ } } // a fresh install: nothing to announce
  else if (newer(version, seen) && log.some((r) => r.version === version)) setTimeout(open, 600);

  return { open };
}
