/**
 * Интеграционный smoke-тест настоящего DesktopSyncServer через HTTP.
 * Obsidian подменяется tests/obsidian-mock.mjs при сборке esbuild.
 */
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { DesktopSyncServer } from '../src/server';
import { DeviceRegistry } from '../src/devices';
import { HistoryStore, historySha256Hex } from '../src/history-core';
import { SyncClient } from '../src/client';
import { DEFAULT_SETTINGS } from '../src/types';
import type { LanSyncSettings, PingResponse, SyncDiff } from '../src/types';

const g = globalThis as unknown as Record<string, unknown>;
g.window = globalThis;
g.require = (id: string): unknown => (id === 'http' ? http : undefined);

class BytesAdapter {
	files = new Map<string, string | ArrayBuffer>();

	async exists(target: string): Promise<boolean> {
		return this.files.has(target);
	}

	async read(target: string): Promise<string> {
		const value = this.files.get(target);
		if (typeof value !== 'string') {
			throw new Error(`No text file ${target}`);
		}
		return value;
	}

	async write(target: string, value: string): Promise<void> {
		this.files.set(target, value);
	}

	async readBinary(target: string): Promise<ArrayBuffer> {
		const value = this.files.get(target);
		if (!(value instanceof ArrayBuffer)) {
			throw new Error(`No binary file ${target}`);
		}
		return value.slice(0);
	}

	async writeBinary(target: string, value: ArrayBuffer): Promise<void> {
		this.files.set(target, value.slice(0));
	}

	async remove(target: string): Promise<void> {
		this.files.delete(target);
	}

	async mkdir(): Promise<void> {}
	async rename(from: string, to: string): Promise<void> {
		const value = this.files.get(from);
		if (value !== undefined) {
			this.files.delete(from);
			this.files.set(to, value);
		}
	}
}

function toBuffer(text: string): ArrayBuffer {
	const encoded = new TextEncoder().encode(text);
	return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}

function fromBuffer(data: ArrayBuffer): string {
	return new TextDecoder().decode(new Uint8Array(data));
}

class FakeManager {
	deviceName = 'Test host';
	files = new Map<string, ArrayBuffer>();

	async stat(path: string): Promise<{ type: 'file'; mtime: number; size: number } | null> {
		const data = this.files.get(path);
		return data ? { type: 'file', mtime: 1000, size: data.byteLength } : null;
	}

	async readBinary(path: string): Promise<ArrayBuffer | null> {
		return this.files.get(path)?.slice(0) ?? null;
	}

	async writeBinaryFile(path: string, data: ArrayBuffer): Promise<{ type: 'file'; mtime: number; size: number }> {
		this.files.set(path, data.slice(0));
		return { type: 'file', mtime: 1000, size: data.byteLength };
	}

	async recordFileState(
		path: string,
		sha256: string,
		mtime: number,
		size: number,
		lastModifiedDevice: string,
	): Promise<Record<string, unknown>> {
		return { path, sha256, mtime, size, status: 'active', lastModifiedDevice };
	}

	async removeLocal(path: string): Promise<void> {
		this.files.delete(path);
	}

	async markTombstone(path: string, deviceName: string): Promise<Record<string, unknown>> {
		this.files.delete(path);
		return { path, sha256: '', mtime: 0, size: 0, status: 'deleted_tombstone', lastModifiedDevice: deviceName };
	}

	async reconcile(): Promise<void> {}

	snapshot(): Record<string, unknown> {
		return {
			schemaVersion: 1, deviceId: 'host-1', deviceName: 'Test host', updatedAt: 1, files: {},
		};
	}
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
	if (!Object.is(actual, expected)) {
		throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

async function freePort(): Promise<number> {
	const probe = net.createServer();
	await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const port = (probe.address() as AddressInfo).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
}

interface Reply {
	status: number;
	text: string;
	json: any;
	data: ArrayBuffer;
}

export async function runIntegrationTests(): Promise<{ passed: number }> {
	let passed = 0;
	const check = (condition: unknown, message: string): void => {
		assert(condition, message);
		passed += 1;
	};
	const port = await freePort();
	const adapter = new BytesAdapter();
	const app = { vault: { adapter, configDir: '.obsidian' } } as unknown as ConstructorParameters<typeof DeviceRegistry>[0]['app'];
	const manifest = { id: 'lan-vault-bridge', dir: 'plugin', version: '2.1.0' };
	const devices = new DeviceRegistry({ app, manifest });
	await devices.load();
	const history = new HistoryStore({ adapter, baseDir: 'plugin' });
	await history.load();
	const manager = new FakeManager();
	const settings: LanSyncSettings = {
		...DEFAULT_SETTINGS,
		deviceId: 'host-1',
		deviceName: 'Test host',
		hostMode: true,
		serverEnabled: true,
		serverPort: port,
		authToken: 'a'.repeat(32),
		hubSyncEnabled: true,
		historyRetentionDays: 7,
		historyMaxMb: 16,
	};
	const server = new DesktopSyncServer(
		app,
		manager as never,
		() => settings,
		'2.1.0',
		devices,
		() => undefined,
		history,
	);
	const base = `http://127.0.0.1:${port}`;
	const request = async (
		route: string,
		options: { method?: string; token?: string; deviceId?: string; hostId?: string; headers?: Record<string, string>; body?: string | ArrayBuffer | Uint8Array } = {},
	): Promise<Reply> => {
		const headers: Record<string, string> = {};
		if (options.token) headers.Authorization = `Bearer ${options.token}`;
		if (options.deviceId) {
			headers['X-Device-Id'] = options.deviceId;
			headers['X-Device-Name'] = encodeURIComponent(options.deviceId === 'phone-a' ? 'Phone A' : 'Phone B');
			headers['X-Device-Version'] = '2.1.0';
			headers['X-Device-Platform'] = 'mobile';
		}
		if (options.hostId) headers['X-Host-Id'] = options.hostId;
		Object.assign(headers, options.headers ?? {});
		const response = await fetch(`${base}${route}`, {
			method: options.method ?? 'GET',
			headers,
			body: options.body as BodyInit | undefined,
		});
		const data = await response.arrayBuffer();
		const text = fromBuffer(data);
		let json: any = null;
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
		return { status: response.status, text, json, data };
	};
	const pair = async (id: string): Promise<{ token: string; hostId: string }> => {
		const reply = await request('/api/pair', {
			method: 'POST', token: settings.authToken, deviceId: id, headers: { 'Content-Type': 'application/json' }, body: '{}',
		});
		assertEqual(reply.status, 200, `pair ${id}`);
		assert(typeof reply.json?.deviceToken === 'string', 'pair response has deviceToken');
		return { token: reply.json.deviceToken, hostId: reply.json.hostId };
	};
	const auth = async (id: string, token: string, hostId: string): Promise<Record<string, string>> => ({
		'X-Device-Id': id,
		'X-Device-Name': encodeURIComponent(id === 'phone-a' ? 'Phone A' : 'Phone B'),
		'X-Device-Version': '2.1.0',
		'X-Device-Platform': 'mobile',
		'X-Host-Id': hostId,
	});

	try {
		await server.start();
		check(server.isRunning, 'server starts');
		check((await request('/api/ping')).status === 401, 'no token is rejected');
		check((await request('/api/ping', { token: settings.authToken, deviceId: 'phone-a' })).status === 403, 'pairing code cannot read vault API');

		const a = await pair('phone-a');
		const b = await pair('phone-b');
		check(a.token !== b.token, 'each device receives an individual key');
		check((await request('/api/ping', { token: b.token, deviceId: 'phone-b', hostId: b.hostId })).status === 200, 'individual key works');
		check((await request('/api/ping', { token: b.token, deviceId: 'phone-a', hostId: b.hostId })).status === 403, 'device key is bound to its device id');
		check((await request('/api/ping', { token: b.token, deviceId: 'phone-b', hostId: 'another-host' })).status === 409, 'device key is bound to one host');

		await devices.revoke('phone-a');
		check((await request('/api/ping', { token: a.token, deviceId: 'phone-a', hostId: a.hostId })).status === 401, 'revoked key is rejected');
		check((await request('/api/ping', { token: b.token, deviceId: 'phone-b', hostId: b.hostId })).status === 200, 'other device is not revoked');
		const blockedPair = await request('/api/pair', {
			method: 'POST', token: settings.authToken, deviceId: 'phone-a', headers: { 'Content-Type': 'application/json' }, body: '{}',
		});
		check(blockedPair.status === 403 && blockedPair.json?.code === 'device_revoked', 'revoked device cannot pair again');
		check(await devices.unblock('phone-a'), 'host can allow a removed device again');
		const aAgain = await pair('phone-a');
		check(aAgain.token !== a.token, 're-pairing rotates the device key');
		check((await request('/api/ping', { token: a.token, deviceId: 'phone-a', hostId: a.hostId })).status === 401, 'the old key stays revoked after re-pairing');

		// --- real SyncClient over the mock requestUrl: first contact pairs, then uses its own key ---
		const clientSettings: LanSyncSettings = {
			...DEFAULT_SETTINGS,
			deviceId: 'phone-client',
			deviceName: 'Client Phone',
			clientHost: '127.0.0.1',
			clientPort: port,
			pairingCode: settings.authToken,
			clientToken: '',
			hostId: '',
		};
		let clientSaves = 0;
		const client = new SyncClient(
			() => clientSettings,
			() => '2.1.0',
			async () => {
				clientSaves += 1;
			},
		);
		const pong = await client.ping();
		check(pong.deviceName === 'Test host', 'SyncClient pairs and pings the host');
		check(clientSettings.clientToken.length >= 32 && clientSettings.hostId === 'host-1', 'SyncClient stores its individual key and host id');
		check(clientSettings.pairingCode === '' && clientSaves >= 1, 'SyncClient forgets the shared pairing code after pairing');
		manager.files.set('client-note.md', toBuffer('host before client'));
		const beforeClientUpload = await historySha256Hex(toBuffer('host before client'));
		const uploadedByClient = await client.uploadFile(
			'client-note.md', toBuffer('client new'), 'Client Phone', 'run-client-upload',
		);
		check(uploadedByClient.sha256 === await historySha256Hex(toBuffer('client new')), 'SyncClient upload returns metadata');
		const clientRun = history.listRuns('phone-client').find((run) => run.id === 'run-client-upload');
		check(Boolean(clientRun) && clientRun!.changes[0].hostBefore === beforeClientUpload, 'SyncClient upload is recorded in host history');
		const roundtripSha = await client.uploadHistoryBlob(toBuffer('client old blob'));
		let blobDenied = false;
		try {
			await client.downloadHistoryBlob(roundtripSha);
		} catch {
			blobDenied = true;
		}
		check(blobDenied, 'a device cannot read an arbitrary history blob without a queued restore');
		const clientTask = await history.enqueueRestore({
			deviceId: 'phone-client', deviceName: 'Client Phone', path: 'client-note.md',
			mode: 'file', sourceSha: beforeClientUpload,
		});
		const clientCommand = await client.fetchHubCommand('phone-client');
		check(clientCommand?.type === 'restore' && clientCommand.restore?.sourceSha === beforeClientUpload, 'SyncClient parses a restore command');
		check(
			fromBuffer(await client.downloadHistoryBlob(beforeClientUpload)) === 'host before client',
			'SyncClient can fetch the payload of its queued restore',
		);
		await client.ackHubCommand(clientTask.id, 'started');
		check(history.getRestore(clientTask.id)?.status === 'started', 'SyncClient acknowledgements update the restore task');
		await client.ackHubCommand(clientTask.id, 'error', 'integration test cleanup');
		check(history.getRestore(clientTask.id)?.status === 'error', 'SyncClient error acknowledgement is applied');

		// --- central history: upload changes on host ---
		manager.files.set('note.md', toBuffer('host v1'));
		const headersB = await auth('phone-b', b.token, b.hostId);
		const uploaded = await request('/api/file?path=note.md', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/octet-stream', 'X-Sync-Run-Id': 'run-upload' },
			body: toBuffer('phone v2'),
		});
		check(uploaded.status === 200 && uploaded.json?.sha256 === await historySha256Hex(toBuffer('phone v2')), 'upload succeeds');
		let runs = history.listRuns('phone-b');
		const uploadRun = runs.find((run) => run.id === 'run-upload');
		check(Boolean(uploadRun), 'upload creates a history run');
		const up = uploadRun!.changes[0];
		check(up.action === 'upload' && up.hostBefore === await historySha256Hex(toBuffer('host v1')), 'upload stores overwritten host version');
		check(up.hostAfter === await historySha256Hex(toBuffer('phone v2')), 'upload stores new host version');
		check(fromBuffer((await history.readBlob(up.hostBefore!))!) === 'host v1', 'old host content is readable from history');

		// --- download on device: client uploads its old version first, then commits the change ---
		const phoneOld = toBuffer('old phone version');
		const oldBlobReply = await request('/api/history/blob', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/octet-stream' }, body: phoneOld,
		});
		check(oldBlobReply.status === 200 && typeof oldBlobReply.json?.sha256 === 'string', 'device uploads old blob to host history');
		const phoneOldSha = oldBlobReply.json.sha256 as string;
		const currentHostSha = await historySha256Hex(toBuffer('phone v2'));
		const recorded = await request('/api/history/record', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/json' },
			body: JSON.stringify({ runId: 'run-download', path: 'note.md', deviceBefore: phoneOldSha, deviceAfter: currentHostSha }),
		});
		check(recorded.status === 200, 'download history is recorded');
		runs = history.listRuns('phone-b');
		const dl = runs.find((run) => run.id === 'run-download')!.changes[0];
		check(dl.action === 'download' && dl.deviceBefore === phoneOldSha && dl.deviceAfter === currentHostSha, 'download stores both device versions');
		check(dl.hostAfter === currentHostSha, 'download records unchanged host version');

		// --- deletion: host captures its own old version, device uploaded pre-image ---
		const deleteBefore = await request('/api/history/blob', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/octet-stream' }, body: toBuffer('phone before delete'),
		});
		const deleteBeforeSha = deleteBefore.json.sha256 as string;
		const tomb = await request('/api/file/tombstone', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: 'note.md', historyRunId: 'run-delete', historyDeviceBeforeSha: deleteBeforeSha }),
		});
		check(tomb.status === 200 && !manager.files.has('note.md'), 'tombstone deletes host file');
		runs = history.listRuns('phone-b');
		const del = runs.find((run) => run.id === 'run-delete')!.changes[0];
		check(del.action === 'delete' && del.hostBefore === currentHostSha && del.hostAfter === null, 'delete stores old host state');
		check(del.deviceBefore === deleteBeforeSha && del.deviceAfter === null, 'delete stores old device state');

		// --- restore to device: queued command survives, payload is fetchable, ack creates restore history ---
		const sourceSha = up.hostBefore!;
		const task = await history.enqueueRestore({
			deviceId: 'phone-b', deviceName: 'Phone B', path: 'note.md', mode: 'file', sourceSha,
		});
		const commandReply = await request('/api/hub/commands?deviceId=phone-b', {
			token: b.token, deviceId: 'phone-b', hostId: b.hostId, headers: headersB,
		});
		check(commandReply.status === 200 && commandReply.json?.command?.type === 'restore', 'pending restore is delivered to the right device');
		const command = commandReply.json.command;
		check(command.id === task.id && command.restore?.sourceSha === sourceSha && command.restore?.mode === 'file', 'restore command contains the old version reference');
		const payload = await request(`/api/history/blob?sha256=${sourceSha}`, {
			token: b.token, deviceId: 'phone-b', hostId: b.hostId, headers: headersB,
		});
		check(payload.status === 200 && fromBuffer(payload.data) === 'host v1', 'device can download the history payload');
		const started = await request('/api/hub/commands/ack', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: task.id, status: 'started' }),
		});
		check(started.status === 200 && history.getRestore(task.id)?.status === 'started', 'restore start is persisted');
		const applied = await request('/api/hub/commands/ack', {
			method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId,
			headers: { ...headersB, 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: task.id, status: 'applied', beforeSha: null, afterSha: sourceSha }),
		});
		check(applied.status === 200, 'restore applied ack is accepted');
		check(history.getRestore(task.id)?.status === 'applied', 'restore task is marked applied');
		const restoreRun = history.listRuns('phone-b').find((run) => run.kind === 'restore' && run.deviceId === 'phone-b');
		check(Boolean(restoreRun && restoreRun.changes[0].deviceAfter === sourceSha), 'applied restore gets a timeline entry');
		check((await request(`/api/history/blob?sha256=${sourceSha}`, { token: a.token, deviceId: 'phone-a', hostId: a.hostId })).status === 401, 'revoked device cannot read history blobs');
		check((await request('/api/hub/sync', { method: 'POST', token: b.token, deviceId: 'phone-b', hostId: b.hostId, body: '{}' })).status === 403, 'client cannot call host-only administration');
	} finally {
		await server.stop();
		devices.flush();
	}
	return { passed };
}
