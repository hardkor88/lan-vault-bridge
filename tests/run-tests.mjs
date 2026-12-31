import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
// Node 22.15+/26 can run TypeScript directly. Prefer that route when available
// (it works even where esbuild cannot spawn its native helper, e.g. restricted CI).
// Older Node falls back to esbuild below.
let nativeTypeScript = false;
try {
	const moduleApi = await import('node:module');
	if (typeof moduleApi.registerHooks === 'function') {
		moduleApi.registerHooks({
			resolve(specifier, context, nextResolve) {
				if (specifier === 'obsidian') {
					return { url: pathToFileURL(path.join(here, 'obsidian-mock.mjs')).href, shortCircuit: true };
				}
				if (
					(specifier.startsWith('./') || specifier.startsWith('../'))
					&& context.parentURL?.endsWith('.ts')
					&& path.extname(specifier) === ''
				) {
					try {
						return nextResolve(`${specifier}.ts`, context);
					} catch {
						// Fall through to the default resolver.
					}
				}
				return nextResolve(specifier, context);
			},
		});
		nativeTypeScript = true;
	}
} catch {
	nativeTypeScript = false;
}
// In restricted environments (where child_process.spawn is denied) the caller
// may build the bundle with the esbuild binary separately and pass its path.
const suppliedBundle = process.env.LVB_TEST_BUNDLE;
const suppliedIntegration = process.env.LVB_INTEGRATION_BUNDLE;
const temp = suppliedBundle ? null : await mkdtemp(path.join(tmpdir(), 'lan-vault-bridge-tests-'));
let passed = 0;
let failed = 0;

async function test(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL  ${name}`);
		console.error(error);
	}
}

function bytes(text) {
	const encoded = new TextEncoder().encode(text);
	return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
}

class MemoryAdapter {
	constructor() {
		this.files = new Map();
	}

	async exists(target) {
		if (this.files.has(target)) {
			return true;
		}
		for (const key of this.files.keys()) {
			if (key.startsWith(`${target}/`)) {
				return true;
			}
		}
		return false;
	}

	async read(target) {
		const value = this.files.get(target);
		if (typeof value !== 'string') {
			throw new Error(`No text file at ${target}`);
		}
		return value;
	}

	async write(target, value) {
		this.files.set(target, value);
	}

	async readBinary(target) {
		const value = this.files.get(target);
		if (typeof value !== 'string') {
			throw new Error(`No binary file at ${target}`);
		}
		return bytes(value);
	}

	async writeBinary(target, value) {
		this.files.set(target, new TextDecoder().decode(new Uint8Array(value)));
	}

	async remove(target) {
		this.files.delete(target);
	}

	async mkdir() {}

	async rename(from, to) {
		const value = this.files.get(from);
		if (value !== undefined) {
			this.files.delete(from);
			this.files.set(to, value);
		}
	}
}

try {
	let bundlePath = suppliedBundle;
	const useNative = !bundlePath && nativeTypeScript;
	if (!bundlePath && !useNative) {
		await build({
			entryPoints: [path.join(root, 'src/history-core.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node22',
			outfile: path.join(temp, 'history-core.mjs'),
			logLevel: 'silent',
		});
		bundlePath = path.join(temp, 'history-core.mjs');
	}
	const core = await import(
		bundlePath
			? pathToFileURL(bundlePath).href
			: pathToFileURL(path.join(root, 'src/history-core.ts')).href
	);
	const {
		HistoryStore,
		restoreFragment,
		historySha256Hex,
		MAX_FRAGMENT_TEXT_LENGTH,
	} = core;

	await test('fragment: restore a changed word to its old value', async () => {
		const oldText = 'A foo oldbar C\n';
		const current = 'A foo newbar C\n';
		const start = oldText.indexOf('oldbar');
		const result = restoreFragment(oldText, current, start, start + 'oldbar'.length);
		assertEqual(result.text, oldText);
		assertEqual(result.changed, true);
		assertEqual(result.restoredBlocks, 1);
	});

	await test('fragment: restore a deleted block into the current text', async () => {
		const oldText = 'A old text C\n';
		const current = 'A C\n';
		const start = oldText.indexOf('old text');
		const result = restoreFragment(oldText, current, start, start + 'old text'.length);
		assertEqual(result.text, 'A old text C\n');
	});

	await test('fragment: unrelated current changes outside the selection survive', async () => {
		const oldText = 'Title\nold middle\nfooter\n';
		const current = 'New title\nnew middle\nfooter + new line\n';
		const start = oldText.indexOf('old middle');
		const result = restoreFragment(oldText, current, start, start + 'old middle'.length);
		assertEqual(result.text, 'New title\nold middle\nfooter + new line\n');
	});

	await test('fragment: selecting unchanged text is a no-op', async () => {
		const oldText = 'same title\nold\nend';
		const current = 'same title\nnew\nend';
		const start = oldText.indexOf('same');
		const result = restoreFragment(oldText, current, start, start + 4);
		assertEqual(result.changed, false);
		assertEqual(result.text, current);
	});

	await test('fragment: duplicate text elsewhere is not changed', async () => {
		const oldText = 'old\nkeep\nold\n';
		const current = 'new\nkeep\nold\n';
		const start = oldText.indexOf('old');
		const result = restoreFragment(oldText, current, start, start + 3);
		assertEqual(result.text, 'old\nkeep\nold\n');
	});

	await test('fragment: too-large input is refused', async () => {
		const huge = 'x'.repeat(MAX_FRAGMENT_TEXT_LENGTH + 1);
		const result = restoreFragment(huge, 'x', 0, 1);
		assertEqual(result.changed, false);
	});

	const adapter = new MemoryAdapter();
	let now = 10_000_000;
	let retentionDays = 7;
	let maxBytes = 1_000_000;
	const store = new HistoryStore({
		adapter,
		baseDir: 'plugin',
		now: () => now,
		retentionDays: () => retentionDays,
		maxBytes: () => maxBytes,
	});
	await store.load();

	const oldA = await store.putBlob(bytes('A old'));
	const newB = await store.putBlob(bytes('B new'));
	await store.recordChange({
		runId: 'run-1', deviceId: 'dev-1', deviceName: 'Phone', path: 'note.md',
		action: 'upload', kind: 'sync',
		hostBefore: oldA, hostAfter: newB, deviceBefore: newB, deviceAfter: newB,
	});

	await test('store: sync run and change are recorded', async () => {
		const runs = store.listRuns('dev-1');
		assertEqual(runs.length, 1);
		assertEqual(runs[0].changes[0].path, 'note.md');
		assertEqual(runs[0].changes[0].hostBefore, oldA);
		const stats = store.stats();
		assertEqual(stats.runCount, 1);
		assertEqual(stats.changeCount, 1);
		assertEqual(stats.deviceCount, 1);
	});

	await test('store: blobs are content-addressed and deduplicated', async () => {
		const again = await store.putBlob(bytes('A old'));
		assertEqual(again, oldA);
		assertEqual(store.stats().blobCount, 2);
		assertEqual(new TextDecoder().decode(await store.readBlob(oldA)), 'A old');
	});

	await test('store: files and dedup state survive reopening', async () => {
		const reopened = new HistoryStore({ adapter, baseDir: 'plugin', now: () => now });
		await reopened.load();
		assertEqual(reopened.listRuns('dev-1').length, 1);
		assertEqual(reopened.listRuns('dev-1')[0].changes[0].hostAfter, newB);
	});

	await test('store: another device cannot reuse a run id', async () => {
		let rejected = false;
		try {
			await store.recordChange({
				runId: 'run-1', deviceId: 'dev-2', deviceName: 'Other', path: 'x.md',
				action: 'upload', hostBefore: null, hostAfter: newB,
			});
		} catch {
			rejected = true;
		}
		assertEqual(rejected, true);
	});

	await test('store: a missing blob reference is rejected', async () => {
		let rejected = false;
		try {
			await store.recordChange({
				runId: 'run-missing', deviceId: 'dev-1', deviceName: 'Phone', path: 'x.md',
				action: 'upload', hostBefore: null, hostAfter: '0'.repeat(64),
			});
		} catch {
			rejected = true;
		}
		assertEqual(rejected, true);
	});

	await test('store: records older than the retention are pruned with their blobs', async () => {
		now += 8 * 24 * 60 * 60 * 1000;
		await store.prune();
		assertEqual(store.listRuns().length, 0);
		assertEqual(store.stats().blobCount, 0);
	});

	await test('store: size limit removes the oldest sync first', async () => {
		const small = new MemoryAdapter();
		const limited = new HistoryStore({
			adapter: small, baseDir: 'plugin', now: () => now,
			retentionDays: () => 7, maxBytes: () => 5,
		});
		await limited.load();
		const a = await limited.putBlob(bytes('aaaa'));
		const b = await limited.putBlob(bytes('bbbb'));
		const c = await limited.putBlob(bytes('cccc'));
		await limited.recordChange({
			runId: 'limit-old', deviceId: 'dev', deviceName: 'D', path: 'old.md',
			action: 'upload', hostBefore: a, hostAfter: b,
		});
		await limited.recordChange({
			runId: 'limit-new', deviceId: 'dev', deviceName: 'D', path: 'new.md',
			action: 'download', hostBefore: c, hostAfter: c, deviceBefore: b, deviceAfter: c,
		});
		assertDeepEqual(limited.listRuns().map((run) => run.id), ['limit-new']);
		assertEqual(await limited.readBlob(c) !== null, true);
	});

	await test('restore queue: survives reopen, starts, completes and creates a timeline run', async () => {
		const a = new MemoryAdapter();
		let clock = 20_000_000;
		const q = new HistoryStore({ adapter: a, baseDir: 'plugin', now: () => clock });
		await q.load();
		const oldSha = await q.putBlob(bytes('old version'));
		const beforeSha = await q.putBlob(bytes('current version'));
		const afterSha = await q.putBlob(bytes('restored version'));
		const task = await q.enqueueRestore({
			deviceId: 'dev-a', deviceName: 'Phone', path: 'note.md',
			mode: 'fragment', sourceSha: oldSha, start: 0, end: 3,
		});
		assertEqual(task.status, 'pending');
		const reopened = new HistoryStore({ adapter: a, baseDir: 'plugin', now: () => clock });
		await reopened.load();
		assertEqual(reopened.nextRestore('dev-a').id, task.id);
		await reopened.startRestore(task.id);
		assertEqual(reopened.getRestore(task.id).status, 'started');
		const run = await reopened.completeRestore(task.id, {
			beforeSha, afterSha, hostSha: null,
		});
		assertEqual(run.kind, 'restore');
		assertEqual(run.changes[0].deviceBefore, beforeSha);
		assertEqual(run.changes[0].deviceAfter, afterSha);
		assertEqual(reopened.getRestore(task.id).status, 'applied');
		assertEqual(reopened.nextRestore('dev-a'), null);
	});

	await test('restore queue: an error is reported and the task is not redelivered', async () => {
		const a = new MemoryAdapter();
		const q = new HistoryStore({ adapter: a, baseDir: 'plugin' });
		await q.load();
		const src = await q.putBlob(bytes('source'));
		const task = await q.enqueueRestore({
			deviceId: 'dev-e', deviceName: 'Phone', path: 'x.md',
			mode: 'file', sourceSha: src,
		});
		await q.failRestore(task.id, 'disk full');
		assertEqual(q.getRestore(task.id).status, 'error');
		assertEqual(q.getRestore(task.id).message, 'disk full');
		assertEqual(q.nextRestore('dev-e'), null);
	});

	await test('store: clearing one device does not touch another device', async () => {
		const a = new MemoryAdapter();
		const q = new HistoryStore({ adapter: a, baseDir: 'plugin' });
		await q.load();
		const s = await q.putBlob(bytes('shared'));
		await q.recordChange({
			runId: 'one', deviceId: 'dev-1', deviceName: '1', path: 'one.md',
			action: 'upload', hostBefore: null, hostAfter: s,
		});
		await q.recordChange({
			runId: 'two', deviceId: 'dev-2', deviceName: '2', path: 'two.md',
			action: 'upload', hostBefore: null, hostAfter: s,
		});
		await q.clearDevice('dev-1');
		assertEqual(q.listRuns('dev-1').length, 0);
		assertEqual(q.listRuns('dev-2').length, 1);
		assertEqual(await q.readBlob(s) !== null, true);
	});

	await test('hash helper matches a known SHA-256 vector', async () => {
		assertEqual(
			await historySha256Hex(bytes('abc')),
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
		);
	});

	let integrationBundle = suppliedIntegration;
	const nativeIntegration = !integrationBundle && nativeTypeScript && failed === 0;
	if (!integrationBundle && !nativeIntegration && temp && failed === 0) {
		await build({
			entryPoints: [path.join(here, 'integration-entry.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node22',
			alias: { obsidian: path.join(here, 'obsidian-mock.mjs') },
			outfile: path.join(temp, 'integration.mjs'),
			logLevel: 'silent',
		});
		integrationBundle = path.join(temp, 'integration.mjs');
	}
	if ((integrationBundle || nativeIntegration) && failed === 0) {
		const integration = await import(
			integrationBundle
				? pathToFileURL(integrationBundle).href
				: pathToFileURL(path.join(here, 'integration-entry.ts')).href
		);
		await test('integration: HTTP pairing, revocation and host history', async () => {
			const result = await integration.runIntegrationTests();
			console.log(`      ${result.passed} HTTP integration checks`);
			assertEqual(result.passed > 20, true);
		});
	} else if (!integrationBundle) {
		console.log('SKIP  integration: bundle path was not provided');
	}
} finally {
	if (temp) {
		await rm(temp, { recursive: true, force: true });
	}
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
	process.exitCode = 1;
}

function assertEqual(actual, expected, message = '') {
	if (!Object.is(actual, expected)) {
		throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

function assertDeepEqual(actual, expected, message = '') {
	const left = JSON.stringify(actual);
	const right = JSON.stringify(expected);
	if (left !== right) {
		throw new Error(`${message} expected ${right}, got ${left}`);
	}
}
