import type { App } from 'obsidian';
import { Modal, Notice } from 'obsidian';
import type LanSyncPlugin from '../main';
import type { HistoryChange, HistoryRun, RestoreToHostRequest } from '../types';
import { MAX_FRAGMENT_TEXT_LENGTH } from '../history-core';
import { confirmAction } from './ConfirmModal';
import { t } from '../i18n';
import {
	decodeUtf8,
	errorMessage,
	formatBytes,
	isTextPath,
} from '../utils';

type Side = 'host' | 'device';

interface OldSource {
	sha: string;
	sides: Side[];
}

interface SelectionContext {
	pre: HTMLElement;
	text: string;
	onSelect: (range: { start: number; end: number } | null) => void;
}

interface DeviceHistory {
	id: string;
	name: string;
	online: boolean;
	known: boolean;
	runs: HistoryRun[];
}

const PREVIEW_CHARS = 200_000;

function formatExactTime(timestamp: number): string {
	try {
		return new Date(timestamp).toLocaleString(undefined, {
			day: '2-digit',
			month: '2-digit',
			year: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		});
	} catch {
		return new Date(timestamp).toISOString();
	}
}

function oldSources(change: HistoryChange): OldSource[] {
	const result: OldSource[] = [];
	const add = (sha: string | null | undefined, side: Side): void => {
		if (!sha) {
			return;
		}
		const after = side === 'host' ? change.hostAfter : change.deviceAfter;
		if (after && after === sha) {
			return;
		}
		const existing = result.find((item) => item.sha === sha);
		if (existing) {
			if (!existing.sides.includes(side)) {
				existing.sides.push(side);
			}
		} else {
			result.push({ sha, sides: [side] });
		}
	};
	add(change.hostBefore, 'host');
	add(change.deviceBefore, 'device');
	return result;
}

function changeLabel(change: HistoryChange): { label: string; cls: string } {
	const after = Boolean(change.hostAfter || change.deviceAfter);
	if (!after) {
		return { label: t('Deleted', 'Удалён'), cls: 'is-deleted' };
	}
	if (change.action === 'restore') {
		return { label: t('Restored', 'Восстановлен'), cls: 'is-restored' };
	}
	if (oldSources(change).length === 0) {
		return { label: t('Created', 'Создан'), cls: 'is-created' };
	}
	return { label: t('Changed', 'Изменён'), cls: 'is-changed' };
}

function sourceLabel(source: OldSource, deviceName: string): string {
	if (source.sides.includes('host') && source.sides.includes('device')) {
		return t('Before sync', 'До синхронизации');
	}
	if (source.sides.includes('host')) {
		return t('On the PC before sync', 'На ПК до синхронизации');
	}
	return t('On “{device}” before sync', 'На «{device}» до синхронизации', { device: deviceName });
}

/**
 * Центральная история хоста: устройства → даты синхронизаций → изменения →
 * старая версия → выделение → «Вернуть на устройство» / «Вернуть на ПК».
 * Окно существует только в плагине на хосте.
 */
export class HistoryModal extends Modal {
	private readonly plugin: LanSyncPlugin;
	private readonly initialDeviceId?: string;
	private bodyEl: HTMLElement | null = null;
	private selectionContext: SelectionContext | null = null;
	private readonly onSelectionChange = (): void => {
		this.captureSelection();
	};

	constructor(app: App, plugin: LanSyncPlugin, initialDeviceId?: string) {
		super(app);
		this.plugin = plugin;
		this.initialDeviceId = initialDeviceId;
	}

	override onOpen(): void {
		this.modalEl.addClass('lan-sync-modal-container');
		this.modalEl.addClass('lan-history-modal-container');
		this.contentEl.addClass('lan-sync-modal');
		this.contentEl.addClass('lan-history-modal');
		this.titleEl.setText(t('Sync history', 'История синхронизаций'));

		const toolbar = this.contentEl.createDiv({ cls: 'lan-history-toolbar' });
		const refresh = toolbar.createEl('button');
		refresh.setText(t('Refresh', 'Обновить'));
		refresh.addEventListener('click', () => {
			void this.reload();
		});
		toolbar.createDiv({
			cls: 'lan-sync-hint',
			text: t(
				'History is stored only on this host. Select old text to restore only that fragment; without a selection, the whole file is restored.',
				'История хранится только на этом хосте. Выделите старый текст, чтобы вернуть только фрагмент; без выделения вернётся файл целиком.',
			),
		});

		this.bodyEl = this.contentEl.createDiv({ cls: 'lan-history-body' });
		const footer = this.contentEl.createDiv({ cls: 'lan-sync-hub-footer' });
		const close = footer.createEl('button');
		close.setText(t('Close', 'Закрыть'));
		close.addEventListener('click', () => {
			this.close();
		});

		document.addEventListener('selectionchange', this.onSelectionChange);
		this.renderHistory();
	}

	override onClose(): void {
		document.removeEventListener('selectionchange', this.onSelectionChange);
		this.selectionContext = null;
		this.bodyEl = null;
		this.contentEl.empty();
	}

	private async reload(): Promise<void> {
		await this.plugin.pruneHistory();
		this.renderHistory();
	}

	private renderHistory(): void {
		const root = this.bodyEl;
		if (!root) {
			return;
		}
		this.selectionContext = null;
		root.empty();
		const stats = this.plugin.getHistoryStats();
		root.createDiv({
			cls: 'lan-history-stats',
			text: t(
				'Syncs: {runs} · changes: {changes} · devices: {devices} · stored: {size} · retention: {days} days',
				'Синхронизаций: {runs} · изменений: {changes} · устройств: {devices} · занято: {size} · срок хранения: {days} дн.',
				{
					runs: stats.runCount,
					changes: stats.changeCount,
					devices: stats.deviceCount,
					size: formatBytes(stats.totalBytes),
					days: this.plugin.settings.historyRetentionDays,
				},
			),
		});

		const views = this.plugin.getHubDevices();
		const histories: DeviceHistory[] = views.map((view) => ({
			id: view.device.id,
			name: view.device.name,
			online: view.online,
			known: true,
			runs: this.plugin.getHistoryRuns(view.device.id),
		}));
		for (const run of this.plugin.getHistoryRuns()) {
			if (!histories.some((item) => item.id === run.deviceId)) {
				histories.push({
					id: run.deviceId,
					name: run.deviceName,
					online: false,
					known: false,
					runs: this.plugin.getHistoryRuns(run.deviceId),
				});
			}
		}
		if (histories.length === 0) {
			root.createDiv({
				cls: 'lan-sync-hub-empty',
				text: t(
					'No devices have connected yet. The history will appear here after the first synchronization.',
					'Устройства ещё не подключались. История появится здесь после первой синхронизации.',
				),
			});
			return;
		}
		for (let index = 0; index < histories.length; index += 1) {
			this.renderDevice(root, histories[index], index === 0);
		}
	}

	private renderDevice(parent: HTMLElement, info: DeviceHistory, openByDefault: boolean): void {
		const details = parent.createEl('details', { cls: 'lan-history-device' });
		if (this.initialDeviceId ? info.id === this.initialDeviceId : openByDefault) {
			details.open = true;
		}
		const summary = details.createEl('summary', { cls: 'lan-history-device-summary' });
		summary.createSpan({
			cls: `lan-sync-device-dot ${info.online ? 'is-online' : 'is-offline'}`,
		});
		const title = summary.createSpan({ cls: 'lan-history-device-name', text: info.name });
		void title;
		summary.createSpan({
			cls: 'lan-history-device-meta',
			text: info.known
				? t('{count} sync(s)', '{count} синхр.', { count: info.runs.length })
				: t('removed device', 'удалённое устройство'),
		});

		const body = details.createDiv({ cls: 'lan-history-device-body' });
		if (!info.known) {
			body.createDiv({
				cls: 'lan-sync-hint',
				text: t(
					'The device was removed from the host. Its history is kept until it expires; restoring to the device is unavailable.',
					'Устройство удалено с хоста. Его история хранится до истечения срока; вернуть файл на устройство нельзя.',
				),
			});
		}
		const active = this.plugin.history?.nextRestore(info.id) ?? null;
		if (active) {
			body.createDiv({
				cls: 'lan-history-task',
				text: t(
					'Waiting for the device: restore “{path}”',
					'Ожидает устройство: восстановление «{path}»',
					{ path: active.path },
				),
			});
		}
		if (info.runs.length > 0) {
			const actions = body.createDiv({ cls: 'lan-history-device-actions' });
			const clear = actions.createEl('button', {
				cls: 'mod-warning',
				text: t('Clear history of this device', 'Очистить историю устройства'),
			});
			clear.addEventListener('click', () => {
				void this.clearDevice(info);
			});
		}
		if (info.runs.length === 0) {
			body.createDiv({
				cls: 'lan-sync-hint',
				text: t('No saved synchronizations yet.', 'Сохранённых синхронизаций ещё нет.'),
			});
			return;
		}

		const timeline = body.createDiv({ cls: 'lan-history-timeline' });
		for (const run of info.runs) {
			const runEl = timeline.createEl('details', { cls: 'lan-history-run' });
			const runSummary = runEl.createEl('summary', { cls: 'lan-history-run-summary' });
			runSummary.createSpan({ cls: 'lan-history-dot' });
			runSummary.createSpan({
				cls: 'lan-history-date',
				text: formatExactTime(run.createdAt),
			});
			runSummary.createSpan({
				cls: 'lan-history-run-meta',
				text: run.kind === 'restore'
					? t('restore · {count} file(s)', 'восстановление · {count} файл(ов)', { count: run.changes.length })
					: t('sync · {count} change(s)', 'синхронизация · {count} измен.', { count: run.changes.length }),
			});
			if (run.kind === 'restore') {
				runEl.addClass('is-restore');
			}
			const runBody = runEl.createDiv({ cls: 'lan-history-run-body' });
			for (const change of run.changes) {
				this.renderChange(runBody, info, change);
			}
		}
	}

	private renderChange(parent: HTMLElement, info: DeviceHistory, change: HistoryChange): void {
		const details = parent.createEl('details', { cls: 'lan-history-change' });
		const summary = details.createEl('summary', { cls: 'lan-history-change-summary' });
		const description = changeLabel(change);
		summary.createSpan({ cls: `lan-history-change-kind ${description.cls}`, text: description.label });
		summary.createSpan({ cls: 'lan-history-change-path', text: change.path });
		const content = details.createDiv({ cls: 'lan-history-change-body' });
		let loaded = false;
		details.addEventListener('toggle', () => {
			if (details.open && !loaded) {
				loaded = true;
				void this.renderChangeDetails(content, info, change);
			}
		});
	}

	private async clearDevice(info: DeviceHistory): Promise<void> {
		const confirmed = await confirmAction(this.app, {
			title: t('Clear the history of this device?', 'Очистить историю этого устройства?'),
			message: t(
				'All saved versions and pending restores for “{device}” will be removed. The current files will not change.',
				'Все сохранённые версии и ожидающие восстановления для «{device}» будут удалены. Текущие файлы не изменятся.',
				{ device: info.name },
			),
			confirmText: t('Clear', 'Очистить'),
			destructive: true,
		});
		if (!confirmed) {
			return;
		}
		try {
			await this.plugin.clearHistoryForDevice(info.id);
			await this.reload();
		} catch (error) {
			new Notice(errorMessage(error), 10000);
		}
	}

	private async renderChangeDetails(
		container: HTMLElement,
		info: DeviceHistory,
		change: HistoryChange,
	): Promise<void> {
		container.empty();
		const sources = oldSources(change);
		if (sources.length === 0) {
			container.createDiv({
				cls: 'lan-sync-hint',
				text: t(
					'No previous version for this change: the file was created by this sync.',
					'Прежней версии для этого изменения нет: файл был создан этой синхронизацией.',
				),
			});
			return;
		}
		const content = container.createDiv({ cls: 'lan-history-source-content' });
		const tabs = container.createDiv({ cls: 'lan-history-source-tabs' });
		const viewer = container.createDiv({ cls: 'lan-history-source-viewer' });
		const hint = container.createDiv({ cls: 'lan-history-selection-hint' });
		const controls = container.createDiv({ cls: 'lan-history-restore-controls' });
		let currentSource = sources[0];
		let currentText = '';
		let fragmentAllowed = false;
		let selected: { start: number; end: number } | null = null;
		let activePre: HTMLElement | null = null;
		let busy = false;

		const sourceData = new Map<string, ArrayBuffer | null>();
		const tabButtons = new Map<string, HTMLButtonElement>();

		const activateSource = async (source: OldSource): Promise<void> => {
			currentSource = source;
			selected = null;
			this.selectionContext = null;
			activePre = null;
			for (const [sha, button] of tabButtons) {
				button.classList.toggle('is-active', sha === source.sha);
			}
			viewer.empty();
			hint.setText(t(
				'Select text to restore only a fragment. Without a selection, the whole file is restored.',
				'Выделите текст, чтобы вернуть только фрагмент. Без выделения вернётся файл целиком.',
			));
			hint.classList.remove('has-selection');
			let data = sourceData.get(source.sha);
			if (data === undefined) {
				data = (await this.plugin.history?.readBlob(source.sha)) ?? null;
				sourceData.set(source.sha, data);
			}
			if (!data) {
				viewer.createDiv({
					cls: 'lan-sync-error',
					text: t(
						'This version is no longer available (removed by retention or size limit).',
						'Эта версия больше недоступна (удалена по сроку хранения или лимиту размера).',
					),
				});
				fragmentAllowed = false;
				return;
			}
			const textLike = isTextPath(change.path);
			if (!textLike) {
				viewer.createDiv({
					cls: 'lan-sync-hint',
					text: t(
						'Binary file, {size}. Only the whole file can be restored.',
						'Двоичный файл, {size}. Можно вернуть только файл целиком.',
						{ size: formatBytes(data.byteLength) },
					),
				});
				fragmentAllowed = false;
				return;
			}
			currentText = decodeUtf8(data);
			fragmentAllowed = currentText.length <= MAX_FRAGMENT_TEXT_LENGTH;
			const shown = fragmentAllowed ? currentText : currentText.slice(0, PREVIEW_CHARS);
			const pre = viewer.createEl('pre', { cls: 'lan-history-text' });
			pre.textContent = shown;
			if (!fragmentAllowed) {
				hint.setText(t(
					'This text is too large for fragment restore. You can restore the whole file.',
					'Этот текст слишком большой для восстановления фрагмента. Можно вернуть файл целиком.',
				));
				return;
			}
			activePre = pre;
			this.selectionContext = {
				pre,
				text: currentText,
				onSelect: (range) => {
					selected = range;
					if (range) {
						hint.classList.add('has-selection');
						hint.setText(t(
							'Selected {count} character(s): only this fragment will be restored.',
							'Выбрано символов: {count} — вернётся только этот фрагмент.',
							{ count: range.end - range.start },
						));
					}
				},
			};
			const anchor = (): void => {
				if (activePre === pre) {
					this.captureSelection();
				}
			};
			pre.addEventListener('mouseup', anchor);
			pre.addEventListener('keyup', anchor);
			pre.addEventListener('touchend', anchor);
		};

		if (sources.length > 1) {
			for (const source of sources) {
				const button = tabs.createEl('button', {
					cls: 'lan-history-source-tab',
					text: sourceLabel(source, info.name),
				});
				tabButtons.set(source.sha, button);
				button.addEventListener('click', () => {
					void activateSource(source);
				});
			}
		}

		const runRestore = async (target: 'host' | 'device'): Promise<void> => {
			if (busy) {
				return;
			}
			if (target === 'device' && !info.known) {
				new Notice(t('The device was removed from the host.', 'Устройство удалено с хоста.'), 8000);
				return;
			}
			busy = true;
			deviceButton.disabled = true;
			hostButton.disabled = true;
			try {
				const range = fragmentAllowed ? selected : null;
				const mode = range ? 'fragment' : 'file';
				const destination = target === 'host'
					? t('the PC', 'ПК')
					: t('device “{device}”', 'устройство «{device}»', { device: info.name });
				const message = range
					? t(
							'Restore {count} selected character(s) from “{path}” to {destination}? They will replace the corresponding changed fragment; the rest of the current text stays. The current version is saved to history first.',
							'Вернуть {count} выбранных символов из «{path}» на {destination}? Они заменят соответствующий изменённый фрагмент, остальной текущий текст останется. Текущая версия сначала сохранится в истории.',
							{ count: range.end - range.start, path: change.path, destination },
						)
					: t(
							'Restore the whole file “{path}” to {destination}? The current version there is saved to history first.',
							'Вернуть файл «{path}» целиком на {destination}? Текущая версия там сначала сохранится в истории.',
							{ path: change.path, destination },
						);
				const confirmed = await confirmAction(this.app, {
					title: target === 'host'
						? t('Restore on the PC?', 'Вернуть на ПК?')
						: t('Restore on the device?', 'Вернуть на устройство?'),
					message: range ? message : `${message}\n\n${t(
						'If the file has changed since then, its current version is saved first; the old one replaces it.',
						'Если файл с тех пор изменился, его текущая версия сначала сохранится, а старая заменит её.',
					)}`,
					confirmText: t('Restore', 'Вернуть'),
					destructive: true,
				});
				if (!confirmed) {
					return;
				}
				const request: RestoreToHostRequest = {
					deviceId: info.id,
					deviceName: info.name,
					path: change.path,
					sourceSha: currentSource.sha,
					mode,
					...(range ? { start: range.start, end: range.end } : {}),
				};
				if (target === 'host') {
					await this.plugin.restoreToHost(request);
					await this.reload();
				} else {
					await this.plugin.restoreToDevice(request);
				}
			} catch (error) {
				new Notice(errorMessage(error), 10000);
			} finally {
				busy = false;
				deviceButton.disabled = !info.known;
				hostButton.disabled = false;
			}
		};

		const deviceButton = controls.createEl('button', {
			cls: 'mod-cta',
			text: t('Restore to “{device}”', 'Вернуть на «{device}»', { device: info.name }),
		});
		deviceButton.disabled = !info.known;
		if (!info.known) {
			deviceButton.title = t('The device was removed from the host.', 'Устройство удалено с хоста.');
		}
		const hostButton = controls.createEl('button', {
			text: t('Restore to PC', 'Вернуть на ПК'),
		});
		deviceButton.addEventListener('click', () => {
			void runRestore('device');
		});
		hostButton.addEventListener('click', () => {
			void runRestore('host');
		});
		void content;
		await activateSource(currentSource);
	}

	private captureSelection(): void {
		const context = this.selectionContext;
		if (!context) {
			return;
		}
		const selection = window.getSelection();
		if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
			return;
		}
		const range = selection.getRangeAt(0);
		if (!context.pre.contains(range.startContainer) || !context.pre.contains(range.endContainer)) {
			return;
		}
		const prefix = document.createRange();
		prefix.selectNodeContents(context.pre);
		prefix.setEnd(range.startContainer, range.startOffset);
		const start = prefix.toString().length;
		const end = start + range.toString().length;
		if (end <= start || end > context.text.length) {
			return;
		}
		context.onSelect({ start, end });
	}
}
