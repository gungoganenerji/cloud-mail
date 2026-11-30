'use strict';

// Ölçüm tezgahı — E-022 (docs/experiments/E-022.md).
// Soru: mimeCache 128 MB RAM bütçesine uyuyor mu?
//
// getMime() önbelleği girdi SAYISIYLA (20) sınırlıyordu, ama buildRawMime
// mail başına 10 MB'a kadar ek taşıyor. Sayı yanlış birim: belleği belirleyen
// bayt. Ölçümde 25 mail sonrası önbellek 21 girdi / 344.9 MB tutuyordu.
//
// Kullanım:
//   node scripts/bench/bench-mime-cache.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const ATT = Buffer.alloc(4 * 1024 * 1024, 0x41);   // 4 MB, tek ek sınırı
const BUDGET = 64 * 1024 * 1024;

function loadImapSession(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/imap-server.js'));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-mime-'));
	for (const name of ['imap-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return require(path.join(dir, 'imap-server.js'));
}

const msg = (id, atts = 3) => ({
	emailId: id, unread: 1, createTime: '2026-11-30 12:00:00',
	subject: 'S' + id, sendEmail: 'a@b', name: 'A', toEmail: 'c@d', toName: 'C',
	text: 'hello', content: '<p>hello</p>',
	attList: Array.from({ length: atts }, (_, i) => ({
		attId: i + 1, emailId: id, key: `attachments/${id}/${i}.bin`,
		filename: `f${i}.bin`, mimeType: 'application/octet-stream', size: ATT.length,
	})),
});

function makeSession(ImapSession) {
	const socket = {
		destroyed: false, on() {}, write() { return true; },
		end() {}, destroy() { this.destroyed = true; }, setTimeout() { return this; },
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.client.fetchAttachment = async () => ATT;
	return s;
}

/** Önbellekteki çözülmüş MIME'ların toplam baytı. */
async function cacheBytes(session) {
	const sizes = await Promise.all(
		Array.from(session.mimeCache.values()).map(p => p.then(m => m.raw.length).catch(() => 0))
	);
	return sizes.reduce((a, b) => a + b, 0);
}

// ─── Vakalar (kapalı küme: getMime + clear yolları) ─────────────────────────

const CASES = [
	{
		name: 'çok sayıda büyük MIME sonrası bayt bütçenin altında',
		async run(ImapSession) {
			const s = makeSession(ImapSession);
			for (let i = 1; i <= 25; i++) await s.getMime(msg(i));
			return (await cacheBytes(s)) <= BUDGET;
		},
	},
	{
		name: 'girdi sayısı üst sınırı aşmaz',
		async run(ImapSession) {
			const s = makeSession(ImapSession);
			for (let i = 1; i <= 25; i++) await s.getMime(msg(i));
			return s.mimeCache.size <= 20;
		},
	},
	{
		name: 'küçük MIME\'lar gereksiz yere tahliye edilmez',
		async run(ImapSession) {
			const s = makeSession(ImapSession);
			for (let i = 1; i <= 10; i++) await s.getMime(msg(i, 0));
			return s.mimeCache.size === 10;
		},
	},
	{
		name: 'en son istenen girdi önbellekte kalır',
		async run(ImapSession) {
			const s = makeSession(ImapSession);
			for (let i = 1; i <= 25; i++) await s.getMime(msg(i));
			return s.mimeCache.has(25);
		},
	},
	{
		name: 'tahliye en eskiden yapılır',
		async run(ImapSession) {
			const s = makeSession(ImapSession);
			for (let i = 1; i <= 25; i++) await s.getMime(msg(i));
			return !s.mimeCache.has(1) && s.mimeCache.has(24);
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const ImapSession = loadImapSession(legacy).ImapSession;

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(ImapSession));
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
	console.log(`mime_cache_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
