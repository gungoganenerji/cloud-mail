'use strict';

// Ölçüm tezgahı — E-018 (docs/experiments/E-018.md).
// Soru: tek bağlantıdaki hatalı kimlik denemeleri sınırlanıyor mu?
//
// Ne SMTP doAuth ne IMAP authenticate sayaç tutuyordu: 20/20 deneme geçti
// ve her biri worker'a bir /login isteği gönderdi. Köprü brute-force için
// sınırsız bir vekildi (E-017 kaydında bırakılan boşluk).
//
// Kullanım:
//   node scripts/bench/bench-auth-attempts.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

/** Sınıfları yükler: --legacy ise git HEAD'deki düzeltme öncesi sürümü. */
function loadClasses(legacy) {
	if (!legacy) {
		return {
			SmtpSession: require(path.join(ROOT, 'mail-bridge/src/smtp-server.js')).SmtpSession,
			ImapSession: require(path.join(ROOT, 'mail-bridge/src/imap-server.js')).ImapSession,
		};
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-auth-'));
	for (const f of ['smtp-server', 'imap-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${f}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${f}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return {
		SmtpSession: require(path.join(dir, 'smtp-server.js')).SmtpSession,
		ImapSession: require(path.join(dir, 'imap-server.js')).ImapSession,
	};
}

function smtpSession(SmtpSession) {
	const sent = [];
	const socket = {
		destroyed: false,
		on() {},
		write(c) { sent.push(String(c)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
		setEncoding() {},
	};
	const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.send = (l) => sent.push(l + '\r\n');
	let attempts = 0;
	s.client.login = async () => { attempts++; throw new Error('bad credentials'); };
	s.client.resolveAccount = async () => ({ accountId: 1 });
	return { s, sent, socket, attempts: () => attempts };
}

function imapSession(ImapSession) {
	const sent = [];
	const socket = {
		destroyed: false, on() {},
		write(c) { sent.push(String(c)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.send = (l) => sent.push(l + '\r\n');
	let attempts = 0;
	s.client.login = async () => { attempts++; throw new Error('bad credentials'); };
	s.client.resolveAccount = async () => ({ accountId: 1 });
	return { s, sent, socket, attempts: () => attempts };
}

const b64 = (str) => Buffer.from(str, 'utf8').toString('base64');
const ATTEMPTS = 20;

// ─── Vakalar (kapalı küme: iki sunucunun kimlik yolları) ────────────────────

const CASES = [
	{
		name: 'SMTP PLAIN: deneme sınırlanır',
		async run({ SmtpSession }) {
			const { s, attempts } = smtpSession(SmtpSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				s.handleLine(`AUTH PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
				await new Promise(r => setTimeout(r, 0));
			}
			return attempts() <= 5;
		},
	},
	{
		name: 'SMTP LOGIN: deneme sınırlanır',
		async run({ SmtpSession }) {
			const { s, attempts } = smtpSession(SmtpSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				s.handleLine('AUTH LOGIN');
				s.handleLine(b64('user@x'));
				s.handleLine(b64(`wrong${i}`));
				await new Promise(r => setTimeout(r, 0));
			}
			return attempts() <= 5;
		},
	},
	{
		name: 'IMAP LOGIN: deneme sınırlanır',
		async run({ ImapSession }) {
			const { s, attempts } = imapSession(ImapSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				await s.handleLine(`A${i} LOGIN user@x wrong${i}`);
			}
			return attempts() <= 5;
		},
	},
	{
		name: 'IMAP AUTHENTICATE: deneme sınırlanır',
		async run({ ImapSession }) {
			const { s, attempts } = imapSession(ImapSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				await s.handleLine(`B${i} AUTHENTICATE PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
			}
			return attempts() <= 5;
		},
	},
	{
		name: 'SMTP: sınır sonrası bağlantı kapanır',
		async run({ SmtpSession }) {
			const { s, sent, socket } = smtpSession(SmtpSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				s.handleLine(`AUTH PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
				await new Promise(r => setTimeout(r, 0));
			}
			return socket.destroyed || /421/.test(sent.join(''));
		},
	},
	{
		name: 'IMAP: sınır sonrası bağlantı kapanır',
		async run({ ImapSession }) {
			const { s, sent, socket } = imapSession(ImapSession);
			for (let i = 0; i < ATTEMPTS; i++) {
				await s.handleLine(`C${i} LOGIN user@x wrong${i}`);
			}
			return socket.destroyed || /\* BYE/.test(sent.join(''));
		},
	},
	{
		name: 'SMTP: doğru parola hâlâ çalışır',
		async run({ SmtpSession }) {
			const { s } = smtpSession(SmtpSession);
			// Gerçek login token'ı istemciye yazar; stub da yazmalı.
			s.client.login = async () => { s.client.token = 'tok'; return 'tok'; };
			s.handleLine(`AUTH PLAIN ${b64('\0user@x\0right')}`);
			await new Promise(r => setTimeout(r, 5));
			return s.client.token === 'tok';
		},
	},
	{
		name: 'IMAP: doğru parola hâlâ çalışır',
		async run({ ImapSession }) {
			const { s } = imapSession(ImapSession);
			s.client.login = async () => { s.client.token = 'tok'; return 'tok'; };
			await s.handleLine('D1 LOGIN user@x right');
			return s.state === 'AUTH';
		},
	},
	{
		name: 'sınırın altındaki denemeler geçer',
		async run({ SmtpSession }) {
			const { s, attempts } = smtpSession(SmtpSession);
			for (let i = 0; i < 3; i++) {
				s.handleLine(`AUTH PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
				await new Promise(r => setTimeout(r, 0));
			}
			return attempts() === 3;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const classes = loadClasses(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(classes));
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
	console.log(`auth_attempt_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
