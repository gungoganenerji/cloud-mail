'use strict';
// E-002 keşfi: handleSearch desteklemediği ölçütü sessizce yutuyor mu?
// Sessizce yutarsa sonuç kümesi DARALMAZ — istemci "hepsi" alır.
const { ImapSession } = require('../mail-bridge/src/imap-server');

function makeSession(messages) {
	const sent = [];
	const session = new ImapSession({ write() {} }, { cloudMailUrl: 'http://x' });
	session.send = line => sent.push(line);
	session.sendRaw = buf => sent.push(buf.toString());
	session.messages = messages;
	session.deletedUids = new Set();
	return { session, sent };
}

const messages = [
	{ emailId: 101, unread: 1, subject: 'Fatura', sendEmail: 'alice@example.com', createTime: '2026-11-01 10:00:00' },
	{ emailId: 102, unread: 0, subject: 'Toplantı', sendEmail: 'bob@example.com', createTime: '2026-11-02 10:00:00' },
	{ emailId: 103, unread: 0, subject: 'Fatura 2', sendEmail: 'carol@example.com', createTime: '2026-11-03 10:00:00' },
];

// argStr: UID öneki soyulduktan sonraki kısım (dispatch böyle geçirir).
const cases = [
	['ALL', 'ALL'],
	['UNSEEN', 'UNSEEN'],
	['FROM alice', 'FROM "alice@example.com"'],
	['SUBJECT Fatura', 'SUBJECT "Fatura"'],
	['CHARSET UTF-8 UNSEEN', 'CHARSET UTF-8 UNSEEN'],
	['TEXT Toplantı', 'TEXT "Toplantı"'],
];

for (const [label, argStr] of cases) {
	const { session, sent } = makeSession(messages);
	session.handleSearch('T', argStr, true);
	const line = sent.find(l => l.startsWith('* SEARCH'));
	console.log(`${label.padEnd(22)} -> ${line || '(yanıt yok)'}`);
}
