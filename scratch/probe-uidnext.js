'use strict';

// E-013 ön kanıtı: UIDNEXT monotonik mi? (RFC 3501 §2.3.1.1: "MUST NOT decrease")
//
// Kullanım: node scratch/probe-uidnext.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

const MSG = (id) => ({
	emailId: id,
	sendEmail: 's@e.com',
	name: 'S',
	toEmail: 'me@m.com',
	toName: 'Me',
	recipient: '[]',
	subject: 'k',
	text: 't',
	content: '<p>t</p>',
	createTime: '2026-11-30 12:00:00',
	messageId: `<m${id}@e>`,
	unread: 1,
});

function makeSession(messages) {
	const sent = [];
	const socket = {
		destroyed: false, on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() {},
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 100 });
	s.state = 'AUTH';
	s.account = { accountId: 1 };
	s.send = (l) => sent.push(l + '\r\n');
	let folder = messages;
	s.loadFolderMessages = async () => folder.map(m => ({ ...m }));
	return { s, sent, setFolder: (m) => { folder = m; } };
}

const uidNextOf = (sent) => {
	const m = sent.join('').match(/UIDNEXT (\d+)/);
	return m ? Number(m[1]) : null;
};

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) 10 mail → UIDNEXT 11
	const a = makeSession([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(MSG));
	await a.s.handleSelect('A1', 'INBOX', false);
	const base = uidNextOf(a.sent);
	rec('10 mail → UIDNEXT 11', base === 11, `UIDNEXT=${base}`);

	// 2) En yeni mail silindi (aynı oturum) → UIDNEXT geri gitmemeli
	a.sent.length = 0;
	a.setFolder([1, 2, 3, 4, 5, 6, 7, 8, 9].map(MSG));
	await a.s.handleSelect('A2', 'INBOX', false);
	const afterDel = uidNextOf(a.sent);
	rec('en yeni silindi → UIDNEXT geri gitmez', afterDel >= base, `önce=${base} sonra=${afterDel}`);

	// 3) Kutu tamamen boşaldı → yine geri gitmemeli
	a.sent.length = 0;
	a.setFolder([]);
	await a.s.handleSelect('A3', 'INBOX', false);
	const empty = uidNextOf(a.sent);
	rec('kutu boşaldı → UIDNEXT geri gitmez', empty >= base, `önce=${base} sonra=${empty}`);

	// 4) Yeni mail geldi → UIDNEXT artar
	a.sent.length = 0;
	a.setFolder([11].map(MSG));
	await a.s.handleSelect('A4', 'INBOX', false);
	const grown = uidNextOf(a.sent);
	rec('yeni mail → UIDNEXT artar', grown > empty, `önce=${empty} sonra=${grown}`);

	// 5) STATUS, SELECT ile aynı UIDNEXT'i verir
	const b = makeSession([1, 2, 3].map(MSG));
	await b.s.handleSelect('B1', 'INBOX', false);
	const selVal = uidNextOf(b.sent);
	b.sent.length = 0;
	await b.s.handleStatus('B2', 'INBOX (UIDNEXT)');
	const statVal = uidNextOf(b.sent);
	rec('STATUS == SELECT UIDNEXT', selVal === statVal, `select=${selVal} status=${statVal}`);

	// 6) STATUS iki kez → aynı değer
	b.sent.length = 0;
	await b.s.handleStatus('B3', 'INBOX (UIDNEXT)');
	rec('STATUS tekrarlanabilir', uidNextOf(b.sent) === statVal, `${uidNextOf(b.sent)}`);

	// 7) En yeni silindikten sonra STATUS da geri gitmemeli
	b.sent.length = 0;
	b.setFolder([1, 2].map(MSG));
	await b.s.handleStatus('B4', 'INBOX (UIDNEXT)');
	const statAfter = uidNextOf(b.sent);
	rec('silme sonrası STATUS geri gitmez', statAfter >= statVal, `önce=${statVal} sonra=${statAfter}`);

	// 8) Boş kutuda ilk SELECT → 1
	const c = makeSession([]);
	await c.s.handleSelect('C1', 'INBOX', false);
	rec('boş kutu → UIDNEXT 1', uidNextOf(c.sent) === 1, `UIDNEXT=${uidNextOf(c.sent)}`);

	const ok = results.filter(r => r.ok).length;
	console.log(`uidnext_monotonic=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
