'use strict';

// Ölçüm tezgahı — E-012 (docs/experiments/E-012.md).
// Soru: IDLE poll'u sunucudaki \Seen değişimini istemciye bildiriyor mu?
//
// Poll yalnızca kutu büyüklüğüne ve kimlik kümesine bakıyordu (E-011). Bayrak
// değişimi hiç yayınlanmıyordu: web arayüzünde okunan mail Outlook'ta
// okunmamış kalıyordu.
//
// Yöntem: setInterval'ı sarıp poll callback'ini yakalarız; gerçek timer
// kurmayız (süreç asılı kalmasın). Sonra kutuyu değiştirip callback'i elle
// çalıştırır ve untagged yanıtları ölçeriz.
//
// Kullanım:
//   node scripts/bench/bench-seen-notify.js [--samples <jsonl>] [--legacy]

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

	const poll = captured.find(c => c.ms !== 60000)?.cb;
	if (!poll) throw new Error('poll interval yakalanamadı');

	await poll();
	return { text: sent.join(''), session };
}

const results = [];

// ─── Vakalar (kapalı küme: poll'un gözlemleyebildiği \Seen halleri) ─────────

const CASES = [
	{
		name: 'sunucuda okundu → FETCH FLAGS bildirilir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
			return /\* 1 FETCH \([^)]*FLAGS/.test(text);
		},
	},
	{
		name: 'sunucuda okundu → \\Seen yayınlanır',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
			return /FLAGS \([^)]*\\Seen/.test(text);
		},
	},
	{
		name: 'sunucuda okundu → yerel durum güncellenir',
		async run(ImapSession) {
			const { session } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
			return session.messages[0]?.unread === 1;
		},
	},
	{
		name: 'bayrak değişimi EXISTS üretmez',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1, 0)], [MSG(1, 1)]);
			return !/\* \d+ EXISTS/.test(text);
		},
	},
	{
		name: 'değişiklik yoksa sessiz',
		async run(ImapSession) {
			const { text } = await idlePollOnce(ImapSession, [MSG(1, 1)], [MSG(1, 1)]);
			return !/FETCH|EXISTS|EXPUNGE/.test(text);
		},
	},
	{
		name: 'istemcinin \\Seen işareti korunur (E-011)',
		async run(ImapSession) {
			// Yerelde okundu, sunucu henüz geride: yerel korunur, yayın yapılmaz.
			const { text, session } = await idlePollOnce(ImapSession, [MSG(1, 1)], [MSG(1, 0)]);
			return session.messages[0]?.unread === 1 && !/FETCH/.test(text);
		},
	},
	{
		name: 'silme + bayrak aynı turda: ikisi de bildirilir',
		async run(ImapSession) {
			const { text } = await idlePollOnce(
				ImapSession, [MSG(1, 0), MSG(2, 0)], [MSG(2, 1)]);
			return /\* \d+ EXPUNGE/.test(text) && /\* 1 FETCH \([^)]*FLAGS/.test(text);
		},
	},
	{
		name: 'EXPUNGE sonrası FETCH sıra numarası doğru',
		async run(ImapSession) {
			// 1 silinir, 3 okunur → kalan liste [2,3]; FETCH sırası 2 olmalı.
			const { text } = await idlePollOnce(
				ImapSession, [MSG(1, 0), MSG(2, 0), MSG(3, 0)], [MSG(2, 0), MSG(3, 1)]);
			// FLAGS içi parantez iç içe: [^)]* yetmez, .* gerekir.
			return /\* 2 FETCH \(.*UID 3/.test(text);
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
	console.log(`seen_notify_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
