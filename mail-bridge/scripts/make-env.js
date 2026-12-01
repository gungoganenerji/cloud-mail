'use strict';

// Clever Cloud için .env üretici.
// Kullanım:
//   node scripts/make-env.js <cloud-mail-url> <imap-domain> <smtp-domain> [cf-token] [acme-email]
// Örnek:
//   node scripts/make-env.js https://mail.yunusgungor.com imap.yunusgungor.com smtp.yunusgungor.com

const fs = require('fs');
const path = require('path');

const [, , cloudMailUrl, imapDomain, smtpDomain, cfToken, acmeEmail] = process.argv;

if (!cloudMailUrl || !imapDomain || !smtpDomain) {
	console.error('Kullanım: node scripts/make-env.js <cloud-mail-url> <imap-domain> <smtp-domain> [cf-token] [acme-email]');
	process.exit(1);
}

const target = path.resolve(__dirname, '..', '.env');

const lines = [
	'# ── Clever Cloud / ayrı port modu ─────────────────────────────────',
	`CLOUD_MAIL_URL=${cloudMailUrl.replace(/\/+$/, '')}`,
	'',
	'# Clever TCP redirection bu portlara yönlendirilecek',
	'IMAP_PORT=4040',
	'SMTP_PORT=4041',
	'HOST=0.0.0.0',
	'',
	'# Clever Cloud dagitim sirasinda 8080\'de HTTP saglik kontrolu yapar (ZORUNLU)',
	'HEALTH_PORT=8080',
	'',
	'# ── Alan adlari ve sertifika ──────────────────────────────────────',
	`IMAP_DOMAIN=${imapDomain}`,
	`SMTP_DOMAIN=${smtpDomain}`,
	`CF_API_TOKEN=${cfToken || ''}`,
	`ACME_EMAIL=${acmeEmail || `admin@${imapDomain.split('.').slice(-2).join('.')}`}`,
	'CERT_DIR=./certs',
	'',
	'# ── Kaynak limitleri (pico 256 MB icin muhafazakar) ───────────────',
	'MAX_SYNC_EMAILS=100',
	'CACHE_TTL_SECONDS=20',
	'IDLE_POLL_SECONDS=30',
	'MAX_CONNECTIONS=50',
	'',
];

fs.writeFileSync(target, lines.join('\n'), 'utf8');
console.log(`✔ .env yazıldı: ${target}`);
console.log('');
console.log('Sonraki adım:');
console.log('  npm run preflight        # canlı cloud-mail bağlantısını doğrula');
console.log('  npm start                # köprüyü başlat');
console.log('');
if (!cfToken) {
	console.log('⚠ CF_API_TOKEN boş — Let\'s Encrypt sertifikası alınamaz.');
	console.log('  Cloudflare → My Profile → API Tokens → Create Token → "Edit zone DNS"');
}
