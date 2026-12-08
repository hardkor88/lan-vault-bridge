import type { App } from 'obsidian';
import type { KnownDevicesFile, PairedDevice } from './types';
import { DEVICES_SCHEMA_VERSION } from './types';
import { normalizeVaultPath, parentFolder } from './utils';
import { t } from './i18n';
import { debugLog, errorLog, warnLog } from './logger';

/** Устройство считается онлайн, если оно подавало признаки жизни не дольше этого интервала. */
export const DEVICE_ONLINE_WINDOW_MS = 90_000;

/** Сколько устройств максимум храним в реестре. */
const MAX_DEVICES = 64;

const SAVE_DELAY_MS = 1000;

/** Хозяин реестра: нужен только доступ к vault/configDir и папке плагина. */
export interface DeviceRegistryHost {
	app: App;
	manifest: { id: string; dir?: string };
}

export interface DeviceTouch {
	id: string;
	name?: string;
	version?: string;
	platform?: string;
	address?: string;
}

function asTimestamp(value: unknown, fallback = 0): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function asText(value: unknown, limit: number): string {
	if (typeof value !== 'string') {
		return '';
	}
	return value.trim().slice(0, limit);
}

function normalizeDevice(raw: unknown): PairedDevice | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const record = raw as Record<string, unknown>;
	const id = asText(record.id, 128);
	if (!id || !/^[A-Za-z0-9._:-]+$/.test(id)) {
		return null;
	}
	const name = asText(record.name, 120) || t('LAN client', 'LAN-клиент');
	const syncCountRaw = asTimestamp(record.syncCount, 0);
	return {
		id,
		name,
		version: asText(record.version, 40),
		platform: asText(record.platform, 40),
		address: asText(record.address, 64),
		firstSeen: asTimestamp(record.firstSeen),
		lastSeen: asTimestamp(record.lastSeen),
		lastSyncAt: asTimestamp(record.lastSyncAt) || undefined,
		syncCount: Math.floor(syncCountRaw),
	};
}

function copyDevice(device: PairedDevice): PairedDevice {
	return { ...device };
}

/**
 * Реестр устройств, которые подключались к этому хабу.
 *
 * Хранится рядом с sync-manifest.json внутри папки плагина (не индексируется Vault).
 * Обновляется на каждом авторизованном запросе, поэтому телефон появляется в списке
 * уже после первого ping/опроса, без ручного сопряжения.
 */
export class DeviceRegistry {
	private readonly host: DeviceRegistryHost;
	private readonly devices = new Map<string, PairedDevice>();
	private loaded = false;
	private saveTimer: number | null = null;
	private saveChain: Promise<void> = Promise.resolve();
	/** lastSeen обновляется на каждом запросе; на диск пишем не чаще раза в минуту. */
	private lastPersistAt = 0;

	constructor(host: DeviceRegistryHost) {
		this.host = host;
	}

	getPath(): string {
		const configuredDir = (this.host.manifest.dir ?? '').trim();
		const dir = configuredDir
			? normalizeVaultPath(configuredDir)
			: `${normalizeVaultPath(this.host.app.vault.configDir)}/plugins/${this.host.manifest.id}`;
		return `${dir}/devices.json`;
	}

	async load(): Promise<void> {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		const path = this.getPath();
		const adapter = this.host.app.vault.adapter;
		try {
			if (await adapter.exists(path)) {
				const raw = await adapter.read(path);
				let parsed: unknown = null;
				try {
					parsed = JSON.parse(raw) as unknown;
				} catch (error) {
					errorLog('Device registry is corrupted; creating a new one.', error);
					await this.quarantineCorrupt(path);
				}
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					const record = parsed as Partial<KnownDevicesFile>;
					const list = Array.isArray(record.devices) ? record.devices : [];
					for (const item of list) {
						const device = normalizeDevice(item);
						if (device) {
							this.devices.set(device.id, device);
						}
					}
				}
			}
		} catch (error) {
			errorLog('Failed to read the device registry.', error);
		}
		debugLog(`Device registry loaded: ${this.devices.size} device(s) from ${path}`);
	}

	async saveNow(): Promise<void> {
		const payload: KnownDevicesFile = {
			schemaVersion: DEVICES_SCHEMA_VERSION,
			devices: this.list(),
		};
		const json = JSON.stringify(payload, null, 2);
		const path = this.getPath();
		const task = this.saveChain.then(async () => {
			const adapter = this.host.app.vault.adapter;
			const folder = parentFolder(path);
			if (folder) {
				await this.ensureFolder(folder);
			}
			await adapter.write(path, json);
		});
		this.saveChain = task.catch((error: unknown) => {
			errorLog('Failed to save the device registry.', error);
		});
		await this.saveChain;
	}

	scheduleSave(): void {
		if (this.saveTimer !== null) {
			return;
		}
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveNow();
		}, SAVE_DELAY_MS);
	}

	flush(): void {
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		void this.saveNow();
	}

	list(): PairedDevice[] {
		return Array.from(this.devices.values())
			.map(copyDevice)
			.sort(
				(left, right) =>
					left.name.localeCompare(right.name) || right.lastSeen - left.lastSeen,
			);
	}

	get(id: string): PairedDevice | undefined {
		const device = this.devices.get(id);
		return device ? copyDevice(device) : undefined;
	}

	get size(): number {
		return this.devices.size;
	}

	isOnline(device: PairedDevice, now = Date.now()): boolean {
		return device.lastSeen > 0 && now - device.lastSeen <= DEVICE_ONLINE_WINDOW_MS;
	}

	onlineCount(now = Date.now()): number {
		let count = 0;
		for (const device of this.devices.values()) {
			if (this.isOnline(device, now)) {
				count += 1;
			}
		}
		return count;
	}

	/** Регистрирует/обновляет устройство по данным запроса. */
	touch(input: DeviceTouch): PairedDevice | null {
		const id = input.id.trim();
		if (!id || id.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(id)) {
			return null;
		}
		const now = Date.now();
		const existing = this.devices.get(id);
		const device: PairedDevice = existing
			? {
					...existing,
					name: asText(input.name, 120) || existing.name,
					version: asText(input.version, 40) || existing.version,
					platform: asText(input.platform, 40) || existing.platform,
					address: asText(input.address, 64) || existing.address,
					lastSeen: now,
				}
			: {
					id,
					name: asText(input.name, 120) || t('LAN client', 'LAN-клиент'),
					version: asText(input.version, 40),
					platform: asText(input.platform, 40),
					address: asText(input.address, 64),
					firstSeen: now,
					lastSeen: now,
					syncCount: 0,
				};
		this.devices.set(id, device);
		this.prune();
		const profileChanged = !existing
			|| existing.name !== device.name
			|| existing.version !== device.version
			|| existing.platform !== device.platform
			|| existing.address !== device.address;
		if (profileChanged || now - this.lastPersistAt >= 60_000) {
			this.lastPersistAt = now;
			this.scheduleSave();
		}
		return copyDevice(device);
	}

	markSynced(id: string): void {
		const device = this.devices.get(id);
		if (!device) {
			return;
		}
		device.lastSyncAt = Date.now();
		device.syncCount += 1;
		this.scheduleSave();
	}

	remove(id: string): boolean {
		const removed = this.devices.delete(id);
		if (removed) {
			this.scheduleSave();
		}
		return removed;
	}

	private prune(): void {
		if (this.devices.size <= MAX_DEVICES) {
			return;
		}
		const ordered = Array.from(this.devices.values()).sort(
			(left, right) => left.lastSeen - right.lastSeen,
		);
		const excess = this.devices.size - MAX_DEVICES;
		for (let index = 0; index < excess; index += 1) {
			this.devices.delete(ordered[index].id);
		}
	}

	private async ensureFolder(path: string): Promise<void> {
		const adapter = this.host.app.vault.adapter;
		const segments = path.split('/').filter((segment) => segment.length > 0);
		let current = '';
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			if (await adapter.exists(current)) {
				continue;
			}
			try {
				await adapter.mkdir(current);
			} catch (error) {
				if (!(await adapter.exists(current))) {
					throw error;
				}
			}
		}
	}

	private async quarantineCorrupt(path: string): Promise<void> {
		try {
			await this.host.app.vault.adapter.rename(path, `${path}.corrupt-${Date.now()}`);
		} catch (error) {
			warnLog('Failed to keep a copy of the corrupted device registry.', error);
		}
	}
}
