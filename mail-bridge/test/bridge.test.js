'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { loadTlsCredentials } = require('../src/cert-manager');
const { createImapServer, parseIdSet, tokenizeArgs, ImapSession } = require('../src/imap-server');
const { SmtpSession } = require('../src/smtp-server');

// ─── Mock cloud-mail HTTP server ──────────────────────────────────────────────

function createMockCloudMail() {
	const state = {
		markedRead: [],
		markedUnread: [],
		deleted: [],
		sentPayloads: [],
		emails: [
			{
				emailId: 101,
				sendEmail: 'alice@example.com',
				name: 'Alice',
				toEmail: 'me@mydomain.com',
				toName: 'Me',
				recipient: JSON.stringify([{ address: 'me@mydomain.com', name: 'Me' }]),
				cc: '[]',
				subject: 'Merhaba Dünya',
				text: 'Bu bir test mesajıdır.',
				content: '<p>Bu bir <b>test</b> mesajıdır.</p>',
				unread: 0,
				type: 0,
				createTime: '2026-11-30 12:00:00',
				messageId: '<msg-101@example.com>',
				attList: [
					{
						attId: 1,
						emailId: 101,
						key: 'attachments/abc123/test.txt',
						filename: 'test.txt',
						mimeType: 'text/plain',
						size: 22,
					},
				],
			},
			{
				emailId: 105,
				sendEmail: 'bob@example.com',
				name: 'Bob',
				toEmail: 'me@mydomain.com',
				toName: 'Me',
				recipient: JSON.stringify([{ address: 'me@mydomain.com', name: 'Me' }]),
				cc: '[]',
				subject: 'Second Email',
				text: 'Already read email.',
				content: '',
				unread: 1,
				type: 0,
				createTime: '2026-11-30 13:00:00',
				messageId: '<msg-105@example.com>',
				attList: [],
			},
		],
	};

	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://127.0.0.1');
		let body = '';
		req.on('data', chunk => { body += chunk; });
		req.on('end', () => {
			res.setHeader('Content-Type', 'application/json');
			const sendOk = (data = null) => res.end(JSON.stringify({ code: 200, message: 'success', data }));

			if (url.pathname === '/api/login' && req.method === 'POST') {
				const parsed = JSON.parse(body);
				if (parsed.email === 'me@mydomain.com' && parsed.password === 'secret123') {
					return sendOk({ token: 'mock-jwt-token' });
				}
				res.statusCode = 401;
				return res.end(JSON.stringify({ code: 401, message: 'Invalid credentials' }));
			}

			if (req.headers.authorization !== 'mock-jwt-token') {
				res.statusCode = 401;
				return res.end(JSON.stringify({ code: 401, message: 'Unauthorized' }));
			}

			if (url.pathname === '/api/account/list') {
				return sendOk([{ accountId: 7, email: 'me@mydomain.com', allReceive: 0 }]);
			}

			if (url.pathname === '/api/email/list') {
				const type = Number(url.searchParams.get('type') || 0);
				const list = state.emails.filter(e => e.type === type);
				return sendOk({ list, total: list.length, latestEmail: { emailId: 105 } });
			}

			if (url.pathname === '/api/email/byMessageId') {
				const raw = (url.searchParams.get('messageId') || '')
					.trim().replace(/^<+/, '').replace(/>+$/, '').toLowerCase();
				const hit = state.emails.find(e =>
					String(e.messageId || '').replace(/^<+/, '').replace(/>+$/, '').toLowerCase() === raw
				);
				return sendOk(hit ? { emailId: hit.emailId, messageId: hit.messageId } : null);
			}

			if (url.pathname === '/api/email/read' && req.method === 'PUT') {
				const parsed = JSON.parse(body);
				state.markedRead.push(...parsed.emailIds);
				return sendOk();
			}

			if (url.pathname === '/api/email/unread' && req.method === 'PUT') {
				const parsed = JSON.parse(body);
				state.markedUnread.push(...parsed.emailIds);
				return sendOk();
			}

			if (url.pathname === '/api/email/delete' && req.method === 'DELETE') {
				const ids = (url.searchParams.get('emailIds') || '').split(',').map(Number);
				state.deleted.push(...ids);
				state.emails = state.emails.filter(e => !ids.includes(e.emailId));
				return sendOk();
			}

			if (url.pathname === '/api/email/send' && req.method === 'POST') {
				const parsed = JSON.parse(body);
				state.sentPayloads.push(parsed);
				return sendOk({ emailId: 999 });
			}

			if (url.pathname.startsWith('/attachments/')) {
				res.setHeader('Content-Type', 'text/plain');
				return res.end('Merhaba ek dosya icerigi');
			}

			res.statusCode = 404;
			res.end(JSON.stringify({ code: 404, message: 'Not found' }));
		});
	});

	return { server, state };
}

// ─── IMAP test client ─────────────────────────────────────────────────────────

class ImapTestClient {
	constructor(port) {
		this.port = port;
		this.socket = null;
		this.buf = '';
		this.waiters = [];
	}

	connect() {
		return new Promise((resolve, reject) => {
			this.socket = tls.connect({
				host: '127.0.0.1',
				port: this.port,
				rejectUnauthorized: false,
			}, () => {});
			this.socket.setEncoding('utf8');
			this.socket.on('data', (chunk) => {
				this.buf += chunk;
				this.flushWaiters();
			});
			this.socket.on('error', reject);
			this.waitFor(/\* OK .*ready\r\n/).then(resolve, reject);
		});
	}

	flushWaiters() {
		for (let i = this.waiters.length - 1; i >= 0; i--) {
			const w = this.waiters[i];
			if (w.regex.test(this.buf)) {
				this.waiters.splice(i, 1);
				const out = this.buf;
				this.buf = '';
				w.resolve(out);
			}
		}
	}

	waitFor(regex) {
		if (regex.test(this.buf)) {
			const out = this.buf;
			this.buf = '';
			return Promise.resolve(out);
		}
		return new Promise((resolve) => {
			this.waiters.push({ regex, resolve });
		});
	}

	cmd(tag, line) {
		this.socket.write(`${tag} ${line}\r\n`);
		return this.waitFor(new RegExp(`^${tag} (OK|NO|BAD) `, 'm'));
	}
}

// ─── SMTP test client ─────────────────────────────────────────────────────────

class SmtpTestClient {
	constructor(port) {
		this.port = port;
		this.socket = null;
		this.buf = '';
		this.waiters = [];
	}

	connect() {
		return new Promise((resolve, reject) => {
			this.socket = tls.connect({
				host: '127.0.0.1',
				port: this.port,
				servername: 'smtp.test.local',
				rejectUnauthorized: false,
			}, () => {});
			this.socket.setEncoding('utf8');
			this.socket.on('data', (chunk) => {
				this.buf += chunk;
				this.flushWaiters();
			});
			this.socket.on('error', reject);
			this.waitFor(/^220 /).then(resolve, reject);
		});
	}

	flushWaiters() {
		for (let i = this.waiters.length - 1; i >= 0; i--) {
			const w = this.waiters[i];
			if (w.regex.test(this.buf)) {
				this.waiters.splice(i, 1);
				const out = this.buf;
				this.buf = '';
				w.resolve(out);
			}
		}
	}

	waitFor(regex) {
		if (regex.test(this.buf)) {
			const out = this.buf;
			this.buf = '';
			return Promise.resolve(out);
		}
		return new Promise(resolve => this.waiters.push({ regex, resolve }));
	}

	send(line) {
		this.socket.write(line + '\r\n');
	}

	cmd(line, expectCode) {
		this.send(line);
		return this.waitFor(new RegExp(`^${expectCode} `, 'm'));
	}
}

// ─── Shared TLS server helpers ────────────────────────────────────────────────

function createDualServer(config, tlsCreds) {
	const tls_ = require('tls');
	const secureCtx = tls_.createSecureContext({ key: tlsCreds.key, cert: tlsCreds.cert });

	const server = tls_.createServer(
		{
			SNICallback: (_sni, cb) => cb(null, secureCtx),
			key: tlsCreds.key,
			cert: tlsCreds.cert,
			minVersion: 'TLSv1.2',
		},
		(socket) => {
			const sni = (socket.servername || '').toLowerCase();
			if (sni === 'smtp.test.local') {
				new SmtpSession(socket, config).start();
			} else {
				new ImapSession(socket, config).start();
			}
		}
	);

	return server;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test('IMAP helpers: parseIdSet and tokenizeArgs', () => {
	const set = parseIdSet('1,3:4,5:*', [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(Array.from(set).sort((a, b) => a - b), [1, 3, 4, 5, 6]);

	const tokens = tokenizeArgs('"me@mydomain.com" "pass\\"word" (FLAGS UID)');
	assert.deepEqual(tokens, ['me@mydomain.com', 'pass"word', '(FLAGS UID)']);
});

test('IMAP4rev1 over TLS end-to-end flow with mock cloud-mail', async () => {
	const { server: apiServer, state } = createMockCloudMail();
	await new Promise(r => apiServer.listen(0, '127.0.0.1', r));
	const apiPort = apiServer.address().port;

	const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bridge-test-'));
	const tlsCreds = await loadTlsCredentials({
		allowSelfSigned: true,
		certDir,
		imapDomain: 'localhost',
	});

	const config = {
		cloudMailUrl: `http://127.0.0.1:${apiPort}`,
		maxSyncEmails: 100,
		cacheTtlMs: 20000,
		smtpDomain: 'smtp.test.local',
	};

	const server = createDualServer(config, tlsCreds);
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const serverPort = server.address().port;

	// ── IMAP tests ──
	const imapClient = new ImapTestClient(serverPort);
	try {
		await imapClient.connect();

		const cap = await imapClient.cmd('A1', 'CAPABILITY');
		assert.match(cap, /IMAP4rev1/);

		const loginRes = await imapClient.cmd('A2', 'LOGIN "me@mydomain.com" "secret123"');
		assert.match(loginRes, /^A2 OK /m);

		const listRes = await imapClient.cmd('A3', 'LIST "" "*"');
		assert.match(listRes, /"INBOX"/);
		assert.match(listRes, /"Sent"/);

		const nsRes = await imapClient.cmd('A3b', 'NAMESPACE');
		assert.match(nsRes, /\* NAMESPACE/);

		const selectRes = await imapClient.cmd('A4', 'SELECT INBOX');
		assert.match(selectRes, /\* 2 EXISTS/);
		assert.match(selectRes, /UIDNEXT 106/);

		const searchRes = await imapClient.cmd('A5', 'UID SEARCH UNSEEN');
		assert.match(searchRes, /\* SEARCH 101/);

		const fetchEnv = await imapClient.cmd('A6', 'UID FETCH 101:105 (UID FLAGS ENVELOPE)');
		assert.match(fetchEnv, /UID 101/);
		assert.match(fetchEnv, /UID 105/);

		const fetchBody = await imapClient.cmd('A7', 'UID FETCH 101 BODY[]');
		assert.match(fetchBody, /Subject: =\?UTF-8\?B\?/);
		assert.deepEqual(state.markedRead, [101]);

		// Attachment present → multipart/mixed + BODYSTRUCTURE with MIXED
		assert.match(fetchBody, /multipart\/mixed/);
		assert.match(fetchBody, /test\.txt/);

		const bodyStruct = await imapClient.cmd('A7b', 'UID FETCH 101 (BODYSTRUCTURE)');
		assert.match(bodyStruct, /MIXED/);

		// APPEND must be accepted (Outlook saves a Sent copy after SMTP)
		imapClient.socket.write('A7c APPEND "Sent" (\\Seen) {10}\r\n');
		await imapClient.waitFor(/^\+ /m);
		imapClient.socket.write('0123456789');
		const appendRes = await imapClient.waitFor(/^A7c (OK|NO|BAD) /m);
		assert.match(appendRes, /A7c OK/);

		const storeDel = await imapClient.cmd('A8', 'UID STORE 105 +FLAGS (\\Deleted)');
		assert.match(storeDel, /\\Deleted/);

		// -FLAGS \Seen must clear the unread flag on the server too.
		const storeUnseen = await imapClient.cmd('A8b', 'UID STORE 105 -FLAGS (\\Seen)');
		assert.match(storeUnseen, /A8b OK/);
		assert.ok(state.markedUnread.includes(105));

		const expungeRes = await imapClient.cmd('A9', 'EXPUNGE');
		assert.match(expungeRes, /\* 2 EXPUNGE/);
		assert.deepEqual(state.deleted, [105]);

		const logoutRes = await imapClient.cmd('A10', 'LOGOUT');
		assert.match(logoutRes, /\* BYE/);
	} catch (err) {
		console.error('IMAP TEST ERROR:', err);
		throw err;
	} finally {
		if (imapClient.socket) imapClient.socket.destroy();
	}

	// ── IMAP AUTHENTICATE LOGIN (second connection) ──
	const loginClient = new ImapTestClient(serverPort);
	try {
		await loginClient.connect();
		loginClient.socket.write('B1 AUTHENTICATE LOGIN\r\n');
		await loginClient.waitFor(/^\S+\r\n$/m);
		loginClient.socket.write(Buffer.from('me@mydomain.com').toString('base64') + '\r\n');
		await loginClient.waitFor(/^\S+\r\n$/m);
		loginClient.socket.write(Buffer.from('secret123').toString('base64') + '\r\n');
		const authRes = await loginClient.waitFor(/^B1 (OK|NO) /m);
		assert.match(authRes, /B1 OK/);
	} finally {
		if (loginClient.socket) loginClient.socket.destroy();
	}

	// ── SMTP tests ──
	const smtpClient = new SmtpTestClient(serverPort);
	try {
		await smtpClient.connect();

		await smtpClient.cmd('EHLO testclient', '250');
		await smtpClient.cmd(
			`AUTH PLAIN ${Buffer.from('\0me@mydomain.com\0secret123').toString('base64')}`,
			'235'
		);
		await smtpClient.cmd('MAIL FROM:<me@mydomain.com>', '250');
		await smtpClient.cmd('RCPT TO:<alice@example.com>', '250');

		smtpClient.send('DATA');
		await smtpClient.waitFor(/^354 /m);

		const rawEmail = [
			'From: Me <me@mydomain.com>',
			'To: Alice <alice@example.com>',
			'Subject: Test Gonderilen Mail',
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset="UTF-8"',
			'',
			'Merhaba Alice, bu bir test mailidir.',
		].join('\r\n');

		smtpClient.send(rawEmail);
		const accepted = await smtpClient.cmd('.', '250');
		assert.match(accepted, /250/);

		assert.equal(state.sentPayloads.length, 1);
		assert.equal(state.sentPayloads[0].subject, 'Test Gonderilen Mail');
		assert.deepEqual(state.sentPayloads[0].receiveEmail, ['alice@example.com']);

		// ── Second message: multipart with an attachment + Cc ──
		await smtpClient.cmd('MAIL FROM:<me@mydomain.com>', '250');
		await smtpClient.cmd('RCPT TO:<alice@example.com>', '250');
		smtpClient.send('DATA');
		await smtpClient.waitFor(/^354 /m);

		const attContent = Buffer.from('EK DOSYA ICERIGI').toString('base64');
		const multipart = [
			'From: Me <me@mydomain.com>',
			'To: Alice <alice@example.com>',
			'Cc: carol@example.com',
			'Subject: Ekli Mail',
			'MIME-Version: 1.0',
			'Content-Type: multipart/mixed; boundary="BND"',
			'',
			'--BND',
			'Content-Type: text/plain; charset="UTF-8"',
			'',
			'Ekli mail govdesi.',
			'--BND',
			'Content-Type: application/pdf; name="rapor.pdf"',
			'Content-Transfer-Encoding: base64',
			'Content-Disposition: attachment; filename="rapor.pdf"',
			'',
			attContent,
			'--BND--',
		].join('\r\n');

		smtpClient.send(multipart);
		await smtpClient.cmd('.', '250');

		assert.equal(state.sentPayloads.length, 2);
		const second = state.sentPayloads[1];
		assert.equal(second.subject, 'Ekli Mail');
		assert.deepEqual(second.ccEmail, ['carol@example.com']);
		assert.equal(second.attachments.length, 1);
		assert.equal(second.attachments[0].filename, 'rapor.pdf');
		assert.equal(second.attachments[0].type, 'application/pdf');
		assert.equal(second.attachments[0].content, attContent);

		// ── Third message: a reply (In-Reply-To resolves to the original) ──
		await smtpClient.cmd('MAIL FROM:<me@mydomain.com>', '250');
		await smtpClient.cmd('RCPT TO:<alice@example.com>', '250');
		smtpClient.send('DATA');
		await smtpClient.waitFor(/^354 /m);

		const replyRaw = [
			'From: Me <me@mydomain.com>',
			'To: Alice <alice@example.com>',
			'Subject: Re: Merhaba Dunya',
			'In-Reply-To: <msg-101@example.com>',
			'References: <msg-101@example.com>',
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset="UTF-8"',
			'',
			'Yanit metni.',
		].join('\r\n');

		smtpClient.send(replyRaw);
		await smtpClient.cmd('.', '250');

		assert.equal(state.sentPayloads.length, 3);
		const reply = state.sentPayloads[2];
		assert.equal(reply.sendType, 'reply');
		assert.equal(reply.emailId, 101);

		// ── Fourth message: dot-stuffing must be undone ──
		await smtpClient.cmd('MAIL FROM:<me@mydomain.com>', '250');
		await smtpClient.cmd('RCPT TO:<alice@example.com>', '250');
		smtpClient.send('DATA');
		await smtpClient.waitFor(/^354 /m);

		const stuffedRaw = [
			'From: Me <me@mydomain.com>',
			'To: Alice <alice@example.com>',
			'Subject: Nokta Testi',
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset="UTF-8"',
			'',
			'..nokta ile baslayan satir',
		].join('\r\n');

		smtpClient.send(stuffedRaw);
		await smtpClient.cmd('.', '250');

		assert.equal(state.sentPayloads.length, 4);
		assert.match(state.sentPayloads[3].text, /^\.nokta ile baslayan satir/);

		await smtpClient.cmd('QUIT', '221');
	} catch (err) {
		console.error('SMTP TEST ERROR:', err);
		throw err;
	} finally {
		if (smtpClient.socket) smtpClient.socket.destroy();
		server.unref();
		apiServer.unref();
		server.close();
		apiServer.close();
		fs.rmSync(certDir, { recursive: true, force: true });
	}
});
