'use strict';

// Ölçüm tezgahı — E-017 (docs/experiments/E-017.md).
// Soru: kimlik doğrulamasız istemci zarf kurabiliyor mu?
//
// MAIL FROM kimlik istiyordu (530) ama RCPT TO istemiyordu: kimliksiz
// istemci 250 alıp DATA'ya giriyor, 20 MB'a kadar gövdeyi handleData'da
// ayrıştırtıyordu (ayrıştırma hesap kontrolünden önce).
//
// Kullanım:
//   node scripts/bench/bench-smtp-auth.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function loadSmtpSession(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/smtp-server.js'));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-smtp-'));
	for (const name of ['smtp-server', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return require(path.join(dir, 'smtp-server.js'));
}

function makeSession(SmtpSession, { authenticated = false } = {}) {
	const sent = [];
	const socket = {
		destroyed: false,
		on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {},
		destroy() { this.destroyed = true; },
		setEncoding() {},
	};
	const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 100 });
	s.send = (l) => sent.push(l + '\r\n');
	if (authenticated) {
		s.client.token = 'tok';
		s.account = { accountId: 1 };
	}
	const requests = [];
	s.client.login = async () => { s.client.token = 'tok'; return 'tok'; };
	s.client.resolveAccount = async () => ({ accountId: 1 });
	s.client.findByMessageId = async () => null;
	s.client.request = async (p, opts) => {
		requests.push({ path: p, body: opts && opts.body });
		return { emailId: 1 };
	};
	return { s, sent, requests };
}

const feed = (s, text) => {
	for (const line of text.split('\r\n')) s.handleLine(line);
};

const lastReply = (sent) => {
	const lines = sent.filter(l => /^\d{3} /.test(l));
	return lines.length ? lines[lines.length - 1].trim() : '(yanıt yok)';
};

const results = [];

// ─── Vakalar (kapalı küme: zarf komutları × kimlik durumu) ──────────────────

const CASES = [
	{
		name: 'kimliksiz RCPT → 530',
		async run(SmtpSession) {
			const { s, sent } = makeSession(SmtpSession);
			feed(s, 'RCPT TO:<b@y>');
			return /^530/.test(lastReply(sent));
		},
	},
	{
		name: 'kimliksiz RCPT → zarf boş',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession);
			feed(s, 'RCPT TO:<b@y>');
			return s.rcptTo.length === 0;
		},
	},
	{
		name: 'kimliksiz DATA → reddedilir',
		async run(SmtpSession) {
			const { s, sent } = makeSession(SmtpSession);
			feed(s, 'RCPT TO:<b@y>');
			feed(s, 'DATA');
			return s.dataMode === false && /^503/.test(lastReply(sent));
		},
	},
	{
		name: 'kimliksiz → /email/send çağrılmaz',
		async run(SmtpSession) {
			const { s, requests } = makeSession(SmtpSession);
			feed(s, 'RCPT TO:<b@y>');
			feed(s, 'DATA');
			s.processBuffer();
			s.lineBuffer = 'Subject: t\r\n\r\nbody\r\n.\r\n';
			s.processBuffer();
			await new Promise(r => setTimeout(r, 20));
			return requests.length === 0;
		},
	},
	{
		name: 'kimliksiz MAIL → 530 (regresyon)',
		async run(SmtpSession) {
			const { s, sent } = makeSession(SmtpSession);
			feed(s, 'MAIL FROM:<a@x>');
			return /^530/.test(lastReply(sent));
		},
	},
	{
		name: 'kimlikli RCPT → 250 (regresyon)',
		async run(SmtpSession) {
			const { s, sent } = makeSession(SmtpSession, { authenticated: true });
			feed(s, 'MAIL FROM:<a@x>');
			feed(s, 'RCPT TO:<b@y>');
			return /^250/.test(lastReply(sent)) && s.rcptTo.length === 1;
		},
	},
	{
		name: 'kimlikli → /email/send çağrılır (regresyon)',
		async run(SmtpSession) {
			const { s, requests } = makeSession(SmtpSession, { authenticated: true });
			feed(s, 'MAIL FROM:<a@x>');
			feed(s, 'RCPT TO:<b@y>');
			feed(s, 'DATA');
			s.processBuffer();
			s.lineBuffer = 'Subject: t\r\n\r\nbody\r\n.\r\n';
			s.processBuffer();
			await new Promise(r => setTimeout(r, 20));
			return requests.length === 1 && requests[0].path === '/email/send';
		},
	},
	{
		name: 'RCPT sınırı 452 (E-006 regresyonu)',
		async run(SmtpSession) {
			const { s, sent } = makeSession(SmtpSession, { authenticated: true });
			feed(s, 'MAIL FROM:<a@x>');
			for (let i = 0; i < 1001; i++) feed(s, `RCPT TO:<r${i}@y>`);
			return /^452/.test(lastReply(sent));
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { SmtpSession } = loadSmtpSession(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(SmtpSession));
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
	console.log(`smtp_auth_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
