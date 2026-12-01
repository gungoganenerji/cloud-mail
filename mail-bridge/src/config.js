'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Lightweight .env loader (avoids extra npm dependencies).
 * Existing process.env values take precedence over .env file entries.
 */
function loadDotEnv(envPath) {
	if (!fs.existsSync(envPath)) return;
	const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const eqIdx = line.indexOf('=');
		if (eqIdx === -1) continue;
		const key = line.slice(0, eqIdx).trim();
		let val = line.slice(eqIdx + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			val = val.slice(1, -1);
		}
		if (process.env[key] === undefined) {
			process.env[key] = val;
		}
	}
}

loadDotEnv(path.resolve(__dirname, '..', '.env'));

/**
 * Sertifika dizinini çözer.
 * Mutlak yol verilirse aynen kullanılır. Göreli yol verilirse paket köküne
 * (mail-bridge/) göre çözülür — böylece systemd WorkingDirectory değişse bile
 * sertifikalar aynı yerde kalır ve her açılışta yeniden istenmez.
 */
function resolveCertDir() {
	const raw = (process.env.CERT_DIR || './certs').trim();
	if (path.isAbsolute(raw)) return raw;
	return path.resolve(__dirname, '..', raw);
}

/**
 * Sağlık uç noktası portunu belirler.
 * Clever Cloud gibi PaaS'lar portu PORT ile bildirir; onu HEALTH_PORT'tan
 * sonra, 8080'den önce değerlendiririz. HEALTH_PORT=0 açıkça kapatır.
 */
function resolveHealthPort() {
	const explicit = process.env.HEALTH_PORT;
	if (explicit !== undefined && String(explicit).trim() !== '') {
		const n = Number(explicit);
		return Number.isNaN(n) ? 8080 : n;
	}
	const fromPlatform = Number(process.env.PORT);
	if (!Number.isNaN(fromPlatform) && fromPlatform > 0) return fromPlatform;
	return 8080;
}

function getConfig() {
	const cloudMailUrl = (process.env.CLOUD_MAIL_URL || '').replace(/\/+$/, '');
	const port = Number(process.env.SERVER_PORT || process.env.PORT || 1993);
	const host = process.env.HOST || '0.0.0.0';

	// Ayrı port modu (VPS / serv00): SNI hilesine gerek kalmadan IMAP ve SMTP
	// kendi portlarında dinler. Tanımlıysa SERVER_PORT yok sayılır.
	const imapPortRaw = (process.env.IMAP_PORT || '').trim();
	const smtpPortRaw = (process.env.SMTP_PORT || '').trim();
	const imapPort = imapPortRaw ? Number(imapPortRaw) : null;
	const smtpPort = smtpPortRaw ? Number(smtpPortRaw) : null;
	const separatePorts = imapPort !== null || smtpPort !== null;

	return {
		cloudMailUrl,
		port,
		host,
		// Ayrı port modu
		separatePorts,
		imapPort,
		smtpPort,
		imapDomain: (process.env.IMAP_DOMAIN || '').trim(),
		smtpDomain: (process.env.SMTP_DOMAIN || '').trim(),
		cfApiToken: (process.env.CF_API_TOKEN || '').trim(),
		acmeEmail: (process.env.ACME_EMAIL || '').trim(),
		// Sertifika dizini: göreli yol CWD'ye bağlı kalmasın diye __dirname'e
		// göre çözülür. systemd'de WorkingDirectory değişse bile aynı yere yazar.
		certDir: resolveCertDir(),
		tlsCertPath: (process.env.TLS_CERT_PATH || '').trim(),
		tlsKeyPath: (process.env.TLS_KEY_PATH || '').trim(),
		allowSelfSigned: process.env.ALLOW_SELF_SIGNED === 'true',
		maxSyncEmails: Math.max(10, Math.min(500, Number(process.env.MAX_SYNC_EMAILS || 100))),
		cacheTtlMs: Math.max(5, Number(process.env.CACHE_TTL_SECONDS || 20)) * 1000,
		idlePollSeconds: Math.max(15, Number(process.env.IDLE_POLL_SECONDS || 30)),
		// Boşta kalan bağlantıyı düşür (E-020). IDLE keepalive'ı 60 sn olduğu
		// için varsayılan ondan uzun; aksi hâlde meşru IDLE oturumu düşer.
		socketIdleTimeoutMs: Math.max(120000, Number(process.env.SOCKET_IDLE_TIMEOUT_SECONDS || 300) * 1000),
		// E-021: tek TLS portunda eşzamanlı bağlantı tavanı (IMAP+SMTP ortak).
		maxConnections: Math.max(1, Number(process.env.MAX_CONNECTIONS || 200)),
		// HTTP health endpoint. Clever Cloud gibi platformlar dağıtım sırasında
		// HTTP sağlık kontrolü bekler ve portu PORT değişkeniyle bildirir.
		// Öncelik: HEALTH_PORT > PORT > 8080. HEALTH_PORT=0 → kapalı.
		healthPort: resolveHealthPort(),
		// IMAP komut izleme (teşhis). IMAP_TRACE=1 ile açılır; parolalar maskelenir.
		imapTrace: process.env.IMAP_TRACE === '1',
	};
}

module.exports = { getConfig };
