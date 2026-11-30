'use strict';

// E-012 ön kanıtı: IDLE sırasında \Seen değişimi istemciye bildiriliyor mu?
//
// E-011'in Known Gaps satırı bunu açıkça kapsam dışı bırakmıştı:
// "Yalnızca \Seen değişimi bildirilmez (FETCH FLAGS yayını yapılmaz)".
//
// İki yön de sınanır:
//   (a) web arayüzünde okundu  → Outlook öğrenmeli
//   (b) web arayüzünde okunmadı → Outlook öğrenmeli
//
// Kullanım: node scratch/probe-seen-notify.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function loadImapSession(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/imap-server.js'));
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-imap-'));
	for (const name of ['imap-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return require(path.join(dir, 'imap-server.js'));
}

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

/** IDLE'a girer, poll callback'ini yakalar, kutuyu `next` yapar, poll'u bir kez çalıştırır. */
async function idlePollOnce(ImapSession, messages, next) {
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
	session.messages = messages.map(m => ({ ...m }));
	session.selectedMailbox = { name: 'INBOX', type: 0 };
	session.send = (line) => sent.push(line + '\r\n');
	session.sendRaw = (buf) => sent.push(String(buf));
	session.client = {
		fetchAttachment: async () => null,
		markRead: async () => {},
		markUnread: async () => {},
		deleteEmails: async () => {},
	};

	let folder = next;
	session.loadFolderMessages = async () => folder.map(m => ({ ...m }));

	const realSetInterval = global.setInterval;
	const captured = [];
	global.setInterval = (cb, ms) => {
		captured.push({ cb, ms });
		return { unref() {}, ref() {} };
	};
	try {
		await session.handleLine('A1 IDLE');
	} finally {
		global.setInterval = realSetInterval;
	}

	const poll = captured.find(c => c.ms !== 60000)?.cb;
	if (!poll) throw new Error('poll interval yakalanamadı');

	await poll();
	return { text: sent.join(''), session };
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	const legacy = process.argv.includes('--legacy');
	const { ImapSession } = loadImapSession(legacy);

	// (a) Web arayüzünde okundu (server unread=1), yerel hâlâ okunmamış (unread=0).
	{
		const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
		record('okundu → FETCH FLAGS bildirilir', /\* 1 FETCH \(.*FLAGS/.test(text),
			text.trim() || '(hiçbir şey gönderilmedi)');
	}
	{
		const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
		record('okundu → \\Seen yayınlanır', /FLAGS \([^)]*\\Seen/.test(text),
			text.trim() || '(hiçbir şey gönderilmedi)');
	}

	// (b) Web arayüzünde okunmadı yapıldı (server unread=0), yerel okunmuş (unread=1).
	{
		const { text } = await idlePollOnce(ImapSession, [MSG(1, 1)], [MSG(1, 0)]);
		record('okunmadı → FETCH FLAGS bildirilir', /\* 1 FETCH \(.*FLAGS/.test(text),
			text.trim() || '(hiçbir şey gönderilmedi)');
	}
	{
		const { text, session } = await idlePollOnce(ImapSession, [MSG(1, 1)], [MSG(1, 0)]);
		record('okunmadı → yerel durum sunucuya uyar', session.messages[0]?.unread === 0,
			`yerel unread=${session.messages[0]?.unread}`);
	}

	// (c) Değişiklik yoksa sessiz kalmalı (gereksiz trafik yok).
	{
		const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 0)]);
		record('değişiklik yoksa sessiz', !/FETCH/.test(text), text.trim() || '(sessiz)');
	}

	// (d) Aynı turda hem silme hem okunma: ikisi de bildirilmeli.
	{
		const { text } = await idlePollOnce(
			ImapSession, [MSG(1, 0), MSG(2, 0)], [MSG(2, 1)]);
		record('silme + okunma birlikte bildirilir',
			/\* \d+ EXPUNGE/.test(text) && /FETCH \(.*FLAGS/.test(text),
			text.trim() || '(hiçbir şey gönderilmedi)');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`seen_notify_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
