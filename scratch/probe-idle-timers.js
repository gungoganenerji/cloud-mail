'use strict';

// E-011 ön kanıtı: IDLE poll'u dışarıda silinen maili bildiriyor mu?
//
// startIdlePolling yalnızca `fresh.length > before` olduğunda EXISTS
// gönderiyor. Kutu küçüldüğünde (mail başka yerden silindi) hiçbir şey
// bildirilmiyor: istemci silinmiş maili göstermeye devam eder.
//
// Kullanım: node scratch/probe-idle-timers.js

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

/**
 * setInterval'ı sarar: kurulan callback'leri yakalar, böylece poll'u
 * interval'i beklemeden tetikleyebiliriz. Eski ve yeni kodda da çalışır.
 */
function withCapturedIntervals(fn) {
	const real = global.setInterval;
	const captured = [];
	global.setInterval = (cb, ms) => {
		captured.push({ cb, ms });
		return { unref() {}, ref() {} };   // gerçek timer kurma: süreç asılı kalmasın
	};
	try {
		return fn(captured);
	} finally {
		global.setInterval = real;
	}
}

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
	session.state = 'SELECTED';
	session.account = { accountId: 1 };
	session.messages = messages;
	session.selectedMailbox = { name: 'INBOX', type: 0 };
	session.send = (line) => sent.push(line + '\r\n');
	session.sendRaw = (buf) => sent.push(String(buf));
	session.client = {
		fetchAttachment: async () => null,
		markRead: async () => {},
		markUnread: async () => {},
		deleteEmails: async () => {},
	};
	let folder = messages;
	session.loadFolderMessages = async () => folder;
	return { session, text: () => sent.join(''), setFolder: (m) => { folder = m; } };
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

/** IDLE'a gir, poll callback'ini yakala, kutuyu değiştir, poll'u çalıştır. */
async function idlePoll(messages, nextMessages) {
	const { session, text, setFolder } = makeSession(messages);
	let poll = null;
	await withCapturedIntervals(async (captured) => {
		await session.handleLine('A1 IDLE');
		poll = captured.find(c => c.ms !== 60000)?.cb || null;
	});
	if (!poll) throw new Error('poll interval yakalanamadı');
	setFolder(nextMessages);
	await poll();
	return text();
}

(async () => {
	// 1) Dışarıda silinen mail bildirilmeli.
	{
		const t = await idlePoll([MSG(1), MSG(2), MSG(3)], [MSG(1), MSG(3)]);
		const noticed = /\* 2 EXISTS/.test(t) || /\* \d+ EXPUNGE/.test(t);
		record('poll silmeyi bildirir', noticed,
			noticed ? 'bildirildi' : 'sessiz kaldı (istemci silinen maili göstermeye devam eder)');
	}

	// 2) Yeni mail bildirilmeli (mevcut davranış).
	{
		const t = await idlePoll([MSG(1)], [MSG(1), MSG(2)]);
		record('poll yeni maili bildirir', /\* 2 EXISTS/.test(t), /\* 2 EXISTS/.test(t) ? 'bildirildi' : 'sessiz kaldı');
	}

	// 3) Değişiklik yoksa sessiz kalmalı (gereksiz trafik yok).
	{
		const t = await idlePoll([MSG(1)], [MSG(1)]);
		const noisy = /\* \d+ EXISTS/.test(t) || /\* \d+ EXPUNGE/.test(t);
		record('poll değişiklik yoksa sessiz', !noisy, noisy ? 'gereksiz bildirim' : 'sessiz');
	}

	// 4) Yerel \Seen korunmalı (regresyon).
	{
		const { session, setFolder } = makeSession([MSG(1, 1), MSG(2, 0)]);
		let poll = null;
		await withCapturedIntervals(async (captured) => {
			await session.handleLine('A2 IDLE');
			poll = captured.find(c => c.ms !== 60000)?.cb || null;
		});
		setFolder([MSG(1, 0), MSG(2, 0), MSG(3, 0)]);
		await poll();
		const kept = session.messages.find(m => m.emailId === 1)?.unread === 1;
		record('poll yerel \\Seen korur', kept, `unread=${session.messages.find(m => m.emailId === 1)?.unread}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`idle_poll_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
