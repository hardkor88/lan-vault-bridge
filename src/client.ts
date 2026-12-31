import { Platform, requestUrl } from 'obsidian';
import type { RequestUrlResponse } from 'obsidian';
import { sha256Hex } from './manifest';
import type {
	DownloadedFile,
	FileMetadata,
	HubCommandAckStatus,
	HubCommandNotice,
	LanSyncSettings,
	PingResponse,
	RestoreInstruction,
	SyncDiff,
	VaultManifest,
} from './types';
import { errorMessage, isValidPort, withTimeout } from './utils';
import { t } from './i18n';

export class SyncClientError extends Error {
	readonly status?: number;
	readonly code?: string;

	constructor(message: string, status?: number, code?: string) {
		super(message);
		this.name = 'SyncClientError';
		this.status = status;
		this.code = code;
	}
}

interface SendOptions {
	url: string;
	method: 'GET' | 'POST' | 'DELETE';
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	contentType?: string;
	timeoutMs: number;
}

/**
 * Клиентская обёртка над Obsidian requestUrl.
 *
 * requestUrl использует нативный HTTP-стек Capacitor/Electron, поэтому:
 *  - нет CORS-блокировок при обращении к http://192.168.x.x;
 *  - нет Mixed Content-блокировки на Android (https/capacitor -> http).
 * Обычный браузерный fetch на мобильном здесь не работает.
 */
export class SyncClient {
	private readonly getSettings: () => LanSyncSettings;
	private readonly getVersion: () => string;
	private readonly saveSettings: () => Promise<void>;
	private pairingPromise: Promise<void> | null = null;

	constructor(
		getSettings: () => LanSyncSettings,
		getVersion: () => string = () => '',
		saveSettings: () => Promise<void> = async () => undefined,
	) {
		this.getSettings = getSettings;
		this.getVersion = getVersion;
		this.saveSettings = saveSettings;
	}

	get baseUrl(): string {
		return this.resolveBaseUrl(this.getSettings());
	}

	async ping(): Promise<PingResponse> {
		const response = await this.send({
			url: `${this.baseUrl}/api/ping`,
			method: 'GET',
			headers: await this.authHeaders(),
			timeoutMs: Math.min(this.getSettings().requestTimeoutMs, 15000),
		});
		const payload = response.json as Partial<PingResponse> | null;
		if (!payload || payload.status !== 'ok' || typeof payload.deviceName !== 'string') {
			throw new SyncClientError(
				t(
					'The server returned an unexpected response to /api/ping.',
					'Сервер вернул неожиданный ответ на /api/ping.',
				),
			);
		}
		return {
			status: 'ok',
			deviceName: payload.deviceName,
			version: typeof payload.version === 'string' ? payload.version : 'unknown',
		};
	}

	async fetchDiff(manifest: VaultManifest): Promise<SyncDiff> {
		const settings = this.getSettings();
		const response = await this.send({
			url: `${this.baseUrl}/api/sync/diff`,
			method: 'POST',
			headers: await this.authHeaders({ 'Content-Type': 'application/json' }),
			body: JSON.stringify(manifest),
			contentType: 'application/json',
			// Первый reconcile на ПК может хешировать всё хранилище.
			timeoutMs: Math.max(settings.requestTimeoutMs, 120000),
		});
		const payload = response.json as Partial<SyncDiff> | null;
		if (
			!payload
			|| !Array.isArray(payload.fileConflicts)
			|| !Array.isArray(payload.contentDiffs)
		) {
			throw new SyncClientError(
				t(
					'The server returned an invalid SyncDiff object.',
					'Сервер вернул некорректный объект SyncDiff.',
				),
			);
		}
		return {
			generatedAt: typeof payload.generatedAt === 'number' ? payload.generatedAt : Date.now(),
			serverDeviceName: typeof payload.serverDeviceName === 'string'
				? payload.serverDeviceName
				: t('Desktop', 'ПК'),
			syncRunId: typeof payload.syncRunId === 'string' ? payload.syncRunId : '',
			fileConflicts: payload.fileConflicts,
			contentDiffs: payload.contentDiffs,
		};
	}

	async downloadFile(path: string): Promise<DownloadedFile> {
		const settings = this.getSettings();
		const response = await this.send({
			url: `${this.baseUrl}/api/file?path=${encodeURIComponent(path)}`,
			method: 'GET',
			headers: await this.authHeaders(),
			timeoutMs: Math.max(settings.requestTimeoutMs, 120000),
		});
		const data = response.arrayBuffer;
		const headerSha = this.headerValue(response.headers, 'x-file-sha256');
		const headerMtime = Number(this.headerValue(response.headers, 'x-file-mtime') ?? '0');
		let sha256 = headerSha;
		if (sha256) {
			const actual = await sha256Hex(data);
			if (actual !== sha256) {
				throw new SyncClientError(
					t(
						'Checksum for “{path}” does not match: the data was corrupted in transit.',
						'Контрольная сумма файла «{path}» не совпала: данные повреждены при передаче.',
						{ path },
					),
					undefined,
					'sha_mismatch',
				);
			}
		} else {
			sha256 = await sha256Hex(data);
		}
		return {
			data,
			sha256,
			mtime: Number.isFinite(headerMtime) && headerMtime > 0 ? headerMtime : Date.now(),
			size: data.byteLength,
		};
	}

	async uploadFile(
		path: string,
		data: ArrayBuffer,
		deviceName: string,
		runId?: string | null,
	): Promise<FileMetadata> {
		const settings = this.getSettings();
		const extra: Record<string, string> = {
			'X-Device-Id': settings.deviceId,
			'X-Device-Name': encodeURIComponent(deviceName),
		};
		if (runId) {
			extra['X-Sync-Run-Id'] = runId;
		}
		const response = await this.send({
			url: `${this.baseUrl}/api/file?path=${encodeURIComponent(path)}`,
			method: 'POST',
			headers: await this.authHeaders(extra),
			body: data,
			contentType: 'application/octet-stream',
			timeoutMs: Math.max(settings.requestTimeoutMs, 180000),
		});
		return this.parseMetadata(response, path);
	}

	async tombstoneFile(
		path: string,
		deviceName: string,
		runId?: string | null,
		deviceBeforeSha?: string | null,
	): Promise<FileMetadata | null> {
		const settings = this.getSettings();
		const body: Record<string, unknown> = { path };
		if (runId) {
			body.historyRunId = runId;
			body.historyDeviceBeforeSha = deviceBeforeSha ?? null;
		}
		const response = await this.send({
			url: `${this.baseUrl}/api/file/tombstone`,
			method: 'POST',
			headers: await this.authHeaders({
				'Content-Type': 'application/json',
				'X-Device-Id': settings.deviceId,
				'X-Device-Name': encodeURIComponent(deviceName),
			}),
			body: JSON.stringify(body),
			contentType: 'application/json',
			timeoutMs: this.getSettings().requestTimeoutMs,
		});
		const payload = response.json as Partial<FileMetadata> | null;
		if (!payload || typeof payload.path !== 'string') {
			return null;
		}
		return payload as FileMetadata;
	}

	/**
	 * Забирает команду хаба (если есть). Возвращает null, когда очередь пуста
	 * или функция «синхронизация с хаба» выключена на сервере.
	 */
	async fetchHubCommand(deviceId: string): Promise<HubCommandNotice | null> {
		const response = await this.send({
			url: `${this.baseUrl}/api/hub/commands?deviceId=${encodeURIComponent(deviceId)}`,
			method: 'GET',
			headers: await this.authHeaders(),
			timeoutMs: Math.min(this.getSettings().requestTimeoutMs, 15000),
		});
		const payload = response.json as { command?: unknown } | null;
		const raw = payload?.command;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return null;
		}
		const record = raw as Record<string, unknown>;
		if (typeof record.id !== 'string' || !record.id) {
			return null;
		}
		const notice: HubCommandNotice = {
			id: record.id,
			type: 'sync',
			createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
			hubName: typeof record.hubName === 'string' ? record.hubName : t('Desktop', 'ПК'),
		};
		if (record.type === 'restore') {
			const restore = this.parseRestoreInstruction(record.restore);
			if (!restore) {
				return null;
			}
			notice.type = 'restore';
			notice.restore = restore;
		} else if (record.type !== 'sync') {
			return null;
		}
		return notice;
	}

	/** Подтверждает хабу, что команда принята, выполнена или завершилась ошибкой. */
	async ackHubCommand(
		id: string,
		status: HubCommandAckStatus,
		message?: string,
		result?: { beforeSha: string | null; afterSha: string },
	): Promise<void> {
		const body: Record<string, unknown> = { id, status };
		if (message) {
			body.message = message;
		}
		if (result) {
			body.beforeSha = result.beforeSha;
			body.afterSha = result.afterSha;
		}
		await this.send({
			url: `${this.baseUrl}/api/hub/commands/ack`,
			method: 'POST',
			headers: await this.authHeaders({ 'Content-Type': 'application/json' }),
			body: JSON.stringify(body),
			contentType: 'application/json',
			timeoutMs: Math.min(this.getSettings().requestTimeoutMs, 15000),
		});
	}

	/** Загружает байты старой версии в хранилище истории хоста. */
	async uploadHistoryBlob(data: ArrayBuffer): Promise<string> {
		const response = await this.send({
			url: `${this.baseUrl}/api/history/blob`,
			method: 'POST',
			headers: await this.authHeaders(),
			body: data,
			contentType: 'application/octet-stream',
			timeoutMs: Math.max(this.getSettings().requestTimeoutMs, 180000),
		});
		const payload = response.json as { sha256?: unknown } | null;
		if (!payload || typeof payload.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payload.sha256)) {
			throw new SyncClientError(
				t(
					'The host did not return the checksum of the saved history version.',
					'Хост не вернул контрольную сумму сохранённой версии истории.',
				),
			);
		}
		return payload.sha256;
	}

	/** Скачивает версию из истории хоста (например, для отложенного восстановления). */
	async downloadHistoryBlob(sha256: string): Promise<ArrayBuffer> {
		const response = await this.send({
			url: `${this.baseUrl}/api/history/blob?sha256=${encodeURIComponent(sha256)}`,
			method: 'GET',
			headers: await this.authHeaders(),
			timeoutMs: Math.max(this.getSettings().requestTimeoutMs, 180000),
		});
		const data = response.arrayBuffer;
		const actual = await sha256Hex(data);
		if (actual !== sha256) {
			throw new SyncClientError(
				t(
					'History version checksum mismatch: the data was corrupted in transit.',
					'Контрольная сумма версии истории не совпала: данные повреждены при передаче.',
				),
				undefined,
				'sha_mismatch',
			);
		}
		return data;
	}

	/** Сообщает хосту, что скачанный файл заменён на устройстве (для истории). */
	async recordDownloadHistory(
		runId: string,
		path: string,
		deviceBefore: string | null,
		deviceAfter: string,
	): Promise<void> {
		await this.send({
			url: `${this.baseUrl}/api/history/record`,
			method: 'POST',
			headers: await this.authHeaders({ 'Content-Type': 'application/json' }),
			body: JSON.stringify({ runId, path, deviceBefore, deviceAfter }),
			contentType: 'application/json',
			timeoutMs: Math.min(this.getSettings().requestTimeoutMs, 15000),
		});
	}

	private parseRestoreInstruction(raw: unknown): RestoreInstruction | null {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return null;
		}
		const record = raw as Record<string, unknown>;
		if (
			typeof record.path !== 'string' || !record.path
			|| (record.mode !== 'file' && record.mode !== 'fragment')
			|| typeof record.sourceSha !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceSha)
		) {
			return null;
		}
		const instruction: RestoreInstruction = {
			path: record.path,
			mode: record.mode,
			sourceSha: record.sourceSha,
		};
		if (record.mode === 'fragment') {
			if (typeof record.start !== 'number' || typeof record.end !== 'number') {
				return null;
			}
			instruction.start = record.start;
			instruction.end = record.end;
		}
		return instruction;
	}

	/**
	 * Первый контакт с хостом: общий код из QR меняется на индивидуальный ключ
	 * устройства. После этого код сопряжения забывается и больше не хранится.
	 */
	async ensurePaired(): Promise<void> {
		const settings = this.getSettings();
		if (settings.clientToken.trim() && settings.hostId.trim()) {
			return;
		}
		if (this.pairingPromise) {
			return this.pairingPromise;
		}
		const code = settings.pairingCode.trim();
		if (!code) {
			throw new SyncClientError(
				t(
					'No auth token. Import the connection string from the desktop.',
					'Не указан токен авторизации. Импортируйте строку подключения с ПК.',
				),
				undefined,
				'no_token',
			);
		}
		this.pairingPromise = (async () => {
			try {
				const response = await this.send({
					url: `${this.baseUrl}/api/pair`,
					method: 'POST',
					headers: {
						Authorization: `Bearer ${code}`,
						'Content-Type': 'application/json',
						...this.deviceHeaders(),
					},
					body: '{}',
					contentType: 'application/json',
					timeoutMs: Math.min(this.getSettings().requestTimeoutMs, 15000),
				});
				const payload = response.json as {
					deviceToken?: unknown;
					hostId?: unknown;
				} | null;
				if (
					!payload
					|| typeof payload.deviceToken !== 'string' || payload.deviceToken.length < 32
					|| typeof payload.hostId !== 'string' || !payload.hostId
				) {
					throw new SyncClientError(
						t(
							'The host returned an invalid pairing response.',
							'Хост вернул некорректный ответ на сопряжение.',
						),
					);
				}
				settings.clientToken = payload.deviceToken;
				settings.hostId = payload.hostId;
				settings.pairingCode = '';
				await this.saveSettings();
			} finally {
				this.pairingPromise = null;
			}
		})();
		return this.pairingPromise;
	}

	private parseMetadata(response: RequestUrlResponse, fallbackPath: string): FileMetadata {
		const payload = response.json as Partial<FileMetadata> | null;
		if (!payload || typeof payload.sha256 !== 'string' || !payload.sha256) {
			throw new SyncClientError(
				t(
					'The server did not return metadata for “{path}”.',
					'Сервер не вернул метаданные файла «{path}».',
					{ path: fallbackPath },
				),
			);
		}
		return {
			path: typeof payload.path === 'string' && payload.path ? payload.path : fallbackPath,
			sha256: payload.sha256,
			mtime: typeof payload.mtime === 'number' ? payload.mtime : Date.now(),
			size: typeof payload.size === 'number' ? payload.size : 0,
			status: 'active',
			lastModifiedDevice: typeof payload.lastModifiedDevice === 'string'
				? payload.lastModifiedDevice
				: t('Desktop', 'ПК'),
		};
	}

	private async authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
		await this.ensurePaired();
		const settings = this.getSettings();
		const token = settings.clientToken.trim();
		if (!token) {
			throw new SyncClientError(
				t(
					'No auth token. Import the connection string from the desktop.',
					'Не указан токен авторизации. Импортируйте строку подключения с ПК.',
				),
				undefined,
				'no_token',
			);
		}
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			...this.deviceHeaders(),
		};
		if (settings.hostId.trim()) {
			headers['X-Host-Id'] = settings.hostId.trim();
		}
		return { ...headers, ...extra };
	}

	/**
	 * Идентификация устройства в каждом запросе. По этим заголовкам хаб ведёт
	 * реестр устройств и показывает их количество, даже если устройство просто
	 * проверяет соединение.
	 */
	private deviceHeaders(): Record<string, string> {
		const settings = this.getSettings();
		const name = (settings.deviceName || '').trim() || 'Obsidian';
		return {
			'X-Device-Id': settings.deviceId,
			'X-Device-Name': encodeURIComponent(name),
			'X-Device-Version': this.getVersion(),
			'X-Device-Platform': Platform.isMobile ? 'mobile' : 'desktop',
		};
	}

	private async send(options: SendOptions): Promise<RequestUrlResponse> {
		let target: URL;
		try {
			target = new URL(options.url);
		} catch {
			throw new SyncClientError(
				t(
					'Invalid server address: {url}. Enter an IP or hostname without spaces.',
					'Некорректный адрес сервера: {url}. Укажите IP или имя хоста без пробелов.',
					{ url: options.url },
				),
				undefined,
				'bad_url',
			);
		}
		let response: RequestUrlResponse;
		try {
			response = await withTimeout(
				requestUrl({
					url: options.url,
					method: options.method,
					headers: options.headers,
					body: options.body,
					contentType: options.contentType,
					throw: false,
				}),
				options.timeoutMs,
				t(
					'Request to {host} timed out ({seconds} s).',
					'Таймаут запроса к {host} ({seconds} с).',
					{ host: target.host, seconds: Math.round(options.timeoutMs / 1000) },
				),
			);
		} catch (error) {
			if (error instanceof SyncClientError) {
				throw error;
			}
			throw new SyncClientError(
				t(
					'Could not connect to {host}. Check that the desktop is on the same network, the server is running, and the IP and port are correct. ({error})',
					'Не удалось подключиться к {host}. Проверьте, что ПК в той же сети, сервер запущен, IP и порт верны. ({error})',
					{ host: target.host, error: errorMessage(error) },
				),
				undefined,
				'network_error',
			);
		}
		if (response.status >= 200 && response.status < 300) {
			return response;
		}
		throw this.toApiError(response, target.host);
	}

	private toApiError(response: RequestUrlResponse, host: string): SyncClientError {
		let message = t(
			'Server {host} returned HTTP {status}.',
			'Сервер {host} вернул HTTP {status}.',
			{ host, status: response.status },
		);
		let code: string | undefined;
		try {
			const body = response.json as { message?: unknown; code?: unknown } | null;
			if (body && typeof body.message === 'string' && body.message.trim()) {
				message = body.message;
			}
			if (body && typeof body.code === 'string') {
				code = body.code;
			}
		} catch {
			// The body is not JSON; keep the generic message.
		}
		if (response.status === 401) {
			message = t(
				'Invalid authorization token. Compare it with the desktop settings.',
				'Неверный токен авторизации. Сверьте токен с настройками ПК.',
			);
		} else if (response.status === 403) {
			message = t('Access denied: {message}', 'Доступ запрещён: {message}', { message });
		} else if (response.status === 404) {
			message = t('Not found on the server: {message}', 'Не найдено на сервере: {message}', {
				message,
			});
		} else if (response.status === 413) {
			message = t(
				'File is too large to sync: {message}',
				'Файл слишком велик для синхронизации: {message}',
				{ message },
			);
		}
		return new SyncClientError(message, response.status, code);
	}

	private resolveBaseUrl(settings: LanSyncSettings): string {
		const raw = settings.clientHost.trim();
		if (!raw) {
			throw new SyncClientError(
				t(
					'No desktop address. Import a connection string or enter the IP manually.',
					'Не указан адрес ПК. Импортируйте строку подключения или введите IP вручную.',
				),
				undefined,
				'no_host',
			);
		}
		let scheme = 'http';
		let rest = raw;
		const schemeMatch = /^(https?):\/\//i.exec(raw);
		if (schemeMatch) {
			scheme = schemeMatch[1].toLowerCase();
			rest = raw.slice(schemeMatch[0].length);
		}
		rest = rest.replace(/\/+$/, '');
		if (!rest) {
			throw new SyncClientError(
				t('Desktop address is empty.', 'Адрес ПК пуст.'),
				undefined,
				'no_host',
			);
		}
		if (rest.includes('/') && !rest.startsWith('[')) {
			throw new SyncClientError(
				t(
					'Enter only a host or IP without a path, for example 192.168.1.5.',
					'Укажите только хост или IP без пути, например 192.168.1.5.',
				),
				undefined,
				'bad_host',
			);
		}

		let host = rest;
		let port = settings.clientPort;
		const withPort = /^\[([^\]]+)\]:(\d+)$/.exec(rest) ?? /^([^:]+):(\d+)$/.exec(rest);
		if (withPort) {
			host = withPort[1];
			port = Number(withPort[2]);
		}
		if (!isValidPort(port)) {
			throw new SyncClientError(
				t(
					'Port must be an integer between 1 and 65535.',
					'Порт должен быть целым числом от 1 до 65535.',
				),
				undefined,
				'bad_port',
			);
		}
		if (host.includes(':') && !host.startsWith('[')) {
			host = `[${host}]`;
		}
		return `${scheme}://${host}:${port}`;
	}

	private headerValue(headers: Record<string, string>, name: string): string | undefined {
		const direct = headers[name];
		if (typeof direct === 'string') {
			return direct;
		}
		const lowered = name.toLowerCase();
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() === lowered) {
				return value;
			}
		}
		return undefined;
	}
}
