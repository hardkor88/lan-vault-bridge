import type { App } from 'obsidian';

/**
 * Версия схемы манифеста. Увеличивается при несовместимых изменениях формата.
 */
export const MANIFEST_SCHEMA_VERSION = 1;

export const DEFAULT_SERVER_PORT = 27123;

export type FileStatus = 'active' | 'deleted_tombstone';

/**
 * Запись о файле в манифесте. Tombstone-записи никогда не удаляются автоматически:
 * это и есть защита от случайного удаления и от «воскрешения» файлов.
 */
export interface FileMetadata {
	path: string;
	sha256: string;
	mtime: number;
	size: number;
	status: FileStatus;
	deletedAt?: number;
	lastModifiedDevice: string;
}

export interface VaultManifest {
	schemaVersion: number;
	deviceId: string;
	deviceName: string;
	updatedAt: number;
	files: Record<string, FileMetadata>;
}

/**
 * Причина попадания файла в секцию «Наличие файлов».
 */
export type ConflictReason =
	| 'only_on_client'
	| 'only_on_server'
	| 'deleted_on_server'
	| 'deleted_on_client'
	| 'modified_after_server_delete'
	| 'modified_after_client_delete';

export interface FileConflict {
	path: string;
	reason: ConflictReason;
	client?: FileMetadata;
	server?: FileMetadata;
}

export interface ContentDiff {
	path: string;
	client: FileMetadata;
	server: FileMetadata;
}

export interface SyncDiff {
	generatedAt: number;
	serverDeviceName: string;
	/** Идентификатор запуска на хосте: к нему привязываются снимки истории. */
	syncRunId?: string;
	fileConflicts: FileConflict[];
	contentDiffs: ContentDiff[];
}

export interface PingResponse {
	status: 'ok';
	deviceName: string;
	version: string;
}

/** Версия схемы файла devices.json (реестр устройств хаба). */
export const DEVICES_SCHEMA_VERSION = 2;

/**
 * Устройство, которое хотя бы раз подключалось к этому хабу.
 * Реестр нужен, чтобы ПК показывал количество устройств и мог инициировать синхронизацию.
 */
export interface PairedDevice {
	id: string;
	name: string;
	version: string;
	platform: string;
	address: string;
	firstSeen: number;
	lastSeen: number;
	lastSyncAt?: number;
	syncCount: number;
}

export interface KnownDevicesFile {
	schemaVersion: number;
	devices: PairedDevice[];
	/** Индивидуальный ключ каждого устройства. В 2.0 здесь был только общий токен. */
	tokens?: Record<string, string>;
	blockedDevices?: BlockedDevice[];
}

/** Удалённое устройство остаётся заблокированным, пока хост не разрешит его снова. */
export interface BlockedDevice {
	id: string;
	name: string;
	blockedAt: number;
}

export type HubCommandType = 'sync' | 'restore';

/**
 * Команда, которую хаб ставит в очередь для устройства.
 * Устройство забирает её опросом (GET /api/hub/commands) и подтверждает через ack.
 */
export type HubCommandStatus =
	| 'pending'
	| 'delivered'
	| 'started'
	| 'review'
	| 'identical'
	| 'error'
	| 'timeout'
	| 'applied';

export interface HubCommand {
	id: string;
	type: HubCommandType;
	deviceId: string;
	deviceName: string;
	hubName: string;
	createdAt: number;
	deliveredAt?: number;
	status: HubCommandStatus;
	message?: string;
	restore?: RestoreInstruction;
}

/** Команда в том виде, в каком её получает клиент. */
export interface HubCommandNotice {
	id: string;
	type: HubCommandType;
	createdAt: number;
	hubName: string;
	restore?: RestoreInstruction;
}

export type HubCommandAckStatus = 'started' | 'review' | 'identical' | 'error' | 'applied';

export interface HubSyncRequestResult {
	requested: number;
	skipped: number;
	commands: HubCommand[];
}

/** Итог одного запуска runSync(): используется для ack хабу. */
export type SyncRunStatus = 'review' | 'identical' | 'error' | 'busy' | 'not-configured';

export interface SyncRunOutcome {
	status: SyncRunStatus;
	message?: string;
}

/** Строка списка устройств в окне хаба. */
export interface HubDeviceView {
	device: PairedDevice;
	online: boolean;
	command: HubCommand | null;
	/** Последняя задача восстановления для этого устройства (если есть). */
	restore?: RestoreTask | null;
}

export interface ApiErrorBody {
	status: 'error';
	message: string;
	code?: string;
}

export interface DownloadedFile {
	data: ArrayBuffer;
	mtime: number;
	sha256: string;
	size: number;
}

export interface ReconcileResult {
	scanned: number;
	hashed: number;
	restored: number;
	tombstoned: number;
	oversized: string[];
}

export type UiLanguage = 'auto' | 'en' | 'ru';

export interface LanSyncSettings {
	deviceId: string;
	deviceName: string;
	uiLanguage: UiLanguage;
	/** Write diagnostic messages to the developer console. */
	debugLogging: boolean;
	/**
	 * Это устройство — хост: только он хранит реестр устройств, общую историю и
	 * выполняет административные действия. Одновременно в спаренной сети один хост.
	 */
	hostMode: boolean;
	/** Устаревшее поле 2.0; синхронизируется с hostMode для совместимости data.json. */
	serverEnabled: boolean;
	serverPort: number;
	/** 32 hex-символа: код сопряжения из QR. По нему устройство получает свой ключ. */
	authToken: string;
	clientHost: string;
	clientPort: number;
	/** Индивидуальный ключ, выданный хосту при спаривании. */
	clientToken: string;
	/** Код из QR/буфера обмена. Используется один раз для получения clientToken. */
	pairingCode: string;
	/** Идентификатор хоста, к которому привязано устройство. */
	hostId: string;
	requestTimeoutMs: number;
	maxFileSizeMb: number;
	/** Number of file transfers performed in parallel (1–6). */
	parallelTransfers: number;
	excludedFolders: string[];
	/**
	 * Разрешить синхронизацию по запросу хаба.
	 * На ПК-хабе включает кнопку «Синхронизировать все устройства» и очередь команд.
	 * На телефоне/клиенте разрешает фоновый опрос хаба и выполнение его команд.
	 */
	hubSyncEnabled: boolean;
	/** Сколько дней хост хранит снимки истории. */
	historyRetentionDays: number;
	/** Максимальный размер уникальных снимков истории на хосте, МБ. */
	historyMaxMb: number;
}

export const DEFAULT_SETTINGS: LanSyncSettings = {
	deviceId: '',
	deviceName: '',
	uiLanguage: 'auto',
	debugLogging: false,
	hostMode: false,
	serverEnabled: true,
	serverPort: DEFAULT_SERVER_PORT,
	authToken: '',
	clientHost: '',
	clientPort: DEFAULT_SERVER_PORT,
	clientToken: '',
	pairingCode: '',
	hostId: '',
	requestTimeoutMs: 20000,
	maxFileSizeMb: 50,
	parallelTransfers: 4,
	excludedFolders: [],
	hubSyncEnabled: true,
	historyRetentionDays: 7,
	historyMaxMb: 2048,
};

export type HistoryAction = 'upload' | 'download' | 'delete' | 'restore';
export type HistoryRunKind = 'sync' | 'restore';

/**
 * Изменение одного файла в рамках синхронизации или восстановления.
 * undefined — состояние стороны неизвестно/не относится к операции;
 * null — файла на этой стороне не было; строка — SHA-256 содержимого из HistoryStore.
 */
export interface HistoryChange {
	path: string;
	action: HistoryAction;
	hostBefore?: string | null;
	hostAfter?: string | null;
	deviceBefore?: string | null;
	deviceAfter?: string | null;
}

/** Запись таймлайна конкретного устройства. Хранится только на хосте. */
export interface HistoryRun {
	id: string;
	deviceId: string;
	deviceName: string;
	createdAt: number;
	kind: HistoryRunKind;
	changes: HistoryChange[];
}

export type RestoreMode = 'file' | 'fragment';

/** Что именно вернуть. SHA-256 указывает на полный старый текст/файл в хранилище хоста. */
export interface RestoreInstruction {
	path: string;
	mode: RestoreMode;
	sourceSha: string;
	/** Выделенный диапазон в старом тексте, UTF-16 code units. Только для mode=fragment. */
	start?: number;
	end?: number;
}

export type RestoreTaskStatus = 'pending' | 'started' | 'applied' | 'error';

/** Отложенное восстановление на устройство. Переживает закрытие/перезапуск хоста. */
export interface RestoreTask extends RestoreInstruction {
	id: string;
	deviceId: string;
	deviceName: string;
	createdAt: number;
	status: RestoreTaskStatus;
	message?: string;
	beforeSha?: string | null;
	afterSha?: string;
}

export interface HistoryStats {
	runCount: number;
	changeCount: number;
	deviceCount: number;
	blobCount: number;
	totalBytes: number;
	oldestAt: number | null;
	newestAt: number | null;
}

export interface RecordHistoryChangeInput {
	runId: string;
	deviceId: string;
	deviceName: string;
	path: string;
	action: HistoryAction;
	kind?: HistoryRunKind;
	hostBefore?: string | null;
	hostAfter?: string | null;
	deviceBefore?: string | null;
	deviceAfter?: string | null;
}

export interface RestoreToHostRequest {
	deviceId: string;
	deviceName: string;
	path: string;
	sourceSha: string;
	mode: RestoreMode;
	start?: number;
	end?: number;
}

/**
 * Контекст, который плагин предоставляет менеджеру манифеста и серверу.
 * Позволяет не завязываться на конкретный класс плагина и не плодить циклические импорты.
 */
export interface SyncHost {
	app: App;
	manifest: { id: string; dir?: string; version: string };
	getSettings(): LanSyncSettings;
	saveSettings(): Promise<void>;
	getDeviceId(): string;
	getDeviceName(): string;
}

export interface ConnectionPayload {
	ip: string;
	port: number;
	token: string;
}

export interface LocalAddressInfo {
	address: string;
	iface: string;
	score: number;
}

declare global {
	interface Window {
		/** Node.js require доступен только в desktop-сборке Obsidian (Electron). */
		require?: (moduleId: string) => unknown;
	}
}
