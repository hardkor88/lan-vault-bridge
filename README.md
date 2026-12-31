# LAN Vault Bridge

Sync your Obsidian vault between a desktop and a phone over the local network.
No cloud, no account, no relay: the desktop serves the vault, the phone connects
directly to it. Deletions are protected by tombstones, and conflicts are resolved
in an interactive review window. Since 2.1 the desktop can also keep a central
7-day sync history for all devices and restore an old file or a selected text
fragment on the PC or on the phone.

> Not affiliated with Obsidian. LAN Vault Bridge is an independent community plugin.
>
> Русская версия: [README.ru.md](README.ru.md)

![LAN Vault Bridge architecture](docs/architecture.svg)

## Features

- **Bidirectional LAN sync.** New, changed and deleted files travel in both
  directions. The desktop runs an HTTP server; phones and other desktops are clients.
- **One-tap both-way transfer.** “Send to both devices” uploads phone changes and
  downloads desktop changes in one action, with both directions running in parallel.
- **Deletion preview.** If a file was deleted on one side and still exists on the
  other, the two-way action shows its text or image and asks to delete, restore or
  skip it. Nothing is deleted silently.
- **Parallel transfers.** 1–6 files can be transferred at once (configurable).
- **Single host role (2.1).** The desktop with **Host** enabled is the only host
  in a paired set: it stores the history, owns the device list and manages access.
  A phone cannot be a host. When host mode is off, the desktop is a regular client.
- **Individual device keys (2.1).** The QR code contains a pairing code. On first
  contact the device exchanges it for its own key. **Remove** on the host revokes
  that key immediately; the other devices keep working.
- **Host-only sync history (2.1).** The device list has **Sync history**:
  per-device timeline of syncs → changed files → old versions. Select old text like
  normal text and **Restore to device** or **Restore to PC** to bring back only
  that fragment; without a selection the whole file is restored. Default retention
  is 7 days and 2 GB of unique versions (both configurable).
- **Hub device registry (2.0).** The desktop remembers every device that has
  connected (name, IP, version, online/offline, last sync), shows the count in the
  status bar and lists them in **Settings → LAN Vault Bridge → Host devices**.
- **Hub-initiated sync (2.0).** Previously a sync could only be started from the
  phone. Now the desktop has **Sync with all devices** and a per-device button: the
  device receives the request, opens its usual review window, and you confirm files
  exactly as before. Nothing is applied silently.
- **“Allow host commands (sync and restore)” toggle (2.0).** On by default. On the
  host it forbids queueing commands; on a client it stops polling and ignores host
  requests.
- **Zero cloud dependency.** No third-party servers, no analytics, no telemetry.
  File contents only travel between paired devices on your network.
- **Tombstone protection.** Deleting a file never silently removes its history from
  the manifest. A deleted file becomes a `deleted_tombstone` entry, so an accidental
  deletion cannot resurrect an old version or silently erase the other side.
- **Explicit conflict review.** When both sides changed the same file, or a file was
  deleted on one side and changed on the other, the plugin opens a modal window with
  previews, a word-level diff and per-file actions.
- **SHA-256 content comparison.** Hashes are computed with the browser Web Crypto API,
  identically on Electron and Android/iOS WebView.
- **QR pairing.** The desktop renders a QR code with the IP, port and pairing code;
  the phone imports the same JSON from the clipboard.
- **Bilingual UI.** English and Russian, following the Obsidian language by default.
- **Mobile-aware architecture.** Node modules are loaded lazily only on desktop.
  The phone never touches `http`, `os`, `fs` or `crypto` from Node.

## How it works

1. The desktop starts an HTTP server on `0.0.0.0:27123` (configurable).
2. The phone sends `GET /api/ping` and `POST /api/sync/diff` with its manifest.
3. The desktop reconciles its own vault, compares both manifests and returns
   `fileConflicts` and `contentDiffs`.
4. If there are no differences, the plugin shows
   “Vaults are identical: no changes found”.
5. Otherwise the review window opens. Upload, download, delete or skip each file;
   the card is marked as done and the remaining counter decreases.
6. **2.0:** when the desktop host starts the sync, the device asks the host for a
   command about every 10 seconds (`GET /api/hub/commands`), receives a `sync`
   command and runs the same steps 2–5. After opening the review window it reports
   its status back (`started` → `review` / `identical` / `error`).
7. **2.1:** the host keeps the old versions that a sync is about to replace or
   delete. Before downloading or deleting on a device, the client uploads that
   device's old copy to the host; uploads are captured by the host before it
   overwrites its own copy. A restore to a device is queued and delivered through
   the same polling channel, then recorded as a restore entry in the timeline.

The state manifest lives in `.obsidian/plugins/lan-vault-bridge/sync-manifest.json`,
and the device registry in `devices.json` next to it. Both are plugin data, not
notes, and are never indexed by Obsidian. The host history lives next to them in
`history/index.json` and content-addressed `history/blobs/<sha256>`.

## Requirements

- Obsidian 1.13.0 or newer.
- Desktop and phone on the same LAN, or connected through a VPN such as Tailscale
  or ZeroTier.
- Windows, macOS or Linux for the host side. Only a desktop can be the host.
- Android or iOS for the client side (the desktop can also act as a client).

## Installation

### From the community directory

Once the plugin is published: **Settings → Community plugins → Browse → search for
“LAN Vault Bridge” → Install → Enable**.

### Manual installation

Download `main.js`, `manifest.json` and `styles.css` from the latest GitHub Release
and place them in:

```text
<vault>/.obsidian/plugins/lan-vault-bridge/
```

Then reload Obsidian and enable the plugin in **Settings → Community plugins**.

### Mobile installation

Mobile Obsidian has no “install plugin from file” button. Copy the three release
files into the hidden `.obsidian/plugins/lan-vault-bridge/` folder using a file
manager that can show hidden files:

- **Android:** `Documents/Obsidian/<vault>/.obsidian/plugins/`; use ZArchiver or
  MiXplorer if the vault is in `Android/data`.
- **iOS:** Files → On My iPhone → Obsidian → `<vault>`; use Documents by Readdle,
  Finder file sharing or iMazing if `.obsidian` is hidden.

The ready-to-copy archive is on the
[releases page](https://github.com/hardkor88/lan-vault-bridge/releases/latest).

> LAN Vault Bridge cannot install itself over LAN: everything inside `.obsidian`
> is ignored by design, otherwise plugins would recursively sync themselves.

## Pairing

1. On the desktop open **Settings → LAN Vault Bridge**.
2. Choose the local IPv4 address (the list includes Wi-Fi, Ethernet, Tailscale and
   ZeroTier interfaces).
3. Scan the QR code with the phone, or press **Copy connection string (JSON)**.
4. On the phone open **Settings → LAN Vault Bridge → Quick import**, paste the JSON
   and press **Import**.
5. Press **Test connection**. A successful response shows the desktop device name
   and plugin version.

The QR/JSON token is a **pairing code**, not the long-lived data token. After the
first contact the device receives an individual key and forgets the pairing code.
Previously paired devices upgrade to 2.1.0 and re-pair automatically on first
contact using their saved old connection token.

The connection string looks like:

```json
{"ip":"192.168.1.5","port":27123,"token":"0123456789abcdef0123456789abcdef"}
```

## Sync workflow

- Press the `refresh-cw` ribbon icon, run **LAN Vault Bridge: Sync now**, or use the
  button in settings.
- The client scans the vault, compares hashes and sends its manifest to the desktop.
- The review window has two sections:
  - **File presence** — only on the phone, only on the desktop, deleted on one side,
    or changed after deletion.
  - **Content changes** — active on both sides but with different SHA-256.
- Per-file actions: send to desktop, download to phone, restore, delete everywhere,
  accept the desktop version, or skip. “Delete everywhere” respects the Obsidian
  trash preference (`FileManager.trashFile`) and records tombstones on both sides.
- **Send to both devices** — one action for both directions. Uploads and downloads
  run in parallel. A file changed on both sides keeps the newer version; a file
  deleted on one side and still present on the other opens a preview with
  **Delete / Restore / Skip**.
- Bulk actions:
  - **Apply defaults to all** — preserves data: new files are copied, deleted files
    are offered for restore, newer versions win.
  - **Accept all from desktop** — makes the phone match the desktop.
  - **Send all to desktop** — makes the desktop match the phone (this can delete
    desktop-only files; a confirmation is shown).

### Hub-initiated sync (2.0)

1. The desktop must have the LAN server running and **Allow host commands (sync
   and restore)** enabled (the default).
2. Open **Settings → LAN Vault Bridge → Host devices → Device list**, or click the
   device counter in the status bar.
3. Press **Sync with all devices** or **Sync** next to one device. Only devices that
   are online right now are targeted.
4. The device receives the request on its next check-in (about 10 seconds), scans
   its vault, compares it with the desktop and opens its usual review window. Every
   file and deletion still needs your confirmation.
5. Statuses in the hub window: waiting for the device, command delivered, syncing,
   review window opened, no changes, error, no response. A device that does not
   answer within 3 minutes gets a timeout and the request can be retried.

To forbid host-started commands, turn off **Allow host commands (sync and
restore)**: the host hides its sync actions, and clients stop polling and ignore
requests. Manual sync from the device keeps working.

## Host history and restore (2.1)

The history is stored **only on the host**. Clients have no history window and
cannot clear it. The host stores versions of changed files only; identical content
is kept once, and previous versions older than the retention period are removed
automatically.

1. Open **Settings → LAN Vault Bridge → Host devices → Device list** (or click the
   status-bar counter) and press **Sync history**, then choose a device and a date.
2. A date expands its changes: changed, created or deleted files. Open a file to
   see the old version(s). If both sides had different old versions, tabs let you
   choose the PC version or the device version.
3. To restore the whole file, press **Restore to “device”** or **Restore to PC**
   without selecting text. To restore only a fragment, select text in the old
   version exactly as you select text for copying; the hint changes to “selected N
   characters”, and the same button restores only that fragment.
4. A fragment replaces the corresponding changed block in the current file; text
   outside the selection survives. Content added since then is not removed
   wholesale: the host diffs the old version against the current target. Fragments
   are supported for text files up to about 1.5 million characters; binaries can
   only be restored as a whole. If you select only text that is unchanged in the
   current file, the plugin reports that there is nothing to restore.
5. **Restore to PC** applies immediately and asks for confirmation. **Restore to
   device** puts a command in a persistent queue. The device receives it while
   Obsidian is open and active on it; an offline device receives it later. The
   command queue survives a host restart. Before overwriting, the current version
   is saved to history too.

The default retention is **7 days** and the default size limit is **2048 MB** for
unique versions across all devices. Both values can be changed in
**Settings → History on the host**; the oldest sync records are removed first when
the size limit is reached. **Clear all history** and **Clear history of this
device** are available on the host.

The host also has device administration: **Remove** revokes the device's
individual key immediately and blocks its old id. To reconnect it, the host uses
**Allow again** under **Removed devices**, and the device imports the current QR
code/pairing code again; its old key stays revoked. Removing a device does not
change the current vault files.

## Interface preview

The image below is a design preview of the conflict review window, built from the
plugin's real CSS classes. Real screenshots from a vault will be added after the
first release.

![Conflict review mockup](docs/ui-preview.svg)

## Security and privacy

- **No third-party servers.** The plugin only talks to the paired desktop over the
  LAN. Nothing is sent to the author or to any analytics service.
- **Pairing code and individual keys.** Every API request except `OPTIONS` requires
  `Authorization: Bearer <token>`. The **pairing code** from the QR (32 hex
  characters) only allows the first contact at `POST /api/pair`; a new device
  receives its own key there. Every other API request requires that individual
  device key, which is bound to the device id and host id.
- **Revocation.** **Remove** on the host deletes the device, revokes its key and
  blocks the id from pairing again. Regenerating the pairing code only affects
  future pairings; already paired devices keep their individual keys.
- **Plain HTTP.** Traffic is not encrypted. Use a trusted home network or a VPN.
  Do not expose port `27123` to the internet.
- **Key storage.** The pairing code and the host's issued device keys are stored in
  plain text in the plugin `data.json`/`devices.json`; a device keeps its own key
  in `data.json`. Anyone with access to those files can use the keys. Traffic is
  still plain HTTP, not TLS.
- **History privacy.** The host keeps old copies of changed files for all paired
  devices for the retention period. That history sits in the plugin data folder
  and is never sent as part of the synced vault; it is only readable by the host
  UI and by a paired device requesting a specific history payload for a restore.
- **Path safety.** The server rejects absolute paths, `..` traversal and everything
  inside `.obsidian` or the excluded folders.
- **Vault enumeration is local.** The plugin enumerates file paths to build and
  reconcile the manifest. The manifest is sent only to the paired desktop over the
  LAN; no file list or content is sent to the author or a third party.
- **Clipboard is user-initiated.** The clipboard is read only when you press
  “Paste from clipboard”, and written only when you press a copy button. The plugin
  never reads or writes the clipboard in the background.

## Compatibility and limitations

- `isDesktopOnly` is `false`: the plugin installs and runs on mobile as a client.
  Node.js APIs (`http`, `os`) are loaded lazily and only inside the desktop branch;
  if they are unavailable, the client still works.
- Sync starts manually. There is no background daemon that applies changes by
  itself; a client only polls the hub for a command when that is allowed.
- Version **2.1.0 is required on the host and on every device**. The 2.1 host no
  longer accepts the shared 2.0 token for data access (it is now only the pairing
  code). A 2.0 client cannot sync with a 2.1 host; update the plugin on all
  devices. Paired devices with saved 2.0 settings automatically re-pair on first
  contact with a 2.1 host. Version 2.0.0 still works when both sides stay on it.
- While Obsidian is closed or backgrounded on a device, polling stops: the device is
  shown as offline and receives the request after it comes back. There is no push
  notification and no background work.
- The **Allow host commands (sync and restore)** toggle is per device: on the host
  it forbids queueing commands and restores, on a client it stops polling. Remote
  restore to a device needs that device to be open and polling; there is no
  background work when Obsidian is closed.
- **Only one host per paired set.** Turning on **Host** on a desktop that is paired
  as a client asks for confirmation and forgets the old client connection. Turning
  host mode off stops the server and turns the desktop into a client. The phone
  never shows the host toggle and cannot be a host.
- The registry keeps up to 64 devices; the oldest entries are evicted by last-seen
  time.
- Default file size limit is 50 MB; it can be changed in settings. Both devices
  should use the same limit.
- History default: 7 days / 2048 MB across all devices, changed files only,
  content-addressed deduplication. The history queue and restore tasks live on the
  host only and are not synced into the vault.
- Conflict resolution does not merge text automatically: you choose a version.
- Tombstones are kept indefinitely. Clearing them is a manual, irreversible action.
- Excluded folders must match on both devices, otherwise the sides will see
  different file sets.

## Development

```bash
npm install
npm run dev      # watch mode
npm run build    # typecheck + production bundle
npm run typecheck
npm test         # history/protocol tests (Node; Obsidian is mocked)
```

The build produces a single `main.js` (CJS). `obsidian`, `electron` and
`@codemirror/*` are external; `qrcode` and `diff` are bundled.

Project layout:

```text
src/types.ts              shared interfaces and settings
src/manifest.ts           manifest, SHA-256, reconcile, tombstones, diff
src/devices.ts            hub device registry (devices.json, online status)
src/history-core.ts       host history store, fragment restore and restore queue
src/server.ts             desktop HTTP server (lazy require('http')) and hub queue
src/client.ts             requestUrl client with timeouts, SHA-256 checks, hub polling
src/ui/SyncReviewModal.ts conflict review window
src/ui/HubDevicesModal.ts hub device list and per-device sync
src/ui/HistoryModal.ts    host-only sync history, diff and restore UI
src/ui/ConfirmModal.ts    destructive-action confirmation
src/settings.ts           server, pairing, hub, client and sync settings
src/main.ts               plugin lifecycle, events, ribbon, status bar, hub polling
src/i18n.ts               English/Russian strings
src/logger.ts             debug logging behind a setting
```

## Release

The repository root must contain `manifest.json`, `README.md` and `LICENSE`.
For every release:

1. Run `npm run build`.
2. Create a GitHub Release whose tag exactly matches `manifest.json` version
   (for example `2.1.0`, without a `v` prefix).
3. Attach `main.js`, `manifest.json` and `styles.css` as release assets.
4. Publish the release — it must not stay a draft or pre-release.

A GitHub Actions workflow at `.github/workflows/release.yml` does steps 1–3 when a
tag is pushed. See [`SUBMISSION.md`](SUBMISSION.md) for the community directory PR.

## License

MIT — see [LICENSE](LICENSE).
