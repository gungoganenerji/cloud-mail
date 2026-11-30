'use strict';

// E-017 ön kanıtı: kimlik doğrulamasız istemci zarfı kurup DATA'ya girebiliyor mu?
//
// `MAIL FROM` 530 dönüyor ama `RCPT TO` 250 dönüyor. DATA yalnızca
// `rcptTo.length > 0` kontrol ettiği için, kimlik doğrulamasız istemci
// DATA'ya girip 20 MB'lık gövdeyi handleData'da ayrıştırtabiliyor —
// ayrıştırma, hesap kontrolünden ÖNCE yapılıyor.
//
// Kullanım: node scratch/probe-smtp-auth.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

function makeSession({ authenticated = false } = {}) {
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

/** Etiketsiz son yanıt satırı (SMTP'de etiket yok; son satır yeter). */
const lastReply = (sent) => {
	const lines = sent.filter(l => /^\d{3} /.test(l));
	return lines.length ? lines[lines.length - 1].trim() : '(yanıt yok)';
};

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) Kimlik doğrulamasız RCPT TO → 530 olmalı (MAIL FROM ile aynı).
	{
		const { s, sent } = makeSession();
		feed(s, 'RCPT TO:<b@y>');
		rec('kimliksiz RCPT → 530', /^530/.test(lastReply(sent)), lastReply(sent));
	}

	// 2) Kimliksiz RCPT sonrası zarf boş kalmalı.
	{
		const { s } = makeSession();
		feed(s, 'RCPT TO:<b@y>');
		rec('kimliksiz RCPT → zarf boş', s.rcptTo.length === 0, `rcpt=[${s.rcptTo}]`);
	}

	// 3) Kimliksiz istemci DATA'ya girememeli.
	{
		const { s, sent } = makeSession();
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		rec('kimliksiz DATA → reddedilir', s.dataMode === false && /^503/.test(lastReply(sent)),
			`dataMode=${s.dataMode} yanıt=${lastReply(sent)}`);
	}

	// 4) Kimliksiz istemci handleData'ya ulaşamamalı (ayrıştırma maliyeti yok).
	{
		const { s, requests } = makeSession();
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: t\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();
		await new Promise(r => setTimeout(r, 20));
		rec('kimliksiz → /email/send çağrılmaz', requests.length === 0, `istek=${requests.length}`);
	}

	// 5) Kimliksiz MAIL FROM → 530 (mevcut davranış, regresyon).
	{
		const { s, sent } = makeSession();
		feed(s, 'MAIL FROM:<a@x>');
		rec('kimliksiz MAIL → 530', /^530/.test(lastReply(sent)), lastReply(sent));
	}

	// 6) Kimlikli RCPT → 250 (regresyon).
	{
		const { s, sent } = makeSession({ authenticated: true });
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		rec('kimlikli RCPT → 250', /^250/.test(lastReply(sent)) && s.rcptTo.length === 1,
			`${lastReply(sent)} rcpt=[${s.rcptTo}]`);
	}

	// 7) Kimlikli istemci mail gönderebilir (regresyon).
	{
		const { s, requests } = makeSession({ authenticated: true });
		feed(s, 'MAIL FROM:<a@x>');
		feed(s, 'RCPT TO:<b@y>');
		feed(s, 'DATA');
		s.processBuffer();
		s.lineBuffer = 'Subject: t\r\n\r\nbody\r\n.\r\n';
		s.processBuffer();
		await new Promise(r => setTimeout(r, 20));
		rec('kimlikli → /email/send çağrılır', requests.length === 1 && requests[0].path === '/email/send',
			`istek=${requests.length}`);
	}

	// 8) RCPT sınırı hâlâ çalışıyor.
	{
		const { s, sent } = makeSession({ authenticated: true });
		feed(s, 'MAIL FROM:<a@x>');
		for (let i = 0; i < 1001; i++) feed(s, `RCPT TO:<r${i}@y>`);
		rec('RCPT sınırı 452', /^452/.test(lastReply(sent)), lastReply(sent));
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`smtp_auth_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
