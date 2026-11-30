'use strict';

// Ölçüm tezgahı — E-021 (docs/experiments/E-021.md).
// Soru: eşzamanlı bağlantı sayısı sınırlı mı?
//
// index.js server.maxConnections ayarlamıyordu; oturum sınıfları da sayaç
// tutmuyordu. E-020 boşta kalma süresini sınırladı, adet sınırı yok:
// TLS el sıkışmasını tamamlayan her bağlantı 300 sn boyunca bellekte kalıyor.
//
// Kullanım:
//   node scripts/bench/bench-conn-limit.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const { loadTlsCredentials } = require(path.join(ROOT, 'mail-bridge/src/cert-manager'));

const LIMIT = 2;

/**
 * Sunucuyu kurar.
 *   new    → index.js'in createBridgeServer'ı (sınırı uygular)
 *   legacy → HEAD'in yaptığı gibi çıplak tls.createServer (sınır yok)
 */
function buildServer(creds, limit, legacy) {
	if (legacy) {
		return tls.createServer(
			{ key: creds.key, cert: creds.cert, minVersion: 'TLSv1.2' },
			(socket) => { socket.on('error', () => {}); socket.write('ready\r\n'); }
		);
	}
	const { createBridgeServer } = require(path.join(ROOT, 'mail-bridge/src/index.js'));
	return createBridgeServer({
		cloudMailUrl: 'http://127.0.0.1:1',
		maxSyncEmails: 10,
		maxConnections: limit,
	}, creds);
}

/** N bağlantı açar; kaçının hayatta kaldığını döner. */
async function openAndCount(server, n) {
	const port = server.address().port;
	const socks = [];
	for (let i = 0; i < n; i++) {
		const s = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
		s.on('error', () => {});
		socks.push(s);
		await new Promise(r => setTimeout(r, 100));
	}
	await new Promise(r => setTimeout(r, 150));
	const alive = socks.filter(s => s.destroyed === false).length;
	socks.forEach(s => s.destroy());
	return alive;
}

const listen = (server) => new Promise(r => server.listen(0, '127.0.0.1', r));
const close = (server) => new Promise(r => server.close(r));

// ─── Vakalar (kapalı küme: bağlantı kabul kararı) ───────────────────────────

const CASES = [
	{
		name: 'sınırın altında tüm bağlantılar kabul edilir',
		async run(creds, legacy) {
			const server = buildServer(creds, LIMIT, legacy);
			await listen(server);
			const alive = await openAndCount(server, LIMIT - 1);
			await close(server);
			return alive === LIMIT - 1;
		},
	},
	{
		name: 'sınır tam değerinde tüm bağlantılar kabul edilir',
		async run(creds, legacy) {
			const server = buildServer(creds, LIMIT, legacy);
			await listen(server);
			const alive = await openAndCount(server, LIMIT);
			await close(server);
			return alive === LIMIT;
		},
	},
	{
		name: 'sınırın üstünde fazlası düşürülür',
		async run(creds, legacy) {
			const server = buildServer(creds, LIMIT, legacy);
			await listen(server);
			const alive = await openAndCount(server, LIMIT + 2);
			await close(server);
			return alive === LIMIT;
		},
	},
	{
		name: 'sınır yapılandırılabilir',
		async run(creds, legacy) {
			const server = buildServer(creds, 1, legacy);
			await listen(server);
			const alive = await openAndCount(server, 3);
			await close(server);
			return alive === 1;
		},
	},
	{
		// Sınır yoksa hiçbir bağlantı düşürülmemeli — bu vaka kontrol kolunda
		// da geçer, yani düşen vakalar gerçekten sınırın kendisini ölçer.
		name: 'sınır yoksa bağlantı düşürülmez',
		async run(creds, legacy) {
			const server = buildServer(creds, undefined, legacy);
			await listen(server);
			const alive = await openAndCount(server, LIMIT + 2);
			await close(server);
			return alive === LIMIT + 2;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-conn-'));
	const creds = await loadTlsCredentials({ allowSelfSigned: true, certDir, imapDomain: 'localhost' });

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(creds, legacy));
		} catch (err) {
			detail = err.message;
		}
		out.push({ name: c.name, ok });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			out.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = out.filter(r => r.ok).length;
	console.log(`conn_limit_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
