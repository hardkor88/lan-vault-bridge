import { Notice, Platform, Plugin } from 'obsidian';
import type {
	HubCommand,
	HubCommandAckStatus,
	HubDeviceView,
	HubSyncRequestResult,
	LanSyncSettings,
	PingResponse,
	SyncHost,
	SyncRunOutcome,
} from './types';
import { DEFAULT_SERVER_PORT, DEFAULT_SETTINGS } from './types';
import { ManifestManager } from './manifest';
import { DeviceRegistry } from './devices';
import { DesktopSyncServer } from './server';
import { SyncClient } from './client';
import { LanSyncSettingTab } from './settings';
import { SyncReviewModal } from './ui/SyncReviewModal';
import { HubDevicesModal } from './ui/HubDevicesModal';
import { setUiLanguage, t } from './i18n';
import { debugLog, errorLog, setDebugLogging, warnLog } from './logger';
import {
	connectionJson,
	copyText,
	createDeviceId,
	detectLocalAddresses,
	errorMessage,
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

	private statusBarEl: HTMLElement | null = null;
	private syncClient: SyncClient | null = null;
	private syncing = false;
	private restartTimer: number | null = null;
	private unloaded = false;
	private ready = false;
	private hubPollTimer: number | null = null;
	private hubPolling = false;
	private reviewModalOpen = false;

	override async onload(): Promise<void> {
		await this.loadSettings();
		setUiLanguage(this.settings.uiLanguage);
		setDebugLogging(this.settings.debugLogging);

		this.manager = new ManifestManager(this);
		await this.manager.load();
		if (Platform.isDesktop) {
			this.devices = new DeviceRegistry(this);
			await this.devices.load();
		}

		this.addSettingTab(new LanSyncSettingTab(this.app, this));
		this.registerCommands();

		this.statusBarEl = this.addStatusBarItem() ?? null;
		if (this.statusBarEl) {
			this.statusBarEl.addClass('lan-sync-status');
			this.registerDomEvent(this.statusBarEl, 'click', () => {
				if (Platform.isDesktop && this.server?.isRunning) {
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
		if (Platform.isDesktop && this.settings.serverEnabled) {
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
		if (!Platform.isDesktop || this.unloaded || !this.devices) {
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
		if (this.settings.serverEnabled) {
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
				new Notice(
					t(
						'Vaults are identical: no changes found',
						'Хранилища идентичны: изменений не обнаружено',
					),
				);
				return { status: 'identical' };
			}
			this.reviewModalOpen = true;
			try {
				new SyncReviewModal(this.app, this, diff, () => {
					this.reviewModalOpen = false;
				}).open();
			} catch (error) {
				this.reviewModalOpen = false;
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
		if (!registry) {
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
		return devices.map((device) => ({
			device,
			online: registry.isOnline(device),
			command: latest.get(device.id) ?? null,
		}));
	}

	/** Ставит команду синхронизации в очередь (только с ПК-хаба). */
	requestHubSync(deviceIds?: string[]): HubSyncRequestResult {
		if (!Platform.isDesktop) {
			throw new Error(
				t(
					'Only the desktop hub can start sync with other devices.',
					'Запускать синхронизацию с другими устройствами может только ПК-хаб.',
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
		if (!Platform.isDesktop) {
			return;
		}
		new HubDevicesModal(this.app, this).open();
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
		if (!this.settings.hubSyncEnabled) {
			return false;
		}
		if (!this.settings.clientHost.trim() || !this.settings.clientToken.trim()) {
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
	): Promise<void> {
		try {
			await this.getClient().ackHubCommand(id, status, message);
		} catch (error) {
			warnLog('Failed to acknowledge a hub command.', error);
		}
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
		const metadata = await this.getClient().uploadFile(path, data, this.getDeviceName());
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
		const downloaded = await this.getClient().downloadFile(path);
		const stat = await this.manager.writeBinaryFile(path, downloaded.data);
		await this.manager.recordFileState(
			path,
			downloaded.sha256,
			stat?.mtime ?? downloaded.mtime ?? Date.now(),
			downloaded.size,
			this.getDeviceName(),
		);
	}

	/** Deletes the file on the phone and the desktop; both sides get a tombstone. */
	async deleteEverywhere(path: string): Promise<void> {
		await this.getClient().tombstoneFile(path, this.getDeviceName());
		await this.manager.removeLocal(path);
		await this.manager.markTombstone(path, this.getDeviceName(), true);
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
				if (!Platform.isDesktop) {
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
				if (!Platform.isDesktop) {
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
			name: t('Hub: connected devices', 'Хаб: подключённые устройства'),
			checkCallback: (checking) => {
				if (!Platform.isDesktop || !this.server?.isRunning) {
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
				'Hub: sync with all devices',
				'Хаб: синхронизировать со всеми устройствами',
			),
			checkCallback: (checking) => {
				if (
					!Platform.isDesktop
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
		} else if (Platform.isDesktop) {
			if (this.server?.isRunning) {
				const count = this.devices?.size ?? 0;
				text = t(
					'LAN: server :{port} · {count} device(s)',
					'LAN: сервер :{port} · {count} устр.',
					{ port: this.server.getPort(), count },
				);
			} else if (this.settings.serverEnabled) {
				text = t('LAN: server not running', 'LAN: сервер не запущен');
			} else {
				text = t('LAN: server off', 'LAN: сервер выкл.');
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
		if (Platform.isDesktop && this.server?.isRunning) {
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
