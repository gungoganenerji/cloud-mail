'use strict';

// Ölçüm tezgahı — E-010 (docs/experiments/E-010.md).
// Soru: salt-okunur (EXAMINE) kutuda STORE/EXPUNGE ne yapıyor?
//
// RFC 3501 §6.4.2 read-only mailbox'ta STORE'un hata vermesini şart koşar.
// handleStore `this.readOnly`ı yalnızca worker çağrısını atlamak için
// kullanıyordu: yerel durum değişiyor, OK dönüyor, worker'a hiçbir şey
// yazılmıyor — istemciye yalan.
//
// Kümeler elle sayılmaz: readOnly ile etkileşen durum değiştirme
// komutlarından türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-imap-readonly-store.js [--samples <jsonl>] [--legacy]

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

function makeSession(ImapSession, messages, { readOnly = false } = {}) {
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

function taggedReply(text, tag) {
	const lines = text.split('\r\n').filter(l => l.startsWith(tag + ' '));
	return lines.length ? lines[lines.length - 1] : '(yanıt yok)';
}

// ─── Vakalar ────────────────────────────────────────────────────────────────
// Read-only kutuda: reddedilmeli, yerel durum değişmemeli, worker'a gitmemeli.

const READONLY_CASES = [
	{ name: 'STORE +FLAGS (\\Seen)', line: 'STORE 1 +FLAGS (\\Seen)' },
	{ name: 'STORE -FLAGS (\\Seen)', line: 'STORE 1 -FLAGS (\\Seen)', unread: 1 },
	{ name: 'STORE FLAGS (\\Seen)', line: 'STORE 1 FLAGS (\\Seen)' },
	{ name: 'STORE +FLAGS (\\Deleted)', line: 'STORE 1 +FLAGS (\\Deleted)' },
	{ name: 'STORE +FLAGS.SILENT (\\Seen)', line: 'STORE 1 +FLAGS.SILENT (\\Seen)' },
	{ name: 'UID STORE +FLAGS (\\Seen)', line: 'UID STORE 1 +FLAGS (\\Seen)' },
];

const CASES = [
	...READONLY_CASES.map((c, i) => ({
		name: `salt-okunur: ${c.name} reddedilir`,
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, c.unread || 0)], { readOnly: true });
			const tag = `R${i}`;
			await session.handleLine(`${tag} ${c.line}`);
			return !new RegExp(`^${tag} OK`).test(taggedReply(text(), tag));
		},
	})),
	{
		name: 'salt-okunur: yerel \\Seen değişmez',
		async run(ImapSession) {
			const { session } = makeSession(ImapSession, [MSG(1, 0)], { readOnly: true });
			await session.handleLine('A1 STORE 1 +FLAGS (\\Seen)');
			return session.messages[0].unread === 0;
		},
	},
	{
		name: 'salt-okunur: \\Deleted işaretlenmez',
		async run(ImapSession) {
			const { session } = makeSession(ImapSession, [MSG(1, 0)], { readOnly: true });
			await session.handleLine('A2 STORE 1 +FLAGS (\\Deleted)');
			return session.deletedUids.size === 0;
		},
	},
	{
		name: 'salt-okunur: worker’a hiçbir yazma gitmez',
		async run(ImapSession) {
			const { session, calls } = makeSession(ImapSession, [MSG(1, 0)], { readOnly: true });
			await session.handleLine('A3 STORE 1 +FLAGS (\\Seen)');
			return calls.length === 0;
		},
	},
	{
		name: 'salt-okunur: EXPUNGE silmez',
		async run(ImapSession) {
			const { session, calls } = makeSession(ImapSession, [MSG(1, 1), MSG(2, 1)], { readOnly: true });
			session.deletedUids.add(1);
			await session.handleLine('A4 EXPUNGE');
			return calls.length === 0;
		},
	},
	// ── regresyon: normal kutuda davranış değişmemeli ──
	{
		name: 'normal: STORE OK döner',
		async run(ImapSession) {
			const { session, text } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A5 STORE 1 +FLAGS (\\Seen)');
			return /^A5 OK/.test(taggedReply(text(), 'A5'));
		},
	},
	{
		name: 'normal: worker’a markRead gider',
		async run(ImapSession) {
			const { session, calls } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A6 STORE 1 +FLAGS (\\Seen)');
			return calls.includes('markRead');
		},
	},
	{
		name: 'normal: yerel \\Seen değişir',
		async run(ImapSession) {
			const { session } = makeSession(ImapSession, [MSG(1, 0)]);
			await session.handleLine('A7 STORE 1 +FLAGS (\\Seen)');
			return session.messages[0].unread === 1;
		},
	},
	{
		name: 'normal: EXPUNGE siler',
		async run(ImapSession) {
			const { session, calls } = makeSession(ImapSession, [MSG(1, 1), MSG(2, 1)]);
			session.deletedUids.add(1);
			await session.handleLine('A8 EXPUNGE');
			return calls.includes('deleteEmails');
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
	console.log(`imap_readonly_store_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
