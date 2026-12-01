'use strict';

// Ayrı port modu testi: IMAP ve SMTP farklı portlarda, SNI'ya gerek yok.
// Kullanım: node --test test/separate-ports.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { loadTlsCredentials } = require('../src/cert-manager');
const { createTlsServer } = require('../src/index');

function createMockCloudMail() {
	const state = { markedRead: [], markedUnread: [], deleted: [], sentPayloads: [] };
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		let body = '';
		req.on('data', c => { body += c; });
		req.on('end', () => {
			res.setHeader('Content-Type', 'application/json');
			const ok = (data = null) => res.end(JSON.stringify({ code: 200, message: 'success', data }));

			if (url.pathname === '/api/login' && req.method === 'POST') {
				return ok({ token: 'tok' });
			}
			if (req.headers.authorization !== 'tok') {
				res.statusCode = 401;
				return res.end(JSON.stringify({ code: 401, message: 'no' }));
			}
			if (url.pathname === '/api/account/list') {
				return ok([{ accountId: 5, email: 'me@x.com', allReceive: 0 }]);
			}
			if (url.pathname === '/api/email/list') {
				return ok({ list: [], total: 0, latestEmail: { emailId: 0 } });
			}
			if (url.pathname === '/api/email/send') {
				state.sentPayloads.push(JSON.parse(body));
				return ok({ emailId: 1 });
			}
			if (url.pathname === '/api/email/read') {
				state.markedRead.push(...JSON.parse(body).emailIds);
				return ok();
			}
			res.statusCode = 404;
			res.end(JSON.stringify({ code: 404, message: 'nf' }));
		});
	});
	return { server, state };
}

function connectAndExpect(port, servername, expectRegex) {
	return new Promise((resolve, reject) => {
		const sock = tls.connect(
			{ host: '127.0.0.1', port, servername, rejectUnauthorized: false },
			() => {}
		);
		let buf = '';
		sock.setEncoding('utf8');
		sock.on('data', (c) => {
			buf += c;
			if (expectRegex.test(buf)) {
				sock.destroy();
				resolve(buf);
			}
		});
		sock.on('error', reject);
		setTimeout(() => reject(new Error(`timeout on port ${port}`)), 8000).unref();
	});
}

test('ayrı port modu: IMAP ve SMTP farklı portlarda, SNI olmadan', async () => {
	const { server: api, state } = createMockCloudMail();
	await new Promise(r => api.listen(0, '127.0.0.1', r));
	const apiPort = api.address().port;

	const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-sep-'));
	const creds = await loadTlsCredentials({ allowSelfSigned: true, certDir, imapDomain: 'localhost' });

	const config = {
		cloudMailUrl: `http://127.0.0.1:${apiPort}`,
		maxSyncEmails: 10,
		cacheTtlMs: 20000,
		idlePollSeconds: 30,
		imapDomain: 'imap.test.local',
		smtpDomain: 'smtp.test.local',
		maxConnections: 50,
	};

	// Zorlanmış protokol: IMAP sunucusu SNI'ya bakmadan IMAP konuşmalı
	const imapServer = createTlsServer(config, creds, 'imap');
	const smtpServer = createTlsServer(config, creds, 'smtp');

	const imapPort = await new Promise(r => imapServer.listen(0, '127.0.0.1', () => r(imapServer.address().port)));
	const smtpPort = await new Promise(r => smtpServer.listen(0, '127.0.0.1', () => r(smtpServer.address().port)));

	try {
		// 1) IMAP portu IMAP banner vermeli — istemci SMTP hostname'i (SNI) gösterse bile
		const imapBanner = await connectAndExpect(imapPort, 'smtp.test.local', /\* OK .*ready/);
		assert.match(imapBanner, /IMAP4rev1|ready/);
		assert.ok(!imapBanner.startsWith('220'), 'IMAP portu SMTP banner vermemeli');

		// 2) SMTP portu SMTP banner vermeli — SNI olmadan (servername gönderilmez)
		const smtpBanner = await connectAndExpect(smtpPort, undefined, /^220 /);
		assert.match(smtpBanner, /^220 /);

		// 3) IMAP portunda giriş + gönderilenler akışı çalışmalı
		const imapOk = await new Promise((resolve, reject) => {
			const sock = tls.connect({ host: '127.0.0.1', port: imapPort, rejectUnauthorized: false }, () => {});
			let buf = '';
			sock.setEncoding('utf8');
			sock.on('data', (c) => {
				buf += c;
				if (buf.includes('ready') && !buf.includes('__S1')) {
					buf += '__S1';
					sock.write('S1 LOGIN "me@x.com" "pw"\r\n');
				}
				if (buf.includes('S1 OK') && !buf.includes('__S2')) {
					buf += '__S2';
					sock.write('S2 SELECT INBOX\r\n');
				}
				if (buf.includes('S2 OK')) {
					sock.destroy();
					resolve(buf);
				}
			});
			sock.on('error', reject);
			setTimeout(() => reject(new Error('IMAP akış zaman aşımı')), 8000).unref();
		});
		assert.match(imapOk, /S1 OK/);
		assert.match(imapOk, /S2 OK/);

		// 4) SMTP portunda EHLO çalışmalı
		const smtpOk = await new Promise((resolve, reject) => {
			const sock = tls.connect({ host: '127.0.0.1', port: smtpPort, rejectUnauthorized: false }, () => {});
			let buf = '';
			sock.setEncoding('utf8');
			sock.on('data', (c) => {
				buf += c;
				if (buf.startsWith('220') && !buf.includes('__EHLO')) {
					buf += '__EHLO';
					sock.write('EHLO test\r\n');
				}
				if (buf.includes('250 SMTPUTF8')) {
					sock.destroy();
					resolve(buf);
				}
			});
			sock.on('error', reject);
			setTimeout(() => reject(new Error('SMTP EHLO zaman aşımı')), 8000).unref();
		});
		assert.match(smtpOk, /AUTH LOGIN PLAIN/);
	} finally {
		imapServer.close();
		smtpServer.close();
		api.close();
		fs.rmSync(certDir, { recursive: true, force: true });
	}
});
