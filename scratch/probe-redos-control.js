'use strict';

// E-024 kontrol ölçümü: aynı gövde, zararsız boundary ile hızlı mı?
// ReDoS'un regex'ten geldiğini ayırmak için birebir aynı gövde kullanılır.
//
// Kullanım: timeout 12 node scratch/probe-redos-control.js

const path = require('node:path');
const { SmtpSession } = require(path.join(__dirname, '../mail-bridge/src/smtp-server.js'));

const boundary = process.argv[2] || 'benign_boundary';

function fillerFor() {
	return '--' + 'a'.repeat(32) + '!\r\n';
}

const raw = `From: a@b.c\r\nTo: d@e.f\r\nSubject: t\r\n`
	+ `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${fillerFor().repeat(24)}`;

const socket = {
	destroyed: false, on() {}, write() { return true; },
	end() {}, destroy() {}, setTimeout() { return this; }, setEncoding() {},
};
const s = new SmtpSession(socket, { cloudMailUrl: 'http://x', maxSyncEmails: 10 });
s.client.token = 'tok';
s.account = { accountId: 1 };
s.client.request = async () => ({ emailId: 1 });
s.client.findByMessageId = async () => null;

const t0 = Date.now();
s.handleData(raw, { rcptTo: ['d@e.f'] })
	.then(() => console.log(`boundary=${boundary} elapsed_ms=` + (Date.now() - t0)))
	.catch(err => console.log('err=' + err.message));
