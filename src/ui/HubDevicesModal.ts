import type { App } from 'obsidian';
import { Modal, Notice } from 'obsidian';
import type LanSyncPlugin from '../main';
import type { HubCommand, HubDeviceView, RestoreTask } from '../types';
import { errorMessage, formatTimestamp } from '../utils';
import { confirmAction } from './ConfirmModal';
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
		case 'applied':
			return { label: t('Restore applied', 'Восстановление выполнено'), cls: 'is-success' };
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

function restoreBadge(task: RestoreTask | null | undefined): StatusBadge | null {
	if (!task) {
		return null;
	}
	if (task.status === 'pending') {
		return { label: t('Restore waiting for the device', 'Восстановление ждёт устройство'), cls: 'is-warning' };
	}
	if (task.status === 'started') {
		return { label: t('Restoring…', 'Восстановление…'), cls: 'is-accent' };
	}
	if (task.status === 'error') {
		return { label: t('Restore error', 'Ошибка восстановления'), cls: 'is-error' };
	}
	return null;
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
		this.titleEl.setText(t('Host devices', 'Устройства хоста'));

		this.summaryEl = this.contentEl.createDiv({ cls: 'lan-sync-hub-summary' });
		this.contentEl.createEl('p', {
			cls: 'lan-sync-hint',
			text: t(
				'This PC is the host. Devices check in about every 10 seconds while Obsidian is open, then run their usual sync review window. History and access management are available only here.',
				'Этот ПК — хост. Устройства выходят на связь примерно раз в 10 секунд, пока Obsidian открыт, и открывают у себя обычное окно синхронизации. История и управление доступом доступны только здесь.',
			),
		});

		const toolbar = this.contentEl.createDiv({ cls: 'lan-sync-hub-toolbar' });
		const syncAll = toolbar.createEl('button', { cls: 'mod-cta' });
		syncAll.setText(t('Sync with all devices', 'Синхронизировать все устройства'));
		syncAll.addEventListener('click', () => {
			this.syncAll();
		});
		const historyButton = toolbar.createEl('button');
		historyButton.setText(t('Sync history', 'История синхронизаций'));
		historyButton.addEventListener('click', () => {
			this.plugin.openHistory();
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
		const blocked = this.plugin.getBlockedHubDevices();
		const signature = JSON.stringify(
			[blocked.map((item) => [item.id, item.name, item.blockedAt]), views.map((view) => [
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
				view.restore?.id ?? '',
				view.restore?.status ?? '',
				view.restore?.message ?? '',
			])],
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
		} else {
			for (const view of views) {
				this.renderDevice(list, view);
			}
		}
		if (blocked.length > 0) {
			const title = list.createDiv({
				cls: 'lan-sync-blocked-title',
				text: t('Removed devices', 'Удалённые устройства'),
			});
			void title;
			for (const item of blocked) {
				const row = list.createDiv({ cls: 'lan-sync-device lan-sync-device-blocked' });
				const main = row.createDiv({ cls: 'lan-sync-device-main' });
				main.createDiv({ cls: 'lan-sync-device-name', text: item.name || item.id });
				main.createDiv({
					cls: 'lan-sync-device-meta',
					text: t(
						'Access revoked. To reconnect, allow it again and import the host QR code on that device.',
						'Доступ отозван. Чтобы подключить снова, разрешите его и импортируйте QR-код хоста на том устройстве.',
					),
				});
				const allow = row.createEl('button');
				allow.setText(t('Allow again', 'Разрешить снова'));
				allow.addEventListener('click', () => {
					void this.unblockDevice(item.id, item.name);
				});
			}
		}
	}

	private async unblockDevice(id: string, name: string): Promise<void> {
		const confirmed = await confirmAction(this.app, {
			title: t('Allow “{device}” again?', 'Снова разрешить «{device}»?', { device: name || id }),
			message: t(
				'The device will be able to pair again using the host QR/pairing code. Its old key stays revoked. Import the current connection string on that device to pair it.',
				'Устройство сможет снова спариться по QR-коду/коду сопряжения хоста. Старый ключ остаётся отозванным. Импортируйте актуальную строку подключения на этом устройстве, чтобы выполнить сопряжение.',
			),
			confirmText: t('Allow', 'Разрешить'),
		});
		if (!confirmed) {
			return;
		}
		try {
			await this.plugin.unblockHubDevice(id);
			new Notice(t(
				'“{device}” may pair again. Import the host connection string on it.',
				'«{device}» может снова пройти сопряжение. Импортируйте на нём строку подключения хоста.',
				{ device: name || id },
			), 8000);
			this.lastSignature = '';
			this.refresh(true);
		} catch (error) {
			new Notice(errorMessage(error), 10000);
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
		if (view.restore?.status === 'error' && view.restore.message) {
			main.createDiv({
				cls: 'lan-sync-device-message',
				text: view.restore.message,
			});
		}

		const badge = statusBadge(view.command);
		const badgeEl = row.createSpan({
			cls: `lan-sync-device-status ${badge.cls}`,
			text: badge.label,
		});
		void badgeEl;
		const restore = restoreBadge(view.restore);
		if (restore) {
			row.createSpan({
				cls: `lan-sync-device-status ${restore.cls}`,
				text: restore.label,
			});
		}

		const actions = row.createDiv({ cls: 'lan-sync-device-actions' });
		const history = actions.createEl('button');
		history.setText(t('History', 'История'));
		history.addEventListener('click', () => {
			this.plugin.openHistory(view.device.id);
		});
		const button = actions.createEl('button', { cls: 'lan-sync-device-sync' });
		button.setText(t('Sync', 'Синхронизировать'));
		const commandActive = view.command
			? view.command.status === 'pending'
				|| view.command.status === 'delivered'
				|| view.command.status === 'started'
				|| view.command.status === 'review'
			: false;
		const restoreActive = view.restore?.status === 'pending' || view.restore?.status === 'started';
		button.disabled = !view.online || commandActive || restoreActive;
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
		} else if (restoreActive) {
			button.title = t(
				'Wait for the queued restore to finish.',
				'Дождитесь выполнения поставленного в очередь восстановления.',
			);
		}
		button.addEventListener('click', () => {
			void this.syncDevices([view.device.id]);
		});
		const remove = actions.createEl('button', { cls: 'mod-warning' });
		remove.setText(t('Remove', 'Удалить'));
		remove.title = t(
			'Revoke this device\'s key and remove it from the host',
			'Отозвать ключ устройства и удалить его с хоста',
		);
		remove.addEventListener('click', () => {
			void this.removeDevice(view);
		});
	}

	private async removeDevice(view: HubDeviceView): Promise<void> {
		const confirmed = await confirmAction(this.app, {
			title: t('Remove the device “{device}”?', 'Удалить устройство «{device}»?'),
			message: t(
				'Its individual key will be revoked immediately and it will no longer be able to connect or sync with the host. To connect again, the host must allow the device and pair it anew. Saved history remains on the host until it expires.',
				'Его индивидуальный ключ будет отозван сразу, и устройство больше не сможет подключаться к хосту и синхронизироваться. Чтобы подключить его снова, хост должен разрешить устройство и заново его сопрячь. Сохранённая история остаётся на хосте до истечения срока.',
				{ device: view.device.name },
			),
			confirmText: t('Remove and revoke', 'Удалить и отозвать'),
			destructive: true,
		});
		if (!confirmed) {
			return;
		}
		try {
			await this.plugin.revokeHubDevice(view.device.id);
			new Notice(t(
				'Device “{device}” removed. Its access is revoked.',
				'Устройство «{device}» удалено. Доступ отозван.',
				{ device: view.device.name },
			));
			this.lastSignature = '';
			this.refresh(true);
		} catch (error) {
			new Notice(errorMessage(error), 10000);
		}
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
