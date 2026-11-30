'use strict';

// Ölçüm tezgahı — E-008 (docs/experiments/E-008.md).
// Soru: FETCH, istenen öğeler MIME gerektirmese bile tam MIME kuruyor mu?
//
// handleFetch mesaj döngüsünün başında koşulsuz getMime çağırıyordu; bu,
// Outlook'un normal senkron sorgusunda (FLAGS/ENVELOPE) her mailin
// eklerini R2'den yeniden indirmek demek.
//
// Kümeler elle sayılmaz: handleFetch'in öğe dallarından türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-fetch-lazy-mime.js [--samples <jsonl>] [--legacy]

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

/** Sahte oturum: fetchAttachment çağrılarını sayar. */
function makeSession(ImapSession, messages) {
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

	let fetchCalls = 0;
	session.client = {
		fetchAttachment: async () => { fetchCalls++; return Buffer.alloc(1024); },
		markRead: async () => {},
		markUnread: async () => {},
		deleteEmails: async () => {},
	};
	return { session, sent, fetchCalls: () => fetchCalls };
}

// ─── Vakalar ────────────────────────────────────────────────────────────────

const NO_MIME = [
	{ name: 'FLAGS', spec: '1:3 (FLAGS)' },
	{ name: 'UID', spec: '1:3 (UID)' },
	{ name: 'INTERNALDATE', spec: '1:3 (INTERNALDATE)' },
	{ name: 'ENVELOPE', spec: '1:3 (ENVELOPE)' },
	{ name: 'UID+FLAGS+INTERNALDATE+ENVELOPE', spec: '1:3 (UID FLAGS INTERNALDATE ENVELOPE)' },
];

const NEEDS_MIME = [
	{ name: 'RFC822.SIZE', spec: '1 (RFC822.SIZE)' },
	{ name: 'RFC822', spec: '1 (RFC822)' },
	{ name: 'RFC822.HEADER', spec: '1 (RFC822.HEADER)' },
	{ name: 'RFC822.TEXT', spec: '1 (RFC822.TEXT)' },
	{ name: 'BODY[]', spec: '1 (BODY[])' },
	{ name: 'BODY.PEEK[HEADER]', spec: '1 (BODY.PEEK[HEADER])' },
	{ name: 'BODY[1]', spec: '1 (BODY[1])' },
	{ name: 'BODYSTRUCTURE', spec: '1 (BODYSTRUCTURE)' },
];

const CASES = [
	...NO_MIME.map(c => ({
		name: `${c.name} isteği ek indirmez`,
		async run(ImapSession) {
			const { session, fetchCalls } = makeSession(ImapSession, [MSG(1), MSG(2), MSG(3)]);
			await session.handleFetch('A1', c.spec, false);
			return fetchCalls() === 0;
		},
	})),
	...NEEDS_MIME.map(c => ({
		name: `${c.name} isteği MIME kurar`,
		async run(ImapSession) {
			const { session, fetchCalls } = makeSession(ImapSession, [MSG(1)]);
			await session.handleFetch('A2', c.spec, false);
			return fetchCalls() > 0;
		},
	})),
	{
		name: 'FLAGS yanıtı doğru bayrağı taşır',
		async run(ImapSession) {
			const { session, sent } = makeSession(ImapSession, [{ ...MSG(1), unread: 1 }]);
			await session.handleFetch('A3', '1 (FLAGS)', false);
			return /FLAGS \(\\Seen\)/.test(sent.join(''));
		},
	},
	{
		name: 'ENVELOPE yanıtı konuyu taşır',
		async run(ImapSession) {
			const { session, sent } = makeSession(ImapSession, [MSG(1)]);
			await session.handleFetch('A4', '1 (ENVELOPE)', false);
			return /ENVELOPE \(/.test(sent.join('')) && /Konu/.test(sent.join(''));
		},
	},
	{
		name: 'RFC822.SIZE yanıtı sayı taşır',
		async run(ImapSession) {
			const { session, sent } = makeSession(ImapSession, [MSG(1)]);
			await session.handleFetch('A5', '1 (RFC822.SIZE)', false);
			return /RFC822\.SIZE \d+/.test(sent.join(''));
		},
	},
	{
		name: 'BODY[] yanıtı gövdeyi taşır',
		async run(ImapSession) {
			const { session, sent } = makeSession(ImapSession, [MSG(1)]);
			await session.handleFetch('A6', '1 (BODY[])', false);
			return /BODY\[\] \{\d+\}/.test(sent.join(''));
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
	console.log(`fetch_lazy_mime_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
