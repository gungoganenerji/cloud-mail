'use strict';

// Ölçüm tezgahı — E-015 (docs/experiments/E-015.md).
// Soru: SMTP'de ardışık işlemde yeni zarf korunuyor mu?
//
// processBuffer `handleData`'yı await etmiyor; `resetEnvelope()` ise
// handleData'nın en sonunda (ağ çağrısı döndükten sonra) çağrılıyor.
// İstemci `.` sonrası hemen yeni zarf kurarsa (RFC 2920 pipelining), önceki
// gönderim bitince onun resetEnvelope'u YENİ zarfı siliyordu.
//
// Kullanım:
//   node scripts/bench/bench-smtp-pipeline.js [--samples <jsonl>] [--legacy]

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

const SEND_DELAY_MS = 40;
const WAIT_MS = 160;

/** Gecikmeli `/email/send` ile sahte bir oturum. */
function makeSession(SmtpSession, { sendDelay = SEND_DELAY_MS, failSend = false } = {}) {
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
	s.account = { accountId: 1 };
	const sends = [];
	s.client = {
		token: 'tok',
		login: async () => 'tok',
		resolveAccount: async () => ({ accountId: 1 }),
		findByMessageId: async () => null,
		request: async (p, opts) => {
			sends.push({ path: p, body: opts && opts.body });
			if (sendDelay) await new Promise(r => setTimeout(r, sendDelay));
			if (failSend) throw new Error('worker down');
			sent.push(`[SENT ${p}]`);
			return { emailId: 1 };
		},
	};
	return { s, sent, sends };
}

const feed = (s, text) => {
	for (const line of text.split('\r\n')) s.handleLine(line);
};

const body = (subject) => `Subject: ${subject}\r\n\r\nbody\r\n.\r\n`;

/** Zarf kurar ve DATA gövdesini besler; handleData'yı başlatır (await etmez). */
function startSend(s, from, to, subject) {
	feed(s, `MAIL FROM:<${from}>`);
	feed(s, `RCPT TO:<${to}>`);
	feed(s, 'DATA');
	s.processBuffer();
	s.lineBuffer = body(subject);
	s.processBuffer();
}

const results = [];

// ─── Vakalar (kapalı küme: zarf durumunun alabileceği geçişler) ─────────────

const CASES = [
	{
		name: 'tek mail → gönderilir ve zarf sıfırlanır',
		async run(SmtpSession) {
			const { s, sends } = makeSession(SmtpSession);
			startSend(s, 'a@x', 'b@y', 'first');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return sends.length === 1 && s.rcptTo.length === 0 && s.mailFrom === '';
		},
	},
	{
		name: 'gönderim sürerken yeni zarf korunur',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession);
			startSend(s, 'a@x', 'b@y', 'first');
			feed(s, 'MAIL FROM:<c@z>');
			feed(s, 'RCPT TO:<d@w>');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return s.mailFrom === 'c@z' && s.rcptTo.length === 1 && s.rcptTo[0] === 'd@w';
		},
	},
	{
		name: 'gönderim sürerken yeni DATA modu korunur',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession);
			startSend(s, 'a@x', 'b@y', 'first');
			feed(s, 'MAIL FROM:<c@z>');
			feed(s, 'RCPT TO:<d@w>');
			feed(s, 'DATA');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return s.dataMode === true && s.rcptTo.length === 1;
		},
	},
	{
		name: 'gönderim sürerken yalnızca MAIL FROM gelirse korunur',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession);
			startSend(s, 'a@x', 'b@y', 'first');
			feed(s, 'MAIL FROM:<c@z>');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return s.mailFrom === 'c@z';
		},
	},
	{
		name: 'iki ardışık mail de doğru alıcıya gider',
		async run(SmtpSession) {
			const { s, sends } = makeSession(SmtpSession, { sendDelay: 30 });
			startSend(s, 'a@x', 'b@y', 'first');
			await new Promise(r => setTimeout(r, WAIT_MS));
			startSend(s, 'c@z', 'd@w', 'second');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return sends.length === 2 &&
				sends[0].body.receiveEmail[0] === 'b@y' &&
				sends[1].body.receiveEmail[0] === 'd@w';
		},
	},
	{
		name: 'gönderim başarısızsa zarf yine sıfırlanır',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession, { failSend: true });
			startSend(s, 'a@x', 'b@y', 'first');
			await new Promise(r => setTimeout(r, WAIT_MS));
			return s.rcptTo.length === 0 && s.mailFrom === '';
		},
	},
	{
		name: 'RSET zarfı temizler',
		async run(SmtpSession) {
			const { s } = makeSession(SmtpSession, { sendDelay: 0 });
			feed(s, 'MAIL FROM:<a@x>');
			feed(s, 'RCPT TO:<b@y>');
			feed(s, 'RSET');
			return s.rcptTo.length === 0 && s.mailFrom === '';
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
	console.log(`smtp_pipeline_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
