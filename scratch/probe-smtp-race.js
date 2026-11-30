'use strict';

// E-015 ön kanıtı: SMTP'de ardışık (pipelined) işlem yarışı var mı?
//
// processBuffer `handleData`'yı await etmiyor; `resetEnvelope()` ise
// handleData'nın EN SONUNDA çağrılıyor. Yani istemci bir sonraki mailin
// zarfını kurarken önceki gönderim hâlâ sürüyorsa, o gönderim bitince
// resetEnvelope YENİ zarfı siler.
//
// Kullanım: node scratch/probe-smtp-race.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

function makeSession(sendDelayMs = 0) {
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
	s.ready = true;
	s.account = { accountId: 1 };
	s.client = {
		login: async () => 'tok',
		resolveAccount: async () => ({ accountId: 1 }),
		findByMessageId: async () => null,
		request: async (p) => {
			if (sendDelayMs) await new Promise(r => setTimeout(r, sendDelayMs));
			sent.push(`[SENT ${p}]`);
			return { emailId: 1 };
		},
	};
	// token set → MAIL FROM geçer
	s.client.token = 'tok';
	return { s, sent };
}

const feed = (s, text) => {
	for (const line of text.split('\r\n')) s.handleLine(line);
};

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) Tek mail: gönderim sonrası zarf sıfırlanır (beklenen).
	{
		const { s } = makeSession(0);
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: t\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();
		await new Promise(r => setTimeout(r, 10));
		rec('tek mail → zarf sıfırlanır', s.rcptTo.length === 0 && s.mailFrom === '',
			`rcpt=${s.rcptTo.length} from="${s.mailFrom}"`);
	}

	// 2) Ardışık: 1. mailin gönderimi sürerken 2. zarf kurulur.
	{
		const { s } = makeSession(50);
		// 1. mail
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: first\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();          // handleData başlar, 50 ms sürer
		// 2. zarf hemen kurulur (pipelining)
		feed(s, 'MAIL FROM:<c@z>');
		feed(s, 'RCPT TO:<d@w>');
		const before = s.rcptTo.slice();
		await new Promise(r => setTimeout(r, 120));   // 1. gönderim bitsin
		rec('ardışık: yeni zarf korunur',
			s.mailFrom === 'c@z' && s.rcptTo.length === 1 && s.rcptTo[0] === 'd@w',
			`önce=[${before}] sonra from="${s.mailFrom}" rcpt=[${s.rcptTo}]`);
	}

	// 3) Ardışık: 2. mailin DATA'sı 1. gönderim sürerken başlarsa zarf kaybolmamalı.
	{
		const { s } = makeSession(50);
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: first\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();
		feed(s, 'MAIL FROM:<c@z>');
		feed(s, 'RCPT TO:<d@w>');
		feed(s, 'DATA');
		const dataModeBefore = s.dataMode;
		await new Promise(r => setTimeout(r, 120));
		rec('ardışık: DATA modu korunur',
			s.dataMode === true && s.rcptTo.length === 1,
			`dataMode=${dataModeBefore}→${s.dataMode} rcpt=[${s.rcptTo}]`);
	}

	// 4) RSET, sürmekte olan gönderimi iptal etmez ama zarfı temizler.
	{
		const { s } = makeSession(50);
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: first\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();
		await new Promise(r => setTimeout(r, 120));
		feed(s, 'RSET');
		rec('RSET sonrası zarf temiz', s.rcptTo.length === 0 && s.mailFrom === '',
			`rcpt=${s.rcptTo.length}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`smtp_pipeline_safety=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
