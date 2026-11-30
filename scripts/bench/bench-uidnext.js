'use strict';

// Ölçüm tezgahı — E-013 (docs/experiments/E-013.md).
// Soru: UIDNEXT monotonik mi? (RFC 3501 §2.3.1.1: "MUST NOT decrease")
//
// UIDNEXT `messages[last].emailId + 1` olarak hesaplanıyordu: en yeni mail
// silinince değer geri gidiyordu. İstemci UIDNEXT'i yüksek-su işareti olarak
// önbelleğe alır; geri giden değer yeni mail aralığını boşaltır (E-002/E-009
// ile aynı sınıf sessiz kayıp). Aynı hesap handleStatus'ta da var.
//
// Kullanım:
//   node scripts/bench/bench-uidnext.js [--samples <jsonl>] [--legacy]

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

const MSG = (id) => ({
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
	unread: 1,
});

function makeSession(ImapSession, messages) {
	const sent = [];
	const socket = {
		destroyed: false, on() {},
		write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() {},
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 100 });
	s.state = 'AUTH';
	s.account = { accountId: 1 };
	s.send = (l) => sent.push(l + '\r\n');
	let folder = messages;
	s.loadFolderMessages = async () => folder.map(m => ({ ...m }));
	return { s, sent, setFolder: (m) => { folder = m; } };
}

const uidNextOf = (sent) => {
	const m = sent.join('').match(/UIDNEXT (\d+)/);
	return m ? Number(m[1]) : null;
};

const results = [];

// ─── Vakalar (kapalı küme: UIDNEXT'in üretildiği tüm geçişler) ──────────────

const CASES = [
	{
		name: '10 mail → UIDNEXT 11',
		async run(ImapSession) {
			const a = makeSession(ImapSession, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(MSG));
			await a.s.handleSelect('A1', 'INBOX', false);
			return uidNextOf(a.sent) === 11;
		},
	},
	{
		name: 'en yeni silindi → UIDNEXT geri gitmez',
		async run(ImapSession) {
			const a = makeSession(ImapSession, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(MSG));
			await a.s.handleSelect('A1', 'INBOX', false);
			const base = uidNextOf(a.sent);
			a.sent.length = 0;
			a.setFolder([1, 2, 3, 4, 5, 6, 7, 8, 9].map(MSG));
			await a.s.handleSelect('A2', 'INBOX', false);
			return uidNextOf(a.sent) >= base;
		},
	},
	{
		name: 'kutu boşaldı → UIDNEXT geri gitmez',
		async run(ImapSession) {
			const a = makeSession(ImapSession, [1, 2, 3].map(MSG));
			await a.s.handleSelect('A1', 'INBOX', false);
			const base = uidNextOf(a.sent);
			a.sent.length = 0;
			a.setFolder([]);
			await a.s.handleSelect('A2', 'INBOX', false);
			return uidNextOf(a.sent) >= base;
		},
	},
	{
		name: 'yeni mail → UIDNEXT artar',
		async run(ImapSession) {
			const a = makeSession(ImapSession, [1, 2].map(MSG));
			await a.s.handleSelect('A1', 'INBOX', false);
			const base = uidNextOf(a.sent);
			a.sent.length = 0;
			a.setFolder([1, 2, 3].map(MSG));
			await a.s.handleSelect('A2', 'INBOX', false);
			return uidNextOf(a.sent) > base;
		},
	},
	{
		name: 'STATUS == SELECT UIDNEXT',
		async run(ImapSession) {
			const b = makeSession(ImapSession, [1, 2, 3].map(MSG));
			await b.s.handleSelect('B1', 'INBOX', false);
			const sel = uidNextOf(b.sent);
			b.sent.length = 0;
			await b.s.handleStatus('B2', 'INBOX (UIDNEXT)');
			return uidNextOf(b.sent) === sel;
		},
	},
	{
		name: 'STATUS tekrarlanabilir',
		async run(ImapSession) {
			const b = makeSession(ImapSession, [1, 2, 3].map(MSG));
			await b.s.handleSelect('B1', 'INBOX', false);
			b.sent.length = 0;
			await b.s.handleStatus('B2', 'INBOX (UIDNEXT)');
			const first = uidNextOf(b.sent);
			b.sent.length = 0;
			await b.s.handleStatus('B3', 'INBOX (UIDNEXT)');
			return uidNextOf(b.sent) === first;
		},
	},
	{
		name: 'silme sonrası STATUS geri gitmez',
		async run(ImapSession) {
			const b = makeSession(ImapSession, [1, 2, 3].map(MSG));
			await b.s.handleSelect('B1', 'INBOX', false);
			const base = uidNextOf(b.sent);
			b.sent.length = 0;
			b.setFolder([1, 2].map(MSG));
			await b.s.handleStatus('B2', 'INBOX (UIDNEXT)');
			return uidNextOf(b.sent) >= base;
		},
	},
	{
		name: 'boş kutu → UIDNEXT 1',
		async run(ImapSession) {
			const c = makeSession(ImapSession, []);
			await c.s.handleSelect('C1', 'INBOX', false);
			return uidNextOf(c.sent) === 1;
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
	console.log(`uidnext_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
