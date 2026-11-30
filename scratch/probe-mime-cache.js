'use strict';

// E-022 ön kanıtı: mimeCache gerçekten 128 MB RAM bütçesine uyuyor mu?
//
// getMime() önbelleği girdi SAYISIYLA (20) sınırlıyor ama her girdi
// buildRawMime'ın izin verdiği 10 MB'a kadar ek taşıyor. 20 × ~10 MB ≈ 200 MB,
// yorumun iddia ettiği 128 MB bütçesinin çok üstünde.
//
// Kullanım: node scratch/probe-mime-cache.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

const ATT = Buffer.alloc(4 * 1024 * 1024, 0x41); // 4 MB, tek ek sınırı

function makeSession() {
	const socket = {
		destroyed: false, on() {}, write() { return true; },
		end() {}, destroy() { this.destroyed = true; }, setTimeout() { return this; },
	};
	const s = new ImapSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
	s.client.fetchAttachment = async () => ATT;
	return s;
}

const msg = (id) => ({
	emailId: id, unread: 1, createTime: '2026-11-30 12:00:00',
	subject: 'S' + id, sendEmail: 'a@b', name: 'A', toEmail: 'c@d', toName: 'C',
	text: 'hello', content: '<p>hello</p>',
	attList: [1, 2, 3].map(n => ({ attId: n, emailId: id, key: `attachments/${id}/${n}.bin`, filename: `f${n}.bin`, mimeType: 'application/octet-stream', size: ATT.length })),
});

(async () => {
	const s = makeSession();
	const results = [];

	// 25 mail → 20 önbellekte kalır, her biri 3×4 MB = 12 MB ek taşır.
	for (let i = 1; i <= 25; i++) {
		await s.getMime(msg(i));
	}

	const entries = Array.from(s.mimeCache.values());
	const sizes = await Promise.all(entries.map(p => p.then(m => m.raw.length)));
	const total = sizes.reduce((a, b) => a + b, 0);

	results.push({ name: 'önbellek girdi sayısı 20 ile sınırlı', ok: entries.length <= 20 });
	results.push({ name: 'önbellek toplam bayt 128 MB altında', ok: total <= 128 * 1024 * 1024 });

	for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}`);
	console.log(`  girdi=${entries.length} toplam=${(total / 1024 / 1024).toFixed(1)} MB`);

	const ok = results.filter(r => r.ok).length;
	console.log(`mime_cache_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
