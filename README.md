# Houdini

Houdini brings Opera GX tab workspaces straight into Firefox's own sidebar.
Pick a panel and every tab that doesn't belong disappears.

Houdini would approve 🎩

<p align="center">
  <img src="icons/icon.svg" alt="Houdini" width="200">
</p>

<p align="center"><img src="docs/media/panels.gif" alt="Houdini demo"></p>

---

## What it does

A **panel** is a named group of tabs. Only one panel is visible at a time: switch to it and let Houdini
**make its tabs appear** and **make every other tab disappear**.
Hidden tabs aren't closed — they keep their state and reappear the moment you switch back. Tag a tab once and it stays with its panel across restarts.

**N.B.:** Houdini uses no custom sidebar and no replacement tab strip. Just Firefox's native tab bar.

---

## Features

| Feature | What it gives you |
| --- | --- |
| **Panels** | Group tabs into named, icon-tagged panels. Switch to focus one; the rest hide. |
| **Panel colors** | Give a panel a color and the whole browser chrome (tab bar, toolbar, URL bar, sidebar, menus) tints to match while it's active. |
| **Panel containers** | Link a panel to a Firefox container; every tab opened in that panel — new or existing — lives in it. |
| **Memory profiles** | Per panel, unload tabs hidden for a while, keeping the ones you actually use — more for busy panels, none for unused ones. |
| **Toolbar popup** | Click a panel to switch; add, rename, recolor, reorder (drag) and remove inline. |
| **Dark & light theme** | Popup and settings follow your system theme, with a manual override. |
| **Cross-panel search** | Find a tab in _any_ panel by title or URL; jump to it and Houdini switches panels for you. |
| **Keyboard shortcuts** | Cycle or jump to panels from the keyboard; remap keys in Settings. |
| **Sub-panel tab grouping** | Optionally drop tabs you open from a link into their opener's native Firefox tab group. |
| **Automatic snapshots** | Periodic backups of your panels + tab assignments, with one-click rollback. |
| **Backup & restore** | Export your panels + tab assignments to a file; re-import on another machine. |
| **Sidebery import** | Migrate your existing Sidebery panels and tab grouping. |

### Panels & switching

Open the toolbar popup to see every panel with its live tab count. Click a panel to switch — the active one is highlighted with its color.
The **⋯** button expands a panel inline to rename it, pick an icon or color, or remove it. Drag rows to reorder; **+ New panel** adds one.

### Panel containers

Link a panel to one of Firefox's own containers (**Multi-Account Containers** identities) from the toolbar
popup: click the square swatch next to a panel's color to pick one. From then on:

- **New tabs** opened while that panel is active — Ctrl+T, a link, the address bar — open in its container.
- **Existing tabs** already tagged to that panel move into the container too, in one shot.

Unlinking a container (pick "None") moves the panel's tabs back to the default container the same way.
Moving a tab between containers means closing and reopening it — Houdini keeps its position, pinned/hidden
state and tab-group membership, and loads it lazily unless it's the tab on screen, so linking a container
to a busy panel doesn't stall the browser.

### Memory profiles

Hidden tabs stay loaded by default, so a big panel you're not looking at still holds its memory.
In **Settings → Memory** you can turn on **Unload** per panel. Once that panel has been out of sight for
a set delay (10 minutes by default, 0 for right away), Houdini unloads the tabs you're unlikely to need.
Returning to the panel before the delay runs out cancels the unload, so flicking between panels costs
nothing.

What stays loaded follows how you actually use things. Houdini tracks, with recent use counting more:

- **per tab** — visits (a few seconds or more on the tab) and active time,
- **per panel** — time spent in it, relative to your most used panel.

Pick how much to keep per panel:

| Mode | Keeps |
| --- | --- |
| **Aggressive / Balanced / Relaxed** | The fewest tabs that account for a share of your use of the panel. The share grows with how much you use the panel (Balanced: 50% for a barely used panel up to 90% for your busiest); a panel you never open keeps nothing. Never more than about 2·√(tabs), so a 200-tab panel keeps at most ~28 and a 9-tab one at most 6. |
| **Fixed number** | The N most visited tabs. |

On top of that: the tab you **last had open** in the panel (optional), any tab you right-click →
**Keep loaded when panel is hidden**, and tabs playing audio. New panels count as in use for their first
two days. Each panel's row shows how used it is and what it would keep if hidden right now.

Active time is only counted while you're doing something in Firefox (switching tabs, navigating,
focusing a window), so time away from the computer doesn't inflate it. Unloaded tabs keep their
position, history and group, and reload when you open them.

### Cross-panel tab search

The search bar at the top of the popup filters every open tab — across _any_ panel — by title or URL. Each
result shows which panel it belongs to. Click it and Houdini switches to that panel and focuses the tab.

### Keyboard shortcuts

Switch panels without touching the mouse. Defaults:

| Shortcut | Action |
| --- | --- |
| <kbd>Alt</kbd>+<kbd>.</kbd> | Next panel |
| <kbd>Alt</kbd>+<kbd>,</kbd> | Previous panel |
| <kbd>Alt</kbd>+<kbd>P</kbd> | Open the Houdini popup |
| _unset_ | Jump straight to panel 1–8 |

Remap any of them — or assign the panel-jump keys — right from **Settings → Keyboard shortcuts**:
click **Set**, press your combo (needs <kbd>Ctrl</kbd> or <kbd>Alt</kbd>), done. No `about:addons` detour.

### Sub-panel tab grouping

Off by default. When enabled (**Settings → Tab grouping**), any tab you open _from_ another — a link in
a new tab, "open in new tab" — joins its opener's **native Firefox tab group**. If the opener isn't
grouped yet, Houdini starts a group from the pair. Grouping is one level deep: a sub-tab simply adopts
its opener's group, so a whole chain of links lands in the same group rather than nesting.

Needs a Firefox version with the tab-groups API — the toggle disables itself and says so if yours
doesn't have it.

### Automatic snapshots & rollback

Houdini periodically saves a snapshot of your panels and which tab belongs where. Open **Settings** to:

- set the snapshot **period** (in hours),
- set the **maximum number** of snapshots to keep (older ones are pruned),
- take a snapshot **on demand**,
- **roll back** to any saved snapshot, or delete ones you don't need.

Rolling back restores the panel list and re-tags your tabs to match the snapshot — reopening tabs that were
since closed and closing ones opened afterward, so the window matches that point in time.

Snapshots use Firefox alarms, so the schedule survives browser restarts: if Firefox was closed when a
snapshot was due, it runs on next launch.

### Backup & restore

Snapshots live inside the browser profile — fine for quick rollbacks, gone if the profile is. For a
portable copy, **Settings → Backup & restore → Export** saves your panels and tab assignments to a
`houdini-backup-YYYY-MM-DD.json` file. **Import** it (file or pasted JSON) on another machine or after a
reinstall to recreate the exact same setup.

> ⚠️ Restoring is destructive — it replaces all current panels and re-tags every open tab, just like a
> rollback. You'll be asked to confirm.

---

## Installation

Install from the Firefox Add-ons store: [**Houdini**](https://addons.mozilla.org/en-US/firefox/addon/houdini/)

---

## Importing from Sidebery

Switching from [Sidebery](https://addons.mozilla.org/firefox/addon/sidebery/)? Houdini can recreate your
panels and re-tag your open tabs to match.

Open **Settings** (from the popup) → **Import from Sidebery**. You can either pick a Sidebery backup file
or paste the dump JSON. Both **replace** your current Houdini panels and re-tag every open tab.

> ⚠️ Import is destructive — it replaces all existing Houdini panels and tab assignments. You'll be asked
> to confirm.

### Getting your Sidebery data

A panels-only Sidebery backup recreates the panels but tags no tabs. To also re-tag your open tabs, grab a
full storage dump:

1. Go to `about:debugging` → **This Firefox**.
2. Find **Sidebery** in the list → click **Inspect**.
3. Open the **Console** tab.
4. Paste and run:

   ```js
   (async () => {
     const d = await browser.storage.local.get(['sidebar','tabsDataCache','snapshots','ver']);
     copy(JSON.stringify(d));
     console.log('Copied to clipboard — paste into Houdini.');
   })();
   ```

5. The JSON is now on your clipboard. Paste it into the **Import from Sidebery** box in Houdini's Settings
   and click **Import pasted JSON**.

Houdini reads Sidebery's open-tab cache (`tabsDataCache`) to match each tab's URL to its panel; tabs whose
URL it can't match land in the first panel.

---

## Resetting

Need a clean slate? **Settings → Reset** collapses everything to a single default panel and moves **all**
tabs into it. Like import, it's destructive and asks for confirmation.

---

## Permissions

| Permission | Why |
| --- | --- |
| `tabs`, `tabHide` | Read tabs and show/hide them per panel. |
| `sessions` | Tag each tab with its panel, persisting across restarts. |
| `storage` | Store panels, settings and snapshots. |
| `alarms` | Schedule automatic snapshots that survive restarts. |
| `menus` | Add the "Move to panel" tab right-click entry. |
| `tabGroups` | Put sub-tabs into native tab groups (when grouping is enabled). |
| `contextualIdentities`, `cookies` | List your containers and open/move tabs into a panel's linked one. |

Houdini collects no data and talks to no server — everything stays in your browser.

---

## License

See [LICENSE](LICENSE).
