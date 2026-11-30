'use strict';

// Ölçüm tezgahı — E-005 (docs/experiments/E-005.md).
// Soru: IMAP oturumu istemciden gelen baytları sınırlıyor mu?
//
// Köprü 128 MB RAM bütçesi için tasarlandı (mimeCache sınırı) ve SMTP
// tarafında MAX_DATA_BYTES var; IMAP tarafında karşılığı yok. Sınırsız
// satır arabelleği ya da literal duyurusu tek bağlantıyla süreci OOM'a
// sürükleyebilir.
//
// Kümeler elle sayılmaz: istemci baytının oturum belleğine girdiği yollar
// imap-server.js'in consumeBuffer akışından türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-imap-input-bound.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function loadImapSession(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/imap-server.js'));

	// Düzeltme öncesi ağacı geçici bir dizine çıkar; imap-server kardeş
	// modülleri göreli yoldan çeker, bu yüzden üçü birlikte gerekir.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-imap-'));
	for (const name of ['imap-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return require(path.join(dir, 'imap-server.js'));
}

/** Sahte soket: yazılanları toplar, 'data' dinleyicisini dışarı verir. */
function makeSession(ImapSession) {
	const handlers = {};
	const sent = [];
	const socket = {
		destroyed: false,
		on(evt, fn) { handlers[evt] = fn; },
		write(chunk) { sent.push(String(chunk)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
		setTimeout() { return this; },   // E-020: gerçek net.Socket destekler
	};
	const session = new ImapSession(socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 10 });
	session.start();
	return {
		session,
		socket,
		feed: (buf) => handlers.data(Buffer.from(buf)),
		text: () => sent.join(''),
	};
}

// ─── Vakalar ────────────────────────────────────────────────────────────────
// Her vaka bağımsız oturum açar; deterministik, ağ yok.

const CASES = [
	{
		name: 'aşırı literal duyurusu reddedilir (RAM’e alınmaz)',
		async run(ImapSession) {
			const { session, feed, text, socket } = makeSession(ImapSession);
			feed('A1 LOGIN {900000000}\r\n');
			await session.processing;
			return (socket.destroyed || !(session.literalRemaining > 0)) && /BAD|BYE/.test(text());
		},
	},
	{
		name: 'CRLF’siz dev satır sınırlanır',
		async run(ImapSession) {
			const { session, feed, socket } = makeSession(ImapSession);
			feed('A2 ' + 'x'.repeat(2 * 1024 * 1024));
			await session.processing;
			return socket.destroyed || session.buffer.length <= 64 * 1024;
		},
	},
	{
		name: 'sınırın hemen altındaki literal kabul edilir',
		async run(ImapSession) {
			const { session, feed, text } = makeSession(ImapSession);
			feed('A3 LOGIN {4}\r\nuser\r\n');
			await session.processing;
			return /^\+/m.test(text()) && session.literalRemaining === 0;
		},
	},
	{
		name: 'sınırın hemen üstündeki literal reddedilir',
		async run(ImapSession) {
			const { session, feed, text, socket } = makeSession(ImapSession);
			feed('A4 LOGIN {1048577}\r\n');
			await session.processing;
			return (socket.destroyed || !(session.literalRemaining > 0)) && /BAD|BYE/.test(text());
		},
	},
	{
		name: 'APPEND gövdesi RAM’e alınmadan boşaltılır',
		async run(ImapSession) {
			const { session, feed } = makeSession(ImapSession);
			feed('A5 APPEND "Sent" (\\Seen) {900000000}\r\n');
			await session.processing;
			return session.appendDrainRemaining === 900000000 && session.literalChunks.length === 0;
		},
	},
	{
		name: 'APPEND dışı normal komut etkilenmez',
		async run(ImapSession) {
			const { session, feed, text } = makeSession(ImapSession);
			feed('A6 CAPABILITY\r\n');
			await session.processing;
			return /A6 OK CAPABILITY/.test(text());
		},
	},
	{
		name: 'uzun ama sınır içi komut satırı işlenir',
		async run(ImapSession) {
			const { session, feed, text } = makeSession(ImapSession);
			feed('A7 ' + 'SEARCH '.repeat(2000) + '\r\n');
			await session.processing;
			return /A7 (OK|NO|BAD)/.test(text()) && !/BYE/.test(text());
		},
	},
	{
		name: 'sınırı aşan satır bağlantıyı kapatır',
		async run(ImapSession) {
			const { session, feed, socket } = makeSession(ImapSession);
			feed('A8 ' + 'y'.repeat(256 * 1024) + '\r\n');
			await session.processing;
			return socket.destroyed && session.buffer.length === 0;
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
	console.log(`imap_input_bound_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
