# T3 Inbox Plus

**English** · [简体中文](README.zh.md) · [Download v0.3.0](https://github.com/Mengzeovo/dsh-t3-inbox/releases/download/v0.3.0/dsh-t3-inbox-plus-0.3.0.tgz) · [MIT](LICENSE)

**An independent fork of [tungloong/dsh-t3-inbox](https://github.com/tungloong/dsh-t3-inbox), maintained by [Mengzeovo](https://github.com/Mengzeovo).** Plus adds named multi-folder projects, folder search and native project editing to the original T3-style inbox for DeepSeek Harness. It also [reduces repeated reads and writes at startup and during updates](#performance).

## Keep related folders in one project

Suppose the storefront lives in `web`, the backend in `api` and the guides in `docs`. Group them under one project called “Storefront” and filter their sessions together.

1. Choose **Add project → New project** in the inbox. Enter “Storefront” or leave the name blank.
2. Use **Add folder** for `web`, `api` and `docs`. This is a draft. Canceling it creates nothing.
3. The first folder is the main one. Choose **Set as main folder** next to `api` to change it. A blank name now previews `api`; an explicit name like “Storefront” stays intact.
4. Choose **Create project**. The filter, settings and new-session menu show the folder count. Searching for an additional folder also finds the project.

**Already have a project?** Use **Add project → Existing project** or **Edit project** in the filter or inbox settings to open the native DSH editor. If a new draft points to an existing main folder, Plus leaves the saved name and folders alone.

DSH saves the project, title and additional folders in separate steps. If the project was created but a later step failed, open the editor to check it rather than creating it again. Available actions depend on the connection’s create, rename and folder-editing permissions.

## Performance

- **One pass per log at startup.** The inbox loads in the background. For each unloaded session with a supported log format, Plus reads the log once per build to extract the title, progress and subagent relationships. DSH handles unsupported logs.
- **Fewer reads and writes.** When rebuilding the list, Plus reuses cached state and subagent lists for unchanged, idle sessions. After a DSH restart, Plus skips rewriting inbox records whose session data has not changed.
- **Targeted card updates.** Once the list is ready, Plus combines bursts of status events for known sessions and updates affected cards in batches. In a [regression test](https://github.com/Mengzeovo/dsh-t3-inbox/blob/v0.3.0/test/service.test.js#L1050-L1064), three events at the end of a turn trigger one card refresh and no full session scan.
- **Bounded parallel reads.** During a full rebuild, all root sessions and their children share a limit of 8 concurrent session reads, up from 2 in upstream v0.2.7.

[Scale tests](https://github.com/Mengzeovo/dsh-t3-inbox/blob/v0.3.0/test/scale.test.js#L40-L94) cover 1,000 root sessions, a single tree with 200 members, and 48 members across 8 roots. They check that no members are lost and that reads stay within the concurrency limit. They do not measure load times.

## Installation and switching versions

- The release package is `dsh-t3-inbox-plus` for DSH `^0.4.0-rc.1` (tested with `0.4.0-rc.1`). No API key or build step is required.
- **Disable the original or an earlier local build before enabling Plus.** Both control the sidebar. Plus stores its own settled and snoozed state, ordering and display preferences. It does not import those records from upstream. Projects and sessions still belong to the same DSH profile.
- Install the pinned GitHub Release in the desktop profile. Replace `desktop` with `web` or your actual profile name if needed.

```sh
dsh plugin --profile desktop add https://github.com/Mengzeovo/dsh-t3-inbox/releases/download/v0.3.0/dsh-t3-inbox-plus-0.3.0.tgz
```

Enable **T3 Inbox Plus** in Plugins and reload if prompted. When installing through DSH Market, check that the repository is **[Mengzeovo/dsh-t3-inbox](https://github.com/Mengzeovo/dsh-t3-inbox)**. The command `dsh plugin add dsh-t3-inbox` installs the original, not Plus.

For the native sidebar, choose **Settings → Inbox → Sidebar view → Workspaces View**. To switch back to the original plugin, disable Plus first. Switching views does not undo saved changes to DSH projects or sessions.

## Working with the inbox

- **Inherited from upstream:** Pinned, Active, Working, Snoozed and Settled sections separate work that needs your attention from running tasks. Cards show project, branch and worktree context. Sweep to act on several cards, drag to reorder, snooze to follow up later or undo a recent action.
- **Also in Plus:** Search message text with streaming results in DSH 0.4. Use **Archive settled threads** in the footer to review the selection before confirming. **Settle only changes the inbox; Archive acts on real DSH sessions.**

The following image from [upstream](https://github.com/tungloong/dsh-t3-inbox) illustrates the inherited inbox layout, not the new Plus project dialog.

![Original light and dark inbox layouts](https://raw.githubusercontent.com/Mengzeovo/dsh-t3-inbox/v0.3.0/docs/images/sidebar-light-dark.png)

## Keyboard Shortcuts

| Action | macOS | Windows / Linux | Notes |
| --- | --- | --- | --- |
| Previous / Next thread | `⌘⇧[` / `⌘⇧]` | `Ctrl+Shift+[` / `Ctrl+Shift+]` | Traverses visible active order |
| Settle / Un-settle thread | `⌘⇧S` | `Ctrl+Shift+S` | Operates on current thread |
| Pin / Unpin thread | `⌘⇧P` | `Ctrl+Shift+P` | Promoted/demoted cleanly |
| Jump to thread 1–9 | `⌘1` – `⌘9` | `Ctrl+1` – `Ctrl+9` | Desktop; hold `⌘`/`Ctrl` 200ms to preview |
| Undo Settle / Snooze / Unpin | `⌘Z` | `Ctrl+Z` | Active for 5s while Undo bar is shown |
| Inline rename thread | `F2` / Double-click | `F2` / Double-click | Press `Enter` to save, `Esc` to cancel |
| Batch select cards / projects | `⌘+Click` / `⇧+Click` | `Ctrl+Click` / `Shift+Click` | Range or toggle selection |
| Navigate & clear search/menus | `↑` `↓` `←` `→` `Esc` | `↑` `↓` `←` `→` `Esc` | List and menu navigation |

## Settings (`Settings → Inbox`)

Open **Settings** from the gear button at the lower left of Inbox View, then choose **Inbox**:

- **Sidebar view**: Switch between **Inbox View** and native **Workspaces View** at any time.
- **Appearance & layout** *(shown in Inbox View)*:
  - **Background**: `Auto (default)` (T3 `#fafafa` / `#000000` on the native DSH theme, automatically following third-party skins), `T3 colors`, `DSH theme`, or `Custom` light/dark color pickers.
  - **Global panels**: Choose `Footer (Default)` (next to Settings, up to 3 icons + More menu), `Top`, or `Hidden`. The Plugin Market (`dsh-market`) and host footer actions such as DSH Mobile's **Mobile Access** always open from the footer More menu.
- **Inbox behavior** *(shown in Inbox View)*:
  - **Working section**: Fold running/waiting threads into a collapsible **Working** shelf (returns to Active automatically when an unread completion arrives).
  - **Snooze shortcuts**: Add, edit, reorder, or reset up to 8 quick-snooze presets with live wake-time previews.
  - **Time format**: `System default`, `12-hour`, or `24-hour` for Snooze menu wake times.

## Data and permissions

- The plugin reads session and subagent status, workspace folders and Git branch information. At cold start it reads local DSH session logs to reconstruct status and falls back to host APIs for unsupported formats. Message search uses DSH’s search service.
- Inbox records and snooze presets live in DSH storage. UI preferences use browser local storage. Actions such as renaming, pinning, archiving, creating or editing projects and removing workspaces change real DSH data through host APIs.
- When a Soma or legacy Superagent panel is available, the sidebar can poll its same-origin workbench endpoint for a badge. No third-party account is needed. The plugin does not send sessions to an external analytics service.

## Development and verification

Node.js 24 is recommended. The test suite does not need a personal DSH profile or a separate upstream checkout.

```sh
git clone https://github.com/Mengzeovo/dsh-t3-inbox.git
cd dsh-t3-inbox
npm ci --ignore-scripts
npm run check
npm test
npm pack --ignore-scripts
```

`index.js` manages the host service and session projections. `client.js` implements the sidebar, search, settings and project dialogs. `typert.js` defines the remote contract. `lib/` holds the state model, cold-log reader, Git helpers and snooze logic. `test/` covers the protocol, UI, workspaces, persistence and concurrency.

## Credits and license

Thanks to [tungloong](https://github.com/tungloong) for [T3 Inbox](https://github.com/tungloong/dsh-t3-inbox). This fork retains the original project history, copyright notice and [MIT license](LICENSE). The original implementation and example images come from upstream. [Mengzeovo](https://github.com/Mengzeovo/dsh-t3-inbox/releases) maintains and versions Plus separately; these are not upstream releases.

The sidebar was inspired by [T3 Code](https://github.com/pingdotgg/t3code). This independent community plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is not affiliated with DeepSeek or Ping Labs.
