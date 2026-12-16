// tabs.js — Tab inspector: oldest tabs, the full stale list with per-tab
// close and details, and read-only test runs at short thresholds.

const DAY = 24 * 60 * 60 * 1000;
const $ = (sel) => document.querySelector(sel);

const PREVIEWS = [
  { days: 1 / (24 * 60), label: '1 minute', key: '1m' },
  { days: 1 / 24, label: '1 hour', key: '1h' },
  { days: 7, label: '7 days', key: '7d' },
];

function ageOf(ms) {
  const diff = Date.now() - ms;
  const d = Math.floor(diff / DAY);
  if (d >= 60) return `${Math.floor(d / 30)} months ago`;
  if (d >= 1) return `${d} day${d > 1 ? 's' : ''} ago`;
  const m = Math.floor(diff / 60000);
  if (m >= 60) { const h = Math.floor(m / 60); return `${h} hour${h > 1 ? 's' : ''} ago`; }
  if (m >= 1) return `${m} minute${m > 1 ? 's' : ''} ago`;
  return 'just now';
}
const fmt = (ms) => (ms ? new Date(ms).toLocaleString() : '—');
function hostOf(url) { try { return new URL(url).host || url; } catch { return url; } }
function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }
function thresholdLabel(days) {
  if (days % 30 === 0 && days >= 60) return `${days / 30} months`;
  return plural(days, 'day');
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function tabRow(t, { closeButton = false } = {}) {
  const li = document.createElement('li');
  li.className = 'tab-row';

  const info = document.createElement('button');
  info.type = 'button';
  info.className = 'tab-info';
  info.setAttribute('aria-label', `Details for ${t.title}`);
  const title = document.createElement('div');
  title.className = 'stale-title';
  title.textContent = (t.active ? '● ' : '') + (t.pinned ? '📌 ' : '') + t.title;
  const sub = document.createElement('div');
  sub.className = 'stale-age';
  sub.textContent = hostOf(t.url);
  const age = document.createElement('div');
  age.className = 'stale-age';
  age.textContent = `Last visited ${ageOf(t.lastActive)}${t.source === 'seeded' ? ' (estimated)' : ''}`;
  if (!t.loaded) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = 'not loaded';
    age.append(' ', tag);
  }
  info.append(title, sub, age);
  info.addEventListener('click', () => openDetails(t));
  li.append(info);

  if (closeButton) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab-close';
    btn.textContent = t.loaded ? 'Close' : 'Remove';
    btn.title = t.loaded ? 'Close this tab' : 'Remove from list (close it in your tab switcher first)';
    btn.addEventListener('click', async () => { btn.disabled = true; await closeOne(t); });
    li.append(btn);
  }
  return li;
}

function fillList(el, items, opts, emptyText) {
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty-note';
    li.textContent = emptyText;
    el.replaceChildren(li);
    return;
  }
  el.replaceChildren(...items.map((t) => tabRow(t, opts)));
}

// ---------------------------------------------------------------------------
// Details dialog
// ---------------------------------------------------------------------------

let current = null;

function openDetails(t) {
  current = t;
  $('#d-title').textContent = t.title || '(no title)';
  $('#d-url').textContent = t.url;
  const meta = [
    ['Last visited', `${fmt(t.lastActive)} (${ageOf(t.lastActive)})${t.source === 'seeded' ? ', estimated from history' : ''}`],
    ['First seen', fmt(t.firstSeen)],
    ['Status', [t.loaded ? 'loaded' : 'not loaded', t.active ? 'current tab' : '', t.pinned ? 'pinned' : ''].filter(Boolean).join(', ')],
  ];
  $('#d-meta').replaceChildren(...meta.flatMap(([k, v]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    return [dt, dd];
  }));
  const pagesBox = $('#d-pages');
  if (t.pages && t.pages.length) {
    const head = document.createElement('p');
    head.className = 'hint';
    head.textContent = `Earlier pages in this tab (newest first):`;
    const ul = document.createElement('ul');
    ul.className = 'pages';
    ul.replaceChildren(...t.pages.map((p) => {
      const li = document.createElement('li');
      const a = document.createElement('div'); a.className = 'p-title'; a.textContent = p.title || '(no title)';
      const b = document.createElement('div'); b.className = 'p-url'; b.textContent = p.url;
      const c = document.createElement('div'); c.className = 'p-url'; c.textContent = `left ${fmt(p.at)}`;
      li.append(a, b, c);
      return li;
    }));
    pagesBox.replaceChildren(head, ul);
  } else {
    pagesBox.replaceChildren();
  }
  const canClose = t.closable !== false;
  $('#d-go').hidden = !t.loaded;
  $('#d-close').hidden = !canClose;
  $('#d-close').textContent = t.loaded ? 'Close tab' : 'Remove from list';
  $('#tab-dialog').showModal();
}

$('#d-dismiss').addEventListener('click', () => $('#tab-dialog').close());
$('#tab-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('#d-copy').addEventListener('click', async () => {
  if (!current) return;
  try { await navigator.clipboard.writeText(current.url); toast('URL copied'); }
  catch {
    const r = document.createRange(); r.selectNodeContents($('#d-url'));
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    toast('Selected — copy it from the menu');
  }
});
$('#d-go').addEventListener('click', async () => {
  if (!current || current.tabId == null) return;
  const ok = await chrome.runtime.sendMessage({ type: 'focusTab', tabId: current.tabId });
  if (!ok) toast("Couldn't switch to that tab");
});
$('#d-close').addEventListener('click', async () => {
  if (!current) return;
  $('#tab-dialog').close();
  await closeOne(current);
});

// ---------------------------------------------------------------------------
// Actions + render
// ---------------------------------------------------------------------------

async function closeOne(t) {
  const { id, tabId, url, title, lastActive } = t;
  const r = await chrome.runtime.sendMessage({ type: 'closeTabs', tabs: [{ id, tabId, url, title, lastActive }] });
  if (r && r.closed) toast('Tab closed — saved to log');
  else if (r && r.dismissed) toast('Removed from list — saved to log');
  else if (r && r.skipped) toast('Already closed');
  else toast("Couldn't close that tab");
  refresh();
}

function previewCard(p, cfg) {
  const d = document.createElement('details');
  d.className = 'card';
  const key = `preview-${cfg.key}`;
  try { d.open = localStorage.getItem(key) === '1'; } catch { /* storage unavailable */ }
  d.addEventListener('toggle', () => { try { localStorage.setItem(key, d.open ? '1' : '0'); } catch { /* ignore */ } });
  const s = document.createElement('summary');
  const notLoaded = p.total - p.loaded;
  s.append(`Test run (${cfg.label})`);
  const c = document.createElement('span');
  c.className = 'count';
  c.textContent = p.total ? `${p.total} would close` : 'none';
  s.append(' ', c);
  const head = document.createElement('p');
  head.className = 'preview-head';
  head.textContent = p.total
    ? `${plural(p.total, 'tab')} would be closed` + (notLoaded ? ` (${p.loaded} loaded, ${notLoaded} not loaded)` : '')
      + (p.total > 3 ? '. Oldest 3:' : ':')
    : 'Nothing would be closed.';
  const ul = document.createElement('ul');
  ul.className = 'tab-list';
  ul.replaceChildren(...p.sample.map((t) => tabRow(t)));
  d.append(s, head, ul);
  return d;
}

// One refresh at a time; a request that arrives mid-refresh (e.g. right after
// a close) runs once more when the current one finishes, so it isn't lost.
let loading = false;
let again = false;
async function refresh() {
  if (loading) { again = true; return; }
  loading = true;
  again = false;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'tabReport', previewDays: PREVIEWS.map((p) => p.days) });
    if (!r) { $('#summary').textContent = 'Could not reach the extension.'; return; }
    $('#summary').textContent = `${plural(r.tracked, 'tracked tab')} · threshold ${thresholdLabel(r.thresholdDays)}`;

    $('#count-oldest').textContent = r.oldest.length ? String(r.oldest.length) : '';
    fillList($('#list-oldest'), r.oldest, {}, 'No tabs tracked yet.');

    $('#stale-label').textContent = `Stale tabs (older than ${thresholdLabel(r.thresholdDays)})`;
    $('#count-stale').textContent = String(r.stale.length);
    fillList($('#list-stale'), r.stale, { closeButton: true }, 'Nothing stale right now.');

    $('#previews').replaceChildren(...r.previews.map((p, i) => previewCard(p, PREVIEWS[i])));
  } finally {
    loading = false;
    if (again) refresh();
  }
}

// Remember which top sections are open.
for (const id of ['sec-oldest', 'sec-stale']) {
  const d = $('#' + id);
  try { const v = localStorage.getItem(id); if (v) d.open = v === '1'; } catch { /* ignore */ }
  d.addEventListener('toggle', () => { try { localStorage.setItem(id, d.open ? '1' : '0'); } catch { /* ignore */ } });
}

// Re-check when you come back from the tab switcher.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

refresh();
