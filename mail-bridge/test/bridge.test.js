'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { loadTlsCredentials } = require('../src/cert-manager');
const { createImapServer, parseIdSet, tokenizeArgs } = require('../src/imap-server');

function createMockCloudMail() {
	const state = {
		markedRead: [],
		deleted: [],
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
				attList: [],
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

			if (url.pathname === '/api/email/read' && req.method === 'PUT') {
				const parsed = JSON.parse(body);
				state.markedRead.push(...parsed.emailIds);
				return sendOk();
			}

			if (url.pathname === '/api/email/delete' && req.method === 'DELETE') {
				const ids = (url.searchParams.get('emailIds') || '').split(',').map(Number);
				state.deleted.push(...ids);
				state.emails = state.emails.filter(e => !ids.includes(e.emailId));
				return sendOk();
			}

			res.statusCode = 404;
			res.end(JSON.stringify({ code: 404, message: 'Not found' }));
		});
	});

	return { server, state };
}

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

	close() {
		this.socket.end();
	}
}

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
	};

	const imapServer = createImapServer(config, tlsCreds);
	await new Promise(r => imapServer.listen(0, '127.0.0.1', r));
	const imapPort = imapServer.address().port;

	const client = new ImapTestClient(imapPort);
	try {
		await client.connect();

		const cap = await client.cmd('A1', 'CAPABILITY');
		assert.match(cap, /IMAP4rev1/);

		const loginRes = await client.cmd('A2', 'LOGIN "me@mydomain.com" "secret123"');
		assert.match(loginRes, /^A2 OK /m);

		const listRes = await client.cmd('A3', 'LIST "" "*"');
		assert.match(listRes, /"INBOX"/);
		assert.match(listRes, /"Sent"/);

		const selectRes = await client.cmd('A4', 'SELECT INBOX');
		assert.match(selectRes, /\* 2 EXISTS/);
		assert.match(selectRes, /UIDNEXT 106/);

		const searchRes = await client.cmd('A5', 'UID SEARCH UNSEEN');
		assert.match(searchRes, /\* SEARCH 101/);

		const fetchEnv = await client.cmd('A6', 'UID FETCH 101:105 (UID FLAGS ENVELOPE)');
		assert.match(fetchEnv, /UID 101/);
		assert.match(fetchEnv, /UID 105/);

		const fetchBody = await client.cmd('A7', 'UID FETCH 101 BODY[]');
		assert.match(fetchBody, /Subject: =\?UTF-8\?B\?/);
		assert.deepEqual(state.markedRead, [101]);

		const storeDel = await client.cmd('A8', 'UID STORE 105 +FLAGS (\\Deleted)');
		assert.match(storeDel, /\\Deleted/);

		const expungeRes = await client.cmd('A9', 'EXPUNGE');
		assert.match(expungeRes, /\* 2 EXPUNGE/);
		assert.deepEqual(state.deleted, [105]);

		const logoutRes = await client.cmd('A10', 'LOGOUT');
		assert.match(logoutRes, /\* BYE/);
	} catch (err) {
		console.error('TEST ERROR:', err);
		throw err;
	} finally {
		if (client.socket) client.socket.destroy();
		imapServer.unref();
		apiServer.unref();
		imapServer.close();
		apiServer.close();
		fs.rmSync(certDir, { recursive: true, force: true });
	}
});
