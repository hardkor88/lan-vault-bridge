import { Notice, Platform, Plugin } from 'obsidian';
import type {
	BlockedDevice,
	HubCommand,
	HubCommandAckStatus,
	HubDeviceView,
	HubCommandNotice,
	HubSyncRequestResult,
	HistoryRun,
	HistoryStats,
	LanSyncSettings,
	PingResponse,
	RestoreTask,
	RestoreToHostRequest,
	SyncHost,
	SyncRunOutcome,
} from './types';
import { DEFAULT_SERVER_PORT, DEFAULT_SETTINGS } from './types';
import { ManifestManager, sha256Hex } from './manifest';
import { DeviceRegistry } from './devices';
import { DesktopSyncServer } from './server';
import { SyncClient } from './client';
import {
	HistoryStore,
	MAX_FRAGMENT_TEXT_LENGTH,
	newHistoryId,
	restoreFragment,
} from './history-core';
import { LanSyncSettingTab } from './settings';
import { SyncReviewModal } from './ui/SyncReviewModal';
import { HubDevicesModal } from './ui/HubDevicesModal';
import { HistoryModal } from './ui/HistoryModal';
import { setUiLanguage, t } from './i18n';
import { debugLog, errorLog, setDebugLogging, warnLog } from './logger';
import {
	connectionJson,
	copyText,
	createDeviceId,
	detectLocalAddresses,
	decodeUtf8,
	errorMessage,
	isPathIgnored,
	isTextPath,
	normalizeVaultPath,
	randomHex,
} from './utils';

/** Как часто клиент спрашивает хаб о команде синхронизации. */
const HUB_POLL_INTERVAL_MS = 10_000;

export default class LanSyncPlugin extends Plugin implements SyncHost {
	override settings: LanSyncSettings = { ...DEFAULT_SETTINGS };
	manager!: ManifestManager;
	server: DesktopSyncServer | null = null;
	/** Реестр устройств хаба; существует только на desktop. */
	devices: DeviceRegistry | null = null;
	/** История доступна только на хосте; на клиенте остаётся null. */
	history: HistoryStore | null = null;

	private statusBarEl: HTMLElement | null = null;
	private syncClient: SyncClient | null = null;
	private syncing = false;
	private restartTimer: number | null = null;
	private unloaded = false;
	private ready = false;
	private hubPollTimer: number | null = null;
	private hubPolling = false;
	private reviewModalOpen = false;
	/** ID текущего запуска синхронизации на хосте; к нему привязываются снимки. */
	private currentSyncRunId: string | null = null;

	override async onload(): Promise<void> {
		await this.loadSettings();
		setUiLanguage(this.settings.uiLanguage);
		setDebugLogging(this.settings.debugLogging);

		this.manager = new ManifestManager(this);
		await this.manager.load();
		if (Platform.isDesktop) {
			this.devices = new DeviceRegistry(this);
			await this.devices.load();
			const pluginDir = (this.manifest.dir ?? '').trim()
				|| `${normalizeVaultPath(this.app.vault.configDir)}/plugins/${this.manifest.id}`;
			this.history = new HistoryStore({
				adapter: this.app.vault.adapter,
				baseDir: pluginDir,
				retentionDays: () => this.settings.historyRetentionDays,
				maxBytes: () => this.settings.historyMaxMb * 1024 * 1024,
			});
			await this.history.load();
			await this.history.prune();
		}

		this.addSettingTab(new LanSyncSettingTab(this.app, this));
		this.registerCommands();

		this.statusBarEl = this.addStatusBarItem() ?? null;
		if (this.statusBarEl) {
			this.statusBarEl.addClass('lan-sync-status');
			this.registerDomEvent(this.statusBarEl, 'click', () => {
				if (Platform.isDesktop && this.settings.hostMode) {
					this.openHubDevices();
					return;
				}
				void this.runSync();
			});
		}
		this.updateStatusBar();

		this.addRibbonIcon(
			'refresh-cw',
			t(
				'LAN Vault Bridge: sync vault',
				'LAN Vault Bridge: синхронизировать хранилище',
			),
			() => {
				void this.runSync();
			},
		);

		// Subscribe to vault events only after the workspace is ready;
		// otherwise Obsidian emits a burst of create/modify events at startup.
		this.app.workspace.onLayoutReady(() => {
			void this.handleLayoutReady();
		});

		this.ready = true;
		if (Platform.isDesktop && this.settings.hostMode) {
			void this.startServer();
		}
	}

	override onunload(): void {
		this.unloaded = true;
		this.ready = false;
		this.stopHubPolling();
		if (this.restartTimer !== null) {
			window.clearTimeout(this.restartTimer);
			this.restartTimer = null;
		}
		void this.stopServer();
		if (this.manager) {
			this.manager.flush();
		}
		this.devices?.flush();
	}

	getSettings(): LanSyncSettings {
		return this.settings;
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		setUiLanguage(this.settings.uiLanguage);
		setDebugLogging(this.settings.debugLogging);
		if (!this.settings.hubSyncEnabled) {
			this.server?.clearCommands();
		}
		if (this.ready) {
			this.updateHubPolling();
		}
		this.updateStatusBar();
	}

	getDeviceId(): string {
		return this.settings.deviceId;
	}

	getDeviceName(): string {
		return this.settings.deviceName || this.defaultDeviceName();
	}

	pingServer(): Promise<PingResponse> {
		return this.getClient().ping();
	}

	openSettings(): void {
		const setting = (
			this.app as unknown as {
				setting?: { open(): void; openTabById(id: string): void };
			}
		).setting;
		if (!setting) {
			return;
		}
		setting.open();
		setting.openTabById(this.manifest.id);
	}

	async startServer(): Promise<void> {
		if (!Platform.isDesktop || this.unloaded || !this.devices || !this.settings.hostMode) {
			return;
		}
		await this.stopServer();
		const server = new DesktopSyncServer(
			this.app,
			this.manager,
			() => this.settings,
			this.manifest.version,
			this.devices,
			() => this.updateStatusBar(),
			this.history,
		);
		try {
			const port = await server.start();
			this.server = server;
			debugLog(`LAN server started on 0.0.0.0:${port}`);
		} catch (error) {
			this.server = null;
			errorLog('Failed to start the LAN server.', error);
			new Notice(
				t('LAN Vault Bridge: {error}', 'LAN Vault Bridge: {error}', {
					error: errorMessage(error),
				}),
				12000,
			);
		}
		this.updateStatusBar();
	}

	async stopServer(): Promise<void> {
		const server = this.server;
		this.server = null;
		if (server) {
			await server.stop();
		}
		this.updateStatusBar();
	}

	async restartServer(): Promise<void> {
		await this.stopServer();
		if (this.settings.hostMode) {
			await this.startServer();
		}
	}

	scheduleServerRestart(): void {
		if (!Platform.isDesktop) {
			return;
		}
		if (this.restartTimer !== null) {
			window.clearTimeout(this.restartTimer);
		}
		this.restartTimer = window.setTimeout(() => {
			this.restartTimer = null;
			void this.restartServer();
		}, 800);
	}

	async runSync(
		options: { origin?: 'user' | 'hub'; hubName?: string } = {},
	): Promise<SyncRunOutcome> {
		const origin = options.origin ?? 'user';
		if (this.settings.hostMode) {
			if (origin === 'user') {
				this.openHubDevices();
			}
			return { status: 'not-configured' };
		}
		if (this.syncing || this.reviewModalOpen) {
			new Notice(t('Sync is already running.', 'Синхронизация уже выполняется.'));
			return { status: 'busy' };
		}
		if (!this.settings.clientHost.trim()) {
			new Notice(
				Platform.isMobile
					? t(
							'Enter the desktop IP in LAN Vault Bridge settings or import a connection string.',
							'Укажите IP ПК в настройках LAN Vault Bridge или импортируйте строку подключения.',
						)
					: t(
							'Enter the desktop address in the Client section of LAN Vault Bridge settings.',
							'Укажите адрес ПК в разделе «Клиент» настроек LAN Vault Bridge.',
						),
				8000,
			);
			if (origin === 'user') {
				this.openSettings();
			}
			return { status: 'not-configured' };
		}

		this.syncing = true;
		this.updateStatusBar();
		const progress = new Notice(
			origin === 'hub'
				? t(
						'The hub “{hub}” requested a sync. Scanning the vault…',
						'Хаб «{hub}» запросил синхронизацию. Сканирование хранилища…',
						{ hub: options.hubName ?? t('Desktop', 'ПК') },
					)
				: t('Scanning the vault…', 'Сканирование хранилища…'),
			0,
		);
		try {
			await this.manager.reconcile((scanned, total) => {
				if (total > 0 && (scanned === total || scanned % 100 === 0)) {
					progress.setMessage(
						t(
							'Scanning the vault: {done}/{total}',
							'Сканирование хранилища: {done}/{total}',
							{ done: scanned, total },
						),
					);
				}
			});
			progress.setMessage(t('Comparing with the desktop…', 'Сравнение с ПК…'));
			const diff = await this.getClient().fetchDiff(this.manager.snapshot());
			progress.hide();

			if (diff.fileConflicts.length === 0 && diff.contentDiffs.length === 0) {
				this.currentSyncRunId = null;
				new Notice(
					t(
						'Vaults are identical: no changes found',
						'Хранилища идентичны: изменений не обнаружено',
					),
				);
				return { status: 'identical' };
			}
			this.currentSyncRunId = diff.syncRunId ?? null;
			this.reviewModalOpen = true;
			try {
				new SyncReviewModal(this.app, this, diff, () => {
					this.reviewModalOpen = false;
					this.currentSyncRunId = null;
				}).open();
			} catch (error) {
				this.reviewModalOpen = false;
				this.currentSyncRunId = null;
				throw error;
			}
			return { status: 'review' };
		} catch (error) {
			progress.hide();
			errorLog('Sync failed.', error);
			new Notice(
				t('LAN Vault Bridge: {error}', 'LAN Vault Bridge: {error}', {
					error: errorMessage(error),
				}),
				12000,
			);
			return { status: 'error', message: errorMessage(error) };
		} finally {
			this.syncing = false;
			this.updateStatusBar();
		}
	}

	/** Список известных устройств с онлайн-статусом и последней командой. */
	getHubDevices(): HubDeviceView[] {
		const registry = this.devices;
		if (!registry || !Platform.isDesktop || !this.settings.hostMode) {
			return [];
		}
		const devices = registry.list();
		if (devices.length === 0) {
			return [];
		}
		const latest = new Map<string, HubCommand>();
		for (const command of this.server?.getCommands() ?? []) {
			if (!latest.has(command.deviceId)) {
				latest.set(command.deviceId, command);
			}
		}
		const restores = this.history?.listRestores() ?? [];
		return devices.map((device) => ({
			device,
			online: registry.isOnline(device),
			command: latest.get(device.id) ?? null,
			restore: restores.find((task) => task.deviceId === device.id) ?? null,
		}));
	}

	/** Ставит команду синхронизации в очередь (только с ПК-хаба). */
	requestHubSync(deviceIds?: string[]): HubSyncRequestResult {
		if (!Platform.isDesktop || !this.settings.hostMode) {
			throw new Error(
				t(
					'Only the desktop host can start sync with other devices.',
					'Запускать синхронизацию с другими устройствами может только десктоп-хост.',
				),
			);
		}
		if (!this.settings.hubSyncEnabled) {
			throw new Error(
				t(
					'Hub-initiated sync is disabled in the plugin settings.',
					'Синхронизация по запросу хаба выключена в настройках плагина.',
				),
			);
		}
		if (!this.server?.isRunning) {
			throw new Error(
				t(
					'The LAN server is not running. Start it in the server settings.',
					'LAN-сервер не запущен. Запустите его в настройках сервера.',
				),
			);
		}
		return this.server.requestSync(deviceIds);
	}

	/** Обёртка для кнопок настроек: показывает понятный Notice вместо исключения. */
	async triggerHubSync(deviceIds?: string[]): Promise<void> {
		try {
			const result = this.requestHubSync(deviceIds);
			if (result.requested === 0) {
				const known = this.devices?.size ?? 0;
				new Notice(
					result.skipped > 0
						? t(
								'All devices are already syncing.',
								'Все выбранные устройства уже синхронизируются.',
							)
						: known > 0
							? t(
									'No devices are online right now. Open Obsidian on the device and wait for it to check in.',
									'Сейчас нет устройств на связи. Откройте Obsidian на устройстве и дождитесь подключения.',
								)
							: t(
									'No connected devices yet. Open Obsidian on the phone once so it appears in the list.',
									'Пока нет подключённых устройств. Откройте Obsidian на телефоне один раз, чтобы устройство появилось в списке.',
								),
					10000,
				);
				return;
			}
			new Notice(
				t(
					'Sync requested for {count} device(s). The phone will start when it checks in (about 10 s).',
					'Запрошена синхронизация для {count} устр. Телефон начнёт, когда выйдет на связь (около 10 с).',
					{ count: result.requested },
				),
				8000,
			);
		} catch (error) {
			new Notice(errorMessage(error), 10000);
		}
	}

	openHubDevices(): void {
		if (!Platform.isDesktop || !this.settings.hostMode) {
			return;
		}
		new HubDevicesModal(this.app, this).open();
	}

	/** Открывает центральную историю хоста (все устройства или выбранное). */
	openHistory(deviceId?: string): void {
		if (!Platform.isDesktop || !this.settings.hostMode || !this.history) {
			return;
		}
		new HistoryModal(this.app, this, deviceId).open();
	}

	getHistoryStats(): HistoryStats {
		if (!this.history) {
			return {
				runCount: 0, changeCount: 0, deviceCount: 0, blobCount: 0,
				totalBytes: 0, oldestAt: null, newestAt: null,
			};
		}
		return this.history.stats();
	}

	getHistoryRuns(deviceId?: string): HistoryRun[] {
		return this.history?.listRuns(deviceId) ?? [];
	}

	getBlockedHubDevices(): BlockedDevice[] {
		if (!Platform.isDesktop || !this.settings.hostMode) {
			return [];
		}
		return this.devices?.blockedDevices() ?? [];
	}

	async pruneHistory(): Promise<void> {
		await this.history?.prune();
	}

	async clearHistoryForDevice(deviceId: string): Promise<void> {
		if (!this.history || !this.settings.hostMode) {
			return;
		}
		await this.history.clearDevice(deviceId);
	}

	async clearAllHistory(): Promise<void> {
		if (!this.history || !this.settings.hostMode) {
			return;
		}
		await this.history.clearAll();
	}

	/**
	 * Удаляет устройство из списка хоста, отзывает его индивидуальный ключ и
	 * запрещает повторное сопряжение под тем же id.
	 */
	async revokeHubDevice(deviceId: string): Promise<void> {
		if (!Platform.isDesktop || !this.settings.hostMode || !this.devices) {
			throw new Error(t('Only the host can remove devices.', 'Удалять устройства может только хост.'));
		}
		if (deviceId === this.settings.deviceId) {
			throw new Error(t('The host cannot remove itself.', 'Хост не может удалить сам себя.'));
		}
		await this.devices.revoke(deviceId);
		this.server?.dropDeviceCommands(deviceId);
		for (const task of this.history?.listRestores(deviceId) ?? []) {
			if (task.status === 'pending' || task.status === 'started') {
				await this.history?.failRestore(task.id, t('The device was removed from the host.', 'Устройство удалено с хоста.'));
			}
		}
		this.updateStatusBar();
	}

	/** Разрешает удалённому устройству снова пройти спаривание по QR-коду хоста. */
	async unblockHubDevice(deviceId: string): Promise<void> {
		if (!Platform.isDesktop || !this.settings.hostMode || !this.devices) {
			throw new Error(t('Only the host can allow devices.', 'Разрешать устройства может только хост.'));
		}
		await this.devices.unblock(deviceId);
		this.updateStatusBar();
	}

	/** Запускает/останавливает опрос хаба после смены настроек или видимости окна. */
	updateHubPolling(): void {
		if (!this.ready || !this.canPollHub()) {
			this.stopHubPolling();
			return;
		}
		if (this.hubPollTimer !== null) {
			return;
		}
		this.hubPollTimer = window.setInterval(() => {
			void this.pollHubCommand();
		}, HUB_POLL_INTERVAL_MS);
		void this.pollHubCommand();
	}

	private stopHubPolling(): void {
		if (this.hubPollTimer !== null) {
			window.clearInterval(this.hubPollTimer);
			this.hubPollTimer = null;
		}
	}

	private canPollHub(): boolean {
		if (this.settings.hostMode || !this.settings.hubSyncEnabled) {
			return false;
		}
		if (
			!this.settings.clientHost.trim()
			|| (!this.settings.clientToken.trim() && !this.settings.pairingCode.trim())
		) {
			return false;
		}
		if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
			return false;
		}
		return true;
	}

	/** Один цикл опроса: забрать команду, выполнить, подтвердить результат. */
	private async pollHubCommand(): Promise<void> {
		if (
			this.hubPolling
			|| this.syncing
			|| this.reviewModalOpen
			|| !this.canPollHub()
		) {
			return;
		}
		this.hubPolling = true;
		let commandId: string | null = null;
		try {
			const command = await this.getClient().fetchHubCommand(this.settings.deviceId);
			if (!command || !this.canPollHub()) {
				return;
			}
			commandId = command.id;
			await this.ackHubCommand(command.id, 'started');
			if (command.type === 'restore') {
				if (!command.restore) {
					throw new Error(t('The host sent an invalid restore command.', 'Хост прислал некорректную команду восстановления.'));
				}
				const result = await this.applyRestoreCommand(command);
				await this.ackHubCommand(command.id, 'applied', undefined, result);
				commandId = null;
				return;
			}
			const outcome = await this.runSync({ origin: 'hub', hubName: command.hubName });
			switch (outcome.status) {
				case 'review':
				case 'identical':
				case 'error':
					await this.ackHubCommand(command.id, outcome.status, outcome.message);
					break;
				case 'busy':
					await this.ackHubCommand(
						command.id,
						'error',
						t('The device is busy with another sync.', 'Устройство занято другой синхронизацией.'),
					);
					break;
				case 'not-configured':
					await this.ackHubCommand(
						command.id,
						'error',
						t(
							'Sync is not configured on this device.',
							'На этом устройстве не настроена синхронизация.',
						),
					);
					break;
			}
		} catch (error) {
			debugLog('Hub command polling failed.', error);
			if (commandId) {
				await this.ackHubCommand(commandId, 'error', errorMessage(error));
			}
		} finally {
			this.hubPolling = false;
		}
	}

	private async ackHubCommand(
		id: string,
		status: HubCommandAckStatus,
		message?: string,
		result?: { beforeSha: string | null; afterSha: string },
	): Promise<void> {
		try {
			await this.getClient().ackHubCommand(id, status, message, result);
		} catch (error) {
			warnLog('Failed to acknowledge a hub command.', error);
		}
	}

	/**
	 * Выполняет команду хоста «вернуть версию/фрагмент». Текущая версия и результат
	 * заранее загружаются в историю, чтобы подтверждённое восстановление не потерялось.
	 */
	private async applyRestoreCommand(
		command: HubCommandNotice,
	): Promise<{ beforeSha: string | null; afterSha: string }> {
		const instruction = command.restore;
		if (!instruction) {
			throw new Error(t('The host sent an invalid restore command.', 'Хост прислал некорректную команду восстановления.'));
		}
		const path = normalizeVaultPath(instruction.path);
		if (
			!path || path !== instruction.path
			|| isPathIgnored(path, this.app.vault.configDir, this.settings.excludedFolders)
		) {
			throw new Error(t('The restore path is not allowed.', 'Путь восстановления запрещён.'));
		}
		const client = this.getClient();
		const source = await client.downloadHistoryBlob(instruction.sourceSha);
		const stat = await this.manager.stat(path);
		let current: ArrayBuffer | null = null;
		if (stat?.type === 'file') {
			current = await this.manager.readBinary(path);
			if (!current) {
				throw new Error(t('Could not read the current file.', 'Не удалось прочитать текущий файл.'));
			}
		}
		let next: ArrayBuffer;
		if (instruction.mode === 'fragment') {
			if (!current) {
				throw new Error(t(
					'The file no longer exists on this device. Restore the whole file instead.',
					'Файла на этом устройстве больше нет. Верните файл целиком.',
				));
			}
			if (!isTextPath(path)) {
				throw new Error(t('Only text files support fragment restore.', 'Восстановление фрагмента доступно только для текстовых файлов.'));
			}
			const oldText = decodeUtf8(source);
			const currentText = decodeUtf8(current);
			if (oldText.length > MAX_FRAGMENT_TEXT_LENGTH || currentText.length > MAX_FRAGMENT_TEXT_LENGTH) {
				throw new Error(t('The file is too large for fragment restore. Restore the whole file.', 'Файл слишком большой для восстановления фрагмента. Верните файл целиком.'));
			}
			const start = instruction.start ?? -1;
			const end = instruction.end ?? -1;
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > oldText.length) {
				throw new Error(t('The selected fragment is invalid.', 'Выбранный фрагмент некорректен.'));
			}
			const restored = restoreFragment(oldText, currentText, start, end);
			if (!restored.changed) {
				next = current;
			} else {
				const encoded = new TextEncoder().encode(restored.text);
				next = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
			}
		} else {
			next = source;
		}
		const beforeSha = current ? await sha256Hex(current) : null;
		const afterSha = await sha256Hex(next);
		if (current) {
			const uploaded = await client.uploadHistoryBlob(current);
			if (uploaded !== beforeSha) {
				throw new Error(t('History checksum mismatch.', 'Контрольная сумма истории не совпала.'));
			}
		}
		if (!current || afterSha !== beforeSha) {
			const uploaded = await client.uploadHistoryBlob(next);
			if (uploaded !== afterSha) {
				throw new Error(t('History checksum mismatch.', 'Контрольная сумма истории не совпала.'));
			}
		}
		if (instruction.mode === 'file' || !current || afterSha !== beforeSha) {
			const written = await this.manager.writeBinaryFile(path, next);
			await this.manager.recordFileState(
				path,
				afterSha,
				written?.mtime ?? Date.now(),
				next.byteLength,
				this.getDeviceName(),
			);
		}
		return { beforeSha, afterSha };
	}

	/** Uploads a local file to the desktop and records the new state in the manifest. */
	async uploadPath(path: string): Promise<void> {
		const data = await this.manager.readBinary(path);
		if (!data) {
			throw new Error(
				t(
					'File “{path}” was not found on this device.',
					'Файл «{path}» не найден на этом устройстве.',
					{ path },
				),
			);
		}
		const metadata = await this.getClient().uploadFile(
			path,
			data,
			this.getDeviceName(),
			this.currentSyncRunId,
		);
		const stat = await this.manager.stat(path);
		await this.manager.recordFileState(
			path,
			metadata.sha256,
			stat?.mtime ?? Date.now(),
			data.byteLength,
			this.getDeviceName(),
		);
	}

	/** Downloads a file from the desktop and records its state in the manifest. */
	async downloadPath(path: string): Promise<void> {
		const client = this.getClient();
		const runId = this.currentSyncRunId;
		const downloaded = await client.downloadFile(path);
		let oldSha: string | null = null;
		let oldData: ArrayBuffer | null = null;
		if (runId) {
			const oldStat = await this.manager.stat(path);
			if (oldStat?.type === 'file') {
				oldData = await this.manager.readBinary(path);
				if (!oldData) {
					throw new Error(t(
						'Could not read the current file before replacing it.',
						'Не удалось прочитать текущий файл перед заменой.',
					));
				}
				oldSha = await sha256Hex(oldData);
				if (oldSha !== downloaded.sha256) {
					const uploaded = await client.uploadHistoryBlob(oldData);
					if (uploaded !== oldSha) {
						throw new Error(t('History checksum mismatch.', 'Контрольная сумма истории не совпала.'));
					}
				}
			}
		}
		const stat = await this.manager.writeBinaryFile(path, downloaded.data);
		await this.manager.recordFileState(
			path,
			downloaded.sha256,
			stat?.mtime ?? downloaded.mtime ?? Date.now(),
			downloaded.size,
			this.getDeviceName(),
		);
		if (runId && oldSha !== downloaded.sha256) {
			try {
				await client.recordDownloadHistory(runId, path, oldSha, downloaded.sha256);
			} catch (error) {
				warnLog('Could not record the download in history.', error);
				new Notice(t(
					'File received, but its history entry was not saved.',
					'Файл получен, но запись о нём в истории не сохранилась.',
				));
			}
		}
	}

	/** Deletes the file on the phone and the desktop; both sides get a tombstone. */
	async deleteEverywhere(path: string): Promise<void> {
		const client = this.getClient();
		const runId = this.currentSyncRunId;
		let beforeSha: string | null = null;
		if (runId) {
			const stat = await this.manager.stat(path);
			if (stat?.type === 'file') {
				const old = await this.manager.readBinary(path);
				if (!old) {
					throw new Error(t(
						'Could not read the current file before deleting it.',
						'Не удалось прочитать текущий файл перед удалением.',
					));
				}
				beforeSha = await sha256Hex(old);
				const uploaded = await client.uploadHistoryBlob(old);
				if (uploaded !== beforeSha) {
					throw new Error(t('History checksum mismatch.', 'Контрольная сумма истории не совпала.'));
				}
			}
		}
		await client.tombstoneFile(path, this.getDeviceName(), runId, beforeSha);
		await this.manager.removeLocal(path);
		await this.manager.markTombstone(path, this.getDeviceName(), true);
	}

	/**
	 * Возвращает выбранную старую версию (или выделенный фрагмент) на ПК-хост.
	 * Текущая версия перед заменой сохраняется в историю.
	 */
	async restoreToHost(request: RestoreToHostRequest): Promise<{ restored: boolean; path: string }> {
		if (!Platform.isDesktop || !this.settings.hostMode || !this.history) {
			throw new Error(t('History restore is available only on the host.', 'Восстановление из истории доступно только на хосте.'));
		}
		const path = normalizeVaultPath(request.path);
		if (
			!path || path !== request.path
			|| isPathIgnored(path, this.app.vault.configDir, this.settings.excludedFolders)
		) {
			throw new Error(t('The restore path is not allowed.', 'Путь восстановления запрещён.'));
		}
		const source = await this.history.readBlob(request.sourceSha);
		if (!source) {
			throw new Error(t('This history version is no longer available.', 'Эта версия истории больше недоступна.'));
		}
		const stat = await this.manager.stat(path);
		let current: ArrayBuffer | null = null;
		if (stat?.type === 'file') {
			current = await this.manager.readBinary(path);
			if (!current) {
				throw new Error(t('Could not read the current file.', 'Не удалось прочитать текущий файл.'));
			}
		}
		let next: ArrayBuffer = source;
		if (request.mode === 'fragment') {
			if (!current) {
				throw new Error(t(
					'The file no longer exists on the PC. Restore the whole file instead.',
					'Файла на ПК больше нет. Верните файл целиком.',
				));
			}
			if (!isTextPath(path)) {
				throw new Error(t('Only text files support fragment restore.', 'Восстановление фрагмента доступно только для текстовых файлов.'));
			}
			const oldText = decodeUtf8(source);
			const currentText = decodeUtf8(current);
			if (oldText.length > MAX_FRAGMENT_TEXT_LENGTH || currentText.length > MAX_FRAGMENT_TEXT_LENGTH) {
				throw new Error(t('The file is too large for fragment restore. Restore the whole file.', 'Файл слишком большой для восстановления фрагмента. Верните файл целиком.'));
			}
			const start = request.start ?? -1;
			const end = request.end ?? -1;
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > oldText.length) {
				throw new Error(t('The selected fragment is invalid.', 'Выбранный фрагмент некорректен.'));
			}
			const restored = restoreFragment(oldText, currentText, start, end);
			if (!restored.changed) {
				new Notice(t('Nothing changed: this fragment is already in the current file.', 'Ничего не изменено: этот фрагмент уже есть в текущем файле.'));
				return { restored: false, path };
			}
			const encoded = new TextEncoder().encode(restored.text);
			next = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
		}
		const oldSha = current ? await sha256Hex(current) : null;
		const newSha = await sha256Hex(next);
		if (oldSha === newSha) {
			new Notice(t('The file on the PC already has this content.', 'На ПК уже лежит это содержимое.'));
			return { restored: false, path };
		}
		if (current) {
			await this.history.putBlob(current);
		}
		await this.history.putBlob(next);
		const written = await this.manager.writeBinaryFile(path, next);
		await this.manager.recordFileState(
			path,
			newSha,
			written?.mtime ?? Date.now(),
			next.byteLength,
			this.getDeviceName(),
		);
		await this.history.recordChange({
			runId: newHistoryId(),
			deviceId: request.deviceId,
			deviceName: request.deviceName || t('LAN client', 'LAN-клиент'),
			path,
			action: 'restore',
			kind: 'restore',
			hostBefore: oldSha,
			hostAfter: newSha,
		});
		new Notice(t(
			'History version restored on the PC. It will reach the other device on the next sync.',
			'Версия восстановлена на ПК. На устройство она попадёт при следующей синхронизации.',
		));
		return { restored: true, path };
	}

	/** Ставит восстановление в постоянную очередь хоста для конкретного устройства. */
	async restoreToDevice(request: RestoreToHostRequest): Promise<RestoreTask> {
		if (!Platform.isDesktop || !this.settings.hostMode || !this.history || !this.devices) {
			throw new Error(t('History restore is available only on the host.', 'Восстановление из истории доступно только на хосте.'));
		}
		const device = this.devices.get(request.deviceId);
		if (!device) {
			throw new Error(t('This device is no longer paired with the host.', 'Это устройство больше не сопряжено с хостом.'));
		}
		if (!this.server?.isRunning) {
			throw new Error(t('The host server is not running. Start it before restoring to a device.', 'Сервер хоста не запущен. Запустите его перед восстановлением на устройство.'));
		}
		if (!this.settings.hubSyncEnabled) {
			throw new Error(t('Hub commands are disabled in the host settings.', 'Команды хоста выключены в настройках.'));
		}
		if (this.history.hasActiveRestore(device.id)) {
			throw new Error(t(
				'A restore is already waiting for this device. Wait until it finishes.',
				'Для этого устройства уже ожидает восстановление. Дождитесь его выполнения.',
			));
		}
		const path = normalizeVaultPath(request.path);
		const source = await this.history.readBlob(request.sourceSha);
		if (!source || !path) {
			throw new Error(t('This history version is no longer available.', 'Эта версия истории больше недоступна.'));
		}
		const instruction = {
			path,
			mode: request.mode,
			sourceSha: request.sourceSha,
			...(request.mode === 'fragment' ? { start: request.start, end: request.end } : {}),
		};
		if (request.mode === 'fragment') {
			if (!isTextPath(path)) {
				throw new Error(t('Only text files support fragment restore.', 'Восстановление фрагмента доступно только для текстовых файлов.'));
			}
			const oldText = decodeUtf8(source);
			const start = request.start ?? -1;
			const end = request.end ?? -1;
			if (
				oldText.length > MAX_FRAGMENT_TEXT_LENGTH
				|| !Number.isInteger(start) || !Number.isInteger(end)
				|| start < 0 || end <= start || end > oldText.length
			) {
				throw new Error(t('The selected fragment is invalid.', 'Выбранный фрагмент некорректен.'));
			}
			instruction.start = start;
			instruction.end = end;
		}
		const task = await this.history.enqueueRestore({
			deviceId: device.id,
			deviceName: device.name,
			...instruction,
		});
		new Notice(t(
			'Restore queued for “{device}”. It will run when Obsidian on that device is open and connected.',
			'Восстановление поставлено в очередь для «{device}». Оно выполнится, когда Obsidian на устройстве будет открыт и на связи.',
			{ device: device.name },
		), 8000);
		return task;
	}

	readLocalBinary(path: string): Promise<ArrayBuffer | null> {
		return this.manager.readBinary(path);
	}

	async readServerBinary(path: string): Promise<ArrayBuffer> {
		const downloaded = await this.getClient().downloadFile(path);
		return downloaded.data;
	}

	private getClient(): SyncClient {
		if (!this.syncClient) {
			this.syncClient = new SyncClient(
				() => this.settings,
				() => this.manifest.version,
				() => this.saveSettings(),
			);
		}
		return this.syncClient;
	}

	private async loadSettings(): Promise<void> {
		const loaded = (await this.loadData()) as Partial<LanSyncSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(loaded ?? {}) };
		this.settings.excludedFolders = Array.isArray(this.settings.excludedFolders)
			? this.settings.excludedFolders
					.filter((value): value is string => typeof value === 'string')
					.map((value) => value.trim())
					.filter((value) => value.length > 0)
			: [];
		if (!this.settings.deviceId) {
			this.settings.deviceId = createDeviceId();
		}
		if (!this.settings.deviceName) {
			this.settings.deviceName = this.defaultDeviceName();
		}
		if (this.settings.uiLanguage !== 'auto' && this.settings.uiLanguage !== 'en' && this.settings.uiLanguage !== 'ru') {
			this.settings.uiLanguage = 'auto';
		}
		if (typeof this.settings.debugLogging !== 'boolean') {
			this.settings.debugLogging = false;
		}
		if (typeof loaded?.hostMode === 'boolean') {
			this.settings.hostMode = Platform.isDesktop && loaded.hostMode;
		} else {
			// 2.0: устройство с запущенным сервером становится хостом, телефон — клиентом.
			this.settings.hostMode = Platform.isDesktop && loaded?.serverEnabled !== false;
		}
		this.settings.serverEnabled = this.settings.hostMode;
		if (typeof this.settings.pairingCode !== 'string') {
			this.settings.pairingCode = '';
		}
		if (typeof this.settings.hostId !== 'string') {
			this.settings.hostId = '';
		}
		if (!this.settings.hostId && !this.settings.pairingCode && this.settings.clientToken) {
			// В 2.0 в clientToken лежал общий токен. Теперь это код первичного сопряжения.
			this.settings.pairingCode = this.settings.clientToken;
			this.settings.clientToken = '';
		}
		if (
			!Number.isInteger(this.settings.historyRetentionDays)
			|| this.settings.historyRetentionDays < 1
			|| this.settings.historyRetentionDays > 365
		) {
			this.settings.historyRetentionDays = DEFAULT_SETTINGS.historyRetentionDays;
		}
		if (
			!Number.isFinite(this.settings.historyMaxMb)
			|| this.settings.historyMaxMb < 16
			|| this.settings.historyMaxMb > 102400
		) {
			this.settings.historyMaxMb = DEFAULT_SETTINGS.historyMaxMb;
		}
		if (typeof this.settings.hubSyncEnabled !== 'boolean') {
			this.settings.hubSyncEnabled = true;
		}
		if (!this.settings.authToken) {
			this.settings.authToken = randomHex(16);
		}
		if (!Number.isFinite(this.settings.serverPort)) {
			this.settings.serverPort = DEFAULT_SERVER_PORT;
		}
		if (!Number.isFinite(this.settings.clientPort)) {
			this.settings.clientPort = DEFAULT_SERVER_PORT;
		}
		if (!Number.isFinite(this.settings.requestTimeoutMs)) {
			this.settings.requestTimeoutMs = DEFAULT_SETTINGS.requestTimeoutMs;
		}
		if (!Number.isFinite(this.settings.maxFileSizeMb)) {
			this.settings.maxFileSizeMb = DEFAULT_SETTINGS.maxFileSizeMb;
		}
		if (
			!Number.isInteger(this.settings.parallelTransfers)
			|| this.settings.parallelTransfers < 1
			|| this.settings.parallelTransfers > 6
		) {
			this.settings.parallelTransfers = DEFAULT_SETTINGS.parallelTransfers;
		}
		await this.saveSettings();
	}

	private defaultDeviceName(): string {
		if (Platform.isAndroidApp) {
			return 'Android';
		}
		if (Platform.isIosApp) {
			return 'iPhone/iPad';
		}
		if (Platform.isMacOS) {
			return 'macOS';
		}
		if (Platform.isWin) {
			return 'Windows';
		}
		if (Platform.isLinux) {
			return 'Linux';
		}
		return 'Obsidian';
	}

	private registerCommands(): void {
		this.addCommand({
			id: 'sync-now',
			name: t('Sync now', 'Синхронизировать сейчас'),
			callback: () => {
				void this.runSync();
			},
		});
		this.addCommand({
			id: 'ping-server',
			name: t('Test connection to desktop', 'Проверить соединение с ПК'),
			callback: () => {
				void this.testConnection();
			},
		});
		this.addCommand({
			id: 'restart-server',
			name: t('Restart LAN server', 'Перезапустить LAN-сервер'),
			checkCallback: (checking) => {
				if (!Platform.isDesktop || !this.settings.hostMode) {
					return false;
				}
				if (!checking) {
					void this.restartServer();
				}
				return true;
			},
		});
		this.addCommand({
			id: 'copy-connection',
			name: t('Copy connection string (JSON)', 'Скопировать строку подключения (JSON)'),
			checkCallback: (checking) => {
				if (!Platform.isDesktop || !this.settings.hostMode) {
					return false;
				}
				if (!checking) {
					void this.copyConnectionString();
				}
				return true;
			},
		});
		this.addCommand({
			id: 'hub-devices',
			name: t('Host: connected devices', 'Хост: подключённые устройства'),
			checkCallback: (checking) => {
				if (!Platform.isDesktop || !this.settings.hostMode) {
					return false;
				}
				if (!checking) {
					this.openHubDevices();
				}
				return true;
			},
		});
		this.addCommand({
			id: 'hub-sync-all',
			name: t(
				'Host: sync with all devices',
				'Хост: синхронизировать со всеми устройствами',
			),
			checkCallback: (checking) => {
				if (
					!Platform.isDesktop
					|| !this.settings.hostMode
					|| !this.settings.hubSyncEnabled
					|| !this.server?.isRunning
				) {
					return false;
				}
				if (!checking) {
					void this.triggerHubSync();
				}
				return true;
			},
		});
		this.addCommand({
			id: 'host-history',
			name: t('Host: sync history', 'Хост: история синхронизаций'),
			checkCallback: (checking) => {
				if (!Platform.isDesktop || !this.settings.hostMode) {
					return false;
				}
				if (!checking) {
					this.openHistory();
				}
				return true;
			},
		});
	}

	private async testConnection(): Promise<void> {
		try {
			const ping = await this.pingServer();
			new Notice(
				t(
					'LAN Vault Bridge: connected to “{device}” (v{version})',
					'LAN Vault Bridge: подключено к «{device}» (v{version})',
					{ device: ping.deviceName, version: ping.version },
				),
			);
		} catch (error) {
			new Notice(
				t('LAN Vault Bridge: {error}', 'LAN Vault Bridge: {error}', {
					error: errorMessage(error),
				}),
				10000,
			);
		}
	}

	private async copyConnectionString(): Promise<void> {
		const addresses = detectLocalAddresses();
		if (addresses.length === 0) {
			new Notice(
				t(
					'Could not determine the external IPv4 address of this desktop.',
					'Не удалось определить внешний IPv4-адрес этого ПК.',
				),
				8000,
			);
			return;
		}
		const json = connectionJson(
			addresses[0].address,
			this.settings.serverPort,
			this.settings.authToken,
		);
		const copied = await copyText(json);
		new Notice(
			copied
				? t(
						'Connection string copied ({host}:{port}).',
						'Строка подключения скопирована ({host}:{port}).',
						{ host: addresses[0].address, port: this.settings.serverPort },
					)
				: t(
						'Could not copy the connection string.',
						'Не удалось скопировать строку подключения.',
					),
		);
	}

	private async handleLayoutReady(): Promise<void> {
		if (this.unloaded) {
			return;
		}
		this.registerVaultEvents();
		this.registerDomEvent(document, 'visibilitychange', () => {
			this.updateHubPolling();
		});
		try {
			await this.manager.reconcile();
		} catch (error) {
			errorLog('Initial manifest reconciliation failed.', error);
		}
		this.updateHubPolling();
		this.updateStatusBar();
	}

	private registerVaultEvents(): void {
		const vault = this.app.vault;
		this.registerEvent(
			vault.on('create', (file) => {
				void this.manager.handleCreate(file).catch((error: unknown) => {
					errorLog('vault.create failed.', error);
				});
			}),
		);
		this.registerEvent(
			vault.on('modify', (file) => {
				void this.manager.handleModify(file).catch((error: unknown) => {
					errorLog('vault.modify failed.', error);
				});
			}),
		);
		this.registerEvent(
			vault.on('delete', (file) => {
				void this.manager.handleDelete(file).catch((error: unknown) => {
					errorLog('vault delete event failed.', error);
				});
			}),
		);
		this.registerEvent(
			vault.on('rename', (file, oldPath) => {
				void this.manager.handleRename(file, oldPath).catch((error: unknown) => {
					errorLog('vault.rename failed.', error);
				});
			}),
		);
	}

	private updateStatusBar(): void {
		if (!this.statusBarEl) {
			return;
		}
		let text: string;
		if (this.syncing) {
			text = t('LAN: syncing…', 'LAN: синхронизация…');
		} else if (Platform.isDesktop && this.settings.hostMode) {
			if (this.server?.isRunning) {
				const count = this.devices?.size ?? 0;
				text = t(
					'LAN: host :{port} · {count} device(s)',
					'LAN: хост :{port} · {count} устр.',
					{ port: this.server.getPort(), count },
				);
			} else {
				text = t('LAN: host is not running', 'LAN: хост не запущен');
			}
		} else {
			text = this.settings.clientHost
				? `LAN: ${this.settings.clientHost}`
				: t('LAN: not configured', 'LAN: не настроен');
		}
		this.statusBarEl.setText(text);
		this.statusBarEl.setAttribute('title', this.statusBarTitle());
	}

	private statusBarTitle(): string {
		if (Platform.isDesktop && this.settings.hostMode && this.server?.isRunning) {
			const devices = this.getHubDevices();
			if (devices.length === 0) {
				return t(
					'LAN Vault Bridge — no devices have connected yet. Click to open the device list.',
					'LAN Vault Bridge — устройства ещё не подключались. Нажмите, чтобы открыть список.',
				);
			}
			const online = devices.filter((view) => view.online).length;
			const names = devices
				.slice(0, 6)
				.map((view) => `${view.device.name}${view.online ? ' ●' : ''}`)
				.join(', ');
			return t(
				'LAN Vault Bridge — {count} device(s), {online} online: {names}. Click to open the device list.',
				'LAN Vault Bridge — {count} устр., {online} онлайн: {names}. Нажмите, чтобы открыть список.',
				{ count: devices.length, online, names },
			);
		}
		return t(
			'LAN Vault Bridge — click to sync',
			'LAN Vault Bridge — нажмите, чтобы синхронизировать',
		);
	}
}
