'use strict';

// Ölçüm tezgahı — E-002 (docs/experiments/E-002.md).
// Soru: köprü, yapmadığı işi başarılı bildiriyor mu, ve desteklediğini
// söylediği SEARCH ölçütlerini gerçekten uyguluyor mu?
//
// Girdi kümesi dispatch tablosundan türetilmiş kapalı kümedir (Census).
// Kullanım:
//   node scripts/bench/bench-imap-honesty.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MESSAGES = [
	{ emailId: 101, unread: 1, subject: 'Fatura', sendEmail: 'alice@example.com', name: 'Alice', toEmail: 'me@example.com', recipient: '[]', text: 'odeme', content: '', createTime: '2026-11-01 10:00:00' },
	{ emailId: 102, unread: 0, subject: 'Toplantı', sendEmail: 'bob@example.com', name: 'Bob', toEmail: 'me@example.com', recipient: '[]', text: 'gundem', content: '', createTime: '2026-11-02 10:00:00' },
	{ emailId: 103, unread: 0, subject: 'Fatura 2', sendEmail: 'carol@example.com', name: 'Carol', toEmail: 'baska@example.com', recipient: '[]', text: 'odeme', content: '', createTime: '2026-11-03 10:00:00' },
];

function loadServer(legacy) {
	if (!legacy) {
		return require('../../mail-bridge/src/imap-server');
	}
	// Düzeltme öncesi ağacı geçici bir dizine çıkar; imap-server kardeş
	// modülleri göreli yoldan çeker, bu yüzden üçü birlikte gerekir.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-imap-'));
	for (const name of ['imap-server', 'mime-builder', 'cloudmail-client']) {
		const source = execFileSync('git', [`show`, `HEAD:mail-bridge/src/${name}.js`], {
			encoding: 'utf8',
			maxBuffer: 8 * 1024 * 1024,
		});
		fs.writeFileSync(path.join(dir, `${name}.js`), source);
	}
	return require(path.join(dir, 'imap-server.js'));
}

function makeSession(ImapSession) {
	const sent = [];
	const session = new ImapSession({ write() {}, on() {}, end() {} }, { cloudMailUrl: 'http://127.0.0.1:1' });
	session.send = line => sent.push(String(line));
	session.sendRaw = buf => sent.push(String(buf));
	session.messages = MESSAGES.map(m => ({ ...m }));
	session.deletedUids = new Set([103]);
	session.selectedMailbox = { name: 'INBOX', type: 0 };
	session.state = 'SELECTED';
	session.client = { deleteEmails: async () => {}, markRead: async () => {}, markUnread: async () => {} };
	return { session, sent };
}

function searchIds(sent) {
	const line = sent.find(l => l.startsWith('* SEARCH'));
	if (!line) return null;
	const rest = line.slice('* SEARCH'.length).trim();
	return rest ? rest.split(/\s+/).map(Number) : [];
}

const SEARCH_CASES = [
	{ name: 'ALL', args: 'ALL', expect: [101, 102, 103] },
	{ name: 'UNSEEN', args: 'UNSEEN', expect: [102, 103] },
	{ name: 'SEEN', args: 'SEEN', expect: [101] },
	{ name: 'FROM alice', args: 'FROM "alice@example.com"', expect: [101] },
	{ name: 'SUBJECT Fatura', args: 'SUBJECT "Fatura"', expect: [101, 103] },
	{ name: 'TEXT odeme', args: 'TEXT "odeme"', expect: [101, 103] },
	{ name: 'BODY odeme', args: 'BODY "odeme"', expect: [101, 103] },
	{ name: 'TO me', args: 'TO "me@example.com"', expect: [101, 102] },
	{ name: 'DELETED', args: 'DELETED', expect: [103] },
	{ name: 'UNDELETED', args: 'UNDELETED', expect: [101, 102] },
	{ name: 'SINCE', args: 'SINCE 02-Nov-2026', expect: [102, 103] },
	{ name: 'BEFORE', args: 'BEFORE 02-Nov-2026', expect: [101] },
	{ name: 'UID 101:102', args: 'UID 101:102', expect: [101, 102] },
	{ name: 'CHARSET UTF-8 + UNSEEN', args: 'CHARSET UTF-8 UNSEEN', expect: [102, 103] },
	{ name: 'NOT SEEN', args: 'NOT SEEN', expect: [102, 103] },
];

// Desteklenmeyen ölçütler: sessizce yutulmamalı, BAD dönmeli ve sonuç kümesi
// hiç gönderilmemeli (istemci "hepsi" sanıp yanlış veri almasın).
const UNSUPPORTED_CASES = [
	{ name: 'KEYWORD', args: 'KEYWORD foo' },
	{ name: 'bilinmeyen HEADER alanı', args: 'HEADER "X-Test" "1"' },
	{ name: 'bilinmeyen anahtar', args: 'NOPE "x"' },
];

(async () => {
	const argv = process.argv.slice(2);
	const legacy = argv.includes('--legacy');
	const samplesIdx = argv.indexOf('--samples');
	const samplesPath = samplesIdx > -1 ? argv[samplesIdx + 1] : '';
	const { ImapSession } = loadServer(legacy);

	const results = [];
	const record = (name, ok, detail) => results.push({ name, ok, detail });

	// 1) COPY: kopyalama yapılmıyorsa OK değil NO dönmeli.
	{
		const { session, sent } = makeSession(ImapSession);
		await session.dispatch('T1', 'COPY', '101 "Sent"', false);
		const reply = sent.find(l => l.startsWith('T1 ')) || '';
		record('COPY returns NO', /^T1 NO\b/.test(reply), reply);
	}

	// 2) Desteklenen SEARCH ölçütleri gerçekten daraltmalı.
	for (const c of SEARCH_CASES) {
		const { session, sent } = makeSession(ImapSession);
		await session.handleSearch('T2', c.args, true);
		const got = searchIds(sent);
		const ok = got !== null && got.length === c.expect.length && c.expect.every(id => got.includes(id));
		record(`SEARCH ${c.name}`, ok, got === null ? '(SEARCH yanıtı yok)' : got.join(','));
	}

	// 3) Desteklenmeyen ölçüt BAD dönmeli, SEARCH yanıtı olmamalı.
	for (const c of UNSUPPORTED_CASES) {
		const { session, sent } = makeSession(ImapSession);
		await session.handleSearch('T3', c.args, true);
		const reply = sent.find(l => l.startsWith('T3 ')) || '';
		const ok = /^T3 BAD\b/.test(reply) && searchIds(sent) === null;
		record(`SEARCH unsupported ${c.name}`, ok, reply || '(yanıt yok)');
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath, results.map((r, i) => JSON.stringify({ i, ...r })).join('\n') + '\n');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`imap_command_honesty_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => {
	console.error('[bench] hata:', err.message);
	process.exit(1);
});
