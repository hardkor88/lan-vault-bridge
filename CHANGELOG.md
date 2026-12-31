# Changelog

All notable changes to LAN Vault Bridge are documented in this file.

## 2.1.0 — 2026-12-31

### Added

- **Host role.** Desktop settings have a **Host** toggle. The host is the only
  desktop in a paired set that stores the shared history, owns the device list and
  can manage access. Turning host mode on on a paired client forgets its old client
  connection; turning it off turns the desktop into a client and stops the server.
  A phone cannot be a host.
- **Central host history.** Fresh versions are captured before a sync overwrites or
  deletes a file on either side. The host stores only changed files, deduplicates
  identical content by SHA-256 and keeps the previous versions of all devices for
  7 days by default. The 2 GB default size limit and the retention are configurable.
- **Sync history window.** Open **Host devices → Sync history** to see a device →
  date timeline. A date expands its changed/created/deleted files; a file shows its
  old version(s), including separate PC/device versions when they differed.
- **Restore whole file or selected fragment.** Select old text in the history
  window (like copying) and use **Restore to device** or **Restore to PC** to bring
  back only that fragment. Without a selection, the whole file is restored.
  Fragment restore replaces the corresponding changed block and leaves unrelated
  current text intact. Binary files are restored whole only.
- **Queued restore to a device.** The restore task is stored on the host and
  survives a restart. A connected device receives it while Obsidian is open and
  active; an offline device receives it later. The current version is saved to
  history before it is overwritten. The device window shows restore status/errors.
- **Individual device keys.** The QR/pairing code is only used once, to exchange it
  at `POST /api/pair` for a per-device key bound to the device id and host id.
  Existing paired devices migrate automatically on first contact.
- **Revoke devices.** **Remove** on the host deletes the device from the list,
  revokes its key immediately and blocks its id from pairing again. **Allow again**
  on the host and a fresh QR import are required to reconnect; the old key stays
  revoked. Other devices keep working.
- **History settings and management.** Host-only retention/size fields, history
  usage summary, **Clear all history**, **Clear history of this device**.
- **Tests.** Node tests for fragment restore, retention, size cap, deduplication,
  persistence, restore task lifecycle; HTTP integration smoke test for pairing,
  per-device keys, revocation, old-version capture and restore acknowledgements.

### Changed

- **Breaking for 2.0 clients:** a 2.1 host accepts per-device keys for data APIs;
  the old shared token only works as the pairing code at `POST /api/pair`. Update
  every device to 2.1.0. Version 2.0.0 still works when both sides stay on 2.0.0.
- Host-only administration is no longer callable by a client over HTTP
  (`/api/hub/sync` is rejected from clients).
- **Host devices** settings group replaces the old hub wording. The hub sync
  controls now also cover queued restores.
- **Allow host commands (sync and restore)** replaces the old toggle label. It is
  still per device and works the same way for polling.
- History API: `POST /api/history/blob`, `GET /api/history/blob`, and
  `POST /api/history/record`; `POST /api/hub/commands/ack` accepts `applied` for
  restore tasks. `/api/sync/diff` returns a `syncRunId`.

### Security / privacy

- At most one active host per paired set; the host role is desktop-only.
- Pairing code and issued keys are still stored in plain text in plugin data; LAN
  traffic is still HTTP without TLS. See the README for the updated security model.
- The host keeps old copies of changed files for all paired devices for the
  retention period. History is excluded from vault sync.

### Fixed

- The status bar and sync entry points no longer treat a host as a client.
- Restore with an unchanged target is a safe no-op and is reported instead of
  corrupting or duplicating content.

## 2.0.0 — 2026-12-08

### Added

- **Hub device registry.** The desktop remembers every device that has ever
  connected (name, IP, version, platform, first/last seen, last sync) in
  `.obsidian/plugins/lan-vault-bridge/devices.json`.
- **Device count on the hub.** The status bar now shows the number of known
  devices, and **Settings → Hub devices** shows how many are online right now.
- **Hub-initiated sync.** From the hub you can now start a sync on every
  connected device, or on a single device, instead of only starting it from the
  phone. Devices receive the request by polling the hub about every 10 seconds
  while Obsidian is open, then run their usual review window with all per-file
  confirmations. No file is applied silently.
- **“Hub devices” window**: online indicator, IP, version, last seen, last sync,
  per-device Sync button and live status (waiting, delivered, syncing, review
  opened, no changes, error, no response).
- **“Allow the hub to start sync”** toggle (on by default). On the hub it hides
  the hub-sync actions and stops queueing commands; on a client it stops polling
  and ignores hub requests.
- **Commands**: “Hub: connected devices” and “Hub: sync with all devices”.
- **API**: `POST /api/hub/sync`, `GET /api/hub/commands`,
  `POST /api/hub/commands/ack`; every authenticated request now registers the
  device through `X-Device-Id`, `X-Device-Name`, `X-Device-Version` and
  `X-Device-Platform` headers.
- A status-bar click on a running hub opens the device list instead of trying to
  sync to a non-existent client.

### Changed

- The status-bar text on the desktop includes the device count
  (`LAN: server :27123 · 2 device(s)`).
- `runSync()` now returns a result object so hub commands can be acknowledged
  with an accurate status.
- A sync cannot be started twice while a review window is already open.

### Compatibility

- Devices must run 2.0.0 to receive hub-initiated sync requests; older clients
  still sync normally when they start the sync themselves.
- The hub keeps polling only while Obsidian is open and the window is visible.
  A device that is closed or backgrounded stays in the list as offline and
  receives the next request after it comes back.
- The feature is off in one click and never applies changes without the usual
  review window.

## 1.1.0 — 2026-11-24

### Added

- **“Send to both devices”** button in the conflict review window: uploads phone
  changes and downloads desktop changes in one action, with both directions running
  at the same time.
- **Parallel transfers**: 1–6 files at once, configurable in settings (default 4).
- **Deletion preview**: when a file was deleted on one side and still exists on the
  other, the two-way action shows its text or image and asks whether to delete it,
  restore it, or skip.
- For files changed on both sides, the newer version wins automatically.

### Changed

- Existing bulk actions also use the configured parallelism.

## 1.0.2 — 2026-11-21

### Changed

- Migrated the settings tab to the declarative settings API
  (`getSettingDefinitions()`), so settings appear in Obsidian's settings search.
  `minAppVersion` is now `1.13.0`.
- Replaced `Vault.delete()` with `FileManager.trashFile()` to respect the user's
  deletion preference.

### Fixed

- Removed direct style assignment, `document.createElement` and the deprecated
  `document.execCommand` fallback from clipboard copying.
- Removed unnecessary `TFile` casts; handlers now use `instanceof TFile`.
- Replaced `globalThis` with `window` for popout-window compatibility.
- Removed an unnecessary `ArrayBuffer` assertion in the request body reader.
- Promise rejection reasons are always `Error` instances.
- Invalid-input styling no longer uses `!important`.
- The settings description now reads the actual `vault.configDir` instead of
  hardcoding `.obsidian`.
- `setWarning()` is replaced with `setDestructive()`.

## 1.0.1 — 2026-11-21

### Fixed

- Removed `localStorage` access from automatic language detection; it now uses the
  Obsidian/moment locale and the browser language only.
- Removed `!important` from the invalid-input style; the selector now uses normal
  specificity and a CSS variable.
- Added GitHub artifact attestations for `main.js`, `manifest.json` and `styles.css`
  to the release workflow.
- Documented the two inherent automated-review recommendations: vault enumeration
  is required for manifest reconciliation, and clipboard access happens only on
  explicit user action.

## 1.0.0 — 2026-11-21

### Added

- Bidirectional LAN sync between a desktop server and phone/desktop clients.
- Manifest-based state tracking with SHA-256 content comparison.
- Tombstone protection for deleted files.
- Interactive conflict review with text previews, image previews, word-level diff,
  per-file actions and bulk actions.
- QR pairing and JSON connection-string import.
- Desktop IPv4 discovery, including Tailscale/ZeroTier addresses.
- Bearer-token authorization, CORS, path traversal protection and a configurable
  file size limit.
- English/Russian interface with automatic language detection.
- Destination folder creation for downloaded files.
- Empty-file sync support.
- Debug logging behind a setting; normal operation stays quiet in the console.

### Security

- Bearer token is required for every API request except CORS preflight.
- The server rejects absolute paths, `..` traversal and ignored folders.
- Traffic is HTTP without TLS; the README recommends a trusted LAN or VPN.
