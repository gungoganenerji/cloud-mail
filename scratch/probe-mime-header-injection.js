'use strict';

// E-007 ön kanıtı: MIME başlıklarına giren istemci/worker verisi CRLF
// içerebilir mi? İçerebilirse başlık enjeksiyonu (header injection) olur.
//
// Kullanım: node scratch/probe-mime-header-injection.js

const path = require('node:path');
const { buildRawMime } = require(path.join(__dirname, '../mail-bridge/src/mime-builder.js'));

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

function headersOf(mime) {
	// Başlık bölümü ilk boş satıra kadar.
	const idx = mime.indexOf('\r\n\r\n');
	return idx === -1 ? mime : mime.slice(0, idx);
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) messageId içine CRLF → yeni başlık enjekte edilebilir mi?
	{
		const { raw } = await buildRawMime({ ...BASE, messageId: `<x@y>${INJECT}` }, null, ''); const mime = raw.toString("utf8");
		const h = headersOf(mime);
		const injected = /^Bcc:/im.test(h) || /^X-Injected:/im.test(h);
		record('messageId CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	// 2) inReplyTo içine CRLF → yeni başlık enjekte edilebilir mi?
	{
		const { raw } = await buildRawMime({ ...BASE, inReplyTo: `<a@b>${INJECT}` }, null, ''); const mime = raw.toString("utf8");
		const h = headersOf(mime);
		const injected = /^Bcc:/im.test(h) || /^X-Injected:/im.test(h);
		record('inReplyTo CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	// 3) Gönderen adı (name) içine CRLF
	{
		const { raw } = await buildRawMime({ ...BASE, name: `Alice${INJECT}` }, null, ''); const mime = raw.toString("utf8");
		const h = headersOf(mime);
		const injected = /^Bcc:/im.test(h) || /^X-Injected:/im.test(h);
		record('gönderen adı CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	// 4) Alıcı adresi içine CRLF
	{
		const { raw } = await buildRawMime({
			...BASE,
			recipient: JSON.stringify([{ address: `me@mydomain.com${INJECT}`, name: 'Me' }]),
		}, null, '');
		const mime = raw.toString("utf8");
		const h = headersOf(mime);
		const injected = /^Bcc:/im.test(h) || /^X-Injected:/im.test(h);
		record('alıcı adresi CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	// 5) Ek dosya adı içine CRLF
	{
		const { raw } = await buildRawMime({
			...BASE,
			attList: [{ key: 'attachments/x.txt', filename: `a.txt${INJECT}`, mimeType: 'text/plain', size: 3 }],
		}, async () => Buffer.from('abc'), '');
		const mime = raw.toString("utf8");
		const injected = /^Bcc:/im.test(mime) || /^X-Injected:/im.test(mime);
		record('ek dosya adı CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	// 6) Konu başlığı CRLF (mevcut davranış korunur)
	{
		const { raw } = await buildRawMime({ ...BASE, subject: `Konu${INJECT}` }, null, ''); const mime = raw.toString("utf8");
		const injected = /^Bcc:/im.test(mime) || /^X-Injected:/im.test(mime);
		record('konu CRLF enjekte edemez', !injected,
			injected ? 'Bcc:/X-Injected: başlığı MIME içine girdi' : 'temiz');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`mime_header_injection_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
