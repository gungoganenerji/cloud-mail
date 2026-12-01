'use strict';

const tls = require('tls');
const http = require('http');
const { getConfig } = require('./config');
const { loadTlsCredentials } = require('./cert-manager');
const { ImapSession } = require('./imap-server');
const { SmtpSession } = require('./smtp-server');

const RENEW_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily

/**
 * Protokol seçimi:
 *  - Ayrı port modunda her sunucu tek protokolü konuşur (forcedProtocol).
 *  - Tek port modunda SNI ile ayrılır (imap.domain vs smtp.domain).
 */
function pickProtocol(config, socket, forcedProtocol) {
	if (forcedProtocol) return forcedProtocol;
	const sni = (socket.servername || '').toLowerCase();
	if (config.smtpDomain && sni === String(config.smtpDomain).toLowerCase()) return 'smtp';
	return 'imap';
}

function startSession(protocol, socket, config) {
	if (protocol === 'smtp') new SmtpSession(socket, config).start();
	else new ImapSession(socket, config).start();
}

/**
 * TLS sunucusu oluşturur. `forcedProtocol` verilirse SNI'ya bakılmaz.
 * Dönen sunucunun `refreshCredentials(creds)` metodu sertifikayı sıcak değiştirir.
 */
function createTlsServer(config, tlsCredentials, forcedProtocol = null) {
	let secureCtx = tls.createSecureContext({
		key: tlsCredentials.key,
		cert: tlsCredentials.cert,
	});

	const server = tls.createServer(
		{
			SNICallback: (_servername, cb) => cb(null, secureCtx),
			key: tlsCredentials.key,
			cert: tlsCredentials.cert,
			minVersion: 'TLSv1.2',
		},
		(socket) => {
			startSession(pickProtocol(config, socket, forcedProtocol), socket, config);
		}
	);

	server.refreshCredentials = (creds) => {
		secureCtx = tls.createSecureContext({ key: creds.key, cert: creds.cert });
		server.setSecureContext({ key: creds.key, cert: creds.cert });
	};

	if (config.maxConnections) server.maxConnections = config.maxConnections;
	return server;
}

/** Geriye dönük uyumluluk: tek portlu SNI modu. */
function createBridgeServer(config, tlsCredentials) {
	return createTlsServer(config, tlsCredentials, null);
}

/**
 * HTTP sağlık uç noktası.
 * Clever Cloud gibi platformlar dağıtım öncesi/sonrası 8080'de HTTP bekler.
 * IMAP/SMTP trafiği bu porttan geçmez; yalnızca "ayakta mı?" sorusuna cevap verir.
 */
function startHealthServer(config, state) {
	const port = config.healthPort;
	if (!port) return null;

	const server = http.createServer((req, res) => {
		const healthy = !state.error;
		const body = JSON.stringify({
			status: healthy ? 'ok' : 'degraded',
			service: 'cloud-mail-bridge',
			mode: config.separatePorts ? 'separate-ports' : 'single-port-sni',
			imap: state.imap ? `${config.imapDomain || 'localhost'}:${state.imap}` : null,
			smtp: state.smtp ? `${config.smtpDomain || 'localhost'}:${state.smtp}` : null,
			error: state.error || null,
			uptime: Math.floor(process.uptime()),
		});
		// Clever sağlık kontrolü 200 bekler; sertifika yoksa da 200 dönüp
		// nedeni gövdede bildiriyoruz ki loglar okunabilsin.
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(body);
	});

	server.on('error', (err) => {
		console.warn(`[health] HTTP sağlık sunucusu başlatılamadı (port ${port}): ${err.message}`);
	});

	server.listen(port, config.host, () => {
		console.log(`[boot] Health HTTP listening on ${config.host}:${port}`);
	});

	return server;
}

function listen(server, port, host, label) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, () => {
			server.removeListener('error', reject);
			const actual = server.address().port;
			console.log(`[boot] ${label} listening on ${host}:${actual}`);
			resolve(actual);
		});
	});
}

async function main() {
	const config = getConfig();

	if (!config.cloudMailUrl) {
		console.error('[fatal] CLOUD_MAIL_URL is required (e.g. https://mail.example.com)');
		process.exit(1);
	}

	console.log('[boot] cloud-mail-bridge starting...');
	console.log(`[boot] Target cloud-mail: ${config.cloudMailUrl}`);

	// Sertifika alınamazsa süreç ÖLMEMELİ: platform sağlık kontrolünü geçmeli
	// ki logları görebilelim. Bu durumda yalnızca HTTP sağlık uç noktası açılır
	// ve hata nedeni loglanır. Sertifika sonradan alınırsa yeniden denenir.
	let tlsCredentials = null;
	let tlsError = null;
	try {
		tlsCredentials = await loadTlsCredentials(config);
	} catch (err) {
		tlsError = err;
		console.error(`[cert] Sertifika alınamadı: ${err.message}`);
		console.error('[cert] Yalnızca HTTP sağlık uç noktası açılacak; IMAP/SMTP devre dışı.');
	}

	if (!tlsCredentials) {
		const healthOnly = startHealthServer(config, { imap: null, smtp: null, error: tlsError?.message });
		if (!healthOnly) {
			console.error('[fatal] Sertifika yok ve sağlık uç noktası da kapalı; çıkılıyor.');
			process.exit(1);
		}
		// Sertifikayı periyodik olarak yeniden dene; başarılı olunca sunucuları aç.
		console.log('[boot] Waiting for TLS credentials; retrying every 2 minutes...');
		const retry = setInterval(async () => {
			try {
				const creds = await loadTlsCredentials(config);
				clearInterval(retry);
				console.log('[cert] Sertifika alındı; IMAP/SMTP sunucuları başlatılıyor...');
				await startMailServers(config, creds);
			} catch (err) {
				console.warn(`[cert] Yeniden deneme başarısız: ${err.message}`);
			}
		}, 2 * 60 * 1000);
		return;
	}

	await startMailServers(config, tlsCredentials);
}

/** IMAP/SMTP sunucularını (ve sağlık uç noktasını) başlatır. */
async function startMailServers(config, tlsCredentials) {
	const smtpEnabled = Boolean(config.smtpDomain) || config.separatePorts;
	const servers = [];
	const healthState = { imap: null, smtp: null };

	// ── Ayrı port modu (VPS / serv00): IMAP ve SMTP kendi portlarında ────────
	if (config.separatePorts) {
		console.log('[boot] Mode: separate ports (no SNI routing needed)');

		const imapServer = createTlsServer(config, tlsCredentials, 'imap');
		const imapPort = await listen(
			imapServer,
			config.imapPort ?? 993,
			config.host,
			`IMAP4rev1 (TLS) → ${config.imapDomain || 'localhost'}`
		);
		servers.push(imapServer);
		healthState.imap = imapPort;

		if (config.smtpPort !== null) {
			const smtpServer = createTlsServer(config, tlsCredentials, 'smtp');
			const smtpPort = await listen(
				smtpServer,
				config.smtpPort,
				config.host,
				`SMTP     (TLS) → ${config.smtpDomain || 'localhost'}`
			);
			servers.push(smtpServer);
			healthState.smtp = smtpPort;
			console.log(`[boot] Outlook: IMAP ${config.imapDomain}:${imapPort} · SMTP ${config.smtpDomain}:${smtpPort}`);
		}

	// ── Tek port modu (fps.ms gibi tek port veren platformlar) ───────────────
	} else {
		console.log('[boot] Mode: single port with SNI routing');
		const server = createTlsServer(config, tlsCredentials, null);
		const actualPort = await listen(
			server,
			config.port,
			config.host,
			`IMAP4rev1 (TLS) → ${config.imapDomain || 'localhost'}${smtpEnabled ? ` · SMTP → ${config.smtpDomain}` : ''}`
		);
		servers.push(server);
		healthState.imap = actualPort;
		if (smtpEnabled) healthState.smtp = actualPort;
	}

	// ── HTTP sağlık uç noktası (Clever Cloud vb. platformlar için) ───────────
	const healthServer = startHealthServer(config, healthState);
	if (healthServer) servers.push(healthServer);

	// ── Sertifika otomatik yenileme (sıcak değişim, kesintisiz) ──────────────
	const canAutoRenew = config.imapDomain && config.cfApiToken && config.acmeEmail;
	if (canAutoRenew) {
		const timer = setInterval(async () => {
			try {
				const fresh = await loadTlsCredentials(config);
				if (fresh.cert === tlsCredentials.cert) return;

				tlsCredentials = fresh;
				for (const s of servers) {
					// HTTP sağlık sunucusunun sertifikası yok; atlanır.
					if (typeof s.refreshCredentials === 'function') s.refreshCredentials(fresh);
				}
				console.log('[cert] Certificate renewed and hot-swapped');
			} catch (err) {
				console.error('[cert] Renewal check failed:', err.message);
			}
		}, RENEW_CHECK_INTERVAL_MS);
		timer.unref();
	}

	const shutdown = () => {
		console.log('[boot] Shutting down...');
		let pending = servers.length;
		if (pending === 0) process.exit(0);
		for (const s of servers) {
			s.close(() => {
				pending--;
				if (pending === 0) process.exit(0);
			});
		}
		setTimeout(() => process.exit(0), 3000).unref();
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);

	// PaaS'lar uygulamayı kapatırken SIGTERM gönderir; yukarıdaki handler yeterli.
	// Beklenmeyen bir hata süreci düşürmesin diye son bir güvenlik ağı:
	process.on('unhandledRejection', (err) => {
		console.error('[warn] unhandledRejection:', err?.message || err);
	});
}

if (require.main === module) {
	main().catch((err) => {
		console.error('[fatal]', err);
		process.exit(1);
	});
}

module.exports = { createBridgeServer, createTlsServer, main };
