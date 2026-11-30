'use strict';

// E-010 ön kanıtı: salt-okunur (EXAMINE) kutuda STORE ne yapıyor?
// RFC 3501 §6.4.2: read-only mailbox'ta STORE hata vermeli. Köprü yerel
// durumu değiştirip OK dönüyorsa istemciye yalan söylüyor demektir.
//
// Kullanım: node scratch/probe-imap-readonly-store.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

const MSG = (id, unread = 0) => ({
	emailId: id,
	sendEmail: 'sender@example.com',
	name: 'Sender',
	toEmail: 'me@mydomain.com',
	toName: 'Me',
	recipient: JSON.stringify([{ address: 'me@mydomain.com', name: 'Me' }]),
	subject: `Konu ${id}`,
	text: 'govde',
	content: '<p>govde</p>',
	createTime: '2026-11-30 12:00:00',
	messageId: `<msg-${id}@example.com>`,
	unread,
});

function makeSession(messages, { readOnly = false } = {}) {
	const sent = [];
	const socket = {
		destroyed: false,
		on() {},
		write(chunk) { sent.push(String(chunk)); return true; },
		end() {},
		destroy() { this.destroyed = true; },
	};
	const session = new ImapSession(socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 100 });
	session.state = 'SELECTED';
	session.account = { accountId: 1 };
	session.messages = messages;
	session.selectedMailbox = { name: 'INBOX', type: 0 };
	session.readOnly = readOnly;
	session.send = (line) => sent.push(line + '\r\n');
	session.sendRaw = (buf) => sent.push(String(buf));

	const calls = [];
	session.client = {
		fetchAttachment: async () => null,
		markRead: async () => { calls.push('markRead'); },
		markUnread: async () => { calls.push('markUnread'); },
		deleteEmails: async () => { calls.push('deleteEmails'); },
	};
	return { session, text: () => sent.join(''), calls };
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

function taggedReply(text, tag) {
	const lines = text.split('\r\n').filter(l => l.startsWith(tag + ' '));
	return lines.length ? lines[lines.length - 1] : '(yanıt yok)';
}

(async () => {
	// 1) Read-only kutuda +FLAGS \Seen reddedilmeli (OK denmemeli).
	{
		const { session, text, calls } = makeSession([MSG(1, 0)], { readOnly: true });
		await session.handleLine('A1 STORE 1 +FLAGS (\\Seen)');
		const reply = taggedReply(text(), 'A1');
		record('salt-okunur kutuda STORE reddedilir', !/^A1 OK/.test(reply), reply);
	}

	// 2) Read-only kutuda yerel durum değişmemeli.
	{
		const { session } = makeSession([MSG(1, 0)], { readOnly: true });
		await session.handleLine('A2 STORE 1 +FLAGS (\\Seen)');
		record('salt-okunur kutuda yerel \\Seen değişmez', session.messages[0].unread === 0,
			`unread=${session.messages[0].unread}`);
	}

	// 3) Read-only kutuda \Deleted işaretlenmemeli.
	{
		const { session } = makeSession([MSG(1, 0)], { readOnly: true });
		await session.handleLine('A3 STORE 1 +FLAGS (\\Deleted)');
		record('salt-okunur kutuda \\Deleted işaretlenmez', session.deletedUids.size === 0,
			`deletedUids=${session.deletedUids.size}`);
	}

	// 4) Read-only kutuda EXPUNGE hiçbir şey silmemeli.
	{
		const { session, calls } = makeSession([MSG(1, 1), MSG(2, 1)], { readOnly: true });
		session.deletedUids.add(1);
		await session.handleLine('A4 EXPUNGE');
		record('salt-okunur kutuda EXPUNGE silmez', calls.length === 0, `çağrılar=${calls.join(',') || '(yok)'}`);
	}

	// ── regresyon: normal kutuda davranış değişmemeli ──
	{
		const { session, text, calls } = makeSession([MSG(1, 0)]);
		await session.handleLine('A5 STORE 1 +FLAGS (\\Seen)');
		record('normal kutuda STORE OK döner', /^A5 OK/.test(taggedReply(text(), 'A5')), taggedReply(text(), 'A5'));
	}
	{
		const { session, calls } = makeSession([MSG(1, 0)]);
		await session.handleLine('A6 STORE 1 +FLAGS (\\Seen)');
		record('normal kutuda worker yazılır', calls.includes('markRead'), `çağrılar=${calls.join(',') || '(yok)'}`);
	}
	{
		const { session } = makeSession([MSG(1, 0)]);
		await session.handleLine('A7 STORE 1 +FLAGS (\\Seen)');
		record('normal kutuda yerel \\Seen değişir', session.messages[0].unread === 1,
			`unread=${session.messages[0].unread}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`imap_readonly_store_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
