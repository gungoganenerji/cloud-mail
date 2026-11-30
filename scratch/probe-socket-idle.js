'use strict';

// E-020 ön kanıtı: hiç veri göndermeyen istemci bağlantıyı süresiz tutabiliyor mu?
//
// Ne IMAP ne SMTP oturumunda soket düzeyinde boşta kalma zaman aşımı var;
// index.js `server.setTimeout` çağırmıyor. TLS el sıkışmasını tamamlayıp
// tek bayt göndermeyen bir istemci, bağlantıyı ve oturum nesnesini süresiz
// tutar. IMAP'teki 60 sn'lik keepalive yalnızca IDLE'a girildikten sonra
// kurulur — IDLE'dan önce hiçbir şey yok.
//
// Kullanım: node scratch/probe-socket-idle.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

/** Soketi kaydeder; üzerinde kurulan timer'ları yakalar. */
function makeSocket() {
	const timers = [];
	const handlers = {};
	const socket = {
		destroyed: false,
		on(evt, fn) { handlers[evt] = fn; },
		write() { return true; },
		end() { this.destroyed = true; },
		destroy() { this.destroyed = true; },
		setEncoding() {},
		setTimeout(ms, cb) { timers.push({ ms, cb }); return this; },
	};
	return { socket, timers, handlers };
}

(async () => {
	// 1) IMAP: bağlantı kurulduğunda bir okuma zaman aşımı kurulmalı.
	{
		const { socket, timers } = makeSocket();
		const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		s.start();
		rec('IMAP: bağlantıda okuma zaman aşımı kurulur',
			timers.length > 0, `timer=${timers.length}`);
	}

	// 2) SMTP: aynı.
	{
		const { socket, timers } = makeSocket();
		const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		s.start();
		rec('SMTP: bağlantıda okuma zaman aşımı kurulur',
			timers.length > 0, `timer=${timers.length}`);
	}

	// 3) IMAP: zaman aşımı tetiklenince bağlantı kapanmalı ve BYE gitmeli.
	{
		const { socket, timers } = makeSocket();
		const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		const sent = [];
		s.send = (l) => sent.push(l);
		s.start();
		const t = timers.find(x => x.ms > 0);
		if (t) t.cb();
		rec('IMAP: zaman aşımı → BYE + kapanır',
			socket.destroyed && /\* BYE/.test(sent.join('\n')),
			`destroyed=${socket.destroyed} sent=${JSON.stringify(sent.slice(-1))}`);
	}

	// 4) SMTP: aynı.
	{
		const { socket, timers } = makeSocket();
		const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		const sent = [];
		s.send = (l) => sent.push(l);
		s.start();
		const t = timers.find(x => x.ms > 0);
		if (t) t.cb();
		rec('SMTP: zaman aşımı → 421 + kapanır',
			socket.destroyed && /^421/.test((sent[sent.length - 1] || '')),
			`destroyed=${socket.destroyed} sent=${JSON.stringify(sent.slice(-1))}`);
	}

	// 5) IMAP: veri geldiğinde sayaç yenilenmeli (aktif istemci düşmemeli).
	{
		const { socket, timers, handlers } = makeSocket();
		const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		s.send = () => {};
		s.start();
		const before = timers.length;
		if (handlers.data) handlers.data(Buffer.from('A1 NOOP\r\n'));
		rec('IMAP: veri gelince sayaç yenilenir',
			timers.length > before, `timer ${before} → ${timers.length}`);
	}

	// 6) SMTP: aynı.
	{
		const { socket, timers, handlers } = makeSocket();
		const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		s.send = () => {};
		s.start();
		const before = timers.length;
		if (handlers.data) handlers.data('EHLO x\r\n');
		rec('SMTP: veri gelince sayaç yenilenir',
			timers.length > before, `timer ${before} → ${timers.length}`);
	}

	// 7) IMAP IDLE sırasında boşta kalma düşürmemeli (IDLE uzun süre meşru).
	{
		const { socket, timers } = makeSocket();
		const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
		s.send = () => {};
		s.state = 'SELECTED';
		s.selectedMailbox = { name: 'INBOX', type: 0 };
		s.loadFolderMessages = async () => [];
		const real = global.setInterval;
		global.setInterval = () => ({ unref() {}, ref() {} });
		try {
			s.start();
			// IDLE'a gir: idleTag set edilir, poll başlar.
			const idlePromise = s.handleLine('A1 IDLE');
			if (idlePromise && idlePromise.catch) idlePromise.catch(() => {});
			await new Promise(r => setTimeout(r, 5));
			const t = timers.find(x => x.ms > 0);
			if (t) t.cb();
			rec('IMAP IDLE: boşta kalma düşürmez',
				socket.destroyed === false && Boolean(s.idleTag),
				`destroyed=${socket.destroyed} idleTag=${s.idleTag}`);
		} finally {
			global.setInterval = real;
		}
	}

	// 8) Açıkça yapılandırılabilir olmalı.
	{
		const { socket, timers } = makeSocket();
		const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10, socketTimeoutMs: 1234 });
		s.start();
		rec('IMAP: süre yapılandırılabilir',
			timers.some(t => t.ms === 1234), JSON.stringify(timers.map(t => t.ms)));
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`socket_idle_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
