'use strict';

// Ölçüm tezgahı — E-024 (docs/experiments/E-024.md).
// Soru: MIME boundary'si regex metakarakterleri taşıyabiliyor mu?
//
// extractTextHtml, Content-Type'taki boundary'yi doğrudan
// new RegExp(boundary + '(?:--)?') içine koyuyordu. Boundary saldırganın
// gönderdiği başlıktan gelir: "(a+)+$" geri izlemeyi patlatıp TÜM köprüyü
// dondurur (Node tek iş parçacıklı).
//
// Kullanım:
//   node scripts/bench/bench-boundary-regex.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const REDOS_LIMIT_MS = 3000;

function loadSmtp(legacy) {
	if (!legacy) {
		const p = path.join(ROOT, 'mail-bridge/src/smtp-server.js');
		return { SmtpSession: require(p).SmtpSession, modulePath: p };
	}

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-smtp-'));
	for (const name of ['smtp-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	const p = path.join(dir, 'smtp-server.js');
	return { SmtpSession: require(p).SmtpSession, modulePath: p };
}

const TEXT_PART = 'Content-Type: text/plain; charset=utf-8\r\n\r\nGOVDE-METNI';

/** handleData'yı çalıştırır, /email/send gövdesini döner. */
async function send(SmtpSession, rawEmail) {
	const sent = [];
	const socket = {
		destroyed: false, on() {}, write(c) { sent.push(String(c)); return true; },
		end() {}, destroy() { this.destroyed = true; }, setTimeout() { return this; }, setEncoding() {},
	};
	const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.client.token = 'tok';
	s.account = { accountId: 1 };
	let payload = null;
	s.client.request = async (p, opts) => { if (p === '/email/send') payload = opts.body; return { emailId: 1 }; };
	s.client.findByMessageId = async () => null;
	s.send = (l) => sent.push(l + '\r\n');
	await s.handleData(rawEmail, { rcptTo: ['d@e.f'] });
	return payload;
}

const buildMail = (boundary, body) =>
	`From: a@b.c\r\nTo: d@e.f\r\nSubject: t\r\n`
	+ `Content-Type: multipart/mixed; boundary="${boundary}"\r\nMIME-Version: 1.0\r\n\r\n${body}`;

const singlePart = (b) => `--${b}\r\n${TEXT_PART}\r\n--${b}--\r\n`;

// ReDoS vakası ayrı süreçte koşar: kilitlenme ana süreci de kilitler.
function redosInChild(modulePath) {
	const script = path.join(os.tmpdir(), `cm-redos-${process.pid}.js`);
	fs.writeFileSync(script, `
'use strict';
const { SmtpSession } = require(${JSON.stringify(modulePath)});
const boundary = '(a+)+$';
const filler = '--' + 'a'.repeat(32) + '!\\r\\n';
const raw = 'From: a@b.c\\r\\nTo: d@e.f\\r\\nSubject: t\\r\\n'
  + 'Content-Type: multipart/mixed; boundary="' + boundary + '"\\r\\n\\r\\n' + filler.repeat(24);
const socket = { destroyed:false, on(){}, write(){return true;}, end(){}, destroy(){}, setTimeout(){return this;}, setEncoding(){} };
const s = new SmtpSession(socket, { cloudMailUrl:'http://x', maxSyncEmails:10 });
s.client.token='tok'; s.account={accountId:1};
s.client.request = async () => ({ emailId: 1 });
s.client.findByMessageId = async () => null;
s.handleData(raw, { rcptTo:['d@e.f'] }).then(() => process.exit(0)).catch(() => process.exit(0));
`);
	const r = spawnSync(process.execPath, [script], { timeout: REDOS_LIMIT_MS, stdio: 'ignore' });
	fs.unlinkSync(script);
	// Zaman aşımı → sinyal; kilitlenmediyse normal çıkış.
	return r.signal === null && r.status === 0;
}

// ─── Vakalar (kapalı küme: boundary'yi regex'e sokan tek çağrı yeri) ────────

const CASES = [
	{
		name: 'düz boundary doğru bölünür, artık sızmaz',
		async run(SmtpSession) {
			const p = await send(SmtpSession, buildMail('simple_boundary_1', singlePart('simple_boundary_1')));
			const text = String(p && p.text);
			return text.includes('GOVDE-METNI') && !text.includes('--simple_boundary_1');
		},
	},
	{
		name: '+ içeren boundary doğru bölünür, artık sızmaz',
		async run(SmtpSession) {
			const p = await send(SmtpSession, buildMail('a+b', singlePart('a+b')));
			const text = String(p && p.text);
			return text.includes('GOVDE-METNI') && !text.includes('--a+b');
		},
	},
	{
		name: '. içeren boundary doğru bölünür, artık sızmaz',
		async run(SmtpSession) {
			const p = await send(SmtpSession, buildMail('b.nd', singlePart('b.nd')));
			const text = String(p && p.text);
			return text.includes('GOVDE-METNI') && !text.includes('--b.nd');
		},
	},
	{
		name: '(a+)+$ boundary köprüyü kilitlemez',
		async run(_SmtpSession, modulePath) {
			return redosInChild(modulePath);
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const { SmtpSession, modulePath } = loadSmtp(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(SmtpSession, modulePath));
		} catch (err) {
			detail = err.message;
		}
		out.push({ name: c.name, ok });
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}${detail ? ' — ' + detail : ''}`);
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath,
			out.map((r, i) => JSON.stringify({ i, name: r.name, ok: r.ok })).join('\n') + '\n');
	}

	const ok = out.filter(r => r.ok).length;
	console.log(`boundary_regex_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
