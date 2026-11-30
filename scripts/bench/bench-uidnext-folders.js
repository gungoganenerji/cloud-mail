'use strict';

// Ölçüm tezgahı — E-014 (docs/experiments/E-014.md).
// Soru: UIDNEXT yüksek-su işareti klasör başına mı tutuluyor?
//
// E-013 UIDNEXT'i monotonik yaptı ama tek bir sayaç kullandı. UID uzayı
// kutu başına ayrıdır (RFC 3501 §2.3.1.1): INBOX 10 mailli iken Sent'e
// geçilince Sent'in UIDNEXT'i 11 değil 2 olmalı. Paylaşılan sayaçla istemci
// Sent'teki yeni maili (UID 2) 11'den itibaren aradığı için hiç görmez.
//
// Kullanım:
//   node scripts/bench/bench-uidnext-folders.js [--samples <jsonl>] [--legacy]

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

/** Kutu tipine göre içerik döndüren sahte oturum. */
function makeSession(ImapSession, folders) {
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
	s.loadFolderMessages = async (mailbox) => (folders[mailbox.type] || []).map(m => ({ ...m }));
	return { s, sent, folders };
}

const uidNextOf = (sent) => {
	const m = sent.join('').match(/UIDNEXT (\d+)/);
	return m ? Number(m[1]) : null;
};

const ids = (n, from = 1) => Array.from({ length: n }, (_, i) => MSG(from + i));

const results = [];

// ─── Vakalar (kapalı küme: iki kutu arasındaki geçişler) ────────────────────

const CASES = [
	{
		name: 'INBOX yüksek UID → Sent kendi uzayında',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(10), 1: ids(1) });
			await d.s.handleSelect('D1', 'INBOX', false);
			if (uidNextOf(d.sent) !== 11) return false;
			d.sent.length = 0;
			await d.s.handleSelect('D2', 'Sent', false);
			return uidNextOf(d.sent) === 2;
		},
	},
	{
		name: 'Sent yüksek UID → INBOX kendi uzayında',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(2), 1: ids(5, 100) });
			await d.s.handleSelect('D1', 'Sent', false);
			// ids(5, 100) → 100..104, UIDNEXT 105.
			if (uidNextOf(d.sent) !== 105) return false;
			d.sent.length = 0;
			await d.s.handleSelect('D2', 'INBOX', false);
			return uidNextOf(d.sent) === 3;
		},
	},
	{
		name: 'her kutu kendi içinde monoton',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(5), 1: ids(3) });
			await d.s.handleSelect('D1', 'INBOX', false);
			const inbox1 = uidNextOf(d.sent);
			d.sent.length = 0;
			await d.s.handleSelect('D2', 'Sent', false);
			const sent1 = uidNextOf(d.sent);
			// Her iki kutudan da mail sil.
			d.folders[0] = ids(2);
			d.folders[1] = ids(1);
			d.sent.length = 0;
			await d.s.handleSelect('D3', 'INBOX', false);
			const inbox2 = uidNextOf(d.sent);
			d.sent.length = 0;
			await d.s.handleSelect('D4', 'Sent', false);
			const sent2 = uidNextOf(d.sent);
			return inbox2 >= inbox1 && sent2 >= sent1;
		},
	},
	{
		name: 'bir kutudaki silme diğerini etkilemez',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(8), 1: ids(3) });
			await d.s.handleSelect('D1', 'Sent', false);
			const sentBefore = uidNextOf(d.sent);
			// INBOX tamamen boşalır.
			d.folders[0] = [];
			d.sent.length = 0;
			await d.s.handleSelect('D2', 'INBOX', false);
			d.sent.length = 0;
			await d.s.handleSelect('D3', 'Sent', false);
			return uidNextOf(d.sent) === sentBefore;
		},
	},
	{
		name: 'STATUS da klasör başına doğru',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(10), 1: ids(2) });
			await d.s.handleSelect('D1', 'INBOX', false);
			d.sent.length = 0;
			await d.s.handleStatus('D2', 'Sent (UIDNEXT)');
			return uidNextOf(d.sent) === 3;
		},
	},
	{
		name: 'boş klasör kendi başına 1 verir',
		async run(ImapSession) {
			const d = makeSession(ImapSession, { 0: ids(10), 1: [] });
			await d.s.handleSelect('D1', 'INBOX', false);
			d.sent.length = 0;
			await d.s.handleSelect('D2', 'Sent', false);
			return uidNextOf(d.sent) === 1;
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
	console.log(`uidnext_folder_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
