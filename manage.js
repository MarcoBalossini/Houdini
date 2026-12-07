const send = (msg) => browser.runtime.sendMessage(msg);
const out = document.getElementById('result');

function setupDropZone(zone, handler) {
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    handler(await file.text());
  });
}

// --- Glossary scrollspy: highlight the nav link of the section in view ----
(() => {
  const links = [...document.querySelectorAll('nav.toc a')];
  const byId = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
  const targets = [...byId.keys()].map(id => document.getElementById(id)).filter(Boolean);
  if (!targets.length) return;

  let activeId = null;
  const setActive = (id) => {
    if (id === activeId) return;
    activeId = id;
    links.forEach(a => a.classList.remove('active'));
    byId.get(id)?.classList.add('active');
  };

  // The observer only wakes us when a heading crosses the top band; the actual
  // pick is by geometry so short sections (e.g. Appearance) are never skipped:
  // the current section is the last heading whose top sits above the line.
  const pick = () => {
    const line = window.innerHeight * 0.2;
    let current = targets[0].id;
    for (const t of targets) {
      if (t.getBoundingClientRect().top <= line + 1) current = t.id;
      else break;
    }
    setActive(current);
  };

  const spy = new IntersectionObserver(pick, { rootMargin: '0px 0px -80% 0px', threshold: 0 });
  targets.forEach(t => spy.observe(t));
  window.addEventListener('scroll', pick, { passive: true });
  pick();
})();

function showResult(res) {
  if (res && res.ok) {
    out.className = 'ok';
    let txt = `Replaced with ${res.panelsCreated} panel(s); tagged ${res.tabsMatched} tab(s).`;
    if (res.tabUrlsInBackup === 0)
      txt += ' (No tab data in this file — use a full storage dump to tag tabs.)';
    out.textContent = txt;
  } else {
    out.className = 'err';
    out.textContent = (res && res.error) || 'Import failed.';
  }
}

async function doImport(text) {
  if (!confirm('Import will REPLACE all current panels and tab assignments. Continue?')) return;
  let backup;
  try { backup = JSON.parse(text); }
  catch (e) { out.className = 'err'; out.textContent = 'Not valid JSON: ' + e.message; return; }
  showResult(await send({ cmd: 'migrate', backup }));
}

document.getElementById('fileBtn').addEventListener('click', async () => {
  const file = document.getElementById('backupFile').files[0];
  if (!file) { out.className = 'err'; out.textContent = 'Choose a file first.'; return; }
  doImport(await file.text());
});

document.getElementById('textBtn').addEventListener('click', () => {
  const text = document.getElementById('backupText').value.trim();
  if (!text) { out.className = 'err'; out.textContent = 'Paste the dump JSON first.'; return; }
  doImport(text);
});

document.getElementById('resetBtn').addEventListener('click', async () => {
  if (!confirm('Reset to a single default panel and move ALL tabs into it?')) return;
  await send({ cmd: 'reset' });
  out.className = 'ok';
  out.textContent = 'Reset done.';
});

// --- Native backup -------------------------------------------------------

const backupOut = document.getElementById('backupResult');

document.getElementById('exportBtn').addEventListener('click', async () => {
  const data = await send({ cmd: 'exportData' });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `houdini-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  backupOut.className = 'ok';
  backupOut.textContent = `Exported ${data.panels.length} panel(s), ${data.tabAssignments.length} tab(s).`;
});

async function doRestore(text) {
  if (!confirm('Import will REPLACE all current panels and tab assignments. Continue?')) return;
  let data;
  try { data = JSON.parse(text); }
  catch (e) { backupOut.className = 'err'; backupOut.textContent = 'Not valid JSON: ' + e.message; return; }
  const res = await send({ cmd: 'importData', data });
  if (res && res.ok) {
    backupOut.className = 'ok';
    backupOut.textContent = `Restored ${res.panels} panel(s), tagged ${res.tabs} tab(s).`;
  } else {
    backupOut.className = 'err';
    backupOut.textContent = (res && res.error) || 'Import failed.';
  }
}

document.getElementById('restoreFileBtn').addEventListener('click', async () => {
  const file = document.getElementById('restoreFile').files[0];
  if (!file) { backupOut.className = 'err'; backupOut.textContent = 'Choose a file first.'; return; }
  doRestore(await file.text());
});

document.getElementById('restoreTextBtn').addEventListener('click', () => {
  const text = document.getElementById('restoreText').value.trim();
  if (!text) { backupOut.className = 'err'; backupOut.textContent = 'Paste the backup JSON first.'; return; }
  doRestore(text);
});

setupDropZone(document.getElementById('restoreDrop'), doRestore);
setupDropZone(document.getElementById('backupDrop'), doImport);

// --- Tab grouping --------------------------------------------------------

const groupToggle = document.getElementById('groupToggle');

(async () => {
  const res = await send({ cmd: 'getGroupSetting' });
  groupToggle.checked = !!(res && res.enabled);
  if (res && !res.supported) {
    document.getElementById('groupUnsupported').style.display = 'block';
    groupToggle.disabled = true;
  }
})();

groupToggle.addEventListener('change', () => {
  send({ cmd: 'setGroupSetting', enabled: groupToggle.checked });
});

// --- Memory (per-panel unload profiles) ----------------------------------

const memList = document.getElementById('memoryList');
const MEMORY_DEFAULTS = { unload: false, delay: 10, mode: 'balanced', keepTop: 3, keepLast: true };
const MEMORY_MODES = [
  ['aggressive', 'Aggressive'],
  ['balanced', 'Balanced'],
  ['relaxed', 'Relaxed'],
  ['fixed', 'Fixed number']
];
const memPreviewEls = new Map(); // panelId -> { heat, preview }

function heatLabel({ heat, grace }) {
  if (grace) return 'new';
  if (heat < 0.05) return 'unused';
  return (heat < 0.5 ? 'warm' : 'hot') + ` · ${Math.round(heat * 100)}%`;
}

async function refreshMemoryPreview() {
  const preview = await send({ cmd: 'memoryPreview' });
  for (const [id, els] of memPreviewEls) {
    const p = preview && preview[id];
    if (!p) continue;
    els.heat.textContent = heatLabel(p);
    els.heat.title = 'How much you use this panel lately, relative to your most used one';
    els.preview.textContent = p.tabs
      ? `If hidden now: keeps ${p.keep} of ${p.tabs} tab(s) loaded · ${p.loaded} loaded at the moment`
      : 'No tabs yet';
  }
}

function numberInput(value, min, max) {
  const el = document.createElement('input');
  el.type = 'number';
  el.min = min;
  el.max = max;
  el.value = value;
  return el;
}

function labelled(className, ...parts) {
  const label = document.createElement('label');
  if (className) label.className = className;
  label.append(...parts.map(x => typeof x === 'string' ? document.createTextNode(x) : x));
  return label;
}

async function loadMemory() {
  const { panels } = await send({ cmd: 'getPanels' });
  memList.innerHTML = '';
  memPreviewEls.clear();
  for (const p of panels) {
    const m = { ...MEMORY_DEFAULTS, ...(p.memory || {}) };
    const row = document.createElement('div');
    row.className = 'mem-row';

    const name = document.createElement('span');
    name.className = 'mem-name';
    name.textContent = `${p.icon || '📄'} ${p.name}`;
    const heat = document.createElement('span');
    heat.className = 'mem-heat';

    const unload = document.createElement('input');
    unload.type = 'checkbox';
    unload.checked = m.unload;
    const unloadLabel = labelled('toggle', unload, 'Unload');

    const delay = numberInput(m.delay, 0, 1440);
    const delayLabel = labelled('', 'after', delay, 'min hidden');
    delayLabel.title = '0 unloads as soon as you leave the panel';

    const mode = document.createElement('select');
    for (const [value, text] of MEMORY_MODES) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      mode.appendChild(o);
    }
    mode.value = m.mode;
    const modeLabel = labelled('', 'keep', mode);
    modeLabel.title = 'Aggressive / Balanced / Relaxed keep the tabs that cover a share of how ' +
      'you use the panel: more for panels you use a lot, nothing for panels you never open. ' +
      'Fixed number keeps the N most visited tabs regardless.';

    const top = numberInput(m.keepTop, 0, 50);
    const topLabel = labelled('', top, 'most visited');

    const last = document.createElement('input');
    last.type = 'checkbox';
    last.checked = m.keepLast;
    const lastLabel = labelled('toggle', last, '+ last active');

    const preview = document.createElement('div');
    preview.className = 'mem-preview';

    // The keep options only mean something while unloading is on; the
    // number only in fixed mode.
    const paint = () => {
      const off = !unload.checked;
      delay.disabled = mode.disabled = top.disabled = last.disabled = off;
      for (const el of [delayLabel, modeLabel, topLabel, lastLabel]) el.classList.toggle('dim', off);
      topLabel.style.display = mode.value === 'fixed' ? '' : 'none';
    };
    paint();

    const save = async () => {
      await send({ cmd: 'setPanelMemory', id: p.id, memory: {
        unload: unload.checked, delay: delay.value, mode: mode.value,
        keepTop: top.value, keepLast: last.checked
      } });
      refreshMemoryPreview();
    };
    unload.addEventListener('change', () => { paint(); save(); });
    mode.addEventListener('change', () => { paint(); save(); });
    for (const el of [delay, top, last]) el.addEventListener('change', save);

    // Line 1: which panel + the switch; line 2: what the switch does;
    // line 3: what it would do right now.
    const head = document.createElement('div');
    head.className = 'mem-head';
    const title = document.createElement('div');
    title.className = 'mem-title';
    title.append(name, heat);
    head.append(title, unloadLabel);
    const opts = document.createElement('div');
    opts.className = 'mem-opts';
    opts.append(delayLabel, modeLabel, topLabel, lastLabel);
    row.append(head, opts, preview);
    memList.appendChild(row);
    memPreviewEls.set(p.id, { heat, preview });
  }
  refreshMemoryPreview();
}

// Follow panel edits made in the popup (added, renamed, removed). Skipped while
// a control here has focus: that change came from this page and is already shown.
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.panels && !memList.contains(document.activeElement)) loadMemory();
});

loadMemory();

// --- Keyboard shortcuts (editable) ---------------------------------------

const scList = document.getElementById('shortcuts');
const scResult = document.getElementById('shortcutResult');

// Friendly labels; commands.getAll() descriptions for jump commands are generic.
const SC_LABELS = {
  'next-panel': 'Next panel',
  'prev-panel': 'Previous panel',
  '_execute_action': 'Open Houdini popup',
  'switch-panel-1': 'Jump to panel 1', 'switch-panel-2': 'Jump to panel 2',
  'switch-panel-3': 'Jump to panel 3', 'switch-panel-4': 'Jump to panel 4',
  'switch-panel-5': 'Jump to panel 5', 'switch-panel-6': 'Jump to panel 6',
  'switch-panel-7': 'Jump to panel 7', 'switch-panel-8': 'Jump to panel 8'
};

let recording = null; // command name currently capturing keys, or null

// On macOS Firefox reads "Ctrl" as the Command key; the physical Control key
// is "MacCtrl". getPlatformInfo() is used over navigator.platform because the
// latter can be spoofed (e.g. privacy.resistFingerprinting).
let isMac = false;
const platformReady = browser.runtime.getPlatformInfo()
  .then(info => { isMac = info.os === 'mac'; })
  .catch(() => {});

// Map a KeyboardEvent's main key to a Firefox-shortcut token, or null.
function keyToken(e) {
  const c = e.code;
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);
  if (/^Digit[0-9]$/.test(c)) return c.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(c)) return c;            // F1–F12
  const named = {
    Comma: 'Comma', Period: 'Period', Space: 'Space',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    Insert: 'Insert', Delete: 'Delete',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right'
  };
  return named[c] || null;
}

// Build a Firefox shortcut string from an event, or an error message.
function buildShortcut(e) {
  const key = keyToken(e);
  if (!key) return { error: 'Unsupported key.' };
  const mods = [];
  if (e.ctrlKey) mods.push(isMac ? 'MacCtrl' : 'Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.metaKey) mods.push('Command');
  if (e.shiftKey) mods.push('Shift');
  const isFn = /^F([1-9]|1[0-2])$/.test(key);
  const hasPrimary = e.ctrlKey || e.altKey || e.metaKey;
  const needs = isMac ? 'Needs ⌃, ⌥ or ⌘.' : 'Needs Ctrl or Alt.';
  // Firefox requires a primary modifier (Ctrl/Alt/Cmd) for non-function keys.
  if (!isFn && !hasPrimary) return { error: needs };
  // Firefox allows at most two modifiers (a primary plus one secondary).
  if (mods.length > 2) return { error: 'At most two modifier keys.' };
  return { shortcut: [...mods, key].join('+') };
}

// A muted placeholder span (e.g. "unset", "press keys…").
function noneSpan(text) {
  const span = document.createElement('span');
  span.className = 'none';
  span.textContent = text;
  return span;
}

// Pretty-print a stored shortcut ("Alt+Period") as kbd elements.
function renderKeys(shortcut) {
  const frag = document.createDocumentFragment();
  if (!shortcut) {
    frag.appendChild(noneSpan('unset'));
    return frag;
  }
  const pretty = isMac
    // On macOS a stored "Ctrl" really fires on Command.
    ? { Period: '.', Comma: ',', Command: '⌘', Ctrl: '⌘', MacCtrl: '⌃', Alt: '⌥', Shift: '⇧' }
    : { Period: '.', Comma: ',', Command: '⌘', MacCtrl: 'Ctrl' };
  shortcut.split('+').forEach((k, i) => {
    if (i) frag.appendChild(document.createTextNode('+'));
    const kbd = document.createElement('kbd');
    kbd.textContent = pretty[k] || k;
    frag.appendChild(kbd);
  });
  return frag;
}

async function loadShortcuts() {
  if (!browser.commands || !browser.commands.update) {
    scList.innerHTML = '<p style="opacity:.5;font-size:12px;margin:0">Not supported in this browser.</p>';
    return;
  }
  await platformReady;
  const cmds = await browser.commands.getAll();
  // Keep our known commands in a stable, sensible order.
  const order = Object.keys(SC_LABELS);
  cmds.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));

  scList.innerHTML = '';
  for (const cmd of cmds) {
    const row = document.createElement('div');
    row.className = 'sc-row';
    row.dataset.name = cmd.name;
    const label = SC_LABELS[cmd.name] || cmd.description || cmd.name;
    const labelSpan = document.createElement('span');
    labelSpan.className = 'sc-label';
    labelSpan.textContent = label;
    const keySpan = document.createElement('span');
    keySpan.className = 'sc-key';
    keySpan.appendChild(renderKeys(cmd.shortcut));
    const setBtn = document.createElement('button');
    setBtn.className = 'sc-set';
    setBtn.textContent = 'Set';
    const clearBtn = document.createElement('button');
    clearBtn.className = 'sc-clear';
    clearBtn.title = 'Clear';
    clearBtn.textContent = '✕';
    row.append(labelSpan, keySpan, setBtn, clearBtn);
    setBtn.addEventListener('click', () => {
      if (recording === cmd.name) stopRecording();
      else startRecording(cmd.name, row);
    });
    clearBtn.addEventListener('click', () => setShortcut(cmd.name, ''));
    scList.appendChild(row);
  }
}

function startRecording(name, row) {
  if (recording) stopRecording();
  recording = name;
  row.classList.add('recording');
  row.querySelector('.sc-key').replaceChildren(noneSpan('press keys…'));
  row.querySelector('.sc-set').textContent = 'Cancel';
  scResult.textContent = '';
}

function stopRecording() {
  recording = null;
  document.querySelectorAll('.sc-row.recording').forEach(r => r.classList.remove('recording'));
  loadShortcuts();
}

async function setShortcut(name, shortcut) {
  try {
    await browser.commands.update({ name, shortcut });
    scResult.className = 'ok';
    scResult.textContent = shortcut ? 'Shortcut saved.' : 'Shortcut cleared.';
  } catch (e) {
    scResult.className = 'err';
    scResult.textContent = 'Could not set: ' + e.message;
  }
  recording = null;
  await loadShortcuts();
}

// Global key capture while recording.
document.addEventListener('keydown', (e) => {
  if (!recording) return;
  // Let the "Set" button's own click handler cancel; here handle keys + Esc.
  if (e.key === 'Escape') { e.preventDefault(); stopRecording(); return; }
  // Ignore lone modifier presses; wait for the real key.
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
  e.preventDefault();
  const res = buildShortcut(e);
  if (res.error) {
    scResult.className = 'err';
    scResult.textContent = res.error;
    return;
  }
  setShortcut(recording, res.shortcut);
}, true);

loadShortcuts();

// --- Snapshots -----------------------------------------------------------

const snapResult = document.getElementById('snapResult');

function fmtTime(ts) {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

// What a snapshot actually recorded beyond panel assignments. Snapshots taken
// before 0.4.1 carry neither, and a rollback can only restore what is listed
// here — so "0 group(s)" next to a window full of groups points at capture,
// not at the rollback.
function snapExtras(assignments) {
  // Count groups per panel: a group only ever rebuilds within its own panel, and
  // two panels can legitimately carry the same group key.
  const groups = new Set();
  let groupedTabs = 0, pins = 0;
  for (const a of assignments) {
    if (a.group && a.group.key != null) { groups.add(a.panelId + '|' + a.group.key); groupedTabs++; }
    if (a.pinned) pins++;
  }
  const known = assignments.some(a => 'group' in a || 'pinned' in a);
  if (!known) return ' · panels only (pre-0.4.1)';
  const parts = [];
  if (groups.size) parts.push(`${groups.size} group(s) / ${groupedTabs} tab(s)`);
  if (pins) parts.push(`${pins} pinned`);
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

// How a snapshot's tabs are split across its panels. A snapshot that already
// piles every tab into one panel cannot restore a division it never recorded,
// so this says whether a flat result came from the rollback or from the capture.
function snapSplit(snap) {
  const counts = new Map();
  let orphaned = 0;
  const known = new Map(snap.panels.map(p => [p.id, p]));
  for (const a of snap.tabAssignments) {
    if (!known.has(a.panelId)) { orphaned++; continue; }
    counts.set(a.panelId, (counts.get(a.panelId) || 0) + 1);
  }
  const parts = snap.panels.map(p => `${p.icon || '📄'} ${counts.get(p.id) || 0}`);
  if (orphaned) parts.push(`❔ ${orphaned} orphaned`);
  return parts.join('   ');
}

// What the restore asked for vs what the browser ended up with. Mismatched
// counts say the restore ran but could not put something back.
function restoreReport(res) {
  const bits = [`Rolled back: ${res.tabs} tab(s) restored`];
  if (res.reopened) bits.push(`${res.retagged} kept / ${res.reopened} reopened`);
  if (res.closed) bits.push(`${res.closed} closed`);
  if (res.drifted) bits.push(`${res.drifted} tag(s) repaired`);
  if (res.panelsTotal)
    bits.push(`spread over ${res.panelsUsed}/${res.panelsTotal} panel(s)`);
  if (res.orphaned) bits.push(`${res.orphaned} tab(s) had no panel in the snapshot`);
  if (res.groupsWanted || res.groupsNow)
    bits.push(`groups ${res.groupsNow}/${res.groupsWanted}`);
  if (res.pinsWanted || res.pinsNow)
    bits.push(`pinned ${res.pinsNow}/${res.pinsWanted}`);

  const v = res.visibility;
  if (v) {
    if (v.windows > 1) bits.push(`${v.windows} windows`);
    if (v.stillVisible) {
      const why = [];
      if (v.becauseGrouped) why.push(`${v.becauseGrouped} grouped`);
      if (v.becausePinned) why.push(`${v.becausePinned} pinned`);
      if (v.becauseActive) why.push(`${v.becauseActive} active`);
      if (v.unexplained) why.push(`${v.unexplained} tabs.hide() did nothing`);
      bits.push(`⚠ ${v.stillVisible}/${v.shouldHide} tab(s) would not hide (${why.join(', ')})`);
    } else {
      bits.push(`${v.shouldHide} tab(s) hidden`);
    }
  }
  return bits.join(' · ');
}

function renderSnapshots(snapshots) {
  const list = document.getElementById('snapList');
  if (!snapshots.length) {
    list.innerHTML = '<p style="opacity:.5;font-size:12px;margin:0">No snapshots yet.</p>';
    return;
  }
  list.innerHTML = '';
  // Newest first
  [...snapshots].reverse().forEach((snap, revIdx) => {
    const idx = snapshots.length - 1 - revIdx;
    const el = document.createElement('div');
    el.className = 'snap-item';
    const infoDiv = document.createElement('div');
    infoDiv.className = 'snap-item-info';
    const timeDiv = document.createElement('div');
    timeDiv.className = 'snap-item-time';
    timeDiv.textContent = fmtTime(snap.timestamp);
    const metaDiv = document.createElement('div');
    metaDiv.className = 'snap-item-meta';
    metaDiv.textContent = `${snap.panels.length} panel(s) · ${snap.tabAssignments.length} tab(s)` +
                          snapExtras(snap.tabAssignments);
    const splitDiv = document.createElement('div');
    splitDiv.className = 'snap-item-meta';
    splitDiv.textContent = snapSplit(snap);
    infoDiv.append(timeDiv, metaDiv, splitDiv);
    const rollbackBtn = document.createElement('button');
    rollbackBtn.className = 'secondary snap-rollback';
    rollbackBtn.dataset.idx = idx;
    rollbackBtn.textContent = 'Rollback';
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'danger snap-delete';
    deleteBtn.dataset.idx = idx;
    deleteBtn.textContent = '✕';
    el.append(infoDiv, rollbackBtn, deleteBtn);
    list.appendChild(el);
  });

  list.querySelectorAll('.snap-rollback').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx);
      if (!confirm(`Roll back to snapshot from ${fmtTime(snapshots[idx].timestamp)}?\nThis replaces current panels and re-tags all tabs.`)) return;
      const res = await send({ cmd: 'rollbackSnapshot', index: idx });
      snapResult.className = res.ok ? 'ok' : 'err';
      snapResult.textContent = res.ok ? restoreReport(res) : (res.error || 'Rollback failed.');
      await loadSnapshots();
    });
  });

  list.querySelectorAll('.snap-delete').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx);
      const res = await send({ cmd: 'deleteSnapshot', index: idx });
      if (res.ok) await loadSnapshots();
    });
  });
}

async function loadSnapshots() {
  const res = await send({ cmd: 'getSnapshots' });
  document.getElementById('snapPeriod').value = res.period;
  document.getElementById('snapMax').value = res.maxSnapshots;
  renderSnapshots(res.snapshots);
  await loadGroupDiagnostics();
}

// Live grouping, for comparison with what the newest snapshot above recorded.
async function loadGroupDiagnostics() {
  const el = document.getElementById('snapDiag');
  if (!el) return;
  const d = await send({ cmd: 'groupDiagnostics' });
  if (!d || !d.supported) {
    el.textContent = 'This Firefox has no tab-groups API — groups are not tracked.';
    return;
  }
  const total = d.nativeGroups + d.parkedGroups;
  el.textContent =
    `Right now: ${total} group(s) — ${d.nativeGroups} open in this panel ` +
    `(${d.nativeTabs} tab(s)), ${d.parkedGroups} parked in other panels (${d.parkedTabs} tab(s))` +
    (d.untracked ? ` · ${d.untracked} tab(s) stuck visible outside their panel` : '');
}

document.getElementById('snapSaveBtn').addEventListener('click', async () => {
  const period = document.getElementById('snapPeriod').value;
  const maxSnapshots = document.getElementById('snapMax').value;
  await send({ cmd: 'updateSnapshotSettings', period, maxSnapshots });
  snapResult.className = 'ok';
  snapResult.textContent = 'Settings saved.';
  setTimeout(() => { snapResult.textContent = ''; }, 2000);
});

document.getElementById('snapNowBtn').addEventListener('click', async () => {
  const res = await send({ cmd: 'takeSnapshot' });
  snapResult.className = res.ok ? 'ok' : 'err';
  snapResult.textContent = res.ok ? 'Snapshot saved.' : 'Snapshot failed.';
  if (res.ok) await loadSnapshots();
});

loadSnapshots();

// --- Appearance (theme mode) -----------------------------------------------
// theme.js owns resolution + persistence; this just drives the segmented
// control and repaints it when the mode changes (here or in the popup).

const themeSeg = document.getElementById('themeSeg');

function paintThemeSeg() {
  const mode = document.documentElement.dataset.themeMode || 'auto';
  themeSeg.querySelectorAll('button').forEach(b =>
    b.classList.toggle('selected', b.dataset.mode === mode));
}

themeSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (btn) window.uiTheme.set(btn.dataset.mode);
});

new MutationObserver(paintThemeSeg)
  .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme-mode'] });
paintThemeSeg();

// --- Sidebery import snippet ---------------------------------------------

document.getElementById('snippet').textContent =
`(async () => {
  const d = await browser.storage.local.get(['sidebar','tabsDataCache','snapshots','ver']);
  copy(JSON.stringify(d));
  console.log('Copied to clipboard — paste into Houdini.');
})();`;
