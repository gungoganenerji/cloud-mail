'use strict';

// E-009 ön kanıtı: STORE/EXPUNGE, worker'a yazma başarısız olduğunda
// yine de OK dönüyor mu? Dönüyorsa istemci "okundu" sanıp kendi
// görünümünü günceller, sonraki senkronda mail yeniden okunmamış gelir.
//
// Kullanım: node scratch/probe-imap-write-honesty.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

const MSG = (id, unread = 0) => ({
	emailId: id,
	sendEmail: `s${id}@example.com`,
	name: `S${id}`,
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

/** worker çağrıları başarısız olan oturum. */
function makeFailingSession(messages) {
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
	session.send = (line) => sent.push(line + '\r\n');
	session.sendRaw = (buf) => sent.push(String(buf));
	session.client = {
		fetchAttachment: async () => null,
		markRead: async () => { throw new Error('worker 500'); },
		markUnread: async () => { throw new Error('worker 500'); },
		deleteEmails: async () => { throw new Error('worker 500'); },
	};
	return { session, sent, text: () => sent.join('') };
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

const lastTagReply = (text, tag) => {
	const lines = text.split('\r\n').filter(l => l.startsWith(tag + ' '));
	return lines.length ? lines[lines.length - 1] : '(yanıt yok)';
};

(async () => {
	// 1) \Seen ekleme worker'da başarısızsa OK denmemeli.
	{
		const { session, text } = makeFailingSession([MSG(1, 0)]);
		await session.handleStore('A1', '1 +FLAGS (\\Seen)', false);
		const reply = lastTagReply(text(), 'A1');
		record('markRead hatası OK olarak bildirilmez', !/^A1 OK/.test(reply), reply);
	}

	// 2) \Seen kaldırma worker'da başarısızsa OK denmemeli.
	{
		const { session, text } = makeFailingSession([MSG(1, 1)]);
		await session.handleStore('A2', '1 -FLAGS (\\Seen)', false);
		const reply = lastTagReply(text(), 'A2');
		record('markUnread hatası OK olarak bildirilmez', !/^A2 OK/.test(reply), reply);
	}

	// 3) EXPUNGE worker'da başarısızsa OK denmemeli (gerçek yol: handleLine).
	{
		const { session, text } = makeFailingSession([MSG(1, 1), MSG(2, 1)]);
		session.deletedUids.add(1);
		await session.handleLine('A3 EXPUNGE');
		const reply = lastTagReply(text(), 'A3');
		record('deleteEmails hatası OK olarak bildirilmez', !/^A3 OK/.test(reply), reply);
	}

	// 4) Başarılı markRead hâlâ OK dönmeli (regresyon).
	{
		const { session, text } = makeFailingSession([MSG(1, 0)]);
		session.client.markRead = async () => {};
		await session.handleStore('A4', '1 +FLAGS (\\Seen)', false);
		const reply = lastTagReply(text(), 'A4');
		record('başarılı markRead OK döner', /^A4 OK/.test(reply), reply);
	}

	// 5) Başarılı deleteEmails hâlâ OK dönmeli (regresyon).
	{
		const { session, text } = makeFailingSession([MSG(1, 1), MSG(2, 1)]);
		session.client.deleteEmails = async () => {};
		session.deletedUids.add(1);
		await session.handleExpunge('A5', true);
		const reply = lastTagReply(text(), 'A5');
		record('başarılı EXPUNGE OK döner', /^A5 OK/.test(reply), reply);
	}

	// 6) EXPUNGE yanıtı silinen mesajı bildirmeli (regresyon).
	{
		const { session, text } = makeFailingSession([MSG(1, 1), MSG(2, 1)]);
		session.client.deleteEmails = async () => {};
		session.deletedUids.add(1);
		await session.handleExpunge('A6', true);
		record('EXPUNGE yanıtı * EXPUNGE taşır', /\* 1 EXPUNGE/.test(text()), text().split('\r\n').find(l => l.includes('EXPUNGE')) || '(yok)');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`imap_write_honesty_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
