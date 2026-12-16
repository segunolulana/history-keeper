// background.js — MV3 service worker.
// Design rule: assume this worker can be killed at any moment (Android will).
// Every event handler persists its state to IndexedDB/storage immediately,
// and every startup reconciles reality (open tabs) against the persistent records.

import {
  putVisits, tabsGetAll, tabsWrite, getLastVisits, buryTabs,
} from './db.js';

const DAY = 24 * 60 * 60 * 1000;
const REMOVED_KEEP = 30 * DAY; // drop records of tabs the browser said were closed after a month
const DEFAULTS = {
  thresholdDays: 90,      // close tabs untouched for this long
  autoClose: false,       // manual mode by default — you approve closures
  keepPinned: true,       // never reap pinned tabs
  syncMinutes: 30,        // history sync cadence
};

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(settings || {}) };
}

// ---------------------------------------------------------------------------
// Alarms + lifecycle. Alarms persist across restarts and wake the worker.
// ---------------------------------------------------------------------------

// Only create alarms that are missing. Re-creating an alarm resets its timer,
// so recreating the daily one on every browser start (frequent on Android)
// meant it could never fire.
async function ensureAlarms() {
  const s = await getSettings();
  const want = { syncHistory: s.syncMinutes, tabSweep: 60 * 24 };
  for (const [name, periodInMinutes] of Object.entries(want)) {
    const existing = await chrome.alarms.get(name);
    if (!existing || existing.periodInMinutes !== periodInMinutes) {
      await chrome.alarms.create(name, { periodInMinutes });
    }
  }
}

// Belt and braces: the 30-min sync alarm also runs the daily sweep if it is
// overdue, in case the daily alarm or onStartup never fires on this browser.
async function sweepIfDue() {
  const { lastSweep } = await chrome.storage.local.get('lastSweep');
  if (!lastSweep || Date.now() - lastSweep >= DAY) await sweep(false);
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarms();
  await syncHistory();
  await reconcileTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarms();
  await reconcileTabs();   // recover from browser kill: rebuild by URL
  await syncHistory();
  await sweepIfDue();      // startup sweep (auto-close only if enabled)
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'syncHistory') { await syncHistory(); await sweepIfDue(); }
  if (alarm.name === 'tabSweep') await sweep(false);
});

// Open the dashboard when the toolbar icon is tapped.
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});

// ---------------------------------------------------------------------------
// HISTORY ARCHIVING
// Chromium expires history at ~90 days; we copy every visit into IndexedDB
// before that happens. Idempotent: keyed by [url, visitTime].
// ---------------------------------------------------------------------------

async function syncHistory() {
  try {
    const { lastSync, visitLinksBackfilled } = await chrome.storage.local.get(['lastSync', 'visitLinksBackfilled']);
    // First run: grab everything still inside the browser's retention window.
    // Overlap re-reads 1h to be safe against clock skew; dedup is free.
    // One-off backfill: visits archived before we stored visit IDs are re-read
    // (same [url, visitTime] key, so they're overwritten, not duplicated).
    const start = visitLinksBackfilled
      ? (lastSync || Date.now() - 95 * DAY) - 60 * 60 * 1000
      : 0;

    const items = await chrome.history.search({
      text: '', startTime: start, endTime: Date.now(), maxResults: 100000,
    });

    const rows = [];
    for (const item of items) {
      const visits = await chrome.history.getVisits({ url: item.url });
      for (const v of visits) {
        if (v.visitTime >= start) {
          const row = {
            url: item.url,
            title: item.title || '',
            visitTime: Math.round(v.visitTime),
            transition: v.transition || '',
          };
          // visitId + referringVisitId link visits into chains: the page you
          // came from (breadcrumbs) and the links you followed from a page.
          // Fields are omitted when absent so the indexes skip the row.
          if (v.visitId && v.visitId !== '0') row.visitId = String(v.visitId);
          if (v.referringVisitId && v.referringVisitId !== '0') row.referringVisitId = String(v.referringVisitId);
          rows.push(row);
        }
      }
    }
    await putVisits(rows);
    await chrome.storage.local.set({ lastSync: Date.now(), visitLinksBackfilled: true });
  } catch (e) {
    console.error('syncHistory failed', e);
  }
}

// ---------------------------------------------------------------------------
// TAB RECORDS
// Some Android browsers (e.g. Quetta) only show *loaded* tabs to extensions;
// tabs restored lazily after a restart are invisible until you open them.
// So we keep one persistent record per logical tab, remember it while it's
// invisible, and show it as stale once it hasn't been visited for the
// threshold. Unloaded stale tabs can't be closed by us, so the user closes
// them in the tab switcher and removes them on the dashboard.
//
// Identity: within a browser session a tab is its tabId (session `bindings`),
// so navigating to another URL in the same tab updates the same record
// (previous pages go into `trail`). After a restart tab IDs change, so a tab
// we haven't seen this session is re-attached to an unbound record with the
// same current URL — unless it was opened as a brand-new tab this session
// (`fresh`), which always gets its own record so it can't take over the
// record of a hidden tab on the same page.
//
// Record: { id, url, title, trail[], firstSeen, lastActive, lastSeen,
//           source: 'observed'|'seeded', pinned, removedAt, migrated? }
// ---------------------------------------------------------------------------

function isTracked(url) {
  return !!url && /^(https?|file|ftp):/i.test(url);
}

// Session state, cleared when the browser restarts:
//   bindings: tabId -> record id      fresh: tabIds opened as new tabs
//   gone:     tabIds already removed  stats: counters for Diagnostics
let memSession = null;
async function loadSession() {
  let s;
  try { ({ sess: s } = await chrome.storage.session.get('sess')); } catch { s = memSession; }
  s = s ? structuredClone(s) : {};
  return { bindings: s.bindings || {}, fresh: s.fresh || {}, gone: s.gone || {}, stats: s.stats || {} };
}
async function saveSession(s) {
  memSession = s;
  try { await chrome.storage.session.set({ sess: s }); } catch { /* memory only */ }
}

// All record mutations run one at a time: tab events arrive in bursts
// (created + updated + activated) and would otherwise race into duplicates.
// Errors are logged here; callers that don't care may ignore the rejection.
let chain = Promise.resolve();
function withRecords(fn) {
  const run = async () => {
    const list = await tabsGetAll();
    const ctx = {
      records: new Map(list.map((r) => [r.id, r])),
      sess: await loadSession(),
      dirty: new Set(), deleted: new Set(), sessChanged: false, seeding: false,
    };
    const out = await fn(ctx);
    const puts = [...ctx.dirty]
      .filter((id) => !ctx.deleted.has(id) && ctx.records.has(id))
      .map((id) => ctx.records.get(id));
    if (puts.length || ctx.deleted.size) await tabsWrite(puts, [...ctx.deleted]);
    if (ctx.sessChanged) await saveSession(ctx.sess);
    return out;
  };
  const p = chain.then(run, run);
  chain = p.catch((e) => console.error('tab records', e));
  return p;
}
const ignore = () => {}; // rejection already logged by withRecords

function bump(ctx, key) {
  ctx.sess.stats[key] = (ctx.sess.stats[key] || 0) + 1;
  ctx.sessChanged = true;
}

// Which of two candidate records a restored tab should re-attach to:
// prefer ones not marked closed, then the most recently visited.
function preferable(a, b) {
  const ka = [a.removedAt ? 0 : 1, a.lastActive];
  const kb = [b.removedAt ? 0 : 1, b.lastActive];
  return ka[0] !== kb[0] ? ka[0] > kb[0] : ka[1] > kb[1];
}

// Find (or create) the record for a live tab and refresh it from the tab.
//   activity: the user is visiting it right now
//   estimate: history/lastAccessed guess (reconcile only; undefined otherwise)
function resolve(ctx, tab, { activity = false, estimate } = {}) {
  const { bindings, fresh, gone } = ctx.sess;
  if (gone[tab.id]) return null; // stale event for a tab that's already closed
  const now = Date.now();
  let rec = ctx.records.get(bindings[tab.id]);
  if (!rec) {
    if (!fresh[tab.id]) {
      const bound = new Set(Object.values(bindings));
      for (const r of ctx.records.values()) {
        if (r.url !== tab.url || bound.has(r.id) || ctx.deleted.has(r.id)) continue;
        if (!rec || preferable(r, rec)) rec = r;
      }
      if (rec) bump(ctx, 'reattached');
    }
    if (!rec) {
      // A tab the browser shows us for the first time was almost always just
      // opened or visited, so it starts at "now". Only the very first
      // reconcile after install/upgrade estimates ages from history.
      const est = ctx.seeding && !fresh[tab.id] ? estimate : null;
      rec = {
        id: crypto.randomUUID(), url: tab.url, title: tab.title || '', trail: [],
        firstSeen: now, lastActive: est || now, lastSeen: now,
        source: est ? 'seeded' : 'observed', pinned: !!tab.pinned, removedAt: null,
      };
      ctx.records.set(rec.id, rec);
      bump(ctx, fresh[tab.id] ? 'newRecordFresh' : 'newRecordOther');
    }
    bindings[tab.id] = rec.id;
    ctx.sessChanged = true;
  }
  if (rec.url !== tab.url) { // navigated within the same tab
    rec.trail = [{ url: rec.url, title: rec.title, at: now }, ...(rec.trail || [])].slice(0, 20);
    rec.url = tab.url;
  }
  if (tab.title) rec.title = tab.title;
  rec.pinned = !!tab.pinned;
  rec.lastSeen = now;
  rec.removedAt = null;
  // Records carried over from the v1 ledger were stamped at install time;
  // re-estimate them once from history.
  if (rec.migrated && estimate !== undefined) {
    if (estimate) { rec.lastActive = estimate; rec.source = 'seeded'; }
    delete rec.migrated;
  }
  if (activity) { rec.lastActive = now; rec.source = 'observed'; delete rec.migrated; }
  ctx.dirty.add(rec.id);
  return rec;
}

async function trackTab(tab, activity) {
  if (!tab || !isTracked(tab.url)) return;
  await withRecords((ctx) => { resolve(ctx, tab, { activity }); }).catch(ignore);
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; } // tab may already be gone
  await trackTab(tab, true);
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!(change.url || change.status === 'complete' || change.title || change.pinned !== undefined)) return;
  // A navigation or finished load in the tab you're looking at is a visit.
  trackTab(tab, !!tab.active && (!!change.url || change.status === 'complete'));
});

// A tab opened from another tab, or as a blank new tab, is brand new: mark it
// fresh so it never takes over an existing record. A tab created directly
// with a URL and no opener may be a restored one, so it can be re-attached.
// Not counted as a visit: session restore can fire onCreated for every tab.
chrome.tabs.onCreated.addListener((tab) => {
  const isNew = tab.openerTabId != null || !isTracked(tab.pendingUrl || tab.url);
  withRecords((ctx) => {
    bump(ctx, isNew ? 'createdNew' : 'createdWithUrl');
    if (isNew) ctx.sess.fresh[tab.id] = true;
    if (isTracked(tab.url)) resolve(ctx, tab, {});
  }).catch(ignore);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  withRecords((ctx) => {
    const { bindings, fresh, gone } = ctx.sess;
    gone[tabId] = true;
    delete fresh[tabId];
    ctx.sessChanged = true;
    const id = bindings[tabId];
    if (!id) return;
    delete bindings[tabId];
    // Also when a whole window closes. If the browser was quitting instead,
    // restored tabs re-attach by URL, which clears removedAt again.
    const r = ctx.records.get(id);
    if (r) { r.removedAt = Date.now(); ctx.dirty.add(id); }
  }).catch(ignore);
});

chrome.tabs.onReplaced.addListener((added, removed) => {
  withRecords((ctx) => {
    const { bindings, fresh } = ctx.sess;
    if (bindings[removed]) { bindings[added] = bindings[removed]; delete bindings[removed]; }
    if (fresh[removed]) { fresh[added] = true; delete fresh[removed]; }
    ctx.sessChanged = true;
  }).catch(ignore);
});

// Sync records with the tabs the browser currently shows us, and expire old
// records. The tab query runs inside the lock so a tab closed meanwhile
// can't be resurrected.
async function reconcileTabs() {
  const s = await getSettings();
  const { seededV2 } = await chrome.storage.local.get('seededV2');
  return withRecords(async (ctx) => {
    const allTabs = await chrome.tabs.query({});
    const tabs = allTabs.filter((t) => isTracked(t.url));
    const visits = await getLastVisits([...new Set(tabs.map((t) => t.url))]);
    const estimate = (t) => Math.max(visits.get(t.url) || 0, t.lastAccessed || 0) || null;
    ctx.seeding = !seededV2;

    const { bindings, fresh } = ctx.sess;
    const liveAll = new Set(allTabs.map((t) => String(t.id)));
    const liveTracked = new Set(tabs.map((t) => String(t.id)));
    for (const k of Object.keys(bindings)) {
      if (!liveTracked.has(k)) { delete bindings[k]; ctx.sessChanged = true; }
    }
    for (const k of Object.keys(fresh)) {
      if (!liveAll.has(k)) { delete fresh[k]; ctx.sessChanged = true; }
    }
    for (const t of tabs) resolve(ctx, t, { estimate: estimate(t) });

    // Housekeeping:
    // - records of tabs the browser said were closed: dropped after a month
    // - records not seen for 2x the threshold: they've been on the stale list
    //   for at least a full threshold, so assume the tab is gone (logged)
    const now = Date.now();
    const bound = new Set(Object.values(bindings));
    const expired = [];
    for (const r of ctx.records.values()) {
      if (r.removedAt) {
        if (now - r.removedAt > REMOVED_KEEP) ctx.deleted.add(r.id);
      } else if (!bound.has(r.id) && now - (r.lastSeen || 0) > 2 * s.thresholdDays * DAY) {
        expired.push(r);
        ctx.deleted.add(r.id);
      }
    }
    if (expired.length) await buryTabs(expired.map((r) => ({ ...r, how: 'expired' })));
    if (ctx.seeding) await chrome.storage.local.set({ seededV2: true });

    return {
      allTabs,
      tabs,
      bindings: { ...bindings },
      records: [...ctx.records.values()].filter((r) => !ctx.deleted.has(r.id)),
      stats: { ...ctx.sess.stats },
    };
  });
}

// Merge tab records from a backup (record ids differ between installs, so
// match by URL). For a URL tracked here too: if it hasn't actually been
// visited since this install first saw it, the backup's older visit time is
// the truth; otherwise this install's newer visit wins. Unmatched backup
// records are added: they're tabs this install hasn't seen yet.
const NEVER_VISITED_SLACK = 5 * 60 * 1000;
async function importTabRecords(rows) {
  const valid = (r) => r && typeof r.url === 'string' && isTracked(r.url) && typeof r.lastActive === 'number';
  return withRecords((ctx) => {
    const byUrl = new Map();
    for (const r of ctx.records.values()) {
      if (r.removedAt) continue;
      const prev = byUrl.get(r.url);
      if (!prev || r.lastActive > prev.lastActive) byUrl.set(r.url, r);
    }
    const ids = new Set(ctx.records.keys());
    let added = 0, updated = 0;
    for (const b of (rows || []).filter(valid)) {
      if (b.removedAt) continue; // closed tabs: nothing to restore
      const cur = byUrl.get(b.url);
      if (cur) {
        const neverVisitedHere = cur.lastActive - (cur.firstSeen || cur.lastActive) <= NEVER_VISITED_SLACK;
        let changed = false;
        if (neverVisitedHere && b.lastActive < cur.lastActive) {
          cur.lastActive = b.lastActive;
          cur.source = b.source || 'seeded';
          changed = true;
        }
        if (b.firstSeen && (!cur.firstSeen || b.firstSeen < cur.firstSeen)) { cur.firstSeen = b.firstSeen; changed = true; }
        if ((!cur.trail || !cur.trail.length) && Array.isArray(b.trail) && b.trail.length) { cur.trail = b.trail.slice(0, 20); changed = true; }
        delete cur.migrated;
        if (changed) { ctx.dirty.add(cur.id); updated++; }
      } else {
        const id = typeof b.id === 'string' && !ids.has(b.id) ? b.id : crypto.randomUUID();
        const rec = {
          id, url: b.url, title: b.title || '', trail: Array.isArray(b.trail) ? b.trail.slice(0, 20) : [],
          firstSeen: b.firstSeen || b.lastActive, lastActive: b.lastActive,
          // Not seen in this install yet; reconcile refreshes it when it appears.
          lastSeen: Math.min(b.lastSeen || Date.now(), Date.now()),
          source: b.source === 'observed' ? 'observed' : 'seeded', pinned: !!b.pinned, removedAt: null,
        };
        ctx.records.set(id, rec);
        ids.add(id);
        byUrl.set(rec.url, rec);
        ctx.dirty.add(id);
        added++;
      }
    }
    return { added, updated };
  });
}

// ---------------------------------------------------------------------------
// THE REAPER
// ---------------------------------------------------------------------------

// Every tracked tab that is still open (as far as we know), oldest visit
// first, with what's needed to judge and show it. One reconcile per call.
async function tabCandidates() {
  const s = await getSettings();
  const { tabs, bindings, records } = await reconcileTabs();
  const tabById = new Map(tabs.map((t) => [String(t.id), t]));
  const liveByRec = new Map();
  for (const [tid, rid] of Object.entries(bindings)) {
    const t = tabById.get(tid);
    if (t) liveByRec.set(rid, t);
  }
  const items = records
    .filter((r) => !r.removedAt)
    .map((r) => {
      const t = liveByRec.get(r.id);
      return {
        id: r.id, tabId: t ? t.id : null, loaded: !!t,
        active: !!(t && t.active), pinned: t ? !!t.pinned : !!r.pinned,
        url: r.url, title: r.title || r.url,
        lastActive: r.lastActive, firstSeen: r.firstSeen || null, source: r.source,
        trail: (r.trail || []).length, pages: r.trail || [],
      };
    })
    .sort((a, b) => a.lastActive - b.lastActive);
  return { s, items };
}

// Could this tab be closed, ignoring age? Never the tab in use; pinned per setting.
const closable = (s) => (t) => !t.active && !(s.keepPinned && t.pinned);

async function findStaleTabs(thresholdDays) {
  const { s, items } = await tabCandidates();
  const cutoff = Date.now() - (thresholdDays || s.thresholdDays) * DAY;
  return items.filter(closable(s)).filter((t) => t.lastActive < cutoff);
}

// Everything the tab inspector page shows, from one reconcile.
async function tabReport(previewDays = []) {
  const { s, items } = await tabCandidates();
  const now = Date.now();
  const ok = closable(s);
  items.forEach((t) => { t.closable = ok(t); });
  const eligible = items.filter(ok);
  const staleFor = (days) => eligible.filter((t) => t.lastActive < now - days * DAY);
  return {
    now,
    thresholdDays: s.thresholdDays,
    tracked: items.length,
    oldest: items.slice(0, 3),          // regardless of threshold, pinned or active
    stale: staleFor(s.thresholdDays),   // the full list at the current setting
    previews: previewDays.filter((d) => d > 0).map((d) => {
      const list = staleFor(d);
      return { days: d, total: list.length, loaded: list.filter((t) => t.loaded).length, sample: list.slice(0, 3) };
    }),
  };
}

// Loaded tabs are closed one by one (a single bad id would make a batched
// tabs.remove fail entirely); unloaded ones, which we can't close, are
// removed from the list. Only what actually went away is logged and forgotten.
async function closeRecords(items) {
  const done = [];
  let closed = 0, dismissed = 0, failed = 0, skipped = 0;
  // Ignore requests from a page showing an out-of-date list: a record that's
  // gone or marked closed was already handled, and must not be logged twice.
  const live = new Set((await tabsGetAll()).filter((r) => !r.removedAt).map((r) => r.id));
  for (const i of items) {
    if (!live.has(i.id)) { skipped++; continue; }
    if (i.tabId == null) { done.push({ ...i, how: 'dismissed' }); dismissed++; continue; }
    try {
      await chrome.tabs.remove(i.tabId);
      done.push({ ...i, how: 'closed' }); closed++;
    } catch (e) {
      let stillOpen = false;
      try { stillOpen = !!(await chrome.tabs.get(i.tabId)); } catch { /* gone */ }
      if (stillOpen) { failed++; console.error('close failed', i.url, e); }
      else { done.push({ ...i, how: 'already closed' }); closed++; }
    }
  }
  if (done.length) {
    await buryTabs(done);
    const ids = new Set(done.map((i) => i.id));
    await withRecords((ctx) => {
      ids.forEach((id) => ctx.deleted.add(id));
      for (const [tid, rid] of Object.entries(ctx.sess.bindings)) {
        if (ids.has(rid)) { delete ctx.sess.bindings[tid]; ctx.sessChanged = true; }
      }
    });
  }
  return { closed, dismissed, failed, skipped };
}

async function sweep(forceManual) {
  const s = await getSettings();
  let stale = await findStaleTabs();
  await chrome.storage.local.set({ lastSweep: Date.now() });
  let closed = 0;
  if (s.autoClose || forceManual) {
    const closable = stale.filter((t) => t.loaded); // can only close what we can see
    if (closable.length) closed = (await closeRecords(closable)).closed;
    stale = await findStaleTabs();
  }
  await setBadge(stale.length);
  return closed;
}

async function setBadge(n) {
  try { await chrome.action.setBadgeText({ text: n ? String(n) : '' }); } catch { /* no badge on some mobile builds */ }
}

// Snapshot for the dashboard's diagnostics panel.
async function getDiagnostics() {
  const now = Date.now();
  const s = await getSettings();
  const { allTabs, bindings, records, stats } = await reconcileTabs();
  const byId = new Map(records.map((r) => [r.id, r]));
  const lastVisits = await getLastVisits([...new Set(allTabs.map((t) => t.url).filter(Boolean))]);
  const alarms = await chrome.alarms.getAll();
  const { lastSweep, lastSync } = await chrome.storage.local.get(['lastSweep', 'lastSync']);
  return {
    now,
    settings: s,
    tabCount: allTabs.length,
    withUrl: allTabs.filter((t) => t.url).length,
    withLastAccessed: allTabs.filter((t) => t.lastAccessed).length,
    recordCount: records.filter((r) => !r.removedAt).length,
    loadedCount: new Set(Object.values(bindings)).size,
    removedCount: records.filter((r) => r.removedAt).length,
    stats,
    lastSweep: lastSweep || null,
    lastSync: lastSync || null,
    alarms: alarms.map((a) => ({ name: a.name, next: a.scheduledTime, period: a.periodInMinutes })),
    tabs: allTabs.map((t) => {
      const r = byId.get(bindings[t.id]);
      return {
        title: t.title || t.url || '(no url)',
        active: !!t.active,
        pinned: !!t.pinned,
        ledger: r ? r.lastActive : null,
        source: r ? r.source + (r.trail && r.trail.length ? ` +${r.trail.length} pages` : '') : null,
        lastAccessed: t.lastAccessed || null,
        history: lastVisits.get(t.url) || null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Messages from the dashboard page
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case 'getStaleTabs': {
        const stale = await findStaleTabs();
        await setBadge(stale.length);
        sendResponse(stale);
        break;
      }
      case 'importTabs':   sendResponse(await importTabRecords(msg.records)); break;
      case 'tabReport': {
        const report = await tabReport(msg.previewDays);
        await setBadge(report.stale.length);
        sendResponse(report);
        break;
      }
      case 'focusTab': {   // switch to a loaded tab (counts as a visit)
        try {
          const t = await chrome.tabs.update(msg.tabId, { active: true });
          if (t && t.windowId != null && chrome.windows) {
            try { await chrome.windows.update(t.windowId, { focused: true }); } catch { /* not on mobile */ }
          }
          sendResponse(true);
        } catch { sendResponse(false); }
        break;
      }
      case 'closeTabs':    sendResponse(await closeRecords(msg.tabs)); break;
      case 'sweepNow':     sendResponse(await sweep(true)); break;
      case 'syncNow':      await syncHistory(); sendResponse(true); break;
      case 'diagnostics':  sendResponse(await getDiagnostics()); break;
      default: sendResponse(null);
    }
  })();
  return true; // keep the channel open for the async response
});
