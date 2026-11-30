'use strict';

const tls = require('tls');
const { getConfig } = require('./config');
const { loadTlsCredentials } = require('./cert-manager');
const { createImapServer, ImapSession } = require('./imap-server');
const { SmtpSession } = require('./smtp-server');

async function main() {
	const config = getConfig();

	if (!config.cloudMailUrl) {
		console.error('[fatal] CLOUD_MAIL_URL is required (e.g. https://mail.example.com)');
		process.exit(1);
	}

	console.log(`[boot] cloud-mail-bridge starting...`);
	console.log(`[boot] Target cloud-mail: ${config.cloudMailUrl}`);

	const tlsCredentials = await loadTlsCredentials(config);

	const smtpEnabled = Boolean(config.smtpDomain);
	if (smtpEnabled) {
		console.log(`[boot] SMTP bridge enabled → ${config.smtpDomain}`);
	}

	// Single TLS server on one port with SNI-based IMAP/SMTP routing.
	// After TLS handshake socket.servername contains the hostname the
	// client used (e.g. imap.domain.com vs smtp.domain.com).
	const secureCtx = tls.createSecureContext({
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
			const isSmtp = smtpEnabled && config.smtpDomain && sni === config.smtpDomain.toLowerCase();

			if (isSmtp) {
				const session = new SmtpSession(socket, config);
				session.start();
			} else {
				const session = new ImapSession(socket, config);
				session.start();
			}
		}
	);

	server.listen(config.port, config.host, () => {
		console.log(`[boot] IMAP4rev1 (TLS) listening on ${config.host}:${config.port} → ${config.imapDomain || 'localhost'}`);
		if (smtpEnabled) {
			console.log(`[boot] SMTP    (TLS) listening on ${config.host}:${config.port} → ${config.smtpDomain}`);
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

main().catch((err) => {
	console.error('[fatal]', err);
	process.exit(1);
});
