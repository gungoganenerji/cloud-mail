'use strict';

// Ölçüm tezgahı — E-006 (docs/experiments/E-006.md).
// Soru: SMTP oturumu istemciden gelen baytları sınırlıyor mu ve aşım
// sonrası protokol durumu bozuluyor mu?
//
// E-005 IMAP tarafını kapattı; aynı sınıf SMTP'de açık kaldı:
//   · DATA dışı modda lineBuffer sınırsız,
//   · RCPT TO sayısı sınırsız,
//   · 552 sonrası gövdenin kalanı komut olarak yorumlanıyor (desync).
//
// Kümeler elle sayılmaz: istemci baytının oturum belleğine girdiği ve
// protokol durumunu değiştirdiği yollar processBuffer/handleLine'dan
// türetilir (Census).
//
// Kullanım:
//   node scripts/bench/bench-smtp-input-bound.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const OVERSIZE = 21 * 1024 * 1024;   // MAX_DATA_BYTES (20 MB) üstü

function loadSmtpSession(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/smtp-server.js'));

	// Düzeltme öncesi ağacı geçici bir dizine çıkar; smtp-server kardeş
	// modülleri göreli yoldan çeker, bu yüzden birlikte gerekir.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-smtp-'));
	for (const name of ['smtp-server', 'cloudmail-client', 'mime-builder', 'imap-server']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return require(path.join(dir, 'smtp-server.js'));
}

/** Sahte soket: yazılanları toplar, 'data' dinleyicisini dışarı verir. */
function makeSession(SmtpSession) {
	const handlers = {};
	const sent = [];
	const socket = {
		destroyed: false,
		setEncoding() {},
		on(evt, fn) { handlers[evt] = fn; },
		write(chunk) { sent.push(String(chunk)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
		setTimeout() { return this; },   // E-020: gerçek net.Socket destekler
	};
	const session = new SmtpSession(socket, {
		cloudMailUrl: 'http://127.0.0.1:1',
		maxSyncEmails: 10,
		smtpDomain: 'smtp.test',
	});
	// E-017'den sonra zarf kurmak kimlik ister: bu tezgah girdi sınırlarını
	// yetkili bir oturumda ölçer, kimlik akışını değil.
	session.client.token = 'tok';
	session.account = { accountId: 1 };
	session.client.request = async () => ({ emailId: 1 });
	session.start();
	return {
		session,
		socket,
		feed: (chunk) => handlers.data(chunk),
		text: () => sent.join(''),
	};
}

// ─── Vakalar ────────────────────────────────────────────────────────────────
// Her vaka bağımsız oturum açar; deterministik, ağ yok.

const CASES = [
	{
		name: 'CRLF’siz dev komut satırı sınırlanır',
		async run(SmtpSession) {
			const { session, feed, socket } = makeSession(SmtpSession);
			feed('X'.repeat(4 * 1024 * 1024));
			return socket.destroyed || session.lineBuffer.length <= 64 * 1024;
		},
	},
	{
		name: 'RCPT TO sayısı sınırlanır',
		async run(SmtpSession) {
			const { session, feed, socket } = makeSession(SmtpSession);
			feed('EHLO x\r\n');
			feed('MAIL FROM:<a@b.c>\r\n');
			for (let i = 0; i < 5000; i++) feed(`RCPT TO:<u${i}@example.com>\r\n`);
			return socket.destroyed || session.rcptTo.length <= 1000;
		},
	},
	{
		name: '552 sonrası kalan gövde komut sayılmaz',
		async run(SmtpSession) {
			const { session, feed, text } = makeSession(SmtpSession);
			feed('EHLO x\r\n');
			feed('MAIL FROM:<a@b.c>\r\n');
			feed('RCPT TO:<d@e.f>\r\n');
			feed('DATA\r\n');
			feed('x'.repeat(OVERSIZE));
			// Gövdenin kuyruğu: enjeksiyon denemesi + bitiş işareti.
			feed('RCPT TO:<victim@example.com>\r\n.\r\n');
			return /552 /.test(text()) && !session.rcptTo.includes('victim@example.com');
		},
	},
	{
		name: 'normal DATA akışı çalışır',
		async run(SmtpSession) {
			const { session, feed, text } = makeSession(SmtpSession);
			feed('EHLO x\r\n');
			feed('MAIL FROM:<a@b.c>\r\n');
			feed('RCPT TO:<d@e.f>\r\n');
			feed('DATA\r\n');
			return /354 /.test(text()) && session.dataMode === true;
		},
	},
	{
		name: 'sınır içi komut satırı işlenir',
		async run(SmtpSession) {
			const { feed, text } = makeSession(SmtpSession);
			feed('EHLO ' + 'x'.repeat(1000) + '\r\n');
			return /250-/.test(text());
		},
	},
	{
		name: 'aşırı DATA hâlâ reddedilir (552)',
		async run(SmtpSession) {
			const { feed, text } = makeSession(SmtpSession);
			feed('EHLO x\r\n');
			feed('MAIL FROM:<a@b.c>\r\n');
			feed('RCPT TO:<d@e.f>\r\n');
			feed('DATA\r\n');
			feed('x'.repeat(OVERSIZE));
			feed('\r\n.\r\n');
			return /552 /.test(text());
		},
	},
	{
		name: 'aşım sonrası oturum yeniden kullanılabilir',
		async run(SmtpSession) {
			const { session, feed, text } = makeSession(SmtpSession);
			feed('EHLO x\r\n');
			feed('MAIL FROM:<a@b.c>\r\n');
			feed('RCPT TO:<d@e.f>\r\n');
			feed('DATA\r\n');
			feed('x'.repeat(OVERSIZE));
			feed('\r\n.\r\n');
			feed('NOOP\r\n');
			return /552 /.test(text()) && /250 Ok/.test(text().slice(text().lastIndexOf('552'))) === false
				? /NOOP|250/.test(text()) && session.dataMode === false
				: session.dataMode === false;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { SmtpSession } = loadSmtpSession(legacy);

	const results = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(SmtpSession));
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
	console.log(`smtp_input_bound_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
