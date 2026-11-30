'use strict';

// E-021 ön kanıtı: eşzamanlı bağlantı sayısı sınırsız mı?
//
// index.js `server.maxConnections` ayarlamıyor; oturumlar da bir sayaç
// tutmuyor. TLS el sıkışmasını tamamlayan her bağlantı bir ImapSession/
// SmtpSession nesnesi yaratıyor ve E-020'deki boşta kalma süresine kadar
// bellekte kalıyor. E-020 süreyi sınırladı; adet sınırı yok.
//
// Kullanım: node scratch/probe-conn-limit.js

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'mail-bridge/src/index.js'), 'utf8');
const cfg = fs.readFileSync(path.join(ROOT, 'mail-bridge/src/config.js'), 'utf8');

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

// 1) index.js bir bağlantı sınırı kuruyor mu?
rec('index.js bağlantı sınırı kurar',
	/maxConnections|MAX_CONNECTIONS|activeConnections/.test(src),
	`matches=${JSON.stringify((src.match(/maxConnections|MAX_CONNECTIONS|activeConnections/g) || []))}`);

// 2) config böyle bir değer üretiyor mu?
rec('config bağlantı sınırı üretir',
	/maxConnections|MAX_CONNECTIONS/.test(cfg), 'yok');

// 3) Oturum sınıfları eşzamanlılık sayacı tutuyor mu?
const imap = fs.readFileSync(path.join(ROOT, 'mail-bridge/src/imap-server.js'), 'utf8');
const smtp = fs.readFileSync(path.join(ROOT, 'mail-bridge/src/smtp-server.js'), 'utf8');
rec('oturumlar ortak sayaç kullanır',
	/activeSessions|sessionCount/.test(imap) && /activeSessions|sessionCount/.test(smtp), 'yok');

const ok = results.filter(r => r.ok).length;
console.log(`conn_limit_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
