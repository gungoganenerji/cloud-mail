// VPS'te çalıştırılır: köprünün yaptığı çağrıyı birebir tekrarlar.
// Kullanım: PE=email PP=pass node /tmp/probe.js
const { CloudMailClient } = require('/opt/cloud-mail-bridge/src/cloudmail-client');

const BASE = process.env.CM_URL || 'https://cloud-mail.gigl.workers.dev';
const email = process.env.PE;
const pass = process.env.PP;

(async () => {
	const c = new CloudMailClient(BASE, { maxSyncEmails: 3 });
	await c.login(email, pass);
	console.log('login OK');

	const acc = await c.resolveAccount(email);
	console.log('account:', acc.accountId, acc.email, 'allReceive=', acc.allReceive);

	for (const t of [0, 1]) {
		for (const full of [1, 0]) {
			try {
				const r = await c.request('/email/list', {
					query: {
						accountId: acc.accountId, type: t, allReceive: acc.allReceive || 0,
						emailId: 0, size: 3, timeSort: 0, full,
					},
				});
				console.log(`type=${t} full=${full} -> OK list=${r.list?.length} total=${r.total}`);
			} catch (e) {
				console.log(`type=${t} full=${full} -> HATA: ${e.message} (status=${e.status})`);
			}
		}
	}
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
