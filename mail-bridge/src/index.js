'use strict';

const tls = require('tls');
const { getConfig } = require('./config');
const { loadTlsCredentials } = require('./cert-manager');
const { ImapSession } = require('./imap-server');
const { SmtpSession } = require('./smtp-server');

const RENEW_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily

/**
 * Tek TLS portu, SNI ile IMAP ↔ SMTP yönlendirmesi.
 * E-021: eşzamanlı bağlantı sayısı `config.maxConnections` ile sınırlanır;
 * aşılırsa Node yeni bağlantıyı el sıkışmadan önce kapatır.
 * Dönen sunucunun `refreshCredentials(creds)` metodu sertifikayı sıcak değiştirir
 * (SNI bağlamı da güncellenir).
 */
function createBridgeServer(config, tlsCredentials) {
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
			const sni = (socket.servername || '').toLowerCase();
			const isSmtp = Boolean(config.smtpDomain) && sni === String(config.smtpDomain).toLowerCase();

			if (isSmtp) {
				new SmtpSession(socket, config).start();
			} else {
				new ImapSession(socket, config).start();
			}
		}
	);

	server.refreshCredentials = (creds) => {
		secureCtx = tls.createSecureContext({ key: creds.key, cert: creds.cert });
		server.setSecureContext({ key: creds.key, cert: creds.cert });
	};

	if (config.maxConnections) server.maxConnections = config.maxConnections;
	return server;
}

async function main() {
	const config = getConfig();

	if (!config.cloudMailUrl) {
		console.error('[fatal] CLOUD_MAIL_URL is required (e.g. https://mail.example.com)');
		process.exit(1);
	}

	console.log('[boot] cloud-mail-bridge starting...');
	console.log(`[boot] Target cloud-mail: ${config.cloudMailUrl}`);

	let tlsCredentials = await loadTlsCredentials(config);

	const smtpEnabled = Boolean(config.smtpDomain);
	if (smtpEnabled) {
		console.log(`[boot] SMTP bridge enabled → ${config.smtpDomain}`);
	}

	// ── Single TLS port with SNI routing: IMAP ↔ SMTP ─────────────────────────
	const server = createBridgeServer(config, tlsCredentials);

	// ── Certificate auto-renewal (hot-swap, no restart, no downtime) ──────────
	// Let's Encrypt certs are valid 90 days; cert-manager renews below 15 days.
	const canAutoRenew = config.imapDomain && config.cfApiToken && config.acmeEmail;
	if (canAutoRenew) {
		const timer = setInterval(async () => {
			try {
				const fresh = await loadTlsCredentials(config);
				if (fresh.cert === tlsCredentials.cert) return;

				tlsCredentials = fresh;
				server.refreshCredentials(fresh);
				console.log('[cert] Certificate renewed and hot-swapped');
			} catch (err) {
				console.error('[cert] Renewal check failed:', err.message);
			}
		}, RENEW_CHECK_INTERVAL_MS);
		timer.unref();
	}

	server.listen(config.port, config.host, () => {
		console.log(`[boot] IMAP4rev1 (TLS) listening on ${config.host}:${config.port} → ${config.imapDomain || 'localhost'}`);
		if (smtpEnabled) {
			console.log(`[boot] SMTP     (TLS) listening on ${config.host}:${config.port} → ${config.smtpDomain}`);
		}
	});

	const shutdown = () => {
		console.log('[boot] Shutting down...');
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 3000).unref();
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

if (require.main === module) {
	main().catch((err) => {
		console.error('[fatal]', err);
		process.exit(1);
	});
}

module.exports = { createBridgeServer };
