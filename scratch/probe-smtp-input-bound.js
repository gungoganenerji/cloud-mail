'use strict';

// E-006 ön kanıtı: SMTP oturumu istemci kontrollü belleği sınırlıyor mu?
// E-005 IMAP tarafını kapattı; aynı sınıf SMTP'de açık mı?
//
// Kullanım: node scratch/probe-smtp-input-bound.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

function makeSession() {
	const handlers = {};
	const sent = [];
	const socket = {
		destroyed: false,
		setEncoding() {},
		on(evt, fn) { handlers[evt] = fn; },
		write(chunk) { sent.push(String(chunk)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
	};
	const session = new SmtpSession(socket, {
		cloudMailUrl: 'http://127.0.0.1:1',
		maxSyncEmails: 10,
		smtpDomain: 'smtp.test',
	});
	session.start();
	return {
		session,
		socket,
		feed: (chunk) => handlers.data(chunk),
		text: () => sent.join(''),
	};
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

// 1) DATA modunda olmayan sınırsız satır
{
	const { session, feed, socket } = makeSession();
	feed('X'.repeat(4 * 1024 * 1024));   // 4 MB, satır sonu yok
	const bounded = socket.destroyed || session.lineBuffer.length <= 64 * 1024;
	record('CRLF’siz dev komut satırı sınırlanır', bounded,
		`lineBuffer=${session.lineBuffer.length} destroyed=${socket.destroyed}`);
}

// 2) Sınırsız RCPT TO birikimi
{
	const { session, feed, socket } = makeSession();
	feed('EHLO x\r\n');
	for (let i = 0; i < 50000; i++) feed(`RCPT TO:<u${i}@example.com>\r\n`);
	const bounded = socket.destroyed || session.rcptTo.length <= 1000;
	record('RCPT TO sayısı sınırlanır', bounded,
		`rcptTo=${session.rcptTo.length} destroyed=${socket.destroyed}`);
}

// 3) Makul DATA hâlâ kabul edilir (regresyon)
{
	const { session, feed, text } = makeSession();
	feed('EHLO x\r\n');
	feed('MAIL FROM:<a@b.c>\r\n');
	feed('RCPT TO:<d@e.f>\r\n');
	feed('DATA\r\n');
	const ok = /354 /.test(text());
	record('normal DATA akışı çalışır', ok, `reply=${text().trim().split('\r\n').pop()}`);
}

// 4) Aşırı DATA reddedilir (mevcut davranış korunur)
{
	const { session, feed, text } = makeSession();
	feed('EHLO x\r\n');
	feed('MAIL FROM:<a@b.c>\r\n');
	feed('RCPT TO:<d@e.f>\r\n');
	feed('DATA\r\n');
	feed('x'.repeat(21 * 1024 * 1024));
	const ok = /552 /.test(text());
	record('aşırı DATA reddedilir', ok, `reply=${text().trim().split('\r\n').pop()}`);
}

// 5) 552 sonrası gövdenin kalanı komut olarak yorumlanmamalı.
{
	const { session, feed, text, socket } = makeSession();
	feed('EHLO x\r\n');
	feed('MAIL FROM:<a@b.c>\r\n');
	feed('RCPT TO:<d@e.f>\r\n');
	feed('DATA\r\n');
	feed('x'.repeat(21 * 1024 * 1024));
	// Gövdenin kalanı: gerçek bir mail gövdesi gibi görünen satırlar.
	feed('MAIL FROM:<attacker@evil.example>\r\n');
	feed('RCPT TO:<victim@example.com>\r\n');
	const injected = session.mailFrom === 'attacker@evil.example'
		|| session.rcptTo.includes('victim@example.com');
	record('552 sonrası kalan gövde komut sayılmaz', !injected && socket.destroyed,
		`mailFrom="${session.mailFrom}" rcptTo=${session.rcptTo.length} destroyed=${socket.destroyed}`);
}

const ok = results.filter(r => r.ok).length;
console.log(`smtp_input_bound_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
