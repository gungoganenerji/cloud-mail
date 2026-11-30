'use strict';

// E-005 ön kanıtı: IMAP oturumu istemciden gelen baytları sınırlıyor mu?
// Gerçek soket yolunu (start + 'data' olayı) sürer; handleLine'ı doğrudan
// çağırmak literal tespitini atlar, o yüzden yanıltıcı olur.
//
// Kullanım: node scratch/probe-imap-input-bound.js

const path = require('node:path');
const { ImapSession } = require(path.join(__dirname, '../mail-bridge/src/imap-server.js'));

function makeSession() {
	const handlers = {};
	const sent = [];
	const socket = {
		destroyed: false,
		on(evt, fn) { handlers[evt] = fn; },
		write(chunk) { sent.push(String(chunk)); return true; },
		end() {},
		destroy() { this.destroyed = true; },
	};
	const session = new ImapSession(socket, { cloudMailUrl: 'http://127.0.0.1:1', maxSyncEmails: 10 });
	session.start();
	return { session, sent, socket, feed: (buf) => handlers.data(Buffer.from(buf)) };
}

const results = [];
const record = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

(async () => {
	// 1) CRLF'siz dev satır: arabellek sınırsız büyümemeli.
	{
		const { session, sent, socket, feed } = makeSession();
		feed('A1 ' + 'x'.repeat(2 * 1024 * 1024));   // 2 MB, satır sonu yok
		await session.processing;
		const bounded = session.buffer.length <= 1024 * 1024;
		record('CRLF’siz dev satır sınırlanır', bounded || socket.destroyed,
			`buffer=${session.buffer.length} destroyed=${socket.destroyed} reply=${sent.join('').trim().slice(0, 50) || '(yok)'}`);
	}

	// 2) Aşırı büyük literal duyurusu: RAM'e alınmadan reddedilmeli.
	{
		const { session, sent, socket, feed } = makeSession();
		feed('A2 SEARCH CHARSET {900000000}\r\n');
		await session.processing;
		const refused = !(session.literalRemaining > 0) || socket.destroyed;
		record('aşırı literal reddedilir', refused,
			`literalRemaining=${session.literalRemaining} destroyed=${socket.destroyed} reply=${sent.join('').trim().slice(0, 50) || '(yok)'}`);
	}

	// 3) Makul boyutlu literal hâlâ çalışmalı (regresyon).
	{
		const { session, sent, feed } = makeSession();
		feed('A3 SEARCH CHARSET {5}\r\nUTF-8\r\n');
		await session.processing;
		const worked = session.literalRemaining === 0 && /A3 (OK|BAD)/.test(sent.join(''));
		record('makul literal işlenir', worked, `reply=${sent.join('').trim().split('\r\n').pop()}`);
	}

	// 4) APPEND dev gövdesi RAM'e alınmadan boşaltılmalı (mevcut davranış korunur).
	{
		const { session, sent, feed } = makeSession();
		feed('A4 APPEND "Sent" (\\Seen) {900000000}\r\n');
		await session.processing;
		const draining = session.appendDrainRemaining === 900000000 && session.literalChunks.length === 0;
		record('APPEND gövdesi RAM’e alınmaz', draining,
			`appendDrain=${session.appendDrainRemaining} chunks=${session.literalChunks.length}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`imap_input_bound_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
