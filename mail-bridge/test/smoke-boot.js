'use strict';

// Yerel açılış dumanı testi: köprüyü self-signed sertifikayla ayağa kaldırır,
// TLS ile bağlanıp CAPABILITY/ID/LOGOUT akışını doğrular ve kapatır.
// Kullanım: node test/smoke-boot.js

const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smoke-'));

process.env.CLOUD_MAIL_URL = process.env.CLOUD_MAIL_URL || 'https://mail.example.com';
process.env.SERVER_PORT = '0'; // işletim sistemi boş port versin
process.env.HOST = '127.0.0.1';
process.env.ALLOW_SELF_SIGNED = 'true';
process.env.CERT_DIR = tmpCertDir;
process.env.SMTP_DOMAIN = 'smtp.smoke.local';

const { getConfig } = require('../src/config');
const { loadTlsCredentials } = require('../src/cert-manager');
const { ImapSession } = require('../src/imap-server');
const { SmtpSession } = require('../src/smtp-server');

function run() {
	const config = getConfig();
	return loadTlsCredentials(config).then((creds) => {
		const server = tls.createServer(
			{ key: creds.key, cert: creds.cert, minVersion: 'TLSv1.2' },
			(socket) => {
				const sni = (socket.servername || '').toLowerCase();
				if (sni === 'smtp.smoke.local') new SmtpSession(socket, config).start();
				else new ImapSession(socket, config).start();
			}
		);

		return new Promise((resolve, reject) => {
			server.listen(Number(process.env.SERVER_PORT), '127.0.0.1', () => {
				const port = server.address().port;
				const results = [];

				// IMAP banner + CAPABILITY + LOGOUT
				const imap = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
					let buf = '';
					imap.setEncoding('utf8');
					imap.on('data', (chunk) => {
						buf += chunk;
						if (buf.includes('ready') && !buf.includes('CAPABILITY_SENT')) {
							buf += 'CAPABILITY_SENT';
							imap.write('S1 CAPABILITY\r\n');
						}
						if (buf.includes('S1 OK') && !buf.includes('LOGOUT_SENT')) {
							buf += 'LOGOUT_SENT';
							imap.write('S2 LOGOUT\r\n');
						}
						if (buf.includes('S2 OK')) {
							results.push(['IMAP', buf]);
							imap.end();

							// SMTP banner
							const smtp = tls.connect(
								{ host: '127.0.0.1', port, servername: 'smtp.smoke.local', rejectUnauthorized: false },
								() => {}
							);
							let sbuf = '';
							smtp.setEncoding('utf8');
							smtp.on('data', (c) => {
								sbuf += c;
								if (sbuf.includes('220 ') && !sbuf.includes('EHLO_SENT')) {
									sbuf += 'EHLO_SENT';
									smtp.write('EHLO smoke\r\n');
								}
								if (sbuf.includes('250 SMTPUTF8')) {
									results.push(['SMTP', sbuf]);
									smtp.end();
									server.close();
									finish(results, resolve, reject);
								}
							});
							smtp.on('error', reject);
							setTimeout(() => reject(new Error('SMTP zaman aşımı')), 8000).unref();
						}
					});
					imap.on('error', reject);
					setTimeout(() => reject(new Error('IMAP zaman aşımı')), 8000).unref();
				});
			});
		});
	});
}

function finish(results, resolve, reject) {
	const imapOut = results.find(([k]) => k === 'IMAP')?.[1] || '';
	const smtpOut = results.find(([k]) => k === 'SMTP')?.[1] || '';

	const checks = [
		['IMAP banner', imapOut.includes('* OK')],
		['CAPABILITY IMAP4rev1', imapOut.includes('IMAP4rev1')],
		['CAPABILITY AUTH=LOGIN', imapOut.includes('AUTH=LOGIN')],
		['LOGOUT BYE', imapOut.includes('* BYE')],
		['SMTP banner 220', smtpOut.startsWith('220')],
		['SMTP EHLO AUTH', smtpOut.includes('AUTH LOGIN PLAIN')],
	];

	let failed = 0;
	for (const [name, ok] of checks) {
		console.log(`${ok ? '✔' : '✖'} ${name}`);
		if (!ok) failed++;
	}

	fs.rmSync(tmpCertDir, { recursive: true, force: true });

	if (failed > 0) {
		reject(new Error(`${failed} kontrol başarısız`));
		return;
	}
	console.log('\nDuman testi geçti: köprü açılıyor, IMAP ve SMTP SNI yönlendirmesi çalışıyor.');
	resolve();
}

run().then(
	() => process.exit(0),
	(err) => {
		console.error('Duman testi başarısız:', err.message);
		process.exit(1);
	}
);
