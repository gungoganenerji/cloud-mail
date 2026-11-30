'use strict';

// Ölçüm tezgahı — E-020 (docs/experiments/E-020.md).
// Soru: hiç veri göndermeyen istemci bağlantıyı süresiz tutabiliyor mu?
//
// Ne IMAP ne SMTP oturumu soket üzerinde okuma zaman aşımı kuruyordu;
// index.js de server.setTimeout çağırmıyordu. TLS el sıkışmasını tamamlayıp
// tek bayt göndermeyen istemci bağlantıyı ve oturum nesnesini süresiz tutardı.
// IMAP'teki 60 sn'lik keepalive yalnızca IDLE'a girildikten SONRA kurulur.
//
// Kullanım:
//   node scripts/bench/bench-socket-idle.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const IDLE_MS = 5000;          // tezgahın yapılandırdığı değer
const KEEPALIVE_MS = 60000;    // IDLE keepalive aralığı (imap-server.js)

function load(legacy) {
	if (!legacy) {
		return {
			ImapSession: require(path.join(ROOT, 'mail-bridge/src/imap-server.js')).ImapSession,
			SmtpSession: require(path.join(ROOT, 'mail-bridge/src/smtp-server.js')).SmtpSession,
		};
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-idle-'));
	for (const name of ['imap-server', 'smtp-server', 'mime-builder', 'cloudmail-client']) {
		fs.writeFileSync(path.join(dir, `${name}.js`),
			execFileSync('git', ['show', `HEAD:mail-bridge/src/${name}.js`], {
				cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
			}));
	}
	return {
		ImapSession: require(path.join(dir, 'imap-server.js')).ImapSession,
		SmtpSession: require(path.join(dir, 'smtp-server.js')).SmtpSession,
	};
}

/** Sahte soket: yazılanları, dinleyicileri ve kurulan timer'ları toplar. */
function makeSocket() {
	const handlers = {};
	const sent = [];
	const timers = [];
	const socket = {
		destroyed: false,
		on(evt, fn) { handlers[evt] = fn; },
		write(chunk) { sent.push(String(chunk)); return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
		setEncoding() {},
		setTimeout(ms, cb) {
			timers.push({ ms, cb });
			// Node semantiği: setTimeout'in callback'i 'timeout' dinleyicisidir.
			if (typeof cb === 'function') handlers.timeout = cb;
			this.timeoutMs = ms;
			return this;
		},
	};
	return { socket, handlers, sent, timers };
}

const imapSession = (ImapSession, cfg) => {
	const s = makeSocket();
	const session = new ImapSession(s.socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 10, ...cfg });
	session.start();
	return { ...s, session };
};

const smtpSession = (SmtpSession, cfg) => {
	const s = makeSocket();
	const session = new SmtpSession(s.socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 10, ...cfg });
	session.start();
	return { ...s, session };
};

const results = [];

// ─── Vakalar (kapalı küme: iki oturum sınıfının soket yaşam döngüsü) ────────

const CASES = [
	{
		name: 'IMAP: bağlantıda okuma zaman aşımı kurulur',
		run({ ImapSession }) {
			const { timers } = imapSession(ImapSession, { socketIdleTimeoutMs: IDLE_MS });
			return timers.length > 0 && timers[0].ms === IDLE_MS;
		},
	},
	{
		name: 'SMTP: bağlantıda okuma zaman aşımı kurulur',
		run({ SmtpSession }) {
			const { timers } = smtpSession(SmtpSession, { socketIdleTimeoutMs: IDLE_MS });
			return timers.length > 0 && timers[0].ms === IDLE_MS;
		},
	},
	{
		name: 'IMAP: zaman aşımı → BYE + kapanır',
		run({ ImapSession }) {
			const { handlers, sent, socket } = imapSession(ImapSession, { socketIdleTimeoutMs: IDLE_MS });
			if (typeof handlers.timeout !== 'function') return false;
			handlers.timeout();
			return socket.destroyed && /\* BYE/.test(sent.join(''));
		},
	},
	{
		name: 'SMTP: zaman aşımı → 421 + kapanır',
		run({ SmtpSession }) {
			const { handlers, sent, socket } = smtpSession(SmtpSession, { socketIdleTimeoutMs: IDLE_MS });
			if (typeof handlers.timeout !== 'function') return false;
			handlers.timeout();
			return socket.destroyed && /421/.test(sent.join(''));
		},
	},
	{
		name: 'IMAP: süre yapılandırılabilir',
		run({ ImapSession }) {
			const { timers } = imapSession(ImapSession, { socketIdleTimeoutMs: 1234 });
			return timers.some(t => t.ms === 1234);
		},
	},
	{
		name: 'SMTP: süre yapılandırılabilir',
		run({ SmtpSession }) {
			const { timers } = smtpSession(SmtpSession, { socketIdleTimeoutMs: 1234 });
			return timers.some(t => t.ms === 1234);
		},
	},
	{
		// Uzun IDLE meşrudur: varsayılan zaman aşımı keepalive'dan uzun olmalı,
		// yoksa istemci IDLE'da düşürülür.
		name: 'IMAP: varsayılan zaman aşımı keepalive\'dan uzun',
		run({ ImapSession }) {
			const t = imapSession(ImapSession, {}).timers[0];
			return Boolean(t) && Number.isFinite(t.ms) && t.ms >= 120000 && t.ms > KEEPALIVE_MS;
		},
	},
	{
		name: 'SMTP: varsayılan zaman aşımı sonlu ve keepalive\'dan uzun',
		run({ SmtpSession }) {
			const t = smtpSession(SmtpSession, {}).timers[0];
			return Boolean(t) && Number.isFinite(t.ms) && t.ms >= 120000 && t.ms > KEEPALIVE_MS;
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const mods = load(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(mods));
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
	console.log(`socket_idle_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
