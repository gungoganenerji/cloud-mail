'use strict';

// E-022 ön kanıtı: FETCH öğe ayrıştırıcısı iç içe yapıları doğru bölüyor mu?
//
// Outlook'un normal senkron sorgusu BODY.PEEK[HEADER.FIELDS (FROM TO CC
// SUBJECT DATE MESSAGE-ID)] gibi iç içe parantez ve köşeli parantez içinde
// boşluk taşır. Ayrıştırıcı bunları yanlış bölerse köprü eksik ya da bozuk
// gövde döner — istemci maili boş/bozuk görür.
//
// Kullanım: node scratch/probe-fetch-items.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

// expandFetchItems dışa açık değil; davranışı handleFetch üzerinden ölçüyoruz.
const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

function makeSession() {
	const sent = [];
	const socket = {
		destroyed: false, on() {}, write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() { this.destroyed = true; }, setTimeout() { return this; },
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.state = 'SELECTED';
	s.selectedMailbox = { name: 'INBOX', type: 0 };
	s.messages = [{ emailId: 1, unread: 1, createTime: '2026-11-30 12:00:00', subject: 'x', sendEmail: 'a@b', name: 'A', toEmail: 'c@d', toName: 'C' }];
	const mime = {
		raw: Buffer.from('Subject: x\r\nFrom: a@b\r\n\r\nbody'),
		headerRaw: Buffer.from('Subject: x\r\nFrom: a@b\r\n\r\n'),
		bodyRaw: Buffer.from('body'),
		hasAtts: false, hasBoth: false, attData: [],
	};
	s.getMime = async () => mime;
	s.send = (l) => sent.push(l + '\r\n');
	return { s, sent };
}

(async () => {
	// 1) HEADER.FIELDS iç içe parantez: tek öğe olarak ayrıştırılmalı.
	{
		const { s, sent } = makeSession();
		await s.handleFetch('A1', '1 (BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT)])', false);
		const out = sent.join('');
		rec('HEADER.FIELDS tek öğe olarak ayrıştırılır',
			/BODY\[HEADER\.FIELDS \(FROM TO SUBJECT\)\] \{/.test(out), out.slice(0, 120));
	}

	// 2) İki öğe yan yana: UID ve BODY.PEEK[...] ayrı ayrı gelmeli.
	{
		const { s, sent } = makeSession();
		await s.handleFetch('A2', '1 (UID BODY.PEEK[HEADER.FIELDS (FROM TO)])', false);
		const out = sent.join('');
		rec('UID + HEADER.FIELDS iki öğe olarak ayrıştırılır',
			/UID 1/.test(out) && /BODY\[HEADER\.FIELDS \(FROM TO\)\]/.test(out), out.slice(0, 120));
	}

	// 3) Kısmi gövde: BODY.PEEK[]<0.10>
	{
		const { s, sent } = makeSession();
		await s.handleFetch('A3', '1 (BODY.PEEK[]<0.4>)', false);
		const out = sent.join('');
		rec('kısmi gövde <0.4> kesilir',
			/\{4\}/.test(out), out.slice(0, 100));
	}

	// 4) Tüm gövde: BODY.PEEK[]
	{
		const { s, sent } = makeSession();
		await s.handleFetch('A4', '1 (BODY.PEEK[])', false);
		const out = sent.join('');
		rec('BODY.PEEK[] tam gövde döner',
			/BODY\[\] \{37\}/.test(out), out.slice(0, 80));
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`fetch_items_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
