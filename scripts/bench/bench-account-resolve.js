'use strict';

// Ölçüm tezgahı — E-023 (docs/experiments/E-023.md).
// Soru: köprü giriş yapan kullanıcının DOĞRU hesabını mı seçiyor?
//
// resolveAccount(loginEmail) eşleşme bulamazsa accounts[0]'a düşüyordu ve
// listAccounts() /account/list'i tek sayfa (size=30) istiyordu. İki sessiz
// hata: 30 dışındaki hesap bulunamıyor; eşleşmeyen giriş ilk hesaba düşüyor.
// Sonuç: kullanıcı başka bir hesabın postasını görür/gönderir/siler.
//
// Kullanım:
//   node scripts/bench/bench-account-resolve.js [--samples <jsonl>] [--legacy]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function loadClient(legacy) {
	if (!legacy) return require(path.join(ROOT, 'mail-bridge/src/cloudmail-client.js')).CloudMailClient;

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-legacy-acct-'));
	fs.writeFileSync(path.join(dir, 'cloudmail-client.js'),
		execFileSync('git', ['show', 'HEAD:mail-bridge/src/cloudmail-client.js'], {
			cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		}));
	return require(path.join(dir, 'cloudmail-client.js')).CloudMailClient;
}

/** Sahte worker: imleç tabanlı /account/list (accountId > cursor, asc). */
function makeClient(CloudMailClient, allAccounts) {
	const c = new CloudMailClient('http://x', { maxSyncEmails: 10 });
	c.request = async (p, opts) => {
		if (p !== '/account/list') throw new Error('unexpected ' + p);
		const q = (opts && opts.query) || {};
		const size = Number(q.size || 30);
		const cursor = Number(q.accountId || 0);
		return [...allAccounts]
			.sort((a, b) => a.accountId - b.accountId)
			.filter(a => a.accountId > cursor)
			.slice(0, size);
	};
	return c;
}

const mk = (id, email) => ({ accountId: id, email, allReceive: 0 });

async function resolve(CloudMailClient, accounts, loginEmail) {
	try {
		return { value: await makeClient(CloudMailClient, accounts).resolveAccount(loginEmail) };
	} catch (err) {
		return { error: err };
	}
}

// ─── Vakalar (kapalı küme: resolveAccount + tek veri kaynağı listAccounts) ──

const CASES = [
	{
		name: '30 dışındaki hesap bulunur',
		async run(CloudMailClient) {
			const accounts = Array.from({ length: 35 }, (_, i) => mk(i + 1, `u${i + 1}@d.com`));
			const r = await resolve(CloudMailClient, accounts, 'u31@d.com');
			return Boolean(r.value && r.value.email === 'u31@d.com');
		},
	},
	{
		name: 'eşleşme yoksa sessizce başka hesap seçilmez',
		async run(CloudMailClient) {
			const r = await resolve(CloudMailClient, [mk(1, 'a@d.com'), mk(2, 'b@d.com')], 'yok@d.com');
			return Boolean(r.error) || r.value === null;
		},
	},
	{
		name: 'eşleşen hesap seçilir',
		async run(CloudMailClient) {
			const r = await resolve(CloudMailClient, [mk(1, 'a@d.com'), mk(2, 'b@d.com')], 'b@d.com');
			return Boolean(r.value && r.value.email === 'b@d.com');
		},
	},
	{
		name: 'tek hesap olsa da eşleşmeyen giriş sessiz seçilmez',
		async run(CloudMailClient) {
			const r = await resolve(CloudMailClient, [mk(1, 'a@d.com')], 'baska@d.com');
			return Boolean(r.error) || r.value === null;
		},
	},
	{
		// Büyük/küçük harf farkı eşleşmeyi bozmamalı (e-posta adresleri öyle).
		name: 'eşleşme büyük/küçük harf duyarsız',
		async run(CloudMailClient) {
			const r = await resolve(CloudMailClient, [mk(1, 'Ali@D.com'), mk(2, 'b@d.com')], 'ali@d.com');
			return Boolean(r.value && r.value.accountId === 1);
		},
	},
];

(async () => {
	const legacy = process.argv.includes('--legacy');
	const samplesIdx = process.argv.indexOf('--samples');
	const samplesPath = samplesIdx !== -1 ? process.argv[samplesIdx + 1] : null;

	const CloudMailClient = loadClient(legacy);

	const out = [];
	for (const c of CASES) {
		let ok = false;
		let detail = '';
		try {
			ok = Boolean(await c.run(CloudMailClient));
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
	console.log(`account_resolve_validity=${(ok / out.length).toFixed(2)} (${ok}/${out.length})`);
	process.exit(0);
})().catch(err => { console.error('[bench] hata:', err.stack); process.exit(1); });
