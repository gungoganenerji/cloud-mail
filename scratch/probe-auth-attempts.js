'use strict';

// E-018 ön kanıtı: tek bağlantıda kaç hatalı kimlik denemesi yapılabilir?
//
// Ne SMTP `doAuth` ne IMAP `authenticate` bir sayaç tutuyor. Her hatalı
// deneme worker'a bir /login isteği gönderiyor; bağlantı sınırsız açık
// kaldığı sürece deneme sayısı da sınırsız.
//
// Kullanım: node scratch/probe-auth-attempts.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

function smtpSession() {
	const sent = [];
	const socket = {
		destroyed: false,
		on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {},
		destroy() { this.destroyed = true; },
		setEncoding() {},
	};
	const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.send = (l) => sent.push(l + '\r\n');
	let attempts = 0;
	s.client.login = async () => { attempts++; throw new Error('bad credentials'); };
	return { s, sent, attempts: () => attempts };
}

function imapSession() {
	const sent = [];
	const socket = {
		destroyed: false, on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() {},
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.send = (l) => sent.push(l + '\r\n');
	let attempts = 0;
	s.client.login = async () => { attempts++; throw new Error('bad credentials'); };
	return { s, sent, attempts: () => attempts };
}

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

(async () => {
	// ── SMTP AUTH PLAIN ────────────────────────────────────────────────────
	{
		const { s, attempts } = smtpSession();
		for (let i = 0; i < 20; i++) {
			s.handleLine(`AUTH PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
			await new Promise(r => setTimeout(r, 0));
		}
		rec('SMTP PLAIN: deneme sınırlanır', attempts() <= 5, `deneme=${attempts()}`);
	}
	{
		const { s, attempts } = smtpSession();
		for (let i = 0; i < 20; i++) {
			s.handleLine('AUTH LOGIN');
			s.handleLine(b64('user@x'));
			s.handleLine(b64(`wrong${i}`));
			await new Promise(r => setTimeout(r, 0));
		}
		rec('SMTP LOGIN: deneme sınırlanır', attempts() <= 5, `deneme=${attempts()}`);
	}

	// ── IMAP LOGIN ─────────────────────────────────────────────────────────
	{
		const { s, attempts } = imapSession();
		for (let i = 0; i < 20; i++) {
			await s.handleLine(`A${i} LOGIN user@x wrong${i}`);
		}
		rec('IMAP LOGIN: deneme sınırlanır', attempts() <= 5, `deneme=${attempts()}`);
	}
	{
		const { s, attempts } = imapSession();
		for (let i = 0; i < 20; i++) {
			await s.handleLine(`B${i} AUTHENTICATE PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
		}
		rec('IMAP AUTHENTICATE: deneme sınırlanır', attempts() <= 5, `deneme=${attempts()}`);
	}

	// ── Sınır aşıldığında bağlantı kapanmalı ───────────────────────────────
	{
		const { s, sent } = smtpSession();
		for (let i = 0; i < 20; i++) {
			s.handleLine(`AUTH PLAIN ${b64(`\0user@x\0wrong${i}`)}`);
			await new Promise(r => setTimeout(r, 0));
		}
		rec('SMTP: sınır sonrası 454/bağlantı kapanır',
			/454|421|BYE/.test(sent.join('')) || s.socket.destroyed,
			sent.join('').trim().split('\r\n').pop());
	}
	{
		const { s, sent } = imapSession();
		for (let i = 0; i < 20; i++) {
			await s.handleLine(`C${i} LOGIN user@x wrong${i}`);
		}
		rec('IMAP: sınır sonrası BYE',
			/\* BYE/.test(sent.join('')) || s.socket.destroyed,
			sent.join('').trim().split('\r\n').pop());
	}

	// ── Başarılı giriş sınırı sıfırlar (regresyon) ─────────────────────────
	{
		const { s } = smtpSession();
		let ok = true;
		s.client.login = async () => 'tok';
		s.client.resolveAccount = async () => ({ accountId: 1 });
		s.handleLine(`AUTH PLAIN ${b64('\0user@x\0right')}`);
		await new Promise(r => setTimeout(r, 5));
		ok = s.client.token === 'tok';
		rec('SMTP: doğru parola hâlâ çalışır', ok, `token=${s.client.token ? 'var' : 'yok'}`);
	}
	{
		const { s } = imapSession();
		s.client.login = async () => 'tok';
		s.client.resolveAccount = async () => ({ accountId: 1 });
		await s.handleLine(`D1 LOGIN user@x right`);
		rec('IMAP: doğru parola hâlâ çalışır', s.state === 'AUTH', `state=${s.state}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`auth_attempt_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
