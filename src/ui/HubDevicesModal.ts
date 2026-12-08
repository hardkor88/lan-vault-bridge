import type { App } from 'obsidian';
import { Modal, Notice } from 'obsidian';
import type LanSyncPlugin from '../main';
import type { HubCommand, HubDeviceView } from '../types';
import { formatTimestamp } from '../utils';
import { t } from '../i18n';

interface StatusBadge {
	label: string;
	cls: string;
}

function statusBadge(command: HubCommand | null): StatusBadge {
	if (!command) {
		return { label: '—', cls: 'is-muted' };
	}
	switch (command.status) {
		case 'pending':
			return { label: t('Waiting for the device', 'Ожидание связи'), cls: 'is-warning' };
		case 'delivered':
			return { label: t('Command delivered', 'Команда доставлена'), cls: 'is-accent' };
		case 'started':
			return { label: t('Syncing…', 'Синхронизация…'), cls: 'is-accent' };
		case 'review':
			return {
				label: t('Review window opened', 'Окно проверки открыто'),
				cls: 'is-success',
			};
		case 'identical':
			return { label: t('No changes', 'Без изменений'), cls: 'is-success' };
		case 'error':
			return { label: t('Error', 'Ошибка'), cls: 'is-error' };
		case 'timeout':
			return { label: t('No response', 'Нет ответа'), cls: 'is-error' };
	}
}

function lastSeenText(timestamp: number): string {
	if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) {
		return t('never', 'никогда');
	}
	const diff = Date.now() - timestamp;
	if (diff < 60_000) {
		return t('just now', 'только что');
	}
	if (diff < 3_600_000) {
		return t('{count} min ago', '{count} мин назад', {
			count: Math.max(1, Math.round(diff / 60_000)),
		});
	}
	if (diff < 86_400_000) {
		return t('{count} h ago', '{count} ч назад', {
			count: Math.max(1, Math.round(diff / 3_600_000)),
		});
	}
	return formatTimestamp(timestamp);
}

function deviceVersion(version: string): string {
	return version ? `v${version}` : 'v—';
}

/**
 * Окно хаба: список устройств, их онлайн-статус и синхронизация по запросу.
 * Окно только запускает команды — само оно файлы не передаёт.
 */
export class HubDevicesModal extends Modal {
	private readonly plugin: LanSyncPlugin;
	private listEl: HTMLElement | null = null;
	private summaryEl: HTMLElement | null = null;
	private timer: number | null = null;
	private lastSignature = '';

	constructor(app: App, plugin: LanSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	override onOpen(): void {
		this.modalEl.addClass('lan-sync-modal-container');
		this.modalEl.addClass('lan-sync-hub-modal');
		this.contentEl.addClass('lan-sync-modal');
		this.titleEl.setText(t('Hub devices', 'Устройства хаба'));

		this.summaryEl = this.contentEl.createDiv({ cls: 'lan-sync-hub-summary' });
		this.contentEl.createEl('p', {
			cls: 'lan-sync-hint',
			text: t(
				'This PC is the hub. Devices check in about every 10 seconds while Obsidian is open, then run their usual sync review window.',
				'Этот ПК — хаб. Устройства выходят на связь примерно раз в 10 секунд, пока Obsidian открыт, и открывают у себя обычное окно синхронизации.',
			),
		});

		const toolbar = this.contentEl.createDiv({ cls: 'lan-sync-hub-toolbar' });
		const syncAll = toolbar.createEl('button', { cls: 'mod-cta' });
		syncAll.setText(t('Sync with all devices', 'Синхронизировать все устройства'));
		syncAll.addEventListener('click', () => {
			this.syncAll();
		});
		toolbar.createDiv({
			cls: 'lan-sync-hint',
			text: t(
				'Only devices that are online right now are targeted.',
				'Команда уходит только устройствам, которые сейчас на связи.',
			),
		});

		this.listEl = this.contentEl.createDiv({ cls: 'lan-sync-hub-list' });

		const footer = this.contentEl.createDiv({ cls: 'lan-sync-hub-footer' });
		const close = footer.createEl('button');
		close.setText(t('Close', 'Закрыть'));
		close.addEventListener('click', () => {
			this.close();
		});

		this.refresh(true);
		this.timer = window.setInterval(() => {
			this.refresh();
		}, 1000);
	}

	override onClose(): void {
		if (this.timer !== null) {
			window.clearInterval(this.timer);
			this.timer = null;
		}
		this.listEl = null;
		this.summaryEl = null;
		this.contentEl.empty();
	}

	private refresh(force = false): void {
		const views = this.plugin.getHubDevices();
		const signature = JSON.stringify(
			views.map((view) => [
				view.device.id,
				view.device.name,
				view.device.address,
				view.device.version,
				view.device.lastSeen,
				view.device.lastSyncAt ?? 0,
				view.online,
				view.command?.id ?? '',
				view.command?.status ?? '',
				view.command?.message ?? '',
			]),
		);
		if (!force && signature === this.lastSignature) {
			return;
		}
		this.lastSignature = signature;

		const list = this.listEl;
		const summary = this.summaryEl;
		if (!list || !summary) {
			return;
		}
		list.empty();

		const online = views.filter((view) => view.online).length;
		summary.setText(
			views.length === 0
				? t(
						'No devices yet. Open Obsidian on the phone and check the connection.',
						'Устройств пока нет. Откройте Obsidian на телефоне и проверьте соединение.',
					)
				: t(
						'Known: {known} · online now: {online}',
						'Известно: {known} · на связи сейчас: {online}',
						{ known: views.length, online },
					),
		);

		if (views.length === 0) {
			list.createDiv({
				cls: 'lan-sync-hub-empty',
				text: t(
					'After the first check-in the device will be listed here with its IP and version.',
					'После первого подключения устройство появится здесь с IP-адресом и версией.',
				),
			});
			return;
		}

		for (const view of views) {
			this.renderDevice(list, view);
		}
	}

	private renderDevice(parent: HTMLElement, view: HubDeviceView): void {
		const row = parent.createDiv({ cls: 'lan-sync-device' });
		row.createSpan({
			cls: `lan-sync-device-dot ${view.online ? 'is-online' : 'is-offline'}`,
		});

		const main = row.createDiv({ cls: 'lan-sync-device-main' });
		main.createDiv({ cls: 'lan-sync-device-name', text: view.device.name });

		const meta: string[] = [];
		if (view.device.address) {
			meta.push(view.device.address);
		}
		meta.push(deviceVersion(view.device.version));
		meta.push(
			view.online
				? t('online now', 'на связи')
				: t('last seen: {time}', 'последняя связь: {time}', {
						time: lastSeenText(view.device.lastSeen),
					}),
		);
		if (view.device.lastSyncAt) {
			meta.push(
				t('last sync: {time}', 'синхронизация: {time}', {
					time: formatTimestamp(view.device.lastSyncAt),
				}),
			);
		}
		main.createDiv({ cls: 'lan-sync-device-meta', text: meta.join(' · ') });

		if (view.command?.message) {
			main.createDiv({
				cls: 'lan-sync-device-message',
				text: view.command.message,
			});
		}

		const badge = statusBadge(view.command);
		row.createSpan({
			cls: `lan-sync-device-status ${badge.cls}`,
			text: badge.label,
		});

		const button = row.createEl('button', { cls: 'lan-sync-device-sync' });
		button.setText(t('Sync', 'Синхронизировать'));
		const commandActive = view.command
			? view.command.status === 'pending'
				|| view.command.status === 'delivered'
				|| view.command.status === 'started'
				|| view.command.status === 'review'
			: false;
		button.disabled = !view.online || commandActive;
		if (!view.online) {
			button.title = t(
				'The device is offline. Start Obsidian on it first.',
				'Устройство не на связи. Сначала откройте на нём Obsidian.',
			);
		} else if (commandActive) {
			button.title = t(
				'A sync is already running for this device.',
				'Для этого устройства синхронизация уже запущена.',
			);
		}
		button.addEventListener('click', () => {
			void this.syncDevices([view.device.id]);
		});
	}

	private syncAll(): void {
		const online = this.plugin
			.getHubDevices()
			.filter((view) => view.online)
			.map((view) => view.device.id);
		void this.syncDevices(online);
	}

	private async syncDevices(deviceIds: string[]): Promise<void> {
		if (deviceIds.length === 0) {
			new Notice(
				t(
					'No devices are online right now. Open Obsidian on the phone and wait for the device to check in.',
					'Сейчас нет устройств на связи. Откройте Obsidian на телефоне и дождитесь подключения.',
				),
				8000,
			);
			return;
		}
		await this.plugin.triggerHubSync(deviceIds);
		this.refresh(true);
	}
}
