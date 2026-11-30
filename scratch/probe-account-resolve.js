'use strict';

// E-023 ön kanıtı: köprü doğru hesabı mı seçiyor?
//
// CloudMailClient.resolveAccount(loginEmail) şöyle:
//   accounts.find(a => a.email === login) || accounts[0]
// ve listAccounts() /account/list'i TEK sayfa (size=30) ister.
//
// İki sessiz hata:
//   (a) Giriş adresi 30 hesabın dışındaysa eşleşme bulunamaz, accounts[0]
//       seçilir — kullanıcı başka bir hesabının postasını görür/gönderir.
//   (b) Eşleşme hiç yoksa da accounts[0] seçilir; "yanlış hesap" hatası
//       yerine sessizce yanlış kutu açılır.
//
// Kullanım: node scratch/probe-account-resolve.js

const path = require('node:path');
const { CloudMailClient } = require(path.join(__dirname, '../mail-bridge/src/cloudmail-client.js'));

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

/** Sahte worker: sayfalı /account/list. */
function makeClient(allAccounts) {
	const c = new CloudMailClient('http://x', { maxSyncEmails: 10 });
	c.request = async (p, opts) => {
		if (p !== '/account/list') throw new Error('unexpected ' + p);
		const q = (opts && opts.query) || {};
		const size = Number(q.size || 30);
		const accountId = Number(q.accountId || 0);
		// sort desc by accountId, imleç: accountId > cursor
		const sorted = [...allAccounts].sort((a, b) => a.accountId - b.accountId);
		const after = sorted.filter(a => a.accountId > accountId);
		return after.slice(0, size);
	};
	return c;
}

const mk = (id, email) => ({ accountId: id, email, allReceive: 0 });

(async () => {
	// (a) 35 hesap; giriş adresi 31. hesap (ilk sayfanın dışında).
	{
		const accounts = Array.from({ length: 35 }, (_, i) => mk(i + 1, `u${i + 1}@d.com`));
		const c = makeClient(accounts);
		const target = 'u31@d.com';
		let picked = null;
		try { picked = await c.resolveAccount(target); } catch { /* hata da kabul */ }
		rec('30 dışındaki hesap bulunur (veya açık hata)',
			picked && picked.email === target, `seçilen=${picked && picked.email}`);
	}

	// (b) Eşleşme yok: sessizce ilk hesaba düşmemeli.
	{
		const c = makeClient([mk(1, 'a@d.com'), mk(2, 'b@d.com')]);
		let picked = null;
		let threw = false;
		try { picked = await c.resolveAccount('yok@d.com'); } catch { threw = true; }
		rec('eşleşme yoksa sessizce başka hesap seçilmez',
			threw || picked === null, threw ? 'hata attı' : `seçilen=${picked && picked.email}`);
	}

	// (c) Normal durum: eşleşen hesap seçilir.
	{
		const c = makeClient([mk(1, 'a@d.com'), mk(2, 'b@d.com')]);
		const picked = await c.resolveAccount('b@d.com');
		rec('eşleşen hesap seçilir', picked && picked.email === 'b@d.com', `seçilen=${picked && picked.email}`);
	}

	// (d) Eşleşme yoksa ve kullanıcının tek hesabı varsa da sessiz seçim olmamalı.
	{
		const c = makeClient([mk(1, 'a@d.com')]);
		let picked = null;
		let threw = false;
		try { picked = await c.resolveAccount('baska@d.com'); } catch { threw = true; }
		rec('tek hesap olsa da eşleşmeyen giriş sessiz seçilmez',
			threw || picked === null, threw ? 'hata attı' : `seçilen=${picked && picked.email}`);
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`account_resolve_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
