'use strict';

// Ölçüm tezgahı — E-009 (docs/experiments/E-009.md).
// Soru: worker'a yazan IMAP komutları, yazma başarısız olduğunda OK diyor mu?
//
// handleStore, markRead/markUnread hatalarını .catch() ile yutup koşulsuz
// OK gönderiyordu. Aynı dosyadaki EXPUNGE bunu doğru yapıyor: hata
// handleLine'ın try/catch'ine düşer ve istemci NO alır.
//
// Kümeler elle sayılmaz: worker'a yazma yapan dispatch komutlarından
// türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-imap-write-honesty.js [--samples <jsonl>] [--legacy]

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

/** Oturum: worker çağrıları varsayılan olarak hata fırlatır. */
function makeSession(ImapSession, messages, { fail = true } = {}) {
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

	const boom = async () => { if (fail) throw new Error('worker 500'); };
	session.client = {
		fetchAttachment: async () => null,
		markRead: boom,
		markUnread: boom,
		deleteEmails: boom,
	};
	return { session, text: () => sent.join('') };
}

/** Etiketin son yanıtı: "A1 OK ..." / "A1 NO ...". */
function taggedReply(text, tag) {
	const lines = text.split('\r\n').filter(l => l.startsWith(tag + ' '));
	return lines.length ? lines[lines.length - 1] : '(yanıt yok)';
}

// ─── Vakalar ────────────────────────────────────────────────────────────────

const CASES = [
	{
		name: 'markRead hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A1 STORE 1 +FLAGS (\\Seen)');
			return !/^A1 OK/.test(taggedReply(text(), 'A1'));
		},
	},
	{
		name: 'markUnread hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1)]);
			await session.handleLine('A2 STORE 1 -FLAGS (\\Seen)');
			return !/^A2 OK/.test(taggedReply(text(), 'A2'));
		},
	},
	{
		name: 'FLAGS değişimi hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A3 STORE 1 FLAGS (\\Seen)');
			return !/^A3 OK/.test(taggedReply(text(), 'A3'));
		},
	},
	{
		name: 'UID STORE hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A4 UID STORE 1 +FLAGS (\\Seen)');
			return !/^A4 OK/.test(taggedReply(text(), 'A4'));
		},
	},
	{
		name: 'deleteEmails hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1), MSG(2, 1)]);
			session.deletedUids.add(1);
			await session.handleLine('A5 EXPUNGE');
			return !/^A5 OK/.test(taggedReply(text(), 'A5'));
		},
	},
	{
		name: 'CLOSE silme hatası OK olarak bildirilmez',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1)]);
			session.deletedUids.add(1);
			await session.handleLine('A6 CLOSE');
			return !/^A6 OK/.test(taggedReply(text(), 'A6'));
		},
	},
	// ── regresyon: başarılı yol OK dönmeye devam etmeli ──
	{
		name: 'başarılı markRead OK döner',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)], { fail: false });
			await session.handleLine('A7 STORE 1 +FLAGS (\\Seen)');
			return /^A7 OK/.test(taggedReply(text(), 'A7'));
		},
	},
	{
		name: 'başarılı markUnread OK döner',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1)], { fail: false });
			await session.handleLine('A8 STORE 1 -FLAGS (\\Seen)');
			return /^A8 OK/.test(taggedReply(text(), 'A8'));
		},
	},
	{
		name: 'başarılı EXPUNGE OK döner',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1), MSG(2, 1)], { fail: false });
			session.deletedUids.add(1);
			await session.handleLine('A9 EXPUNGE');
			return /^A9 OK/.test(taggedReply(text(), 'A9'));
		},
	},
	{
		name: 'EXPUNGE yanıtı * EXPUNGE taşır',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 1), MSG(2, 1)], { fail: false });
			session.deletedUids.add(1);
			await session.handleLine('A10 EXPUNGE');
			return /\* 1 EXPUNGE/.test(text());
		},
	},
	{
		name: 'STORE .SILENT yanıt üretmez ama OK döner',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)], { fail: false });
			await session.handleLine('A11 STORE 1 +FLAGS.SILENT (\\Seen)');
			const t = text();
			return /^A11 OK/.test(taggedReply(t, 'A11')) && !/\* 1 FETCH/.test(t);
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { ImapSession } = loadImapSession(legacy);

	const results = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(ImapSession));
		} catch (err) {
			detail = err.message;
		}
		results.push({ name: c.name, ok, detail });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			results.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`imap_write_honesty_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
