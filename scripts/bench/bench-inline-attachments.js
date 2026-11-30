'use strict';

// Ölçüm tezgahı — E-003 (docs/experiments/E-003.md).
// Soru: Outlook'tan gelen satır içi görsellerin Content-ID'si worker'a
// ulaşıyor mu? Ulaşmazsa gövdedeki cid: bağlantısı çözülemez.
//
// Kullanım:
//   node scripts/bench/bench-inline-attachments.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function loadSmtp(legacy) {
	if (!legacy) {
		return require('../../mail-bridge/src/smtp-server');
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-smtp-'));
	for (const name of ['smtp-server', 'cloudmail-client']) {
		const source = execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
			encoding: 'utf8',
			maxBuffer: 8 * 1024 * 1024,
		});
		fs.writeFileSync(path.join(dir, `${name}.js`), source);
	}
	return require(path.join(dir, 'smtp-server.js'));
}

function message({ wrapper = 'related', html, partHeaders, body }) {
	return [
		'From: Me <me@example.com>',
		'To: Alice <alice@example.com>',
		'Subject: Satir ici gorsel',
		'MIME-Version: 1.0',
		`Content-Type: multipart/${wrapper}; boundary="B"`,
		'',
		'--B',
		'Content-Type: text/html; charset="UTF-8"',
		'',
		html,
		'--B',
		...partHeaders,
		'',
		body,
		'--B--',
		'',
	].join('\r\n');
}

const CASES = [
	{
		name: 'inline + köşeli Content-ID (Outlook)',
		expectInline: true,
		raw: message({
			html: '<p>x</p><img src="cid:logo123">',
			partHeaders: [
				'Content-Type: image/png; name="logo.png"',
				'Content-ID: <logo123>',
				'Content-Disposition: inline; filename="logo.png"',
			],
			body: Buffer.from('PNG1').toString('base64'),
		}),
	},
	{
		name: 'inline + parantezsiz Content-ID',
		expectInline: true,
		raw: message({
			html: '<p>x</p><img src="cid:logo123">',
			partHeaders: [
				'Content-Type: image/png; name="logo.png"',
				'Content-ID: logo123',
				'Content-Disposition: inline; filename="logo.png"',
			],
			body: Buffer.from('PNG2').toString('base64'),
		}),
	},
	{
		name: 'multipart/mixed içinde inline',
		expectInline: true,
		raw: message({
			wrapper: 'mixed',
			html: '<p>x</p><img src="cid:logo9">',
			partHeaders: [
				'Content-Type: image/gif; name="a.gif"',
				'Content-ID: <logo9>',
				'Content-Disposition: inline; filename="a.gif"',
			],
			body: Buffer.from('GIF1').toString('base64'),
		}),
	},
	{
		name: 'normal ek (Content-ID yok)',
		expectInline: false,
		raw: message({
			wrapper: 'mixed',
			html: '<p>x</p>',
			partHeaders: [
				'Content-Type: application/pdf; name="rapor.pdf"',
				'Content-Disposition: attachment; filename="rapor.pdf"',
			],
			body: Buffer.from('PDF1').toString('base64'),
		}),
	},
];

function makeSession(SmtpSession, captured) {
	const session = new SmtpSession({ write() {}, on() {}, end() {} }, { cloudMailUrl: 'http://x', smtpDomain: 'smtp.test' });
	session.send = () => {};
	session.account = { accountId: 7, email: 'me@example.com' };
	session.rcptTo = ['alice@example.com'];
	session.client = {
		login: async () => {},
		resolveAccount: async () => ({ accountId: 7, email: 'me@example.com' }),
		findByMessageId: async () => null,
		request: async (requestPath, opts) => { captured.push(opts.body); return {}; },
	};
	return session;
}

(async () => {
	const argv = process.argv.slice(2);
	const legacy = argv.includes('--legacy');
	const samplesIdx = argv.indexOf('--samples');
	const samplesPath = samplesIdx > -1 ? argv[samplesIdx + 1] : '';
	const { SmtpSession } = loadSmtp(legacy);

	const results = [];
	for (let i = 0; i < CASES.length; i++) {
		const c = CASES[i];
		const captured = [];
		await makeSession(SmtpSession, captured).handleData(c.raw);
		const payload = captured[0];
		const attachment = payload && payload.attachments && payload.attachments[0];
		const contentId = attachment ? String(attachment.contentId || '').replace(/^<|>$/g, '') : '';
		const ok = Boolean(attachment) && (c.expectInline ? contentId !== '' : contentId === '');
		results.push({ i, case: c.name, contentId, ok });
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath, results.map(r => JSON.stringify(r)).join('\n') + '\n');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`inline_attachment_contract_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => {
	console.error('[bench] hata:', err.message);
	process.exit(1);
});
