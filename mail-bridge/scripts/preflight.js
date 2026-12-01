'use strict';

// Kurulum öncesi doğrulama (preflight).
// cloud-mail'inize bağlanıp köprünün ihtiyaç duyduğu her şeyi tek tek dener.
//
// Kullanım:
//   PREFLIGHT_EMAIL=ben@domaininiz.com PREFLIGHT_PASSWORD=... node scripts/preflight.js
//
// Gerekli: CLOUD_MAIL_URL (mail-bridge/.env dosyasından da okunur)

const { getConfig } = require('../src/config');
const { CloudMailClient } = require('../src/cloudmail-client');

const RESULT = { ok: 0, warn: 0, fail: 0 };

function pass(msg, detail) {
	RESULT.ok++;
	console.log(`✔ ${msg}${detail ? ` — ${detail}` : ''}`);
}

function warn(msg, detail) {
	RESULT.warn++;
	console.log(`▲ ${msg}${detail ? ` — ${detail}` : ''}`);
}

function fail(msg, detail) {
	RESULT.fail++;
	console.log(`✖ ${msg}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
	const config = getConfig();

	console.log('cloud-mail köprü ön kontrolü');
	console.log('─'.repeat(60));

	// 1) Yapılandırma
	if (!config.cloudMailUrl) {
		fail('CLOUD_MAIL_URL tanımlı değil');
		console.log('\nmail-bridge/.env dosyasına CLOUD_MAIL_URL ekleyin.');
		process.exit(1);
	}
	pass('CLOUD_MAIL_URL', config.cloudMailUrl);

	const email = (process.env.PREFLIGHT_EMAIL || '').trim();
	const password = process.env.PREFLIGHT_PASSWORD || '';

	if (!email || !password) {
		warn('PREFLIGHT_EMAIL / PREFLIGHT_PASSWORD verilmedi — giriş testleri atlandı');
	} else {
		const client = new CloudMailClient(config.cloudMailUrl, { maxSyncEmails: 10 });

		// 2) Giriş
		try {
			await client.login(email, password);
			pass('POST /api/login', 'token alındı');
		} catch (err) {
			fail('POST /api/login', err.message);
			console.log('\nE-posta/şifre hatalı ya da cloud-mail erişilemiyor.');
			process.exit(1);
		}

		// 3) Hesap listesi
		let account = null;
		try {
			account = await client.resolveAccount(email);
			pass('GET /api/account/list', `accountId=${account.accountId}, adres=${account.email}`);
		} catch (err) {
			fail('GET /api/account/list', err.message);
		}

		// 4) Gelen kutusu listesi
		if (account) {
			try {
				const inbox = await client.listEmails({ accountId: account.accountId, type: 0, allReceive: account.allReceive || 0 });
				pass('GET /api/email/list (INBOX)', `${inbox.length} mail`);
			} catch (err) {
				fail('GET /api/email/list (INBOX)', err.message);
			}

			// 5) Gönderilenler listesi
			try {
				const sent = await client.listEmails({ accountId: account.accountId, type: 1, allReceive: account.allReceive || 0 });
				pass('GET /api/email/list (Sent)', `${sent.length} mail`);
			} catch (err) {
				fail('GET /api/email/list (Sent)', err.message);
			}
		}

		// 6) Yanıt eşleştirme uç noktası (v3_7DB / byMessageId)
		try {
			const hit = await client.findByMessageId('<preflight-probe@invalid>');
			if (hit === null) {
				pass('GET /api/email/byMessageId', 'uç nokta mevcut (eşleşme yok = beklenen)');
			} else {
				pass('GET /api/email/byMessageId', 'uç nokta mevcut');
			}
		} catch (err) {
			if (err.status === 404) {
				warn('GET /api/email/byMessageId', 'uç nokta YOK — mail-worker güncel değil');
				console.log('   → mail-worker deploy edilmediyse yanıtlar konuşmaya bağlanmaz (çalışır ama thread oluşmaz).');
			} else {
				fail('GET /api/email/byMessageId', err.message);
			}
		}

		// 7) Okundu işaretleme uç noktası
		try {
			await client.markUnread([]);
			pass('PUT /api/email/unread', 'uç nokta mevcut');
		} catch (err) {
			if (err.status === 404) {
				warn('PUT /api/email/unread', 'uç nokta YOK — "okunmadı" işaretleme sunucuya yansımaz');
			} else {
				fail('PUT /api/email/unread', err.message);
			}
		}
	}

	// 8) Sertifika yapılandırması
	if (config.tlsCertPath && config.tlsKeyPath) {
		pass('TLS sertifikası', 'dosyadan okunacak');
	} else if (config.imapDomain && config.cfApiToken && config.acmeEmail) {
		pass('TLS sertifikası', `Let's Encrypt (DNS-01) → ${[config.imapDomain, config.smtpDomain].filter(Boolean).join(', ')}`);
	} else if (config.allowSelfSigned) {
		warn('TLS sertifikası', 'self-signed — Outlook mobil KABUL ETMEZ, sadece yerel test');
	} else {
		fail('TLS sertifikası', 'yapılandırılmamış');
	}

	// 9) Alan adları
	if (!config.imapDomain) fail('IMAP_DOMAIN tanımlı değil');
	else pass('IMAP_DOMAIN', config.imapDomain);
	if (!config.smtpDomain) warn('SMTP_DOMAIN tanımlı değil — giden mail köprüden geçmez');
	else pass('SMTP_DOMAIN', config.smtpDomain);

	console.log('─'.repeat(60));
	console.log(`Sonuç: ${RESULT.ok} başarılı, ${RESULT.warn} uyarı, ${RESULT.fail} hata`);

	if (RESULT.fail > 0) {
		console.log('\nKuruluma geçmeden önce hataları giderin.');
		process.exit(1);
	}
	if (RESULT.warn > 0) {
		console.log('\nUyarılar kurulumu engellemez, ancak bazı özellikler sınırlı çalışır.');
	}
	console.log('\nKöprü kuruluma hazır.');
}

main().catch((err) => {
	console.error('Beklenmeyen hata:', err);
	process.exit(1);
});
