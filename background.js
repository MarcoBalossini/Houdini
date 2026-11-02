// Houdini background: owns panel state + the show/hide tab logic.
// UIs (popup, sidebar, manage page) talk to it via runtime messages.

const DEFAULT_PANELS = [
  { id: 'default', name: 'General', icon: '📁' }
];

// In-memory cache so onCreated can tag new tabs without waiting for storage,
// preventing the race where switchPanel adopts an untagged mid-flight tab.
let activePanelCache = null;

// In-memory cache of the panel list, kept alongside activePanelCache so
// container lookups (containerForPanel, called on every tab creation) don't
// need a storage round-trip that would also re-read (and so re-clobber)
// activePanelCache mid-transition.
let panelsCache = null;

function uid() {
  return 'p_' + Math.random().toString(36).slice(2, 10);
}

async function getPanels() {
  const data = await browser.storage.local.get(['panels', 'activePanel']);
  let panels = data.panels;
  if (!Array.isArray(panels) || panels.length === 0) {
    panels = DEFAULT_PANELS.slice();
    await browser.storage.local.set({ panels });
  }
  let activePanel = data.activePanel;
  if (!activePanel || !panels.some(p => p.id === activePanel)) {
    activePanel = panels[0].id;
    await browser.storage.local.set({ activePanel });
  }
  activePanelCache = activePanel;
  panelsCache = panels;
  return { panels, activePanel };
}

async function savePanels(panels) {
  await browser.storage.local.set({ panels });
  panelsCache = panels;
  rebuildTabMenu(); // panel list changed -> refresh the right-click menu
  syncUnloadAlarm(panels).catch(() => {}); // a memory profile may have changed
}

// --- Panel color theming ----------------------------------------------------
// A panel may carry an optional `color` (hex string). While that panel is
// active the whole browser chrome (tab bar, toolbar, URL bar, sidebar, popups,
// new tab page) is tinted with shades derived from it via browser.theme.update.
// Panels without a color restore the user's own theme.

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(rgb) {
  return '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

// Blend rgb toward target by t (0..1).
function mixRgb(rgb, target, t) {
  return rgb.map((v, i) => v + (target[i] - v) * t);
}

// WCAG relative luminance, for picking readable text.
function relLuminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function textOn(rgb) {
  return relLuminance(rgb) > 0.4 ? '#15141a' : '#fbfbfe';
}

const BLACK = [0, 0, 0];
const WHITE = [255, 255, 255];

// Derive a full Firefox theme from one base color.
function buildTheme(baseHex) {
  const base = hexToRgb(baseHex);
  if (!base) return null;
  const frame = mixRgb(base, BLACK, 0.30);   // tab strip
  const toolbar = base;                       // nav bar + selected tab
  const field = mixRgb(base, BLACK, 0.45);   // URL/search bar
  const fieldFocus = mixRgb(base, BLACK, 0.55);
  const sidebar = mixRgb(base, BLACK, 0.15);
  const popup = mixRgb(base, BLACK, 0.35);   // menus, dropdowns
  const highlight = mixRgb(base, WHITE, 0.22);
  const ntp = mixRgb(base, BLACK, 0.55);     // new tab page
  return {
    colors: {
      frame: rgbToHex(frame),
      frame_inactive: rgbToHex(mixRgb(frame, BLACK, 0.2)),
      tab_background_text: textOn(frame),
      tab_selected: rgbToHex(toolbar),
      tab_text: textOn(toolbar),
      tab_line: rgbToHex(highlight),
      toolbar: rgbToHex(toolbar),
      toolbar_text: textOn(toolbar),
      bookmark_text: textOn(toolbar),
      icons: textOn(toolbar),
      toolbar_field: rgbToHex(field),
      toolbar_field_text: textOn(field),
      toolbar_field_border: 'transparent',
      toolbar_field_focus: rgbToHex(fieldFocus),
      toolbar_field_text_focus: textOn(fieldFocus),
      toolbar_field_highlight: rgbToHex(highlight),
      toolbar_field_highlight_text: textOn(highlight),
      sidebar: rgbToHex(sidebar),
      sidebar_text: textOn(sidebar),
      sidebar_border: rgbToHex(mixRgb(sidebar, BLACK, 0.3)),
      sidebar_highlight: rgbToHex(highlight),
      sidebar_highlight_text: textOn(highlight),
      popup: rgbToHex(popup),
      popup_text: textOn(popup),
      popup_border: rgbToHex(mixRgb(popup, WHITE, 0.15)),
      popup_highlight: rgbToHex(highlight),
      popup_highlight_text: textOn(highlight),
      ntp_background: rgbToHex(ntp),
      ntp_text: textOn(ntp)
    }
  };
}

// Apply (or clear) the browser theme for a panel. Applied to every window:
// the active panel is global, so the chrome color follows it everywhere.
async function applyPanelTheme(panelId) {
  if (!browser.theme || !browser.theme.update) return;
  const { panels } = await getPanels();
  const panel = panels.find(p => p.id === panelId);
  const theme = panel && panel.color ? buildTheme(panel.color) : null;
  try {
    if (theme) await browser.theme.update(theme);
    else await browser.theme.reset(); // back to the user's own theme
  } catch {}
}

// --- Containers (Firefox contextual identities) -----------------------------
// A panel may carry an optional `containerId` (a cookieStoreId). New tabs
// opened while that panel is active are steered into that container: explicit
// tabs.create() calls below pass it directly, and onCreated (further down)
// catches organically-opened tabs (Ctrl+T, links, ...) and reopens them in
// the right container when they didn't land there on their own.

function containersSupported() {
  return !!browser.contextualIdentities;
}

async function listContainers() {
  if (!containersSupported()) return [];
  try { return await browser.contextualIdentities.query({}); }
  catch { return []; }
}

// The cookieStoreId a new tab should open in for this panel, or undefined
// (meaning: use whatever container Firefox would pick by default). Verified
// against the live container list so a deleted-in-Firefox container can't
// make tabs.create() throw everywhere this is used.
async function containerForPanel(panelId) {
  if (!containersSupported()) return undefined;
  // Prefer the in-memory list: this runs on every tab creation, and a full
  // getPanels() call would re-read storage and re-clobber activePanelCache
  // (see the comment above it) during switchPanel's brief write-then-cache
  // window. Falls back to a real read only if nothing's cached yet (startup).
  const panels = panelsCache || (await getPanels()).panels;
  const panel = panels.find(p => p.id === panelId);
  const id = panel && panel.containerId;
  if (!id) return undefined;
  const live = await listContainers();
  return live.some(c => c.cookieStoreId === id) ? id : undefined;
}

// Skip container reassignment for the first few seconds after the background
// page loads: Firefox's own session restore fires onCreated for every
// restored tab, and thrashing all of them through close+reopen on every
// browser start (before the user has even looked at anything) isn't worth it.
const STARTUP_GRACE_MS = 4000;
const startupDeadline = Date.now() + STARTUP_GRACE_MS;
function isStartupSettling() { return Date.now() < startupDeadline; }

// Tabs Houdini itself just created for a specific (possibly non-active)
// panel — via createTabForPanel below, or moveTabToContainer's bulk re-link.
// The generic onCreated listener must not re-tag these to whatever panel
// happens to be active right now; the creator already tagged them correctly.
const selfTaggedTabs = new Set();
function markSelfTagged(tabId) {
  selfTaggedTabs.add(tabId);
  setTimeout(() => selfTaggedTabs.delete(tabId), 15000); // onCreated fires almost immediately; just don't leak
}

// Unpins Houdini itself performs on a per-panel pin (hiding it, or clearing a
// stale native pin during a restore). The onUpdated pinned-watcher below reads
// a manual unpin as "user dropped the per-panel pin" and deletes the flag; it
// must not do that for our own unpins, which keep the flag on purpose.
const selfUnpinnedTabs = new Set();
function markSelfUnpin(tabId) {
  selfUnpinnedTabs.add(tabId);
  setTimeout(() => selfUnpinnedTabs.delete(tabId), 15000);
}

// onCreated fires while tabs.create() is still in flight, so the tab id doesn't
// exist yet at the point we'd want to mark it — markSelfTagged always loses that
// race, and the listener tags the new tab with the *active* panel (and may even
// close and recreate it to match that panel's container). During a restore that
// silently drags every reopened tab into one panel. A depth counter closes the
// window: while Houdini is creating tabs it tags itself, the generic listener
// stands down entirely.
let selfCreateDepth = 0;
function beginSelfCreate() { selfCreateDepth++; }
function endSelfCreate() { if (selfCreateDepth > 0) selfCreateDepth--; }
function isSelfCreating() { return selfCreateDepth > 0; }

// Create a tab explicitly for `panelId`, which may not be the active panel
// (e.g. a snapshot restore or "move to panel" reopening tabs in the
// background). Steers it into that panel's container and tags it, without
// racing onCreated's generic active-panel tagging.
async function createTabForPanel(panelId, opts) {
  const cookieStoreId = await containerForPanel(panelId);
  beginSelfCreate();
  try {
    const t = await browser.tabs.create({ ...opts, ...(cookieStoreId ? { cookieStoreId } : {}) });
    markSelfTagged(t.id);
    await browser.sessions.setTabValue(t.id, 'panel', panelId);
    return t;
  } finally {
    endSelfCreate();
  }
}

// Only reopen tabs whose URL can safely move containers. Privileged pages
// (about:, moz-extension:, etc.) can't carry a container swap, aside from a
// bare new-tab page.
function isReassignableUrl(url) {
  if (!url || url === 'about:blank' || url === 'about:newtab') return true;
  return /^(https?|ftp):\/\//i.test(url);
}

// Firefox tabs.Tab has no Chrome-style `pendingUrl` — a tab opened via a link
// or window.open() commonly starts as about:blank and only gets its real
// destination a beat later via onUpdated. Wait briefly for that so a
// container-swap doesn't strand the navigation on a blank tab.
function awaitRealUrl(tabId, currentUrl) {
  if (currentUrl && currentUrl !== 'about:blank') return Promise.resolve(currentUrl);
  return new Promise((resolve) => {
    let done = false;
    const finish = (url) => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(url);
    };
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.url) finish(changeInfo.url);
    };
    browser.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(currentUrl), 800);
  });
}

// A freshly (organically) created tab didn't land in its panel's linked
// container: close it and recreate it there, preserving URL/position/active
// state. Returns the replacement tab, or null if reassignment wasn't
// possible. The replacement deliberately isn't self-tagged — it re-fires
// onCreated, which tags + groups it via the normal active-panel path below.
async function reassignContainer(tab, cookieStoreId) {
  const url = await awaitRealUrl(tab.id, tab.url);
  if (!isReassignableUrl(url)) return null;

  // The wait above can take up to 800ms; re-check the tab still exists and
  // grab its current index/active state rather than the stale event-time one.
  let fresh;
  try { fresh = await browser.tabs.get(tab.id); } catch { return null; }
  if (fresh.cookieStoreId === cookieStoreId) return null; // already fixed or moved on

  const opts = { cookieStoreId, active: fresh.active, index: fresh.index, windowId: fresh.windowId };
  if (fresh.openerTabId != null) opts.openerTabId = fresh.openerTabId;
  if (url && url !== 'about:blank' && url !== 'about:newtab') opts.url = url;

  let created;
  try { created = await browser.tabs.create(opts); }
  catch {
    delete opts.openerTabId; // opener may be gone or in another window
    try { created = await browser.tabs.create(opts); } catch { return null; }
  }
  try { await browser.tabs.remove(tab.id); } catch {}
  return created;
}

// Recreate one existing tab inside a different container, carrying over the
// state reassignContainer doesn't need to (it only ever runs on brand-new
// tabs): pinned/per-panel-pin, native group membership, saved-group metadata
// for tabs currently hidden, and the panel tag itself (a new tab id needs it
// re-set). Returns the replacement tab, or null if the move wasn't possible.
async function moveTabToContainer(tab, cookieStoreId) {
  // Private-browsing tabs are always cookieStoreId 'firefox-private' and
  // can't be moved into an arbitrary container; tabs.create() would just throw.
  if (tab.incognito) return null;
  const url = tab.url; // an existing tab always has its real url, unlike a brand-new one
  if (!isReassignableUrl(url)) return null;

  const [panelId, panelPinnedRaw, savedGroup] = await Promise.all([
    browser.sessions.getTabValue(tab.id, 'panel'),
    browser.sessions.getTabValue(tab.id, 'panelPinned'),
    browser.sessions.getTabValue(tab.id, 'savedGroup')
  ]);
  const panelPinned = panelPinnedRaw === true;
  const groupId = (tab.groupId != null && tab.groupId !== -1) ? tab.groupId : null;

  // Create unpinned first: a pinned tab can't take an arbitrary index or join
  // a group, so pin (and let Firefox reposition it) after those are set.
  const opts = { cookieStoreId, active: tab.active, index: tab.index, windowId: tab.windowId };
  if (tab.openerTabId != null) opts.openerTabId = tab.openerTabId;
  if (url && url !== 'about:blank' && url !== 'about:newtab') opts.url = url;

  // A different container means a different content process, so recreating a
  // tab here is a full page load, not a cheap metadata copy — for every tab
  // in the panel at once, that's what was stalling the browser for several
  // seconds. Load lazily (like applySnapshot's reopen does) for every tab
  // except the one actually on screen right now, which Firefox won't let
  // stay discarded anyway.
  let created = null;
  if (!tab.active && opts.url) {
    const discardedOpts = { ...opts, discarded: true, title: tab.title || url };
    try { created = await browser.tabs.create(discardedOpts); }
    catch {
      delete discardedOpts.openerTabId;
      try { created = await browser.tabs.create(discardedOpts); } catch { created = null; }
    }
  }
  if (!created) {
    try { created = await browser.tabs.create(opts); }
    catch {
      delete opts.openerTabId;
      try { created = await browser.tabs.create(opts); } catch { return null; }
    }
  }

  markSelfTagged(created.id); // this panel may not be the active one — don't let onCreated re-tag it
  if (panelId) await browser.sessions.setTabValue(created.id, 'panel', panelId);
  if (savedGroup) await browser.sessions.setTabValue(created.id, 'savedGroup', savedGroup);
  if (groupId != null) {
    try { await browser.tabs.group({ groupId, tabIds: created.id }); } catch {}
  }
  if (tab.pinned) {
    try { await browser.tabs.update(created.id, { pinned: true }); } catch {}
    if (panelPinned) await browser.sessions.setTabValue(created.id, 'panelPinned', true);
  }
  if (tab.hidden) {
    try { await browser.tabs.hide(created.id); } catch {}
  }

  try { await browser.tabs.remove(tab.id); } catch {}
  return created;
}

// Move every tab currently tagged to a panel into a container (or back to
// 'firefox-default' when the panel's link is cleared). Runs across all
// windows since the panel tag isn't window-scoped. Tabs already in the
// target container are left alone. Every matching tab is migrated
// concurrently rather than one at a time — sequential processing meant each
// tab's close+reopen (several round-trips apiece) queued up behind the last,
// so a visible panel with a handful of tabs would visibly flicker tabs
// closed-and-reopened for several seconds. Running them in parallel cuts
// that down to roughly the time for one tab's worth of round-trips, at the
// cost of scrambling tab order (concurrent creates/removes don't land in
// their original slots) — fixed up below by replaying each replacement back
// to its original index, ascending, once every migration has landed.
async function reassignPanelTabsToContainer(panelId, cookieStoreId) {
  if (!containersSupported()) return;
  const allTabs = await browser.tabs.query({});
  const isTarget = await Promise.all(allTabs.map(async (tab) => {
    if (tab.cookieStoreId === cookieStoreId) return false;
    return (await browser.sessions.getTabValue(tab.id, 'panel')) === panelId;
  }));
  const targets = allTabs.filter((_, i) => isTarget[i]);
  const created = await Promise.all(targets.map(tab => moveTabToContainer(tab, cookieStoreId)));

  // Replay each successfully-migrated tab back to the index its predecessor
  // held, ascending — the standard trick for reconstructing an exact order
  // via single-item moves: once the lower slots are pinned down, placing the
  // next tab at its original index can't disturb them.
  const restores = targets
    .map((tab, i) => ({ id: created[i] && created[i].id, windowId: tab.windowId, index: tab.index }))
    .filter(r => r.id != null)
    .sort((a, b) => a.index - b.index);
  for (const r of restores) {
    try { await browser.tabs.move(r.id, { windowId: r.windowId, index: r.index }); } catch {}
  }
}

// Count how many tabs are tagged to each panel (current window).
async function panelTabCounts() {
  const tabs = await browser.tabs.query({ currentWindow: true });
  const counts = {};
  for (const tab of tabs) {
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
    if (tab.pinned && !panelPinned) continue; // global pin: owned by no panel
    const p = (await browser.sessions.getTabValue(tab.id, 'panel')) || null;
    if (p) counts[p] = (counts[p] || 0) + 1;
  }
  return counts;
}

// Per-panel memory of the last-focused tab, keyed by panel id.
async function getLastActive() {
  const d = await browser.storage.local.get('lastActiveTab');
  return (d.lastActiveTab && typeof d.lastActiveTab === 'object') ? d.lastActiveTab : {};
}
async function setLastActiveForPanel(panelId, tabId) {
  const map = await getLastActive();
  map[panelId] = tabId;
  await browser.storage.local.set({ lastActiveTab: map });
}

// Switch the visible panel: show tabs tagged for it, hide the rest.
async function switchPanel(targetPanel) {
  const { panels, activePanel: prevPanel } = await getPanels();
  if (!panels.some(p => p.id === targetPanel)) return;

  // Update cache immediately so any onCreated firing during this async
  // function tags new tabs to the right panel rather than appearing orphaned.
  activePanelCache = targetPanel;

  const allTabs = await browser.tabs.query({ currentWindow: true });

  // Remember the tab we're leaving on, so returning here restores it.
  const leavingTab = allTabs.find(t => t.active);
  if (leavingTab && prevPanel && prevPanel !== targetPanel) {
    await setLastActiveForPanel(prevPanel, leavingTab.id);
  }

  await browser.storage.local.set({ activePanel: targetPanel });
  applyPanelTheme(targetPanel); // tint the chrome; independent of tab shuffling

  const tabsToShow = [];
  const tabsToHide = [];
  const toPin = [];            // per-panel pins entering their panel -> pin them
  const toUnpinThenHide = [];  // per-panel pins leaving their panel -> unpin first

  for (const tab of allTabs) {
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;

    // Global pin: natively pinned but not flagged per-panel. Lives in every
    // panel, so Houdini never hides or re-tags it.
    if (tab.pinned && !panelPinned) continue;

    let p = await browser.sessions.getTabValue(tab.id, 'panel');
    if (!p || !panels.some(x => x.id === p)) {
      // Untagged or orphaned tab -> adopt into the panel being opened.
      p = targetPanel;
      await browser.sessions.setTabValue(tab.id, 'panel', targetPanel);
    }
    if (p === targetPanel) {
      tabsToShow.push(tab.id);
      if (panelPinned && !tab.pinned) toPin.push(tab.id);
    } else {
      if (tab.pinned) toUnpinThenHide.push(tab.id); // per-panel pin leaving
      tabsToHide.push(tab.id);
    }
  }

  // Show the panel's tabs first — a hidden tab can't be made active, so we must
  // un-hide before focusing the one we want.
  if (tabsToShow.length === 0) {
    const newTab = await createTabForPanel(targetPanel, { active: true });
    tabsToShow.push(newTab.id);
  } else {
    await browser.tabs.show(tabsToShow);
    await restoreGroups(tabsToShow);
    // Re-pin this panel's per-panel pins. Firefox appends them after any global
    // pins, giving the [global][global][per-panel] ordering.
    for (const id of toPin) {
      try { await browser.tabs.update(id, { pinned: true }); } catch {}
    }
  }

  // If the tab we're leaving is about to be hidden, move focus onto the tab we
  // last had open in this panel (or the first one). Firefox won't hide the
  // active tab, so this must happen before the hide call.
  const activeTab = allTabs.find(t => t.active);
  if (activeTab && tabsToHide.includes(activeTab.id)) {
    const remembered = (await getLastActive())[targetPanel];
    const focusId = (remembered && tabsToShow.includes(remembered)) ? remembered : tabsToShow[0];
    await browser.tabs.update(focusId, { active: true });
  }

  // Dissolve groups whose tabs are all leaving — tabs.hide() can't hide grouped tabs.
  if (tabsToHide.length > 0) {
    // A pinned tab can't be hidden; unpin the leaving per-panel pins first.
    for (const id of toUnpinThenHide) {
      markSelfUnpin(id);
      try { await browser.tabs.update(id, { pinned: false }); } catch {}
    }
    await saveAndUngroup(tabsToHide, allTabs);
    await browser.tabs.hide(tabsToHide);
  }

  notifyChanged();

  // Memory profiles: start the leaving panel's unload countdown, cancel the
  // arriving one's, and unload whatever is already due (delay 0). Not awaited:
  // the switch itself is done, and discarding is invisible to the user.
  // The time since the last activity mark belongs to the panel being left.
  noteActivity();
  markPanelsHidden(prevPanel, targetPanel)
    .then(() => unloadDuePanels())
    .catch(() => {});
}

// --- Memory profiles --------------------------------------------------------
// Hidden tabs stay fully loaded unless their panel opts in: a panel may carry
// `memory: { unload, delay, mode, keepTop, keepLast }`. Once such a panel has
// been hidden for `delay` minutes, its tabs are discarded (unloaded, but kept
// in place with their history) except the ones planKeep picks:
//   - tabs flagged by hand via the tab menu (session value `keepLoaded`),
//   - in the auto modes, the fewest top-scored tabs that together cover a
//     share of the panel's usage. The share grows with how much the panel
//     itself is used ("heat"), so a panel you never open keeps nothing and a
//     busy one keeps most of what you touch; capped at 2·sqrt(n) tabs so a
//     panel with usage spread thin can't keep everything,
//   - in 'fixed' mode, simply the `keepTop` highest-scored tabs,
//   - the tab last active in the panel, when `keepLast` is set.
// The delay is what makes this cheap: a quick look at another panel and back
// costs nothing, only panels you've really left give their memory back.
//
// Usage is measured two ways, both decaying so old habits fade:
//   - per tab, session value `visits` = { s: visits, m: active minutes, t },
//     a visit counting once the tab stayed active for VISIT_DWELL_MS;
//   - per panel, storage `panelUse` = { [panelId]: { s: active minutes, t } }.
// Active time is credited on user activity (tab switch, navigation, window
// focus): the gap since the previous event goes to the tab and panel that were
// in front, capped at ACTIVITY_GAP_CAP_MS, so time spent away from the
// computer isn't counted and no idle permission is needed.

const VISIT_HALF_LIFE_MS = 48 * 60 * 60 * 1000;
const PANEL_HALF_LIFE_MS = 3 * 24 * 60 * 60 * 1000;
const VISIT_DWELL_MS = 3000;
const MINUTES_PER_VISIT = 5;                   // 5 active minutes weigh like one visit
const ACTIVITY_GAP_CAP_MS = 10 * 60 * 1000;
const ACTIVITY_MIN_STEP_MS = 15 * 1000;        // throttle: don't write more often than this
const PANEL_GRACE_MS = 2 * 24 * 60 * 60 * 1000; // new panels / fresh tracking count as warm
const GRACE_HEAT = 0.5;
const COLD_HEAT = 0.05;
const RETRIM_MS = 6 * 60 * 60 * 1000;          // re-plan a trimmed panel as it cools
const MAX_KEEP_TOP = 50;
const DEFAULT_UNLOAD_DELAY = 10; // minutes
const MAX_UNLOAD_DELAY = 24 * 60;
const UNLOAD_ALARM = 'houdini-unload';
// Usage share to keep: base + span * heat.
const KEEP_PRESETS = {
  aggressive: { base: 0.3, span: 0.4 },
  balanced:   { base: 0.5, span: 0.4 },
  relaxed:    { base: 0.7, span: 0.3 }
};
const MEMORY_MODES = [...Object.keys(KEEP_PRESETS), 'fixed'];

const decay = (x, dt, halfLife) => x * Math.pow(0.5, Math.max(0, dt) / halfLife);

// One number per tab: visits plus active time, both decayed to `now`.
function visitScore(v, now) {
  if (!v || typeof v.t !== 'number') return 0;
  const s = typeof v.s === 'number' ? v.s : 0;
  const m = typeof v.m === 'number' ? v.m : 0;
  return decay(s + m / MINUTES_PER_VISIT, now - v.t, VISIT_HALF_LIFE_MS);
}

// Fold `visits` and `minutes` into a tab's record, decaying the old values.
async function bumpTab(tabId, visits, minutes) {
  const now = Date.now();
  try {
    const v = await browser.sessions.getTabValue(tabId, 'visits');
    const dt = v && typeof v.t === 'number' ? now - v.t : 0;
    const s = decay((v && v.s) || 0, dt, VISIT_HALF_LIFE_MS) + visits;
    const m = decay((v && v.m) || 0, dt, VISIT_HALF_LIFE_MS) + minutes;
    await browser.sessions.setTabValue(tabId, 'visits', { s, m, t: now });
  } catch {} // tab closed meanwhile
}

// Queued behind activity credits: both rewrite the same `visits` record, and
// two overlapping read-modify-writes would drop one of them.
function recordVisit(tabId) { return queueActivity(() => bumpTab(tabId, 1, 0)); }

// A visit counts only once the tab has stayed active for VISIT_DWELL_MS, so
// Ctrl+Tab-ing past a tab doesn't rank it. Any later activation in the same
// window cancels the pending count.
const visitTimers = new Map(); // windowId -> timeout id
browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  clearTimeout(visitTimers.get(windowId));
  visitTimers.set(windowId, setTimeout(() => {
    visitTimers.delete(windowId);
    recordVisit(tabId);
  }, VISIT_DWELL_MS));
  noteActivity(tabId);
});

// --- active-time tracking ---

// The last activity mark { at, tabId, panel } has to outlive the event page,
// which unloads after ~30s idle: storage.session where available (kept in
// memory by Firefox, never written to disk), storage.local otherwise.
const activityStore = (browser.storage && browser.storage.session) || browser.storage.local;

// Serialized: two overlapping credits would both claim the same gap.
let activityChain = Promise.resolve();
function queueActivity(fn) {
  activityChain = activityChain.then(fn).catch(() => {});
  return activityChain;
}
function noteActivity(tabId, away = false) {
  return queueActivity(() => creditActivity(tabId, away));
}

async function creditActivity(tabId, away) {
  const now = Date.now();
  const panel = activePanelCache || (await getPanels()).activePanel;
  if (tabId === undefined && !away) {
    const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    tabId = t ? t.id : null;
  }
  const { activity: last } = await activityStore.get('activity');
  const next = away ? null : { at: now, tabId, panel };

  if (last && !away && last.tabId === tabId && last.panel === panel &&
      now - last.at < ACTIVITY_MIN_STEP_MS) return; // nothing worth a write yet

  if (last) {
    const minutes = Math.min(now - last.at, ACTIVITY_GAP_CAP_MS) / 60000;
    if (minutes > 0) {
      if (last.tabId != null) await bumpTab(last.tabId, 0, minutes);
      if (last.panel) await creditPanel(last.panel, minutes, now);
    }
  }
  await activityStore.set({ activity: next });
}

async function creditPanel(panelId, minutes, now) {
  const d = await browser.storage.local.get(['panelUse', 'usageSince']);
  const use = (d.panelUse && typeof d.panelUse === 'object') ? d.panelUse : {};
  const u = use[panelId];
  use[panelId] = { s: (u ? decay(u.s, now - u.t, PANEL_HALF_LIFE_MS) : 0) + minutes, t: now };
  const update = { panelUse: use };
  if (d.usageSince == null) update.usageSince = now;
  await browser.storage.local.set(update);
}

// Navigation inside the tab you're reading is activity too; without it, a long
// read in one tab would look like time away.
browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url && tab && tab.active) noteActivity(tabId);
}, { properties: ['url'] });

// Firefox losing focus (another app in front) stops the clock.
if (browser.windows && browser.windows.onFocusChanged) {
  browser.windows.onFocusChanged.addListener((windowId) => {
    noteActivity(undefined, windowId === browser.windows.WINDOW_ID_NONE);
  });
}

// panelId -> heat in 0..1: decayed active time relative to the most used
// panel, so a week away cools every panel alike instead of freezing them all.
// Panels younger than PANEL_GRACE_MS (and every panel while tracking itself is
// that young) count as at least warm: no history isn't the same as unused.
async function panelHeats(panels, now) {
  const d = await browser.storage.local.get(['panelUse', 'usageSince']);
  const use = d.panelUse || {};
  const raw = new Map(panels.map(p => {
    const u = use[p.id];
    return [p.id, u ? decay(u.s, now - u.t, PANEL_HALF_LIFE_MS) : 0];
  }));
  const max = Math.max(0, ...raw.values());
  const heats = new Map();
  for (const p of panels) {
    let h = max > 0 ? raw.get(p.id) / max : 0;
    const born = Math.max(p.created || 0, d.usageSince || now);
    const inGrace = now - born < PANEL_GRACE_MS;
    if (inGrace) h = Math.max(h, GRACE_HEAT);
    heats.set(p.id, { heat: h, grace: inGrace && raw.get(p.id) === 0 });
  }
  return heats;
}

// Which of a panel's tabs stay loaded. `tabs` = [{ id, keep, score }], every
// tab of the panel (loaded or not: unloaded ones still carry usage share).
function planKeep(tabs, profile, heat, lastActiveId) {
  const kept = new Set(tabs.filter(x => x.keep).map(x => x.id));
  const mode = MEMORY_MODES.includes(profile.mode) ? profile.mode : 'balanced';
  const hasLast = lastActiveId != null && tabs.some(x => x.id === lastActiveId);

  if (mode === 'fixed') {
    if (profile.keepLast && hasLast) kept.add(lastActiveId);
    // A never-visited tab (score 0) isn't "visited" at all, so it never claims a slot.
    tabs.filter(x => !kept.has(x.id) && x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, profile.keepTop || 0)
      .forEach(x => kept.add(x.id));
    return kept;
  }

  if (heat < COLD_HEAT) return kept; // a panel you don't use keeps only hand-picked tabs
  if (profile.keepLast && hasLast) kept.add(lastActiveId);

  const { base, span } = KEEP_PRESETS[mode];
  const coverage = Math.min(1, base + span * heat);
  const total = tabs.reduce((a, x) => a + x.score, 0);
  if (total <= 0) return kept;
  const cap = Math.ceil(2 * Math.sqrt(tabs.length));
  // Tabs kept anyway already cover their share.
  let covered = tabs.filter(x => kept.has(x.id)).reduce((a, x) => a + x.score, 0);
  let picked = 0;
  for (const x of tabs.filter(x => !kept.has(x.id) && x.score > 0).sort((a, b) => b.score - a.score)) {
    if (covered / total >= coverage || picked >= cap) break;
    kept.add(x.id);
    covered += x.score;
    picked++;
  }
  return kept;
}

function sanitizeMemory(memory) {
  const delay = parseInt(memory.delay, 10);
  return {
    unload: memory.unload === true,
    delay: Math.max(0, Math.min(MAX_UNLOAD_DELAY, Number.isNaN(delay) ? DEFAULT_UNLOAD_DELAY : delay)),
    mode: MEMORY_MODES.includes(memory.mode) ? memory.mode : 'balanced',
    keepTop: Math.max(0, Math.min(MAX_KEEP_TOP, parseInt(memory.keepTop, 10) || 0)),
    keepLast: memory.keepLast !== false
  };
}

async function setPanelMemory(id, memory) {
  const { panels } = await getPanels();
  const panel = panels.find(p => p.id === id);
  if (!panel || !memory) return;
  panel.memory = sanitizeMemory(memory);
  await savePanels(panels);
  await forgetTrim([id]); // new rules: plan the panel again
}

async function setKeepLoaded(tabId, keep) {
  if (keep) await browser.sessions.setTabValue(tabId, 'keepLoaded', true);
  else await browser.sessions.removeTabValue(tabId, 'keepLoaded');
}

// panelId -> when it was last hidden. Kept in storage, not memory: the
// countdown has to survive the event page unloading between alarm ticks.
async function getHiddenSince() {
  const d = await browser.storage.local.get('hiddenSince');
  return (d.hiddenSince && typeof d.hiddenSince === 'object') ? d.hiddenSince : {};
}

// panelId -> when unloadDuePanels last trimmed it. A trimmed hidden panel
// can't load tabs by itself, so later ticks skip it instead of re-reading
// every hidden tab each minute — until it's shown again, gets new tabs, its
// profile changes, or RETRIM_MS passes and it may have cooled further.
async function getTrimmed() {
  const d = await browser.storage.local.get('trimmedAt');
  return (d.trimmedAt && typeof d.trimmedAt === 'object') ? d.trimmedAt : {};
}

async function forgetTrim(panelIds) {
  const trimmed = await getTrimmed();
  let changed = false;
  for (const id of panelIds) if (id in trimmed) { delete trimmed[id]; changed = true; }
  if (changed) await browser.storage.local.set({ trimmedAt: trimmed });
}

// Start the countdown for the panel being left (always fresh: an old entry
// from an earlier visit would make it due at once) and cancel the arriving one.
async function markPanelsHidden(prevPanel, targetPanel) {
  if (prevPanel === targetPanel) return;
  const since = await getHiddenSince();
  if (prevPanel) since[prevPanel] = Date.now();
  delete since[targetPanel];
  if (panelsCache) { // drop countdowns of panels that no longer exist
    for (const id of Object.keys(since)) if (!panelsCache.some(p => p.id === id)) delete since[id];
  }
  await browser.storage.local.set({ hiddenSince: since });
  await forgetTrim([prevPanel, targetPanel]);
}

// The alarm only exists while some panel unloads; otherwise nothing wakes the
// background for it.
async function syncUnloadAlarm(panels) {
  const wanted = panels.some(p => p.memory && p.memory.unload);
  const existing = await browser.alarms.get(UNLOAD_ALARM);
  if (wanted && !existing) browser.alarms.create(UNLOAD_ALARM, { periodInMinutes: 1 });
  else if (!wanted && existing) await browser.alarms.clear(UNLOAD_ALARM);
}

// Every tab Houdini could unload for a panel, with what planKeep needs.
// Global pins (pinned without the per-panel flag) are never hidden: skipped.
async function panelTabInfo(tabs, now) {
  const info = await Promise.all(tabs.map(async (t) => {
    const [panel, keep, visits, panelPinned] = await Promise.all([
      browser.sessions.getTabValue(t.id, 'panel'),
      browser.sessions.getTabValue(t.id, 'keepLoaded'),
      browser.sessions.getTabValue(t.id, 'visits'),
      t.pinned ? browser.sessions.getTabValue(t.id, 'panelPinned') : false
    ]);
    if (t.pinned && panelPinned !== true) return null;
    return { id: t.id, tab: t, panel, keep: keep === true, score: visitScore(visits, now) };
  }));
  const byPanel = new Map();
  for (const x of info) {
    if (!x) continue;
    if (!byPanel.has(x.panel)) byPanel.set(x.panel, []);
    byPanel.get(x.panel).push(x);
  }
  return byPanel;
}

// Discard the hidden tabs of every panel whose delay has run out, keeping
// what its memory profile keeps.
async function unloadDuePanels() {
  const panels = panelsCache || (await getPanels()).panels;
  const activePanel = activePanelCache || (await getPanels()).activePanel;
  const profiles = new Map();
  for (const p of panels) {
    if (p.id !== activePanel && p.memory && p.memory.unload) profiles.set(p.id, p.memory);
  }
  if (profiles.size === 0) return;

  // A hidden panel with no countdown yet (unloading just turned on, a restore,
  // a fresh browser session) starts one now rather than unloading at once.
  const now = Date.now();
  const [since, trimmed] = await Promise.all([getHiddenSince(), getTrimmed()]);
  const due = new Set();
  let seeded = false;
  for (const [id, m] of profiles) {
    if (since[id] == null) { since[id] = now; seeded = true; }
    const delay = m.delay ?? DEFAULT_UNLOAD_DELAY;
    if (now - since[id] < delay * 60 * 1000) continue;
    if (trimmed[id] != null && now - trimmed[id] < RETRIM_MS) continue;
    due.add(id);
  }
  if (seeded) await browser.storage.local.set({ hiddenSince: since });
  if (due.size === 0) return;

  // Only tabs that really are out of sight: one Firefox refused to hide (a
  // group straddling panels, a window's active tab) stays loaded.
  const byPanel = await panelTabInfo(await browser.tabs.query({ hidden: true }), now);
  const [lastActive, heats] = await Promise.all([getLastActive(), panelHeats(panels, now)]);

  const toDiscard = [];
  for (const panelId of due) {
    const tabs = byPanel.get(panelId) || [];
    const kept = planKeep(tabs, profiles.get(panelId), heats.get(panelId).heat, lastActive[panelId]);
    for (const x of tabs) {
      if (!kept.has(x.id) && !x.tab.discarded && !x.tab.audible) toDiscard.push(x.id);
    }
    trimmed[panelId] = now;
  }
  await browser.storage.local.set({ trimmedAt: trimmed });

  // One by one: a single tab Firefox refuses (it became active meanwhile)
  // must not stop the rest.
  await Promise.all(toDiscard.map(id => browser.tabs.discard(id).catch(() => {})));
}

// For the settings page: per panel, how used it is and what its profile would
// keep if it were hidden right now (the active panel's last-active tab being
// the one on screen).
async function memoryPreview() {
  const { panels, activePanel } = await getPanels();
  const now = Date.now();
  const allTabs = await browser.tabs.query({});
  const byPanel = await panelTabInfo(allTabs, now);
  const [lastActive, heats] = await Promise.all([getLastActive(), panelHeats(panels, now)]);
  const onScreen = allTabs.find(t => t.active && byPanel.get(activePanel)?.some(x => x.id === t.id));
  const out = {};
  for (const p of panels) {
    const tabs = byPanel.get(p.id) || [];
    const { heat, grace } = heats.get(p.id);
    const last = p.id === activePanel ? (onScreen && onScreen.id) : lastActive[p.id];
    const profile = sanitizeMemory({ ...(p.memory || {}), unload: true });
    out[p.id] = {
      heat, grace,
      tabs: tabs.length,
      loaded: tabs.filter(x => !x.tab.discarded).length,
      keep: planKeep(tabs, profile, heat, last).size
    };
  }
  return out;
}

async function addPanel(name, icon, color, containerId) {
  const { panels } = await getPanels();
  // `created` starts the new panel's grace period for memory profiles.
  const panel = { id: uid(), name: name || 'Panel', icon: icon || '📄', created: Date.now() };
  if (color) panel.color = color;
  if (containerId) panel.containerId = containerId;
  panels.push(panel);
  await savePanels(panels);
  await switchPanel(panel.id); // switches + auto-creates new tab in empty panel
  return panel;
}

// color/containerId: undefined = leave as is, ''/null (when passed) = clear, value = set.
async function updatePanel(id, name, icon, color, containerId) {
  const { panels, activePanel } = await getPanels();
  const panel = panels.find(p => p.id === id);
  if (!panel) return;
  if (name != null) panel.name = name;
  if (icon != null) panel.icon = icon;
  if (color !== undefined) {
    if (color) panel.color = color;
    else delete panel.color;
  }
  let containerChanged = false;
  if (containerId !== undefined) {
    containerChanged = (panel.containerId || '') !== (containerId || '');
    if (containerId) panel.containerId = containerId;
    else delete panel.containerId;
  }
  await savePanels(panels);
  if (color !== undefined && id === activePanel) applyPanelTheme(id);
  // Linking/unlinking a container moves this panel's existing tabs too, not
  // just future ones — otherwise old tabs would sit stranded in the old
  // container while new tabs open in the new one.
  if (containerChanged) await reassignPanelTabsToContainer(id, containerId || 'firefox-default');
  notifyChanged();
}

// Remove a panel; its tabs are reassigned to a fallback panel (not lost).
async function removePanel(id) {
  let { panels, activePanel } = await getPanels();
  if (panels.length <= 1) return; // never delete the last panel
  const fallback = panels.find(p => p.id !== id).id;

  const tabs = await browser.tabs.query({ currentWindow: true });
  for (const tab of tabs) {
    const p = await browser.sessions.getTabValue(tab.id, 'panel');
    if (p === id) await browser.sessions.setTabValue(tab.id, 'panel', fallback);
  }

  panels = panels.filter(p => p.id !== id);
  await savePanels(panels);
  if (activePanel === id) await switchPanel(fallback);
  else { await savePanels(panels); notifyChanged(); }
}

// Reorder panels to match a list of ids.
async function reorderPanels(orderedIds) {
  const { panels } = await getPanels();
  const byId = Object.fromEntries(panels.map(p => [p.id, p]));
  const next = orderedIds.map(id => byId[id]).filter(Boolean);
  for (const p of panels) if (!next.includes(p)) next.push(p);
  await savePanels(next);
  notifyChanged();
}

// --- Sidebery migration ---------------------------------------------------
// Accepts a parsed Sidebery backup JSON. Recreates its panels in Houdini and,
// when the backup carries saved tab URLs, tags matching open tabs.
// Import a Sidebery dump, REPLACING the current panels and tab tags entirely.
async function migrateFromSidebery(backup) {
  const sideberyPanels = extractSideberyPanels(backup);
  if (sideberyPanels.length === 0) {
    return { ok: false, error: 'No panels found in this Sidebery backup.' };
  }

  // Build the replacement panel list from scratch.
  const newPanels = [];
  const sbToHoudini = {}; // Sidebery panelId -> new Houdini panel id
  for (const sp of sideberyPanels) {
    const panel = { id: uid(), name: sp.name || 'Panel', icon: sp.icon || '📄' };
    if (sp.color) panel.color = sp.color;
    newPanels.push(panel);
    if (sp.sideberyId) sbToHoudini[sp.sideberyId] = panel.id;
  }
  const fallback = newPanels[0].id;

  await savePanels(newPanels);
  await browser.storage.local.set({ activePanel: fallback });

  // Re-tag EVERY tab: matched URL -> its panel, everything else -> first panel.
  const urlToSb = buildUrlMap(backup);
  const tabs = await browser.tabs.query({});
  let matched = 0;
  for (const tab of tabs) {
    const sbId = urlToSb.get(normalizeUrl(tab.url));
    const hId = (sbId && sbToHoudini[sbId]) || fallback;
    if (sbId && sbToHoudini[sbId]) matched++;
    await browser.sessions.setTabValue(tab.id, 'panel', hId);
  }

  await switchPanel(fallback); // apply show/hide in the current window
  return {
    ok: true,
    panelsCreated: newPanels.length,
    tabsMatched: matched,
    tabUrlsInBackup: urlToSb.size
  };
}

// Wipe panels back to a single default and move all tabs into it.
async function resetAll() {
  const panels = DEFAULT_PANELS.slice();
  await savePanels(panels);
  await browser.storage.local.set({ activePanel: panels[0].id });
  const tabs = await browser.tabs.query({});
  for (const tab of tabs) await browser.sessions.setTabValue(tab.id, 'panel', panels[0].id);
  await switchPanel(panels[0].id);
}

// Build normalizedURL -> Sidebery panelId from a full storage.local dump.
// Primary source: tabsDataCache (live open tabs, exact panelId per tab).
function buildUrlMap(backup) {
  const root = backup && backup.sidebery ? backup.sidebery : backup;
  const map = new Map();

  // tabsDataCache: array (per window) of arrays of {url, panelId, ...}.
  const cache = root && root.tabsDataCache;
  if (Array.isArray(cache)) {
    for (const win of cache) {
      if (!Array.isArray(win)) continue;
      for (const t of win) {
        if (t && t.url && t.panelId) map.set(normalizeUrl(t.url), t.panelId);
      }
    }
  }

  // Fallback: snapshots store {url, panelId} objects nested in arrays.
  const snaps = root && root.snapshots;
  if (Array.isArray(snaps) && snaps.length) {
    const snap = snaps[snaps.length - 1];
    walkForTabs(snap, (t) => {
      if (t.url && t.panelId && !map.has(normalizeUrl(t.url)))
        map.set(normalizeUrl(t.url), t.panelId);
    });
  }
  return map;
}

// Recursively find {url, panelId} objects anywhere in a nested structure.
function walkForTabs(node, cb) {
  if (Array.isArray(node)) {
    for (const x of node) if (x !== -1 && x != null) walkForTabs(x, cb);
  } else if (node && typeof node === 'object') {
    if (node.url) cb(node);
    else for (const v of Object.values(node)) walkForTabs(v, cb);
  }
}

function normalizeUrl(u) {
  if (!u) return '';
  return u.replace(/#.*$/, '').replace(/\/$/, '');
}

// Sidebery backup shapes have changed across versions; probe the known spots.
function extractSideberyPanels(backup) {
  const out = [];
  const root = backup && backup.sidebery ? backup.sidebery : backup;
  let rawPanels =
    (root && root.panels) ||
    (root && root.sidebar && root.sidebar.panels) ||
    (root && root.containers) ||
    null;

  // Object map -> array.
  if (rawPanels && !Array.isArray(rawPanels)) rawPanels = Object.values(rawPanels);
  if (!Array.isArray(rawPanels)) return out;

  for (const p of rawPanels) {
    if (!p || typeof p !== 'object') continue;
    // Keep only tabs panels. Sidebery v5: type 2 = tabs (1 = bookmarks, 3 = history).
    // Older string forms also accepted. Unknown/missing type -> include.
    if (!isTabsPanel(p.type)) continue;
    const name = p.name || p.title || p.id;
    const icon = sideberyIcon(p);
    out.push({ sideberyId: p.id, name, icon, color: sideberyColor(p) });
  }
  return out;
}

// Sidebery colors panels with Firefox container color names; map to hex.
function sideberyColor(p) {
  const map = {
    blue: '#37adff', turquoise: '#00c79a', green: '#51cd00',
    yellow: '#ffcb00', orange: '#ff9f00', red: '#ff613d',
    pink: '#ff4bda', purple: '#af51f5'
  };
  return (p.color && map[p.color]) || null;
}

function isTabsPanel(type) {
  if (type == null) return true;
  if (typeof type === 'number') return type === 2;
  return ['tabs', 'tab', 'TabsPanel'].includes(type);
}

function sideberyIcon(p) {
  // Sidebery stores an iconSVG name (e.g. "icon_books"); map common ones to emoji.
  const map = {
    'icon_tabs': '🗂️', 'icon_book': '📖', 'icon_books': '📚',
    'icon_edu': '🎓', 'icon_flask': '🧪', 'icon_gamepad': '🎮',
    'icon_code': '💻', 'icon_cog': '⚙️', 'icon_settings': '⚙️',
    'icon_star': '⭐', 'icon_circle': '⚪', 'icon_play': '▶️',
    'icon_mail': '✉️', 'icon_person': '👤', 'icon_global': '🌐',
    'icon_clock': '🕒', 'icon_cart': '🛒', 'icon_dollar': '💲',
    'icon_fence': '🚧', 'icon_fingerprint': '🔎', 'icon_food': '🍔',
    'icon_fox': '🦊', 'icon_pet': '🐾', 'icon_tree': '🌳',
    'icon_vacation': '🏖️', 'vacation': '🏖️'
  };
  const key = p.iconSVG || p.icon;
  if (p.iconEmoji) return p.iconEmoji;
  if (key && map[key]) return map[key];
  return '📄';
}

// --- Snapshots ------------------------------------------------------------

const DEFAULT_SNAPSHOT_PERIOD = 1; // hours
const DEFAULT_MAX_SNAPSHOTS = 10;
const ALARM_NAME = 'houdini-snapshot';

async function getSnapshotSettings() {
  const data = await browser.storage.local.get(['snapshotPeriod', 'maxSnapshots']);
  return {
    period: data.snapshotPeriod ?? DEFAULT_SNAPSHOT_PERIOD,
    maxSnapshots: data.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS
  };
}

// Serialize current panels + per-tab assignments (URL-keyed). Shared by
// snapshots and the native backup export.
async function captureState() {
  const { panels, activePanel } = await getPanels();
  const tabs = await browser.tabs.query({});
  const groupsOn = tabGroupsSupported();
  const liveGroups = await liveGroupsByTab();
  const tabAssignments = [];
  for (const tab of tabs) {
    const panelId = await browser.sessions.getTabValue(tab.id, 'panel');
    if (!panelId) continue;
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;

    // Native group ids are per-session, so a raw groupId is worthless after a
    // browser restart. Store the group's identity (title/color/collapsed) plus
    // a snapshot-local key that clusters the tabs sharing it. Visible tabs read
    // it live; hidden (non-active-panel) tabs carry it in their savedGroup value.
    let group = null;
    if (groupsOn) {
      const g = liveGroups.get(tab.id);
      if (g) group = { key: g.key, title: g.title, color: g.color, collapsed: g.collapsed };
      if (!group) {
        const saved = await browser.sessions.getTabValue(tab.id, 'savedGroup');
        if (saved) group = { key: saved.groupId, title: saved.title || '', color: saved.color || '', collapsed: saved.collapsed === true };
      }
    }

    // `pinned` records pin *intent*, not the live native flag: a per-panel pin
    // sitting in a non-active panel is natively unpinned (switchPanel unpins it
    // before hiding), and capturing that raw false would make a restore drop the
    // pin entirely.
    const pinned = tab.pinned === true || panelPinned;

    tabAssignments.push({ url: normalizeUrl(tab.url), panelId, title: tab.title || '', pinned, panelPinned, group });
  }
  return {
    timestamp: Date.now(),
    panels: JSON.parse(JSON.stringify(panels)),
    activePanel,
    tabAssignments
  };
}

async function takeSnapshot() {
  const { maxSnapshots } = await getSnapshotSettings();
  const snapshot = await captureState();

  const data = await browser.storage.local.get('snapshots');
  let snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  snapshots.push(snapshot);
  if (snapshots.length > maxSnapshots) snapshots = snapshots.slice(snapshots.length - maxSnapshots);
  await browser.storage.local.set({ snapshots, lastSnapshotTime: snapshot.timestamp });
  return { ok: true, snapshot };
}

// Bring one surviving tab's pin/group state in line with its snapshot entry,
// leaving the final switchPanel to do the actual show/hide/pin/group. Native
// pin is cleared for anything that isn't a global pin: switchPanel reads a
// pinned-but-unflagged tab as a global pin and would never touch it, so a
// stale native pin has to go before the switch. Per-panel pins and groups are
// recorded as session values (panelPinned / savedGroup) that switchPanel and
// restoreGroups consume.
async function reconcileTabState(tab, entry) {
  // Snapshots written before pin/group capture existed say nothing about either.
  // Leaving those tabs alone beats wiping state the snapshot never recorded.
  if (entry.hasGroupInfo && tabGroupsSupported()) {
    // Drop any live native group and stale saved value, then record the wanted
    // group so switchPanel/restoreGroups can rebuild it from a clean slate.
    if (tab.groupId != null && tab.groupId !== -1) {
      try { await browser.tabs.ungroup(tab.id); } catch {}
    }
    if (entry.group) {
      await browser.sessions.setTabValue(tab.id, 'savedGroup', { groupId: entry.group.key, title: entry.group.title, color: entry.group.color, collapsed: entry.group.collapsed });
    } else {
      await browser.sessions.removeTabValue(tab.id, 'savedGroup');
    }
  }

  if (!entry.hasPinInfo) return;

  const desiredGlobal = entry.pinned && !entry.panelPinned;

  if (entry.pinned && entry.panelPinned) {
    await browser.sessions.setTabValue(tab.id, 'panelPinned', true);
  } else {
    await browser.sessions.removeTabValue(tab.id, 'panelPinned');
  }

  if (desiredGlobal) {
    if (!tab.pinned) { try { await browser.tabs.update(tab.id, { pinned: true }); } catch {} }
  } else if (tab.pinned) {
    // Houdini's own unpin: keep the panelPinned flag just written above, which
    // the onUpdated pinned-watcher would otherwise clear as a manual unpin.
    markSelfUnpin(tab.id);
    try { await browser.tabs.update(tab.id, { pinned: false }); } catch {}
  }
}

// Restore a captured state: replace panels, re-tag tabs to match (reopen tabs
// closed since, close tabs opened since). Shared by rollback and import.
async function applySnapshot(snapshot) {
  await savePanels(snapshot.panels);
  // Last-active-tab memory and trim marks are about this session's tab ids;
  // stale after a restore re-tags and reopens tabs.
  await browser.storage.local.set({ activePanel: snapshot.activePanel, lastActiveTab: {}, trimmedAt: {} });

  const validIds = new Set(snapshot.panels.map(p => p.id));
  const fallback = snapshot.activePanel;

  // Working list of snapshot entries; consumed as current tabs are matched.
  // hasPinInfo/hasGroupInfo mark what this snapshot actually knows: entries
  // from before those fields existed must not be read as "unpinned, ungrouped".
  const snapLeft = snapshot.tabAssignments.map(a => ({
    url: a.url,
    title: a.title || '',
    panelId: validIds.has(a.panelId) ? a.panelId : fallback,
    pinned: a.pinned === true,
    panelPinned: a.panelPinned === true,
    group: a.group || null,
    hasPinInfo: 'pinned' in a || 'panelPinned' in a,
    hasGroupInfo: 'group' in a
  }));

  const currentTabs = await browser.tabs.query({});
  const toClose = [];
  const toRetag = []; // { tab, entry }

  // Tabs are matched to entries by URL, which several tabs can share (the same
  // page open in two panels, a pile of new-tab pages). Match same-panel tabs
  // first so duplicates stay in the panel they're already in instead of being
  // handed out in window order, which shuffles them between panels.
  const panelOf = new Map();
  for (const tab of currentTabs) {
    panelOf.set(tab.id, await browser.sessions.getTabValue(tab.id, 'panel'));
  }

  const take = (tab, samePanelOnly) => {
    const normalUrl = normalizeUrl(tab.url);
    const idx = snapLeft.findIndex(a =>
      a.url === normalUrl && (!samePanelOnly || a.panelId === panelOf.get(tab.id)));
    if (idx === -1) return false;
    toRetag.push({ tab, entry: snapLeft[idx] });
    snapLeft.splice(idx, 1);
    return true;
  };

  const unmatched = currentTabs.filter(tab => !take(tab, true));
  for (const tab of unmatched) {
    if (!take(tab, false)) toClose.push(tab);
  }

  // Remaining snapLeft entries have no current tab -> reopen (http/https only).
  const toOpen = snapLeft.filter(a => /^https?:\/\//.test(a.url));

  // Surviving tabs: re-tag to their snapshot panel, then reconcile pin/group
  // state so a rollback also undoes pins and grouping, not just panel moves.
  // `intended` is the restore's own record of where each tab belongs, checked
  // again at the end: any later write that drags a tab elsewhere gets repaired.
  const intended = new Map();
  for (const { tab, entry } of toRetag) {
    await browser.sessions.setTabValue(tab.id, 'panel', entry.panelId);
    intended.set(tab.id, entry.panelId);
    await reconcileTabState(tab, entry);
  }

  // Open missing tabs.
  // they load lazily on first focus to avoid OOM.
  const opened = [];
  for (const { url, panelId, title, pinned, panelPinned, group } of toOpen) {
    let t;
    const cookieStoreId = await containerForPanel(panelId);
    const containerOpt = cookieStoreId ? { cookieStoreId } : {};
    // Hold off the onCreated listener across create *and* tagging: it would
    // otherwise claim the tab for the active panel, container-swap included.
    beginSelfCreate();
    try {
      try {
        // title must be non-empty or older Firefox silently drops the discarded
        // flag and loads the page; fall back to the URL as the label.
        t = await browser.tabs.create({ url, active: false, discarded: true, title: title || url, ...containerOpt });
      } catch {
        // Some URLs can't be created discarded (e.g. title mismatch); fall back.
        t = await browser.tabs.create({ url, active: false, ...containerOpt });
      }
      markSelfTagged(t.id); // panelId here is the snapshot's, not necessarily the active panel
      await browser.sessions.setTabValue(t.id, 'panel', panelId);
      intended.set(t.id, panelId);
    } finally {
      endSelfCreate();
    }

    // Reapply the pin/group state the snapshot carried. A tab is either pinned
    // or grouped, never both, so these branches are exclusive.
    if (pinned && panelPinned) {
      // Per-panel pin: the session flag is the durable truth; the closing
      // switchPanel pins the native tab if this is the active panel, and the
      // pin is applied later when the user first opens the panel otherwise.
      await browser.sessions.setTabValue(t.id, 'panelPinned', true);
    } else if (pinned) {
      // Global pin: lives in every panel and switchPanel never touches it, so
      // pin the native tab here.
      try { await browser.tabs.update(t.id, { pinned: true }); } catch {}
    } else if (group) {
      // Store group intent as a savedGroup value. The closing switchPanel call
      // rebuilds real groups for the active panel via restoreGroups; other
      // panels rebuild lazily the first time they're shown.
      await browser.sessions.setTabValue(t.id, 'savedGroup', { groupId: group.key, title: group.title, color: group.color, collapsed: group.collapsed });
    }

    opened.push(t);
  }

  // Guarantee at least one tab stays open before we remove anything.
  if (toClose.length === currentTabs.length && toRetag.length === 0 && opened.length === 0) {
    const t = await createTabForPanel(fallback, { active: true });
    opened.push(t);
  }

  // If the active tab is being closed, focus something that will survive.
  const activeTab = currentTabs.find(t => t.active);
  if (activeTab && toClose.some(t => t.id === activeTab.id)) {
    const safeId = toRetag.length ? toRetag[0].tab.id : (opened.length ? opened[0].id : null);
    if (safeId) await browser.tabs.update(safeId, { active: true });
  }

  if (toClose.length > 0) await browser.tabs.remove(toClose.map(t => t.id));

  await switchPanel(snapshot.activePanel);
  await applyVisibilityInOtherWindows(snapshot.activePanel);

  // Tab tagging is spread across listeners that also fire during a restore, and
  // a late write from one of them lands after the restore's own. Compare every
  // tab against what this restore decided and put back anything that moved,
  // then redo the show/hide with the corrected tags.
  let drifted = 0;
  for (const [tabId, panelId] of intended) {
    let current;
    try { current = await browser.sessions.getTabValue(tabId, 'panel'); }
    catch { continue; } // tab is gone
    if (current === panelId) continue;
    await browser.sessions.setTabValue(tabId, 'panel', panelId);
    drifted++;
  }
  if (drifted > 0) {
    await switchPanel(snapshot.activePanel);
    await applyVisibilityInOtherWindows(snapshot.activePanel);
  }

  // Report what the snapshot asked for against what the browser ended up with,
  // so a restore that silently drops groups or pins is visible instead of being
  // reported as a plain success.
  const wantedGroups = new Set();
  const panelSpread = new Set();
  let wantedPins = 0, orphaned = 0;
  for (const a of snapshot.tabAssignments) {
    if (a.group && a.group.key != null) wantedGroups.add(a.panelId + '|' + a.group.key);
    if (a.pinned) wantedPins++;
    // Entries pointing at a panel the snapshot doesn't contain are dumped into
    // the active panel — enough of them and the restore looks like it flattened
    // every panel into one.
    if (validIds.has(a.panelId)) panelSpread.add(a.panelId); else orphaned++;
  }
  const diag = await groupDiagnostics();
  return {
    ok: true,
    tabs: toRetag.length + opened.length,
    retagged: toRetag.length,
    reopened: opened.length,
    drifted,
    closed: toClose.length,
    groupsWanted: wantedGroups.size,
    groupsNow: diag.nativeGroups + diag.parkedGroups,
    pinsWanted: wantedPins,
    pinsNow: await countPinned(),
    panelsUsed: panelSpread.size,
    panelsTotal: snapshot.panels.length,
    orphaned,
    visibility: await visibilityAudit(snapshot.activePanel)
  };
}

// Which tabs ended up visible when they should not be, and why Firefox would
// have refused to hide them. Panel assignment can be perfectly restored and the
// browser still show every tab at once, which looks exactly like a restore that
// dumped all tabs into one panel.
async function visibilityAudit(targetPanel) {
  const out = { shouldHide: 0, stillVisible: 0, becauseGrouped: 0, becausePinned: 0, becauseActive: 0, unexplained: 0, windows: 0 };
  const live = await liveGroupsByTab();
  const tabs = await browser.tabs.query({});
  out.windows = new Set(tabs.map(t => t.windowId)).size;

  for (const tab of tabs) {
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
    if (tab.pinned && !panelPinned) continue; // global pin: belongs everywhere
    const p = await browser.sessions.getTabValue(tab.id, 'panel');
    if (p === targetPanel) continue;

    out.shouldHide++;
    if (tab.hidden) continue;
    out.stillVisible++;
    if (live.has(tab.id)) out.becauseGrouped++;
    else if (tab.pinned) out.becausePinned++;
    else if (tab.active) out.becauseActive++;
    else out.unexplained++;   // nothing stopped the hide — tabs.hide() itself did nothing
  }
  return out;
}

// Tabs Houdini considers pinned: natively pinned, or flagged for a panel that
// isn't showing right now.
async function countPinned() {
  let n = 0;
  for (const tab of await browser.tabs.query({})) {
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
    if (tab.pinned || panelPinned) n++;
  }
  return n;
}

// switchPanel only reshuffles the window in front of the user, but a restore
// re-tags tabs in every window — without this, tabs in a second window keep
// whatever visibility they happened to have and the restored panel division
// only looks right in one window.
async function applyVisibilityInOtherWindows(targetPanel) {
  const currentWinTabs = await browser.tabs.query({ currentWindow: true });
  const currentWinId = currentWinTabs.length ? currentWinTabs[0].windowId : null;

  const byWindow = new Map();
  for (const tab of await browser.tabs.query({})) {
    if (tab.windowId === currentWinId) continue;
    if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
    byWindow.get(tab.windowId).push(tab);
  }

  for (const [, winTabs] of byWindow) {
    const toShow = [], toPin = [], toHide = [];
    for (const tab of winTabs) {
      const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
      if (tab.pinned && !panelPinned) continue; // global pin: visible in every panel

      const p = await browser.sessions.getTabValue(tab.id, 'panel');
      if (p === targetPanel) {
        toShow.push(tab.id);
        if (panelPinned && !tab.pinned) toPin.push(tab.id);
      } else if (!tab.active) {
        // Firefox refuses to hide a window's active tab, so leave that one be.
        if (tab.pinned) {
          markSelfUnpin(tab.id);
          try { await browser.tabs.update(tab.id, { pinned: false }); } catch {}
        }
        toHide.push(tab.id);
      }
    }
    if (toShow.length > 0) {
      await browser.tabs.show(toShow);
      await restoreGroups(toShow);
      for (const id of toPin) {
        try { await browser.tabs.update(id, { pinned: true }); } catch {}
      }
    }
    if (toHide.length > 0) {
      await saveAndUngroup(toHide, winTabs);
      await browser.tabs.hide(toHide);
    }
  }
}

async function rollbackSnapshot(index) {
  const data = await browser.storage.local.get('snapshots');
  const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  const snapshot = snapshots[index];
  if (!snapshot) return { ok: false, error: 'Snapshot not found.' };
  return applySnapshot(snapshot);
}

async function deleteSnapshot(index) {
  const data = await browser.storage.local.get('snapshots');
  let snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  if (index < 0 || index >= snapshots.length) return { ok: false, error: 'Snapshot not found.' };
  snapshots.splice(index, 1);
  await browser.storage.local.set({ snapshots });
  return { ok: true };
}

// --- Native backup --------------------------------------------------------

// Houdini's own export: same shape as a snapshot, marked so import can tell it
// apart from a Sidebery dump.
async function exportData() {
  return { houdiniBackup: 1, ...(await captureState()) };
}

// Restore a Houdini backup file (replaces panels, re-tags tabs).
async function importData(data) {
  if (!data || !Array.isArray(data.panels) || !Array.isArray(data.tabAssignments)) {
    return { ok: false, error: 'Not a Houdini backup file.' };
  }
  if (data.panels.length === 0) return { ok: false, error: 'Backup has no panels.' };
  await applySnapshot({
    panels: data.panels,
    activePanel: data.activePanel || data.panels[0].id,
    tabAssignments: data.tabAssignments
  });
  return { ok: true, panels: data.panels.length, tabs: data.tabAssignments.length };
}

async function updateSnapshotSettings(period, maxSnapshots) {
  const updates = {};
  if (period != null) updates.snapshotPeriod = Math.max(1, parseInt(period) || DEFAULT_SNAPSHOT_PERIOD);
  if (maxSnapshots != null) updates.maxSnapshots = Math.max(1, parseInt(maxSnapshots) || DEFAULT_MAX_SNAPSHOTS);
  await browser.storage.local.set(updates);
  await resetSnapshotAlarm();
}

// A single long alarm is unreliable for periods like 24h: alarms die on
// browser restart and their countdown pauses during OS suspend. Instead a
// short heartbeat alarm ticks and the wall clock decides: snapshot when
// Date.now() - lastSnapshotTime exceeds the period.
const HEARTBEAT_MINUTES = 15;

async function checkSnapshotDue() {
  const { period } = await getSnapshotSettings();
  const { lastSnapshotTime } = await browser.storage.local.get('lastSnapshotTime');
  const elapsed = Date.now() - (lastSnapshotTime ?? 0);
  if (elapsed >= period * 60 * 60 * 1000) await takeSnapshot();
}

function scheduleSnapshotAlarm() {
  // First tick after 1 minute so session restore settles before an
  // overdue snapshot is captured.
  browser.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: HEARTBEAT_MINUTES });
}

// Only creates the alarm if it doesn't already exist: the background page
// restarts whenever an alarm wakes it, and recreating the alarm on every
// wake would reset the tick cycle each time.
async function initSnapshotAlarm() {
  const existing = await browser.alarms.get(ALARM_NAME);
  if (!existing) scheduleSnapshotAlarm();
}

// Called when settings change. The heartbeat itself doesn't depend on the
// period (checkSnapshotDue reads it live), but a fresh tick makes a
// shortened period take effect within a minute instead of a full heartbeat.
async function resetSnapshotAlarm() {
  await browser.alarms.clear(ALARM_NAME);
  scheduleSnapshotAlarm();
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) checkSnapshotDue();
  else if (alarm.name === UNLOAD_ALARM) unloadDuePanels().catch(() => {});
});

// --- Keyboard shortcuts ---------------------------------------------------

// Switch to the panel `dir` steps from the active one (wraps around).
async function cyclePanel(dir) {
  const { panels, activePanel } = await getPanels();
  if (panels.length < 2) return;
  const i = panels.findIndex(p => p.id === activePanel);
  const next = panels[(i + dir + panels.length) % panels.length];
  if (next) await switchPanel(next.id);
}

async function switchPanelByIndex(idx) {
  const { panels } = await getPanels();
  if (panels[idx]) await switchPanel(panels[idx].id);
}

// Flash a short-lived badge on the toolbar button to confirm a background
// action the user can't otherwise see happened. Best-effort: the badge clears
// itself, but the event page may unload before the timer fires.
async function flashBadge(text) {
  if (!browser.action || !browser.action.setBadgeText) return;
  try {
    await browser.action.setBadgeBackgroundColor({ color: '#3b82f6' });
    await browser.action.setBadgeText({ text });
    setTimeout(() => { try { browser.action.setBadgeText({ text: '' }); } catch {} }, 1500);
  } catch {}
}

if (browser.commands) {
  browser.commands.onCommand.addListener((cmd) => {
    if (cmd === 'next-panel') return cyclePanel(1);
    if (cmd === 'prev-panel') return cyclePanel(-1);
    if (cmd === 'take-snapshot') return takeSnapshot().then(() => flashBadge('✓')).catch(() => {});
    const m = /^switch-panel-(\d+)$/.exec(cmd);
    if (m) return switchPanelByIndex(parseInt(m[1], 10) - 1);
  });
}

// --- Move tab to panel (right-click menu) ---------------------------------

// Re-tag one tab into another panel, then fix visibility in its window.
async function moveTabsToPanel(tabIds, panelId) {
  const { panels, activePanel } = await getPanels();
  if (!panels.some(p => p.id === panelId)) return;

  const winTabs = await browser.tabs.query({ currentWindow: true });

  // Expand selection: if any selected tab is in a native tab group,
  // include all other members of that group.
  const tabIdSet = new Set(tabIds);
  const groupIds = new Set();
  for (const t of winTabs) {
    if (tabIdSet.has(t.id) && t.groupId != null && t.groupId !== -1) {
      groupIds.add(t.groupId);
    }
  }
  for (const t of winTabs) {
    if (t.groupId != null && groupIds.has(t.groupId)) tabIdSet.add(t.id);
  }
  const expandedIds = [...tabIdSet];

  await Promise.all(expandedIds.map(id => browser.sessions.setTabValue(id, 'panel', panelId)));
  await forgetTrim([panelId]); // new tabs there: plan it again

  if (panelId === activePanel) {
    await browser.tabs.show(expandedIds);
    await restoreGroups(expandedIds);
    // Re-pin any per-panel pins that now belong to the visible panel.
    for (const id of expandedIds) {
      const t = winTabs.find(x => x.id === id);
      const panelPinned = (await browser.sessions.getTabValue(id, 'panelPinned')) === true;
      if (panelPinned && t && !t.pinned) {
        try { await browser.tabs.update(id, { pinned: true }); } catch {}
      }
    }
  } else {
    // If the active tab is being moved, focus a tab staying in current panel.
    const activeMoved = winTabs.find(t => t.active && tabIdSet.has(t.id));
    if (activeMoved) {
      let target = null;
      for (const t of winTabs) {
        if (tabIdSet.has(t.id)) continue;
        const p = await browser.sessions.getTabValue(t.id, 'panel');
        if (p === activePanel) { target = t.id; break; }
      }
      if (target == null) {
        await createTabForPanel(activePanel, { active: true });
      } else {
        await browser.tabs.update(target, { active: true });
      }
    }
    // Global pins live in every panel and can't be hidden; per-panel pins must be
    // unpinned before hiding. Build the hide set accordingly.
    const hideIds = [];
    for (const id of expandedIds) {
      const t = winTabs.find(x => x.id === id);
      const panelPinned = (await browser.sessions.getTabValue(id, 'panelPinned')) === true;
      if (t && t.pinned && !panelPinned) continue; // global pin: keep it visible
      if (t && t.pinned && panelPinned) {
        try { await browser.tabs.update(id, { pinned: false }); } catch {}
      }
      hideIds.push(id);
    }
    // Dissolve groups before hiding — tabs.hide() cannot hide grouped tabs.
    await saveAndUngroup(hideIds, winTabs);
    await browser.tabs.hide(hideIds);
  }

  notifyChanged();
}

// Toggle whether a tab is pinned to the currently active panel. A per-panel pin
// renders as a native pinned tab only while its panel is active; other panels
// unpin + hide it. Native pins without this flag are treated as global.
async function togglePanelPin(tab) {
  if (!tab) return;
  const { activePanel } = await getPanels();
  const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
  if (panelPinned) {
    // Clear the flag first so the pinned-change listener treats this as our own
    // unpin, not a manual one.
    await browser.sessions.removeTabValue(tab.id, 'panelPinned');
    try { await browser.tabs.update(tab.id, { pinned: false }); } catch {}
  } else {
    // Pin it to the panel you're looking at. Pinning ejects the tab from any
    // native group automatically.
    await browser.sessions.setTabValue(tab.id, 'panel', activePanel);
    await browser.sessions.setTabValue(tab.id, 'panelPinned', true);
    try { await browser.tabs.update(tab.id, { pinned: true }); } catch {}
  }
  notifyChanged();
}

const TAB_MENU_PARENT = 'houdini-move-parent';

// Rebuild the tab context menu's panel submenu from the current panel list.
async function rebuildTabMenu() {
  if (!browser.menus) return;
  await browser.menus.removeAll();

  browser.menus.create({
    id: TAB_MENU_PARENT,
    title: 'Move to panel',
    contexts: ['tab']
  });

  const { panels } = await getPanels();
  for (const p of panels) {
    browser.menus.create({
      id: 'houdini-move:' + p.id,
      parentId: TAB_MENU_PARENT,
      title: `${p.icon || '📄'}  ${p.name}`,
      contexts: ['tab']
    });
  }

  // Toggle a per-panel pin on the right-clicked tab. Title is corrected to
  // reflect the tab's current state in menus.onShown below.
  browser.menus.create({
    id: 'houdini-pin-toggle',
    title: 'Pin on this panel',
    contexts: ['tab']
  });

  // Exempt the right-clicked tab from its panel's memory profile. The check
  // mark is synced to the tab's current state in menus.onShown below.
  browser.menus.create({
    id: 'houdini-keep-loaded',
    type: 'checkbox',
    title: 'Keep loaded when panel is hidden',
    checked: false,
    contexts: ['tab']
  });
}

if (browser.menus) {
  browser.menus.onClicked.addListener(async (info, tab) => {
    if (!tab || typeof info.menuItemId !== 'string') return;

    if (info.menuItemId === 'houdini-pin-toggle') {
      togglePanelPin(tab);
      return;
    }

    if (info.menuItemId === 'houdini-keep-loaded') {
      setKeepLoaded(tab.id, info.checked === true);
      return;
    }

    if (!info.menuItemId.startsWith('houdini-move:')) return;
    const panelId = info.menuItemId.slice('houdini-move:'.length);

    // A Firefox multi-selection is the set of highlighted tabs; query it live
    // rather than trusting info.selectedTabIds, which isn't reliably populated
    // on a submenu click. Only bulk-move when the right-clicked tab is part of
    // the selection — right-clicking a tab outside it should move just that one.
    let tabIds = [tab.id];
    try {
      const highlighted = await browser.tabs.query({ windowId: tab.windowId, highlighted: true });
      const ids = highlighted.map(t => t.id);
      if (ids.length > 1 && ids.includes(tab.id)) {
        tabIds = ids;
      } else if (Array.isArray(info.selectedTabIds) && info.selectedTabIds.length > 1 && info.selectedTabIds.includes(tab.id)) {
        tabIds = info.selectedTabIds;
      }
    } catch {}

    moveTabsToPanel(tabIds, panelId);
  });

  // Correct the pin-toggle label and keep-loaded check to match the
  // right-clicked tab's current state.
  if (browser.menus.onShown) {
    browser.menus.onShown.addListener(async (info, tab) => {
      if (!tab || !Array.isArray(info.contexts) || !info.contexts.includes('tab')) return;
      const [panelPinned, keepLoaded] = await Promise.all([
        browser.sessions.getTabValue(tab.id, 'panelPinned'),
        browser.sessions.getTabValue(tab.id, 'keepLoaded')
      ]);
      browser.menus.update('houdini-pin-toggle', {
        title: panelPinned === true ? 'Unpin from this panel' : 'Pin on this panel'
      });
      browser.menus.update('houdini-keep-loaded', { checked: keepLoaded === true });
      browser.menus.refresh();
    });
  }
}

// --- wiring ---------------------------------------------------------------

function notifyChanged() {
  browser.runtime.sendMessage({ type: 'houdini:changed' }).catch(() => {});
}

// --- Tab grouping ---------------------------------------------------------

// True only if this Firefox exposes the WebExtension tab-groups API.
function tabGroupsSupported() {
  return !!(browser.tabs && browser.tabs.group && browser.tabGroups);
}

// tabId -> group identity, for every tab sitting in a native group right now.
// Read through tabGroups.query instead of each tab's own `groupId`, which the
// API marks optional: a build that leaves it off would make every tab look
// ungrouped and quietly strip grouping out of every snapshot. Falls back to
// per-tab groupId if the group query comes up empty.
async function liveGroupsByTab() {
  const map = new Map();
  if (!tabGroupsSupported()) return map;

  let groups = [];
  try { groups = await browser.tabGroups.query({}); } catch {}
  for (const g of groups) {
    let members = [];
    try { members = await browser.tabs.query({ groupId: g.id }); } catch { continue; }
    // One shared identity object per group: `key` is what clusters a group's
    // tabs back together on restore.
    const identity = { gid: g.id, key: 'live:' + g.id, title: g.title || '', color: g.color || '', collapsed: g.collapsed === true };
    for (const m of members) map.set(m.id, identity);
  }
  if (map.size > 0) return map;

  for (const tab of await browser.tabs.query({})) {
    const gid = (tab.groupId != null && tab.groupId !== -1) ? tab.groupId : null;
    if (gid == null) continue;
    let title = '', color = '', collapsed = false;
    try { const g = await browser.tabGroups.get(gid); title = g.title || ''; color = g.color || ''; collapsed = g.collapsed === true; } catch {}
    map.set(tab.id, { gid, key: 'live:' + gid, title, color, collapsed });
  }
  return map;
}

// browser.tabs.hide() silently skips tabs that are inside a native tab group.
// Before hiding, dissolve groups whose every member is being hidden; persist
// group metadata in session storage so they can be reconstructed on show.
async function saveAndUngroup(tabIdArray, allWinTabs) {
  if (!tabGroupsSupported()) return;
  const hideSet = new Set(tabIdArray);

  // Group membership via tabGroups, with each tab's own (optional) groupId as
  // the fallback — same reason as liveGroupsByTab: a tab that looks ungrouped
  // never gets dissolved, and tabs.hide() then silently refuses to hide it.
  const live = await liveGroupsByTab();
  const gidOf = (t) => {
    const g = live.get(t.id);
    if (g) return g.gid;
    return (t.groupId != null && t.groupId !== -1) ? t.groupId : null;
  };

  const meta = new Map(); // groupId -> { title, color, collapsed, memberIds[] }
  for (const t of allWinTabs) {
    const gid = gidOf(t);
    if (gid == null || !hideSet.has(t.id)) continue;
    if (!meta.has(gid)) {
      const known = live.get(t.id);
      meta.set(gid, {
        title: known ? known.title : '',
        color: known ? known.color : '',
        collapsed: known ? known.collapsed : false,
        memberIds: []
      });
    }
    meta.get(gid).memberIds.push(t.id);
  }
  for (const [gid, info] of meta) {
    // Skip groups that straddle panels — don't dissolve groups with visible members.
    const allMembers = allWinTabs.filter(t => gidOf(t) === gid).map(t => t.id);
    if (!allMembers.every(id => hideSet.has(id))) continue;
    try {
      const g = await browser.tabGroups.get(gid);
      info.title = g.title || '';
      info.color = g.color || '';
      info.collapsed = g.collapsed || false;
    } catch {}
    // Key the saved group by a fresh id, not the native one: native group ids
    // only live for the session, so a group hidden before a restart and one
    // created after it can end up sharing an id — and restoreGroups would then
    // rebuild both as a single merged group.
    const key = 'saved:' + uid();
    for (const tid of info.memberIds) {
      await browser.sessions.setTabValue(tid, 'savedGroup', { groupId: key, title: info.title, color: info.color, collapsed: info.collapsed });
    }
    try { await browser.tabs.ungroup(info.memberIds); } catch {}
  }
}

// After showing tabs, rebuild any groups that were dissolved by saveAndUngroup.
async function restoreGroups(tabIdArray) {
  if (!tabGroupsSupported()) return;
  const byOriginGroup = new Map(); // original groupId -> { title, color, tabIds[] }
  for (const tid of tabIdArray) {
    const saved = await browser.sessions.getTabValue(tid, 'savedGroup');
    if (!saved) continue;
    if (!byOriginGroup.has(saved.groupId))
      byOriginGroup.set(saved.groupId, { title: saved.title, color: saved.color, collapsed: saved.collapsed === true, tabIds: [] });
    byOriginGroup.get(saved.groupId).tabIds.push(tid);
  }
  for (const [, info] of byOriginGroup) {
    let newGid;
    const grouped = [];
    try {
      newGid = await browser.tabs.group({ tabIds: info.tabIds });
      grouped.push(...info.tabIds);
    } catch {
      // One tab Firefox won't group (a still-loading restored tab, a tab that
      // got pinned meanwhile) rejects the whole call. Rebuild the group from
      // whatever does work rather than losing it for every member.
      for (const tid of info.tabIds) {
        try {
          newGid = await browser.tabs.group(newGid == null ? { tabIds: tid } : { groupId: newGid, tabIds: tid });
          grouped.push(tid);
        } catch {}
      }
      if (newGid == null) continue; // keep savedGroup so the next show can retry
    }
    // Only now is the group real; dropping the saved values earlier would lose
    // the group for good if the calls above threw.
    for (const tid of grouped) {
      await browser.sessions.removeTabValue(tid, 'savedGroup');
    }
    try {
      if (info.title || info.color) await browser.tabGroups.update(newGid, { title: info.title, color: info.color });
    } catch {
      // An unknown color (e.g. from an older snapshot) rejects the whole update;
      // keep the group and at least set the title.
      try { await browser.tabGroups.update(newGid, { title: info.title }); } catch {}
    }
    // Restore collapsed state last. Firefox refuses to collapse a group that
    // holds the active tab, so this is best-effort and may no-op for the
    // panel's focused group.
    if (info.collapsed) {
      try { await browser.tabGroups.update(newGid, { collapsed: true }); } catch {}
    }
  }
}

// What grouping Houdini can actually see right now, to compare against what a
// snapshot recorded: native groups Firefox reports, plus the groups parked in
// session storage for tabs sitting in non-active panels. A snapshot should list
// the sum of the two — anything less means capture is losing groups.
async function groupDiagnostics() {
  const out = { supported: tabGroupsSupported(), nativeGroups: 0, nativeTabs: 0, parkedGroups: 0, parkedTabs: 0, untracked: 0 };
  if (!out.supported) return out;

  const live = await liveGroupsByTab();
  out.nativeTabs = live.size;
  out.nativeGroups = new Set([...live.values()].map(g => g.key)).size;

  const parked = new Set();
  for (const tab of await browser.tabs.query({})) {
    if (live.has(tab.id)) continue;
    const saved = await browser.sessions.getTabValue(tab.id, 'savedGroup');
    if (!saved) continue;
    const panelId = await browser.sessions.getTabValue(tab.id, 'panel');
    parked.add(panelId + '|' + saved.groupId);
    out.parkedTabs++;
    // A parked tab that is still visible was never really dissolved — Firefox
    // refuses to hide grouped tabs, so this is a tab stuck in the wrong panel.
    if (!tab.hidden && !tab.active) out.untracked++;
  }
  out.parkedGroups = parked.size;
  return out;
}

async function getGroupSubtabs() {
  const d = await browser.storage.local.get('groupSubtabs');
  return d.groupSubtabs === true;
}

// Put a freshly opened sub-tab into its opener's group (one level, flattened).
// If the opener isn't grouped yet, start a group from [opener, child].
async function groupSubtab(tab) {
  if (!tabGroupsSupported()) return;
  if (tab.openerTabId == null) return;
  let opener;
  try { opener = await browser.tabs.get(tab.openerTabId); }
  catch { return; } // opener already gone
  if (opener.windowId !== tab.windowId) return;

  // Stay within one panel: skip if opener belongs to a different panel.
  const childPanel = await browser.sessions.getTabValue(tab.id, 'panel');
  const openerPanel = await browser.sessions.getTabValue(opener.id, 'panel');
  if (childPanel && openerPanel && childPanel !== openerPanel) return;

  try {
    if (opener.groupId != null && opener.groupId !== -1) {
      await browser.tabs.group({ groupId: opener.groupId, tabIds: tab.id });
    } else if (opener.pinned) {
      // Pinned tabs can't join groups; keep opener pinned, group only the child.
      // Reuse the same child-group if this pinned opener already spawned children.
      const storedGid = await browser.sessions.getTabValue(opener.id, 'childGroupId');
      let gid = storedGid;
      if (gid == null) {
        gid = await browser.tabs.group({ tabIds: [tab.id] });
        const title = (opener.title || '').slice(0, 20);
        if (title) await browser.tabGroups.update(gid, { title });
        await browser.sessions.setTabValue(opener.id, 'childGroupId', gid);
      } else {
        await browser.tabs.group({ groupId: gid, tabIds: tab.id });
      }
    } else {
      const gid = await browser.tabs.group({ tabIds: [opener.id, tab.id] });
      const title = (opener.title || '').slice(0, 20);
      if (title) await browser.tabGroups.update(gid, { title });
    }
  } catch { /* grouping is best-effort; ignore failures */ }
}

// Tag every new tab with the currently active panel; steer it into the
// panel's linked container if it didn't already land there; group sub-tabs
// if enabled.
browser.tabs.onCreated.addListener(async (tab) => {
  // Houdini already created and fully tagged this tab itself (for a specific,
  // possibly non-active panel) — don't let the active-panel logic below touch it.
  if (selfTaggedTabs.has(tab.id) || isSelfCreating()) return;

  // Firefox fires onCreated for every tab it restores from the previous
  // session too, each already carrying its old panel tag in session storage
  // (that store survives restarts independently of this listener). Only
  // truly new tabs — no existing tag — should be adopted into the active
  // panel; otherwise every browser restart would reset all tabs to whichever
  // panel happened to be active, wiping panel assignments wholesale.
  const existingPanelId = await browser.sessions.getTabValue(tab.id, 'panel');
  if (existingPanelId != null) return;

  const panelId = activePanelCache || (await getPanels()).activePanel;

  // Private-browsing tabs can't be moved into a regular container, and
  // freshly-restored session tabs shouldn't be thrashed on browser startup.
  if (!tab.incognito && !isStartupSettling()) {
    const cookieStoreId = await containerForPanel(panelId);
    if (cookieStoreId && tab.cookieStoreId !== cookieStoreId) {
      const replacement = await reassignContainer(tab, cookieStoreId);
      // The replacement fires its own onCreated with a matching cookieStoreId,
      // which tags + groups it below — nothing left to do for this original tab.
      if (replacement) return;
    }
  }

  await browser.sessions.setTabValue(tab.id, 'panel', panelId);
  if (await getGroupSubtabs()) await groupSubtab(tab);
});

browser.runtime.onMessage.addListener(async (msg) => {
  switch (msg && msg.cmd) {
    case 'getState': {
      const state = await getPanels();
      state.counts = await panelTabCounts();
      return state;
    }
    case 'switch':       return switchPanel(msg.panelId);
    case 'add':          return addPanel(msg.name, msg.icon, msg.color, msg.containerId);
    case 'update':       return updatePanel(msg.id, msg.name, msg.icon, msg.color, msg.containerId);
    case 'remove':       return removePanel(msg.id);
    case 'reorder':      return reorderPanels(msg.order);
    case 'migrate':      return migrateFromSidebery(msg.backup);
    case 'reset':        return resetAll();
    case 'takeSnapshot': return takeSnapshot();
    case 'rollbackSnapshot': return rollbackSnapshot(msg.index);
    case 'deleteSnapshot':   return deleteSnapshot(msg.index);
    case 'getSnapshots': {
      const snapData = await browser.storage.local.get('snapshots');
      const snapSettings = await getSnapshotSettings();
      return { snapshots: snapData.snapshots || [], ...snapSettings };
    }
    case 'updateSnapshotSettings': return updateSnapshotSettings(msg.period, msg.maxSnapshots);
    case 'getPanels':      return getPanels();
    case 'setPanelMemory': return setPanelMemory(msg.id, msg.memory);
    case 'memoryPreview':  return memoryPreview();
    case 'groupDiagnostics': return groupDiagnostics();
    case 'getGroupSetting': return { enabled: await getGroupSubtabs(), supported: tabGroupsSupported() };
    case 'setGroupSetting': return browser.storage.local.set({ groupSubtabs: msg.enabled === true });
    case 'exportData':   return exportData();
    case 'importData':   return importData(msg.data);
    case 'listPanelTabs': return listPanelTabs(msg.panelId);
    case 'searchTabs':   return searchAllTabs();
    case 'focusTab':     return focusTab(msg.tabId);
    case 'activateTab':  return browser.tabs.update(msg.tabId, { active: true });
    case 'closeTab':     return browser.tabs.remove(msg.tabId);
    case 'newTab': {
      const { activePanel } = await getPanels();
      return createTabForPanel(activePanel, { active: true });
    }
    case 'listContainers': return { supported: containersSupported(), containers: await listContainers() };
    case 'togglePanelPin': {
      const t = await browser.tabs.get(msg.tabId).catch(() => null);
      return togglePanelPin(t);
    }
  }
});

// Every tab in the window, tagged with its panel — for cross-panel search.
async function searchAllTabs() {
  const { panels } = await getPanels();
  const byId = Object.fromEntries(panels.map(p => [p.id, p]));
  const tabs = await browser.tabs.query({ currentWindow: true });
  const out = [];
  for (const tab of tabs) {
    const pid = await browser.sessions.getTabValue(tab.id, 'panel');
    const panel = byId[pid];
    out.push({
      id: tab.id, title: tab.title, url: tab.url, favIconUrl: tab.favIconUrl,
      active: tab.active, panelId: pid,
      panelName: panel ? panel.name : 'Unassigned',
      panelIcon: panel ? (panel.icon || '📄') : '❔'
    });
  }
  return out;
}

// Jump to a tab anywhere: switch to its panel (if hidden) then focus it.
async function focusTab(tabId) {
  const panelId = await browser.sessions.getTabValue(tabId, 'panel');
  const { panels, activePanel } = await getPanels();
  if (panelId && panelId !== activePanel && panels.some(p => p.id === panelId)) {
    await switchPanel(panelId);
  }
  await browser.tabs.update(tabId, { active: true });
}

// Tabs (with title/favicon) belonging to a panel, for the sidebar list.
async function listPanelTabs(panelId) {
  const tabs = await browser.tabs.query({ currentWindow: true });
  const out = [];
  for (const tab of tabs) {
    const p = await browser.sessions.getTabValue(tab.id, 'panel');
    if (p === panelId) {
      out.push({ id: tab.id, title: tab.title, url: tab.url,
                 favIconUrl: tab.favIconUrl, active: tab.active });
    }
  }
  return out;
}

// Keep the sidebar tab list fresh on tab changes.
for (const ev of ['onActivated', 'onUpdated', 'onRemoved', 'onMoved']) {
  if (browser.tabs[ev]) browser.tabs[ev].addListener(() => notifyChanged());
}

// If the user manually unpins a per-panel pin that's visible in the active panel,
// respect it: drop the flag so we don't re-pin it on the next switch. Houdini's
// own unpins are marked (markSelfUnpin) and skipped — a restore unpins a tab that
// is already tagged to the active panel, which the panel check alone wouldn't catch.
browser.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.pinned !== false) return;
  // Our own unpin (leaving a panel, or a restore resetting native pin state):
  // the flag is meant to survive it.
  if (selfUnpinnedTabs.has(tabId)) { selfUnpinnedTabs.delete(tabId); return; }
  const panelPinned = (await browser.sessions.getTabValue(tabId, 'panelPinned')) === true;
  if (!panelPinned) return;
  const { activePanel } = await getPanels();
  const p = await browser.sessions.getTabValue(tabId, 'panel');
  if (p === activePanel) {
    await browser.sessions.removeTabValue(tabId, 'panelPinned');
    notifyChanged();
  }
}, { properties: ['pinned'] });

// On load, reconcile per-panel pins with the active panel. Firefox restores the
// native pinned/hidden state across restarts, which can leave a per-panel pin
// pinned in the wrong panel; fix those here.
async function reconcilePins() {
  const { activePanel } = await getPanels();
  const tabs = await browser.tabs.query({});
  for (const tab of tabs) {
    const panelPinned = (await browser.sessions.getTabValue(tab.id, 'panelPinned')) === true;
    if (!panelPinned) continue;
    const p = await browser.sessions.getTabValue(tab.id, 'panel');
    if (p === activePanel) {
      if (tab.hidden) { try { await browser.tabs.show(tab.id); } catch {} }
      if (!tab.pinned) { try { await browser.tabs.update(tab.id, { pinned: true }); } catch {} }
    } else {
      if (tab.pinned) { try { await browser.tabs.update(tab.id, { pinned: false }); } catch {} }
      if (!tab.hidden && !tab.active) { try { await browser.tabs.hide(tab.id); } catch {} }
    }
  }
}

// Ensure defaults exist on load, then re-apply the active panel's tint (a
// browser restart clears theme.update styling).
getPanels().then(({ panels, activePanel }) => {
  applyPanelTheme(activePanel);
  syncUnloadAlarm(panels).catch(() => {});
});
initSnapshotAlarm();
rebuildTabMenu();
reconcilePins();
