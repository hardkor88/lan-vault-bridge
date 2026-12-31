import { diffChars } from 'diff';
import type {
	HistoryAction,
	HistoryChange,
	HistoryRun,
	HistoryRunKind,
	HistoryStats,
	RecordHistoryChangeInput,
	RestoreInstruction,
	RestoreMode,
	RestoreTask,
} from './types';

/**
 * Чистое ядро истории. Здесь нет импортов Obsidian, поэтому его можно
 * тестировать в Node.js без запуска приложения.
 */

const SHA_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const HISTORY_SCHEMA_VERSION = 1;

/** diffChars квадратичен по памяти/времени на гигантских файлах. */
export const MAX_FRAGMENT_TEXT_LENGTH = 1_500_000;

export interface RestoreFragmentResult {
	text: string;
	changed: boolean;
	restoredBlocks: number;
}

export function isSha256(value: unknown): value is string {
	return typeof value === 'string' && SHA_RE.test(value);
}

export async function historySha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data);
	const bytes = new Uint8Array(digest);
	let result = '';
	for (let index = 0; index < bytes.length; index += 1) {
		result += bytes[index].toString(16).padStart(2, '0');
	}
	return result;
}

export function newHistoryId(): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	let result = '';
	for (let index = 0; index < bytes.length; index += 1) {
		result += bytes[index].toString(16).padStart(2, '0');
	}
	return result;
}

/**
 * Возвращает текст в выбранный участок старой версии, не откатывая файл целиком.
 *
 * oldText — версия из истории, currentText — то, что сейчас лежит в целевом файле.
 * Выделение задаётся в координатах oldText. diffChars находит изменённые блоки
 * old → current; если выделение пересекает старую часть такого блока, текущая
 * часть блока заменяется выделенным текстом. Неизменённые фрагменты, а также
 * изменения вне выделения остаются нетронутыми.
 */
export function restoreFragment(
	oldText: string,
	currentText: string,
	start: number,
	end: number,
): RestoreFragmentResult {
	const safeStart = Math.max(0, Math.min(oldText.length, Math.trunc(start)));
	const safeEnd = Math.max(safeStart, Math.min(oldText.length, Math.trunc(end)));
	if (
		oldText.length > MAX_FRAGMENT_TEXT_LENGTH
		|| currentText.length > MAX_FRAGMENT_TEXT_LENGTH
		|| safeEnd <= safeStart
	) {
		return { text: currentText, changed: false, restoredBlocks: 0 };
	}

	interface Hunk {
		oldStart: number;
		oldEnd: number;
		curStart: number;
		curEnd: number;
	}
	const hunks: Hunk[] = [];
	let oldPos = 0;
	let curPos = 0;
	let current: Hunk | null = null;
	const closeHunk = (): void => {
		if (current) {
			hunks.push(current);
			current = null;
		}
	};
	for (const part of diffChars(oldText, currentText)) {
		const length = part.value.length;
		if (part.added || part.removed) {
			if (!current) {
				current = {
					oldStart: oldPos,
					oldEnd: oldPos,
					curStart: curPos,
					curEnd: curPos,
				};
			}
			if (part.added) {
				curPos += length;
				current.curEnd = curPos;
			} else {
				oldPos += length;
				current.oldEnd = oldPos;
			}
		} else {
			closeHunk();
			oldPos += length;
			curPos += length;
		}
	}
	closeHunk();

	let result = '';
	let copiedUntil = 0;
	let restoredBlocks = 0;
	for (const hunk of hunks) {
		if (hunk.oldEnd <= hunk.oldStart) {
			continue;
		}
		const intersectStart = Math.max(safeStart, hunk.oldStart);
		const intersectEnd = Math.min(safeEnd, hunk.oldEnd);
		if (intersectEnd <= intersectStart) {
			continue;
		}
		// A text selection often omits the space/newline at the edge of a
		// replaced block. Keep the adjacent whitespace that belonged to the
		// same old hunk, otherwise "old text" would glue itself to a neighbour.
		let restoreStart = intersectStart;
		let restoreEnd = intersectEnd;
		while (restoreStart > hunk.oldStart && /\s/.test(oldText[restoreStart - 1])) {
			restoreStart -= 1;
		}
		while (restoreEnd < hunk.oldEnd && /\s/.test(oldText[restoreEnd])) {
			restoreEnd += 1;
		}
		result += currentText.slice(copiedUntil, hunk.curStart);
		result += oldText.slice(restoreStart, restoreEnd);
		copiedUntil = hunk.curEnd;
		restoredBlocks += 1;
	}
	result += currentText.slice(copiedUntil);
	const changed = result !== currentText;
	return { text: result, changed, restoredBlocks };
}

export type HistoryAdapter = {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	remove(path: string): Promise<void>;
	mkdir(path: string): Promise<void>;
	rename?(path: string, newPath: string): Promise<void>;
};

export interface HistoryStoreHost {
	adapter: HistoryAdapter;
	baseDir: string;
	now?: () => number;
	retentionDays?: () => number;
	maxBytes?: () => number;
}

interface BlobRecord {
	size: number;
	addedAt: number;
}

interface HistoryIndexFile {
	schemaVersion: number;
	runs: HistoryRun[];
	blobs: Record<string, BlobRecord>;
	restores: RestoreTask[];
}

function validDeviceId(value: unknown): value is string {
	return typeof value === 'string' && ID_RE.test(value);
}

function validPath(value: unknown): value is string {
	if (typeof value !== 'string') {
		return false;
	}
	const path = value.trim();
	if (!path || path.length > 1024 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
		return false;
	}
	return !path.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function normalizeState(value: unknown): string | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === null) {
		return null;
	}
	return isSha256(value) ? value : undefined;
}

function normalizeAction(value: unknown): HistoryAction {
	return value === 'upload' || value === 'download' || value === 'delete' || value === 'restore'
		? value
		: 'restore';
}

function normalizeRun(raw: unknown): HistoryRun | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const r = raw as Record<string, unknown>;
	if (!validDeviceId(r.id) || !validDeviceId(r.deviceId) || typeof r.createdAt !== 'number') {
		return null;
	}
	const changes: HistoryChange[] = [];
	for (const item of Array.isArray(r.changes) ? r.changes : []) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			continue;
		}
		const c = item as Record<string, unknown>;
		if (!validPath(c.path)) {
			continue;
		}
		changes.push({
			path: c.path,
			action: normalizeAction(c.action),
			hostBefore: normalizeState(c.hostBefore),
			hostAfter: normalizeState(c.hostAfter),
			deviceBefore: normalizeState(c.deviceBefore),
			deviceAfter: normalizeState(c.deviceAfter),
		});
	}
	return {
		id: r.id,
		deviceId: r.deviceId,
		deviceName: typeof r.deviceName === 'string' ? r.deviceName.slice(0, 120) : 'LAN client',
		createdAt: r.createdAt,
		kind: r.kind === 'restore' ? 'restore' : 'sync',
		changes,
	};
}

function normalizeRestore(raw: unknown): RestoreTask | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const r = raw as Record<string, unknown>;
	if (
		!validDeviceId(r.id) || !validDeviceId(r.deviceId) || !validPath(r.path)
		|| !isSha256(r.sourceSha) || (r.mode !== 'file' && r.mode !== 'fragment')
	) {
		return null;
	}
	const status = r.status === 'started' || r.status === 'applied' || r.status === 'error'
		? r.status
		: 'pending';
	const task: RestoreTask = {
		id: r.id,
		deviceId: r.deviceId,
		deviceName: typeof r.deviceName === 'string' ? r.deviceName.slice(0, 120) : 'LAN client',
		createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
		status,
		path: r.path,
		mode: r.mode,
		sourceSha: r.sourceSha,
	};
	if (typeof r.start === 'number') {
		task.start = r.start;
	}
	if (typeof r.end === 'number') {
		task.end = r.end;
	}
	if (typeof r.message === 'string') {
		task.message = r.message.slice(0, 500);
	}
	if (r.beforeSha === null) {
		task.beforeSha = null;
	} else if (isSha256(r.beforeSha)) {
		task.beforeSha = r.beforeSha;
	}
	if (isSha256(r.afterSha)) {
		task.afterSha = r.afterSha;
	}
	return task;
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Единое хранилище снимков на хосте.
 *
 * index.json — таймлайны и очередь восстановлений;
 * blobs/<sha256> — содержимое версий, одинаковые байты хранятся один раз.
 */
export class HistoryStore {
	private readonly host: HistoryStoreHost;
	private readonly adapter: HistoryAdapter;
	private readonly baseDir: string;
	private loaded = false;
	private queue: Promise<void> = Promise.resolve();
	private runs: HistoryRun[] = [];
	private blobs: Record<string, BlobRecord> = {};
	private restores: RestoreTask[] = [];

	constructor(host: HistoryStoreHost) {
		this.host = host;
		this.adapter = host.adapter;
		this.baseDir = host.baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
	}

	private now(): number {
		return this.host.now ? this.host.now() : Date.now();
	}

	private retentionMs(): number {
		const raw = this.host.retentionDays ? this.host.retentionDays() : 7;
		const days = Number.isFinite(raw) ? Math.max(1, Math.min(365, raw)) : 7;
		return days * 24 * 60 * 60 * 1000;
	}

	private maxBytes(): number {
		const raw = this.host.maxBytes ? this.host.maxBytes() : 2048 * 1024 * 1024;
		return Number.isFinite(raw) ? Math.max(1, raw) : 2048 * 1024 * 1024;
	}

	private get historyDir(): string {
		return `${this.baseDir}/history`;
	}

	private get blobsDir(): string {
		return `${this.historyDir}/blobs`;
	}

	private get indexPath(): string {
		return `${this.historyDir}/index.json`;
	}

	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const next = this.queue.then(task, task);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async ensureFolder(path: string): Promise<void> {
		const segments = path.split('/').filter((segment) => segment.length > 0);
		let current = '';
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			if (await this.adapter.exists(current)) {
				continue;
			}
			try {
				await this.adapter.mkdir(current);
			} catch (error) {
				if (!(await this.adapter.exists(current))) {
					throw error;
				}
			}
		}
	}

	private async ensureLoaded(): Promise<void> {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		try {
			if (await this.adapter.exists(this.indexPath)) {
				const raw = await this.adapter.read(this.indexPath);
				const parsed = JSON.parse(raw) as Partial<HistoryIndexFile> | null;
				if (parsed && typeof parsed === 'object') {
					this.runs = (Array.isArray(parsed.runs) ? parsed.runs : [])
						.map(normalizeRun)
						.filter((run): run is HistoryRun => run !== null);
					this.restores = (Array.isArray(parsed.restores) ? parsed.restores : [])
						.map(normalizeRestore)
						.filter((task): task is RestoreTask => task !== null);
					if (parsed.blobs && typeof parsed.blobs === 'object' && !Array.isArray(parsed.blobs)) {
						for (const [sha, value] of Object.entries(parsed.blobs)) {
							if (!isSha256(sha) || !value || typeof value !== 'object') {
								continue;
							}
							const size = (value as { size?: unknown }).size;
							const addedAt = (value as { addedAt?: unknown }).addedAt;
							if (typeof size === 'number' && size >= 0) {
								this.blobs[sha] = {
									size,
									addedAt: typeof addedAt === 'number' ? addedAt : 0,
								};
							}
						}
					}
				}
			}
		} catch (error) {
			console.warn('LAN Vault Bridge: history is corrupted; starting with an empty history.', error);
			this.runs = [];
			this.blobs = {};
			this.restores = [];
			try {
				this.adapter.rename?.(this.indexPath, `${this.indexPath}.corrupt-${this.now()}`);
			} catch {
				// Ignore quarantine failures: an empty in-memory history is still usable.
			}
		}
	}

	private async persistIndex(): Promise<void> {
		await this.ensureFolder(this.historyDir);
		const payload: HistoryIndexFile = {
			schemaVersion: HISTORY_SCHEMA_VERSION,
			runs: this.runs,
			blobs: this.blobs,
			restores: this.restores,
		};
		await this.adapter.write(this.indexPath, JSON.stringify(payload, null, 2));
	}

	private blobPath(sha: string): string {
		return `${this.blobsDir}/${sha}`;
	}

	async load(): Promise<void> {
		return this.enqueue(async () => {
			await this.ensureLoaded();
		});
	}

	async putBlob(data: ArrayBuffer): Promise<string> {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const sha = await historySha256Hex(data);
			const path = this.blobPath(sha);
			const existing = this.blobs[sha];
			let present = false;
			try {
				present = await this.adapter.exists(path);
			} catch {
				present = false;
			}
			if (!present) {
				await this.ensureFolder(this.blobsDir);
				await this.adapter.writeBinary(path, data);
			}
			if (!existing) {
				this.blobs[sha] = { size: data.byteLength, addedAt: this.now() };
				await this.persistIndex();
			} else if (existing.size !== data.byteLength || !present) {
				existing.size = data.byteLength;
				await this.persistIndex();
			}
			return sha;
		});
	}

	async readBlob(sha: string): Promise<ArrayBuffer | null> {
		if (!isSha256(sha)) {
			return null;
		}
		await this.load();
		const path = this.blobPath(sha);
		if (!(await this.adapter.exists(path))) {
			return null;
		}
		try {
			const data = await this.adapter.readBinary(path);
			return (await historySha256Hex(data)) === sha ? data : null;
		} catch {
			return null;
		}
	}

	private referencedShas(): Set<string> {
		const refs = new Set<string>();
		const add = (value: string | null | undefined): void => {
			if (typeof value === 'string') {
				refs.add(value);
			}
		};
		for (const run of this.runs) {
			for (const change of run.changes) {
				add(change.hostBefore);
				add(change.hostAfter);
				add(change.deviceBefore);
				add(change.deviceAfter);
			}
		}
		for (const task of this.restores) {
			add(task.sourceSha);
			add(task.beforeSha);
			add(task.afterSha);
		}
		return refs;
	}

	private async pruneInternal(now: number, cleanupGraceMs = 60 * 60 * 1000): Promise<boolean> {
		let changed = false;
		const cutoff = now - this.retentionMs();
		const runsBefore = this.runs.length;
		this.runs = this.runs.filter((run) => run.createdAt >= cutoff);
		if (this.runs.length !== runsBefore) {
			changed = true;
		}
		const restoresBefore = this.restores.length;
		this.restores = this.restores.filter((task) => task.createdAt >= cutoff);
		if (this.restores.length !== restoresBefore) {
			changed = true;
		}

		// Ограничиваем объём уникальных версий: самые старые таймлайны уходят первыми.
		const total = (): number => {
			let bytes = 0;
			for (const sha of this.referencedShas()) {
				bytes += this.blobs[sha]?.size ?? 0;
			}
			return bytes;
		};
		let bytes = total();
		if (bytes > this.maxBytes()) {
			const ordered = [...this.runs].sort((left, right) => left.createdAt - right.createdAt);
			for (const run of ordered) {
				if (bytes <= this.maxBytes() || this.runs.length <= 1) {
					break;
				}
				this.runs = this.runs.filter((item) => item.id !== run.id);
				bytes = total();
				changed = true;
			}
		}

		const refs = this.referencedShas();
		for (const sha of Object.keys(this.blobs)) {
			if (refs.has(sha)) {
				continue;
			}
			const record = this.blobs[sha];
			if (cleanupGraceMs > 0 && now - record.addedAt < cleanupGraceMs) {
				continue;
			}
			try {
				await this.adapter.remove(this.blobPath(sha));
			} catch {
				// A missing blob is already as good as removed.
			}
			delete this.blobs[sha];
			changed = true;
		}
		return changed;
	}

	async prune(): Promise<void> {
		await this.enqueue(async () => {
			await this.ensureLoaded();
			if (await this.pruneInternal(this.now())) {
				await this.persistIndex();
			}
		});
	}

	async recordChange(input: RecordHistoryChangeInput): Promise<void> {
		await this.enqueue(async () => {
			await this.ensureLoaded();
			if (!ID_RE.test(input.runId) || !validDeviceId(input.deviceId)) {
				throw new Error('Invalid history run or device id.');
			}
			if (!validPath(input.path)) {
				throw new Error('Invalid history file path.');
			}
			const refs = [
				input.hostBefore,
				input.hostAfter,
				input.deviceBefore,
				input.deviceAfter,
			];
			for (const ref of refs) {
				if (ref !== undefined && ref !== null && !isSha256(ref)) {
					throw new Error('Invalid history blob reference.');
				}
				if (typeof ref === 'string' && !this.blobs[ref]) {
					throw new Error('The history blob is missing from storage.');
				}
			}
			const existing = this.runs.find((run) => run.id === input.runId);
			if (existing && existing.deviceId !== input.deviceId) {
				throw new Error('The history run belongs to another device.');
			}
			const change: HistoryChange = {
				path: input.path,
				action: input.action,
			};
			if (input.hostBefore !== undefined) change.hostBefore = input.hostBefore;
			if (input.hostAfter !== undefined) change.hostAfter = input.hostAfter;
			if (input.deviceBefore !== undefined) change.deviceBefore = input.deviceBefore;
			if (input.deviceAfter !== undefined) change.deviceAfter = input.deviceAfter;
			const now = this.now();
			let run = existing;
			if (!run) {
				const kind: HistoryRunKind = input.kind ?? 'sync';
				run = {
					id: input.runId,
					deviceId: input.deviceId,
					deviceName: input.deviceName.slice(0, 120) || 'LAN client',
					createdAt: now,
					kind,
					changes: [],
				};
				this.runs.push(run);
			}
			const index = run.changes.findIndex((item) => item.path === input.path);
			if (index >= 0) {
				run.changes[index] = change;
			} else {
				run.changes.push(change);
			}
			await this.pruneInternal(now);
			await this.persistIndex();
		});
	}

	listRuns(deviceId?: string): HistoryRun[] {
		return clone(
			this.runs
				.filter((run) => deviceId === undefined || run.deviceId === deviceId)
				.sort((left, right) => right.createdAt - left.createdAt),
		);
	}

	getRun(id: string): HistoryRun | null {
		const run = this.runs.find((item) => item.id === id);
		return run ? clone(run) : null;
	}

	stats(): HistoryStats {
		const devices = new Set(this.runs.map((run) => run.deviceId));
		let changeCount = 0;
		let oldestAt: number | null = null;
		let newestAt: number | null = null;
		for (const run of this.runs) {
			changeCount += run.changes.length;
			oldestAt = oldestAt === null ? run.createdAt : Math.min(oldestAt, run.createdAt);
			newestAt = newestAt === null ? run.createdAt : Math.max(newestAt, run.createdAt);
		}
		let totalBytes = 0;
		const shas = Object.keys(this.blobs);
		for (const sha of shas) {
			totalBytes += this.blobs[sha].size;
		}
		return {
			runCount: this.runs.length,
			changeCount,
			deviceCount: devices.size,
			blobCount: shas.length,
			totalBytes,
			oldestAt,
			newestAt,
		};
	}

	async clearAll(): Promise<void> {
		await this.enqueue(async () => {
			await this.ensureLoaded();
			for (const sha of Object.keys(this.blobs)) {
				try {
					await this.adapter.remove(this.blobPath(sha));
				} catch {
					// A missing blob is already as good as removed.
				}
			}
			this.runs = [];
			this.restores = [];
			this.blobs = {};
			await this.persistIndex();
		});
	}

	async clearDevice(deviceId: string): Promise<void> {
		await this.enqueue(async () => {
			await this.ensureLoaded();
			this.runs = this.runs.filter((run) => run.deviceId !== deviceId);
			this.restores = this.restores.filter((task) => task.deviceId !== deviceId);
			await this.pruneInternal(this.now(), 0);
			await this.persistIndex();
		});
	}

	private normalizeInstruction(input: RestoreInstruction): RestoreInstruction {
		if (!validPath(input.path) || !isSha256(input.sourceSha)) {
			throw new Error('Invalid restore instruction.');
		}
		if (input.mode !== 'file' && input.mode !== 'fragment') {
			throw new Error('Invalid restore mode.');
		}
		if (input.mode === 'fragment') {
			const start = Math.trunc(input.start ?? -1);
			const end = Math.trunc(input.end ?? -1);
			if (start < 0 || end <= start) {
				throw new Error('Invalid fragment range.');
			}
			return { path: input.path, mode: input.mode, sourceSha: input.sourceSha, start, end };
		}
		return { path: input.path, mode: 'file', sourceSha: input.sourceSha };
	}

	async enqueueRestore(
		input: RestoreInstruction & { deviceId: string; deviceName: string },
	): Promise<RestoreTask> {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			if (!validDeviceId(input.deviceId)) {
				throw new Error('Invalid restore device id.');
			}
			const instruction = this.normalizeInstruction(input);
			if (!this.blobs[instruction.sourceSha]) {
				throw new Error('The history version to restore is no longer available.');
			}
			const task: RestoreTask = {
				id: newHistoryId(),
				deviceId: input.deviceId,
				deviceName: input.deviceName.slice(0, 120),
				createdAt: this.now(),
				status: 'pending',
				...instruction,
			};
			this.restores.push(task);
			await this.pruneInternal(this.now());
			await this.persistIndex();
			return clone(task);
		});
	}

	listRestores(deviceId?: string): RestoreTask[] {
		return clone(
			this.restores
				.filter((task) => deviceId === undefined || task.deviceId === deviceId)
				.sort((left, right) => right.createdAt - left.createdAt),
		);
	}

	getRestore(id: string): RestoreTask | null {
		const task = this.restores.find((item) => item.id === id);
		return task ? clone(task) : null;
	}

	nextRestore(deviceId: string): RestoreTask | null {
		const task = this.restores
			.filter((item) => item.deviceId === deviceId && (item.status === 'pending' || item.status === 'started'))
			.sort((left, right) => left.createdAt - right.createdAt)[0];
		return task ? clone(task) : null;
	}

	hasActiveRestore(deviceId: string): boolean {
		return this.restores.some(
			(task) => task.deviceId === deviceId && (task.status === 'pending' || task.status === 'started'),
		);
	}

	async startRestore(id: string): Promise<RestoreTask | null> {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const task = this.restores.find((item) => item.id === id);
			if (!task) {
				return null;
			}
			if (task.status === 'pending') {
				task.status = 'started';
				await this.persistIndex();
			}
			return clone(task);
		});
	}

	async failRestore(id: string, message: string): Promise<void> {
		await this.enqueue(async () => {
			await this.ensureLoaded();
			const task = this.restores.find((item) => item.id === id);
			if (!task) {
				return;
			}
			task.status = 'error';
			task.message = message.trim().slice(0, 500);
			await this.persistIndex();
		});
	}

	async completeRestore(
		id: string,
		result: { beforeSha: string | null; afterSha: string; hostSha: string | null },
	): Promise<HistoryRun | null> {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const task = this.restores.find((item) => item.id === id);
			if (!task) {
				return null;
			}
			if (!isSha256(result.afterSha) || !this.blobs[result.afterSha]) {
				throw new Error('The restored version is missing from history storage.');
			}
			if (result.beforeSha !== null && !this.blobs[result.beforeSha]) {
				throw new Error('The previous device version is missing from history storage.');
			}
			if (result.hostSha !== null && !this.blobs[result.hostSha]) {
				throw new Error('The host version is missing from history storage.');
			}
			task.status = 'applied';
			task.beforeSha = result.beforeSha;
			task.afterSha = result.afterSha;
			delete task.message;
			const run: HistoryRun = {
				id: `restore-${task.id}`,
				deviceId: task.deviceId,
				deviceName: task.deviceName,
				createdAt: this.now(),
				kind: 'restore',
				changes: [{
					path: task.path,
					action: 'restore',
					hostBefore: result.hostSha,
					hostAfter: result.hostSha,
					deviceBefore: result.beforeSha,
					deviceAfter: result.afterSha,
				}],
			};
			this.runs.push(run);
			await this.pruneInternal(this.now());
			await this.persistIndex();
			return clone(run);
		});
	}
}

export type { HistoryRunKind, RestoreMode };
