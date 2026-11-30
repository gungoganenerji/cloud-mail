'use strict';

// Ölçüm tezgahı — E-019 (docs/experiments/E-019.md).
// Soru: köprünün worker/R2 çağrıları zaman aşımına uğruyor mu?
//
// CloudMailClient.request ve fetchAttachment fetch'e ne AbortSignal geçiriyor
// ne kendi zaman aşımını uyguluyordu. Asılı bir çağrı IMAP oturumunun
// `processing` zincirini süresiz kilitliyordu.
//
// Kullanım:
//   node scripts/bench/bench-request-timeout.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLIENT_TIMEOUT_MS = 60;    // düzeltmenin uygulaması gereken süre
const OUTER_MS = 400;            // dış gözlem penceresi (ondan uzun)

function loadClient(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/cloudmail-client.js')).CloudMailClient;

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-client-'));
	fs.writeFileSync(path.join(dir, 'cloudmail-client.js'),
		execFileSync('git', ['show', 'HEAD:mail-bridge/src/cloudmail-client.js'], {
			cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		}));
	return require(path.join(dir, 'cloudmail-client.js')).CloudMailClient;
}

/** Hiç yanıt vermeyen fetch; sinyali dinlerse iptal edilebilir. */
const hangingFetch = (url, opts) => new Promise((resolve, reject) => {
	const sig = opts && opts.signal;
	if (!sig) return;                       // sinyal yok → süresiz asılı
	if (sig.aborted) return reject(abortErr());
	sig.addEventListener('abort', () => reject(abortErr()));
});

function abortErr() {
	const err = new Error('The operation was aborted');
	err.name = 'AbortError';
	return err;
}

const fastFetch = async () => ({
	ok: true,
	status: 200,
	headers: { get: () => null },
	json: async () => ({ code: 200, data: { list: [] } }),
	arrayBuffer: async () => new ArrayBuffer(0),
});

/** Çağrıyı dış bir zaman aşımıyla sarar; içteki zaman aşımı yoksa __HUNG__ döner. */
async function observe(promise, ms = OUTER_MS) {
	let timer;
	const deadline = new Promise((resolve) => {
		timer = setTimeout(() => resolve({ hung: true }), ms);
	});
	try {
		const value = await Promise.race([
			promise.then(() => ({ hung: false, ok: true }), (err) => ({ hung: false, err })),
			deadline,
		]);
		return value;
	} finally {
		clearTimeout(timer);
	}
}

const newClient = (CloudMailClient, fetchImpl) =>
	new CloudMailClient('http://x', { fetchImpl, timeoutMs: CLIENT_TIMEOUT_MS });

const results = [];

// ─── Vakalar (kapalı küme: iki dış çağrı yolu) ──────────────────────────────

const CASES = [
	{
		name: 'request: asılı fetch zaman aşımına uğrar',
		async run(CloudMailClient) {
			const c = newClient(CloudMailClient, hangingFetch);
			c.token = 'tok';
			const r = await observe(c.request('/email/list'));
			return r.hung === false && Boolean(r.err);
		},
	},
	{
		name: 'request: hata ayırt edilebilir (timeout/abort)',
		async run(CloudMailClient) {
			const c = newClient(CloudMailClient, hangingFetch);
			c.token = 'tok';
			const r = await observe(c.request('/email/list'));
			if (!r.err) return false;
			return /timeout|abort/i.test(r.err.message) ||
				r.err.name === 'AbortError' || r.err.name === 'TimeoutError';
		},
	},
	{
		name: 'fetchAttachment: asılı R2 zaman aşımına uğrar',
		async run(CloudMailClient) {
			const c = newClient(CloudMailClient, hangingFetch);
			const r = await observe(c.fetchAttachment('attachments/x.png'));
			// fetchAttachment hata yutup null döner; asılı kalmaması yeterli.
			return r.hung === false;
		},
	},
	{
		name: 'normal istek etkilenmez',
		async run(CloudMailClient) {
			const c = newClient(CloudMailClient, fastFetch);
			c.token = 'tok';
			const r = await observe(c.request('/email/list'));
			return r.hung === false && r.ok === true;
		},
	},
	{
		name: 'request: fetch AbortSignal alır',
		async run(CloudMailClient) {
			let saw = false;
			const spy = (url, opts) => {
				saw = Boolean(opts && opts.signal);
				return hangingFetch(url, opts);
			};
			const c = newClient(CloudMailClient, spy);
			c.token = 'tok';
			await observe(c.request('/email/list'));
			return saw;
		},
	},
	{
		name: 'fetchAttachment: fetch AbortSignal alır',
		async run(CloudMailClient) {
			let saw = false;
			const spy = (url, opts) => {
				saw = Boolean(opts && opts.signal);
				return hangingFetch(url, opts);
			};
			const c = newClient(CloudMailClient, spy);
			await observe(c.fetchAttachment('attachments/x.png'));
			return saw;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const CloudMailClient = loadClient(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(CloudMailClient));
		} catch (err) {
			detail = err.message;
		}
		out.push({ name: c.name, ok, detail });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			out.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = out.filter(r => r.ok).length;
	console.log(`request_timeout_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
