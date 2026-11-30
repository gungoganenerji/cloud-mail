'use strict';

// Ölçüm tezgahı — E-004 (docs/experiments/E-004.md).
// Soru: köprünün çağırdığı her REST ucu worker'da tanımlı mı, ve iki taraf
// aynı zarfı / kimlik doğrulama başlığını mı bekliyor?
//
// Kümeler elle sayılmaz: köprü yolları kaynaktan, worker rotaları api/
// dosyalarından taranır (Census).
//
// Kullanım:
//   node scripts/bench/bench-bridge-contract.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function readTree(legacy) {
	const read = (rel) => {
		if (!legacy) {
			return fs.readFileSync(path.join(ROOT, rel), 'utf8');
		}
		return execFileSync('git', ['show', `HEAD:${rel}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
	};
	return read;
}

// Köprünün çağırdığı yollar: client.request('<yol>' ve client.request(`<yol>`
function bridgePaths(read) {
	const files = [
		'mail-bridge/src/cloudmail-client.js',
		'mail-bridge/src/smtp-server.js',
	];
	const found = new Set();
	for (const file of files) {
		const source = read(file);
		for (const m of source.matchAll(/request\(\s*[`'"](\/[a-zA-Z0-9/_-]+)[`'"]/g)) {
			found.add(m[1]);
		}
	}
	return [...found].sort();
}

// Worker'ın tanımladığı rotalar: app.<metot>('<yol>'
function workerRoutes(read, legacy) {
	const dir = path.join(ROOT, 'mail-worker', 'src', 'api');
	const files = legacy
		? execFileSync('git', ['ls-tree', '--name-only', 'HEAD', 'mail-worker/src/api/'], { encoding: 'utf8' })
			.split('\n').map(l => l.trim()).filter(Boolean)
		: fs.readdirSync(dir).filter(f => f.endsWith('.js')).map(f => `mail-worker/src/api/${f}`);

	const found = new Set();
	for (const file of files) {
		const source = read(file);
		for (const m of source.matchAll(/app\.(get|post|put|delete|patch)\(\s*['"](\/[a-zA-Z0-9/_:*-]+)['"]/g)) {
			found.add(m[2]);
		}
	}
	return [...found].sort();
}

// Worker'ın kimlik doğrulama başlığı ve yanıt zarfı.
function workerAuthAndEnvelope(read) {
	const constants = read('mail-worker/src/const/constant.js');
	const tokenHeader = (constants.match(/TOKEN_HEADER:\s*['"]([^'"]+)['"]/) || [])[1] || '';
	const result = read('mail-worker/src/model/result.js');
	const okShape = /code\s*:\s*200/.test(result) && /\bdata\b/.test(result);
	return { tokenHeader, okShape };
}

// Köprünün gönderdiği kimlik doğrulama başlığı ve beklediği zarf.
function bridgeAuthAndEnvelope(read) {
	const client = read('mail-bridge/src/cloudmail-client.js');
	const header = (client.match(/headers\['([A-Za-z-]+)'\]\s*=\s*this\.token/) || [])[1] || '';
	const expectsCode = /json\.code\s*!==\s*200/.test(client) && /json\.data/.test(client);
	return { header, expectsCode };
}

// /api öneki: worker, köprünün istediği gibi mi bağlanıyor?
function apiPrefixMatches(read) {
	const client = read('mail-bridge/src/cloudmail-client.js');
	const worker = read('mail-worker/src/index.js');
	return {
		bridge: (client.match(/this\.baseUrl\s*\+\s*['"](\/api)['"]/) || [])[1] || '',
		worker: /url\.pathname\.replace\('\/api',\s*''\)/.test(worker) ? '/api' : '',
	};
}

(async () => {
	const argv = process.argv.slice(2);
	const legacy = argv.includes('--legacy');
	const samplesIdx = argv.indexOf('--samples');
	const samplesPath = samplesIdx > -1 ? argv[samplesIdx + 1] : '';
	const read = readTree(legacy);

	const calls = bridgePaths(read);
	const routes = workerRoutes(read, legacy);
	const results = [];

	for (const callPath of calls) {
		const exact = routes.includes(callPath);
		// /oss/* gibi joker rotalar da kapsar.
		const wildcard = routes.some(r => r.endsWith('/*') && callPath.startsWith(r.slice(0, -1)));
		results.push({ check: `route ${callPath}`, ok: exact || wildcard, detail: exact ? 'exact' : (wildcard ? 'wildcard' : 'missing') });
	}

	const bridge = bridgeAuthAndEnvelope(read);
	const worker = workerAuthAndEnvelope(read);
	results.push({
		check: 'auth header matches',
		ok: Boolean(bridge.header) && bridge.header === worker.tokenHeader,
		detail: `${bridge.header || '(yok)'} vs ${worker.tokenHeader || '(yok)'}`,
	});
	results.push({
		check: 'response envelope matches',
		ok: bridge.expectsCode && worker.okShape,
		detail: `bridge expects code===200+data: ${bridge.expectsCode}, worker returns it: ${worker.okShape}`,
	});

	const prefix = apiPrefixMatches(read);
	results.push({
		check: '/api prefix matches',
		ok: Boolean(prefix.bridge) && prefix.bridge === prefix.worker,
		detail: `${prefix.bridge || '(yok)'} vs ${prefix.worker || '(yok)'}`,
	});

	// Sözleşme belgesi: iki tarafın anlaşmasının yazılı olduğu tek yer.
	const docRel = 'docs/development/bridge-worker-contract.md';
	let docOk = false;
	try {
		const doc = read(docRel);
		docOk = calls.every(p => doc.includes(p)) && doc.includes('Content-ID') && doc.includes('token');
	} catch {
		docOk = false;
	}
	results.push({ check: 'contract document names every endpoint', ok: docOk, detail: docOk ? 'ok' : 'eksik ya da yok' });

	if (samplesPath) {
		fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
		fs.writeFileSync(samplesPath, results.map((r, i) => JSON.stringify({ i, ...r })).join('\n') + '\n');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`bridge_worker_contract_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => {
	console.error('[bench] hata:', err.message);
	process.exit(1);
});
