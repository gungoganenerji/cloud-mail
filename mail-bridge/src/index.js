'use strict';

const { getConfig } = require('./config');
const { loadTlsCredentials } = require('./cert-manager');
const { createImapServer } = require('./imap-server');

async function main() {
	const config = getConfig();

	if (!config.cloudMailUrl) {
		console.error('[fatal] CLOUD_MAIL_URL is required (e.g. https://mail.example.com)');
		process.exit(1);
	}

	console.log(`[boot] cloud-mail-bridge starting...`);
	console.log(`[boot] Target cloud-mail: ${config.cloudMailUrl}`);

	const tlsCredentials = await loadTlsCredentials(config);
	const server = createImapServer(config, tlsCredentials);

	server.listen(config.port, config.host, () => {
		console.log(`[boot] IMAP4rev1 (TLS) listening on ${config.host}:${config.port}`);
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
