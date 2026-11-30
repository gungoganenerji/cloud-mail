'use strict';

// Ölçüm tezgahı — E-011 (docs/experiments/E-011.md).
// Soru: IDLE poll'u kutudaki değişikliği iki yönde bildiriyor mu?
//
// Poll yalnızca `fresh.length > before` olduğunda EXISTS gönderiyordu.
// Kutu küçüldüğünde (mail başka yerden silindi) hiçbir şey bildirilmiyor,
// this.messages eski listeyi tutuyordu: istemci silinmiş maili göstermeye
// devam ediyor ve var olmayan UID'lere FETCH atıyordu.
//
// Yöntem: setInterval'ı sarıp poll callback'ini yakalarız; gerçek timer
// kurmayız (süreç asılı kalmasın). Sonra kutuyu değiştirip callback'i
// elle çalıştırır ve untagged yanıtları ölçeriz.
//
// Kullanım:
//   node scripts/bench/bench-idle-poll.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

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

/**
 * IDLE'a girer, poll callback'ini yakalar, kutuyu `next` yapar ve poll'u
 * bir kez çalıştırır. Gerçek interval kurulmaz.
 */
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

	// Keepalive 60000 ms; poll ondan farklı olan.
	const poll = captured.find(c => c.ms !== 60000)?.cb;
	if (!poll) throw new Error('poll interval yakalanamadı');

	await poll();
	return { text: sent.join(''), session };
}

const results = [];

// ─── Vakalar ────────────────────────────────────────────────────────────────

const CASES = [
	{
		name: 'mail eklendi → EXISTS bildirilir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1)], [MSG(1), MSG(2)]);
			return /\* 2 EXISTS/.test(text);
		},
	},
	{
		name: 'mail silindi → EXPUNGE bildirilir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1), MSG(2), MSG(3)], [MSG(1), MSG(3)]);
			return /\* \d+ EXPUNGE/.test(text);
		},
	},
	{
		name: 'mail silindi → EXISTS güncellenir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1), MSG(2), MSG(3)], [MSG(1), MSG(3)]);
			return /\* 2 EXISTS/.test(text);
		},
	},
	{
		name: 'aynı boyutta değişim (biri silindi biri geldi) bildirilir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1), MSG(2)], [MSG(1), MSG(3)]);
			return /\* \d+ EXPUNGE/.test(text) || /\* 2 EXISTS/.test(text);
		},
	},
	{
		name: 'iki mail silindi → iki EXPUNGE',
		async run(ImapSession) {
			const { text } = await idlePollOnce(
				ImapSession, [MSG(1), MSG(2), MSG(3)], [MSG(1)]);
			const n = (text.match(/\* \d+ EXPUNGE/g) || []).length;
			return n === 2;
		},
	},
	{
		name: 'değişiklik yoksa sessiz kalır',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1)], [MSG(1)]);
			return !/\* \d+ EXISTS/.test(text) && !/\* \d+ EXPUNGE/.test(text);
		},
	},
	{
		name: 'yerel \\Seen korunur',
		async run(ImapSession) {
			const { session } = await idlePollOnce(
				ImapSession, [MSG(1, 1), MSG(2, 0)], [MSG(1, 0), MSG(2, 0), MSG(3, 0)]);
			return session.messages.find(m => m.emailId === 1)?.unread === 1;
		},
	},
	{
		name: 'silinen mail yerel listeden çıkar',
		async run(ImapSession) {
			const { session } = await idlePollOnce(
				ImapSession, [MSG(1), MSG(2)], [MSG(2)]);
			return session.messages.length === 1 && session.messages[0].emailId === 2;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { ImapSession } = loadImapSession(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(ImapSession));
		} catch (err) {
			detail = err.message;
		}
		out.push({ name: c.name, ok, detail });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			out.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = out.filter(r => r.ok).length;
	console.log(`idle_poll_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
