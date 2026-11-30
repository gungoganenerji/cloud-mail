'use strict';

// Ölçüm tezgahı — E-016 (docs/experiments/E-016.md).
// Soru: FETCH'in örtük \Seen güncellemesi hatayı yutuyor mu?
//
// handleFetch, markRead başarısız olsa bile OK dönüyordu ve yerel
// msg.unread=1 bırakıyordu. E-009 aynı sözleşmeyi STORE'da kapatmıştı
// ("yapılmayan işi başarılı bildirme"), FETCH'te kalmıştı.
//
// Kullanım:
//   node scripts/bench/bench-fetch-seen-honesty.js [--samples <jsonl>] [--legacy]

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

function makeSession(ImapSession, messages, { markReadFails = false, readOnly = false } = {}) {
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

// ─── Vakalar (kapalı küme: \Seen yazımına giden tek yol) ────────────────────

const CASES = [
	{
		name: 'başarılı: markRead çağrılır',
		async run(ImapSession) {
			const { s, markCalls } = makeSession(ImapSession, [MSG(1, 0)]);
			await s.handleFetch('A1', '1 (BODY[])', false);
			return markCalls.length === 1 && markCalls[0][0] === 1;
		},
	},
	{
		name: 'başarılı: OK döner',
		async run(ImapSession) {
			const { s, sent } = makeSession(ImapSession, [MSG(1, 0)]);
			await s.handleFetch('A1', '1 (BODY[])', false);
			return /A1 OK FETCH completed/.test(sent.join(''));
		},
	},
	{
		name: 'markRead hatası: OK denmez',
		async run(ImapSession) {
			const { s, sent } = makeSession(ImapSession, [MSG(1, 0)], { markReadFails: true });
			// Gerçek yoldan git: NO yanıtını handleLine'ın try/catch'i üretir.
			await s.handleLine('A2 FETCH 1 (BODY[])').catch(() => {});
			return !/A2 OK FETCH completed/.test(sent.join(''));
		},
	},
	{
		name: 'markRead hatası: NO döner',
		async run(ImapSession) {
			const { s, sent } = makeSession(ImapSession, [MSG(1, 0)], { markReadFails: true });
			await s.handleLine('A3 FETCH 1 (BODY[])').catch(() => {});
			return /A3 NO/.test(sent.join(''));
		},
	},
	{
		name: 'markRead hatası: yerel \\Seen geri alınır',
		async run(ImapSession) {
			const { s } = makeSession(ImapSession, [MSG(1, 0)], { markReadFails: true });
			await s.handleFetch('A4', '1 (BODY[])', false).catch(() => {});
			return s.messages[0].unread === 0;
		},
	},
	{
		name: 'PEEK: markRead çağrılmaz',
		async run(ImapSession) {
			const { s, markCalls } = makeSession(ImapSession, [MSG(1, 0)]);
			await s.handleFetch('A5', '1 (BODY.PEEK[])', false);
			return markCalls.length === 0;
		},
	},
	{
		name: 'read-only: markRead çağrılmaz',
		async run(ImapSession) {
			const { s, markCalls } = makeSession(ImapSession, [MSG(1, 0)], { readOnly: true });
			await s.handleFetch('A6', '1 (BODY[])', false);
			return markCalls.length === 0;
		},
	},
	{
		name: 'zaten okunmuş: markRead çağrılmaz',
		async run(ImapSession) {
			const { s, markCalls } = makeSession(ImapSession, [MSG(1, 1)]);
			await s.handleFetch('A7', '1 (BODY[])', false);
			return markCalls.length === 0;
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
	console.log(`fetch_seen_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
