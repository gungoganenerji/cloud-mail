'use strict';

// E-016 ön kanıtı: FETCH'in örtük \Seen güncellemesi hatayı yutuyor mu?
//
// handleFetch, markRead başarısız olsa bile OK dönüyordu (E-009 aynı hatayı
// STORE'da düzeltmişti, FETCH'te kalmıştı).
//
// Kullanım: node scratch/probe-fetch-seen-honesty.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

const MSG = (id, unread = 0) => ({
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
	unread,
	attList: [],
});

function makeSession(messages, { markReadFails = false, readOnly = false } = {}) {
	const sent = [];
	const socket = {
		destroyed: false, on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() {},
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 100 });
	s.state = 'SELECTED';
	s.account = { accountId: 1 };
	s.messages = messages.map(m => ({ ...m }));
	s.selectedMailbox = { name: 'INBOX', type: 0 };
	s.readOnly = readOnly;
	s.send = (l) => sent.push(l + '\r\n');
	s.sendRaw = (b) => sent.push(String(b));
	const markCalls = [];
	s.client = {
		fetchAttachment: async () => null,
		markRead: async (ids) => {
			markCalls.push(ids.slice());
			if (markReadFails) throw new Error('worker down');
		},
		markUnread: async () => {},
		deleteEmails: async () => {},
	};
	return { s, sent, markCalls };
}

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) Başarılı FETCH: markRead çağrılır ve OK döner.
	{
		const { s, sent, markCalls } = makeSession([MSG(1, 0)]);
		await s.handleFetch('A1', '1 (BODY[])', false);
		rec('başarılı: markRead çağrılır', markCalls.length === 1 && markCalls[0][0] === 1,
			`çağrı=${JSON.stringify(markCalls)}`);
		rec('başarılı: OK döner', /A1 OK FETCH completed/.test(sent.join('')),
			sent.join('').trim().split('\r\n').pop());
	}

	// 2) markRead başarısız: NO dönmeli (E-009 ile aynı sözleşme).
	{
		const { s, sent } = makeSession([MSG(1, 0)], { markReadFails: true });
		await s.handleFetch('A2', '1 (BODY[])', false).catch(() => {});
		rec('başarısız: OK denmez', !/A2 OK FETCH completed/.test(sent.join('')),
			sent.join('').trim().split('\r\n').pop());
	}

	// 3) markRead başarısız: NO döner.
	{
		const { s, sent } = makeSession([MSG(1, 0)], { markReadFails: true });
		await s.handleFetch('A3', '1 (BODY[])', false).catch(() => {});
		rec('başarısız: NO döner', /A3 NO/.test(sent.join('')),
			sent.join('').trim().split('\r\n').pop());
	}

	// 4) BODY.PEEK: markRead çağrılmaz.
	{
		const { s, markCalls } = makeSession([MSG(1, 0)]);
		await s.handleFetch('A4', '1 (BODY.PEEK[])', false);
		rec('PEEK: markRead çağrılmaz', markCalls.length === 0, `çağrı=${markCalls.length}`);
	}

	// 5) Salt-okunur kutu: markRead çağrılmaz.
	{
		const { s, markCalls } = makeSession([MSG(1, 0)], { readOnly: true });
		await s.handleFetch('A5', '1 (BODY[])', false);
		rec('read-only: markRead çağrılmaz', markCalls.length === 0, `çağrı=${markCalls.length}`);
	}

	// 6) Zaten okunmuş: markRead çağrılmaz.
	{
		const { s, markCalls } = makeSession([MSG(1, 1)]);
		await s.handleFetch('A6', '1 (BODY[])', false);
		rec('zaten okunmuş: markRead çağrılmaz', markCalls.length === 0, `çağrı=${markCalls.length}`);
	}

	// 7) Hata sonrası yerel durum sunucuyla uyuşmalı (unread geri alınmalı).
	{
		const { s } = makeSession([MSG(1, 0)], { markReadFails: true });
		await s.handleFetch('A7', '1 (BODY[])', false).catch(() => {});
		rec('başarısız: yerel \\Seen geri alınır', s.messages[0].unread === 0,
			`yerel unread=${s.messages[0].unread}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`fetch_seen_honesty=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
