'use strict';

// E-008 ön kanıtı: FETCH, istenen öğeler MIME gerektirmese bile tam MIME
// kuruyor mu? Kuruyorsa her FLAGS sorgusu R2'den ek indiriyor.
//
// Kullanım: node scratch/probe-fetch-lazy-mime.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

function makeSession(messages) {
	const sent = [];
	const socket = {
		destroyed: false,
		on() {},
		write(chunk) { sent.push(String(chunk)); return true; },
		end() {},
		destroy() { this.destroyed = true; },
	};
	const session = new ImapSession(socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 100 });
	session.state = 'AUTH';
	session.account = { accountId: 1 };
	session.messages = messages;
	session.selectedMailbox = { name: 'INBOX', type: 0 };
	session.send = (line) => sent.push(line + '\r\n');
	session.sendRaw = (buf) => sent.push(String(buf));

	// Ek indirme sayacı: fetchAttachment her çağrıldığında artar.
	let fetchCalls = 0;
	session.client = {
		fetchAttachment: async () => { fetchCalls++; return Buffer.alloc(1024); },
		markRead: async () => {},
		markUnread: async () => {},
		deleteEmails: async () => {},
	};
	return { session, sent, fetchCalls: () => fetchCalls };
}

const MSG = (id) => ({
	emailId: id,
	sendEmail: `s${id}@example.com`,
	name: `S${id}`,
	toEmail: 'me@mydomain.com',
	toName: 'Me',
	recipient: JSON.stringify([{ address: 'me@mydomain.com', name: 'Me' }]),
	subject: `Konu ${id}`,
	content: '<p>govde</p>',
	text: 'govde',
	createTime: '2026-11-30 12:00:00',
	messageId: `<msg-${id}@example.com>`,
	unread: 0,
	attList: [{ key: `attachments/${id}.bin`, filename: `${id}.bin`, mimeType: 'application/octet-stream', size: 1024 }],
});

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) Yalnızca FLAGS isteyen FETCH, ek indirmemeli.
	{
		const { session, fetchCalls } = makeSession([MSG(1), MSG(2), MSG(3)]);
		await session.handleFetch('A1', '1:3 (FLAGS)', false);
		record('FLAGS isteği ek indirmez', fetchCalls() === 0, `fetchAttachment çağrısı=${fetchCalls()}`);
	}

	// 2) Yalnızca UID/INTERNALDATE/ENVELOPE isteyen FETCH, ek indirmemeli.
	{
		const { session, fetchCalls } = makeSession([MSG(1), MSG(2)]);
		await session.handleFetch('A2', '1:2 (UID INTERNALDATE ENVELOPE)', false);
		record('ENVELOPE isteği ek indirmez', fetchCalls() === 0, `fetchAttachment çağrısı=${fetchCalls()}`);
	}

	// 3) BODY[] isteyen FETCH elbette ek indirir (regresyon).
	{
		const { session, fetchCalls } = makeSession([MSG(1)]);
		await session.handleFetch('A3', '1 (BODY[])', false);
		record('BODY[] isteği ek indirir', fetchCalls() > 0, `fetchAttachment çağrısı=${fetchCalls()}`);
	}

	// 4) RFC822.SIZE için MIME gerekir (boyut doğru olmalı).
	{
		const { session, sent } = makeSession([MSG(1)]);
		await session.handleFetch('A4', '1 (RFC822.SIZE)', false);
		const ok = /RFC822\.SIZE \d+/.test(sent.join(''));
		record('RFC822.SIZE doğru hesaplanır', ok, sent.join('').slice(0, 60));
	}

	// 5) FLAGS yanıtı doğru bayrakları taşır (regresyon).
	{
		const { session, sent } = makeSession([{ ...MSG(1), unread: 1 }]);
		await session.handleFetch('A5', '1 (FLAGS)', false);
		const ok = /FLAGS \(\\Seen\)/.test(sent.join(''));
		record('FLAGS yanıtı doğru', ok, sent.join('').slice(0, 60));
	}

	// 6) ENVELOPE yanıtı doğru konuyu taşır (regresyon).
	{
		const { session, sent } = makeSession([MSG(1)]);
		await session.handleFetch('A6', '1 (ENVELOPE)', false);
		const ok = /ENVELOPE \(/.test(sent.join(''));
		record('ENVELOPE yanıtı doğru', ok, sent.join('').slice(0, 60));
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`fetch_lazy_mime_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
