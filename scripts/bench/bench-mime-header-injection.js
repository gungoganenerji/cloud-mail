'use strict';

// Ölçüm tezgahı — E-007 (docs/experiments/E-007.md).
// Soru: MIME başlıklarına giren değerler CRLF ile yeni başlık enjekte
// edebiliyor mu?
//
// messageId ve inReplyTo gelen mailin başlığından gelir: kullanıcıya mail
// atan herkes bu değeri seçebilir. Temizlenmezlerse köprünün IMAP
// üzerinden sunduğu MIME, gönderenin uydurduğu başlıkları taşır.
//
// Kümeler elle sayılmaz: buildRawMime'ın başlık yazdığı alanlardan
// türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-mime-header-injection.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function loadMimeBuilder(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/mime-builder.js'));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-mime-'));
	fs.writeFileSync(path.join(dir, 'mime-builder.js'),
		execFileSync('git', ['show', 'HEAD:mail-bridge/src/mime-builder.js'], {
			cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		}));
	return require(path.join(dir, 'mime-builder.js'));
}

const BASE = {
	emailId: 101,
	sendEmail: 'alice@example.com',
	name: 'Alice',
	toEmail: 'me@mydomain.com',
	toName: 'Me',
	recipient: JSON.stringify([{ address: 'me@mydomain.com', name: 'Me' }]),
	subject: 'Merhaba',
	content: '<p>govde</p>',
	text: 'govde',
	createTime: '2026-11-30 12:00:00',
	messageId: '<msg-101@example.com>',
};

const INJECT = '\r\nBcc: attacker@evil.example\r\nX-Injected: yes';

/** Başlık bölümü: ilk boş satıra kadar. */
function headersOf(mime) {
	const idx = mime.indexOf('\r\n\r\n');
	return idx === -1 ? mime : mime.slice(0, idx);
}

/** Enjekte edilen başlık gerçekten ortaya çıktı mı? */
function injectedInto(raw) {
	const h = headersOf(raw.toString('utf8'));
	return /^Bcc:/im.test(h) || /^X-Injected:/im.test(h);
}

// ─── Vakalar ────────────────────────────────────────────────────────────────

const CASES = [
	{
		name: 'messageId CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, messageId: `<x@y>${INJECT}` }, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'inReplyTo CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, inReplyTo: `<a@b>${INJECT}` }, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'gönderen adı CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, name: `Alice${INJECT}` }, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'alıcı adresi CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({
				...BASE,
				recipient: JSON.stringify([{ address: `me@mydomain.com${INJECT}`, name: 'Me' }]),
			}, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'Cc adresi CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({
				...BASE,
				cc: JSON.stringify([{ address: `cc@mydomain.com${INJECT}`, name: 'Cc' }]),
			}, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'ek dosya adı CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({
				...BASE,
				attList: [{ key: 'attachments/x.txt', filename: `a.txt${INJECT}`, mimeType: 'text/plain', size: 3 }],
			}, async () => Buffer.from('abc'), '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'konu CRLF enjekte edemez',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, subject: `Konu${INJECT}` }, null, '');
			return !injectedInto(raw.raw);
		},
	},
	{
		name: 'temiz Message-ID bozulmadan korunur',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE }, null, '');
			return /^Message-ID: <msg-101@example\.com>$/m.test(raw.raw.toString('utf8'));
		},
	},
	{
		name: 'temiz In-Reply-To bozulmadan korunur',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, inReplyTo: '<parent@example.com>' }, null, '');
			return /^In-Reply-To: <parent@example\.com>$/m.test(raw.raw.toString('utf8'));
		},
	},
	{
		name: 'In-Reply-To parantezsiz de sarılır',
		async run(buildRawMime) {
			const raw = await buildRawMime({ ...BASE, inReplyTo: 'parent@example.com' }, null, '');
			return /^In-Reply-To: <parent@example\.com>$/m.test(raw.raw.toString('utf8'));
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { buildRawMime } = loadMimeBuilder(legacy);

	const results = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(buildRawMime));
		} catch (err) {
			detail = err.message;
		}
		results.push({ name: c.name, ok, detail });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			results.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`mime_header_injection_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
