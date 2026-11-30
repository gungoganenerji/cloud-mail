'use strict';

// Ölçüm tezgahı — E-001 (docs/experiments/E-001.md).
// Soru: köprünün ürettiği MIME'de görsel adresleri, mail istemcisinin
// çözebileceği biçimde mi? Girdi kümesi cloud-mail'in görsel üreticilerinden
// (imgReplace ve proxy-service) türetilmiş yedi biçimdir; elle sayılmadı.
//
// Kullanım:
//   node scripts/bench/bench-inline-images.js [--samples <jsonl>] [--legacy]
// --legacy, git HEAD'deki düzeltme öncesi mime-builder.js'i geçici dizine
// çıkarıp aynı vakaları onun üzerinde çalıştırır (kontrol / rule 7).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BASE_URL = 'https://mail.example.com';

const CASES = [
	{ name: 'imgReplace {{domain}} biçimi', src: '{{domain}}/attachments/abc/logo.png', expect: `${BASE_URL}/attachments/abc/logo.png` },
	{ name: 'köke göreli /attachments', src: '/attachments/abc/logo.png', expect: `${BASE_URL}/attachments/abc/logo.png` },
	{ name: 'köke göreli /oss', src: '/oss/attachments/abc/logo.png', expect: `${BASE_URL}/oss/attachments/abc/logo.png` },
	{ name: 'proxy sarılmış harici görsel', src: '/proxy?url=https%3A%2F%2Fcdn.example.com%2Fa.png&exp=1&sig=x', expect: 'https://cdn.example.com/a.png' },
	{ name: 'mutlak harici', src: 'https://cdn.example.com/b.png', expect: 'https://cdn.example.com/b.png' },
	{ name: 'cid referansı', src: 'cid:inline1', expect: 'cid:inline1' },
	{ name: 'data URI', src: 'data:image/png;base64,AAAA', expect: 'data:image/png;base64,AAAA' },
];

function loadBuilder(legacy) {
	if (!legacy) {
		return require('../../mail-bridge/src/mime-builder');
	}
	const source = execFileSync('git', ['show', 'HEAD:mail-bridge/src/mime-builder.js'], {
		encoding: 'utf8',
		maxBuffer: 4 * 1024 * 1024,
	});
	const file = path.join(os.tmpdir(), `cm-legacy-mime-builder-${process.pid}.js`);
	fs.writeFileSync(file, source);
	return require(file);
}

function emailWith(src) {
	return {
		emailId: 1,
		sendEmail: 'alice@example.com',
		name: 'Alice',
		recipient: JSON.stringify([{ address: 'me@example.com', name: 'Me' }]),
		subject: 'Görsel testi',
		text: 'gövde',
		content: `<p>gövde</p><img src="${src}">`,
		createTime: '2026-11-30 12:00:00',
		messageId: '<m1@example.com>',
		attList: [],
	};
}

function firstImageSrc(built) {
	const part = built.htmlPartRaw || built.bodyRaw;
	const html = Buffer.from(part.toString('utf8').replace(/\r\n/g, ''), 'base64').toString('utf8');
	const m = html.match(/<img\b[^>]*\bsrc\s*=\s*"([^"]*)"/i);
	return m ? m[1] : '';
}

(async () => {
	const argv = process.argv.slice(2);
	const legacy = argv.includes('--legacy');
	const samplesIdx = argv.indexOf('--samples');
	const samplesPath = samplesIdx > -1 ? argv[samplesIdx + 1] : '';
	const builder = loadBuilder(legacy);

	let ok = 0;
	const lines = [];
	for (let i = 0; i < CASES.length; i++) {
		const c = CASES[i];
		const built = await builder.buildRawMime(emailWith(c.src), null, BASE_URL);
		const got = firstImageSrc(built);
		const pass = got === c.expect;
		if (pass) ok++;
		lines.push(JSON.stringify({ i, case: c.name, src: c.src, got, expected: c.expect, ok: pass }));
	}

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath, lines.join('\n') + '\n');
	}

	const rate = ok / CASES.length;
	console.log(`inline_image_contract_validity=${rate.toFixed(2)} (${ok}/${CASES.length})`);
})().catch(err => {
	console.error('[bench] hata:', err.message);
	process.exit(1);
});
