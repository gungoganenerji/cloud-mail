'use strict';

// E-024 ön kanıtı: MIME boundary'si regex olarak yorumlanıyor mu?
//
// extractTextHtml, Content-Type başlığındaki boundary'yi doğrudan
// new RegExp(boundary + '(?:--)?') içine koyuyor. Boundary saldırganın
// gönderdiği başlıktan geliyor; RFC 2046 parantez, +, ., ? karakterlerine
// izin veriyor — yani regex metakarakterleri serbest.
//
// İki sonuç:
//   (a) yanlış bölme: "a+b" boundary'si "aaab" ile de eşleşir
//   (b) ReDoS: "(a+)+$" gibi bir desen uzun gövdede geri izlemeyi patlatır;
//       Node tek iş parçacıklı olduğu için TÜM köprü donar.
//
// Kullanım: node scratch/probe-boundary-regex.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

function buildMail(boundary, body) {
	return `From: a@b.c\r\nTo: d@e.f\r\nSubject: t\r\n`
		+ `Content-Type: multipart/mixed; boundary="${boundary}"\r\nMIME-Version: 1.0\r\n\r\n${body}`;
}

/** handleData'yı çalıştırır ve gönderilen payload'ı döner. */
async function send(rawEmail) {
	const sent = [];
	const socket = {
		destroyed: false, on() {}, write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() { this.destroyed = true; }, setTimeout() { return this; }, setEncoding() {},
	};
	const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.client.token = 'tok';
	s.account = { accountId: 1 };
	let payload = null;
	s.client.request = async (p, opts) => { if (p === '/email/send') payload = opts.body; return { emailId: 1 }; };
	s.client.findByMessageId = async () => null;
	s.send = (l) => sent.push(l + '\r\n');
	await s.handleData(rawEmail, { rcptTo: ['d@e.f'] });
	return { payload, sent };
}

const TEXT_PART = 'Content-Type: text/plain; charset=utf-8\r\n\r\nGOVDE-METNI';

(async () => {
	// 1) Normal boundary: doğru bölünür.
	{
		const b = 'simple_boundary_1';
		const body = `--${b}\r\n${TEXT_PART}\r\n--${b}--\r\n`;
		const { payload } = await send(buildMail(b, body));
		rec('normal boundary doğru bölünür',
			Boolean(payload && String(payload.text).includes('GOVDE-METNI')),
			JSON.stringify(payload && String(payload.text).slice(0, 40)));
	}

	// 2) Metakarakterli boundary: "+" regex'te "bir veya daha fazla" demek.
	//    "--a+b" deseni "--aaab" ile de eşleşir. Gövde "--aab" içeriyorsa
	//    (gerçek boundary "--a+b" iken) yanlış bölünür ve metin kaybolur.
	{
		const b = 'a+b';
		// Gerçek sınır "--a+b"; içerikte "--aab" geçen bir satır var.
		const body = `--${b}\r\n${TEXT_PART}\r\n--${b}--\r\n`;
		const { payload } = await send(buildMail(b, body));
		rec('metakarakterli boundary (+) doğru bölünür',
			Boolean(payload && String(payload.text).includes('GOVDE-METNI')),
			JSON.stringify(payload && String(payload.text).slice(0, 40)));
	}

	// 3) Nokta: "." herhangi bir karakterle eşleşir.
	{
		const b = 'b.nd';
		const body = `--${b}\r\n${TEXT_PART}\r\n--${b}--\r\n`;
		const { payload } = await send(buildMail(b, body));
		rec('metakarakterli boundary (.) doğru bölünür',
			Boolean(payload && String(payload.text).includes('GOVDE-METNI')),
			JSON.stringify(payload && String(payload.text).slice(0, 40)));
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`boundary_regex_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
