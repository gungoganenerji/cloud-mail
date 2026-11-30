'use strict';
// Keşif: Outlook'un gönderdiği multipart/related satır içi görsel, köprüden
// geçerken Content-ID'sini koruyor mu? Kaybolursa cloud-mail cid: bağlantısını
// çözemez ve alıcı kırık görsel alır. Üretim kodu değil.
const { SmtpSession } = require('../mail-bridge/src/smtp-server');

const raw = [
	'From: Me <me@example.com>',
	'To: Alice <alice@example.com>',
	'Subject: Satir ici gorsel',
	'MIME-Version: 1.0',
	'Content-Type: multipart/related; boundary="REL"',
	'',
	'--REL',
	'Content-Type: text/html; charset="UTF-8"',
	'',
	'<p>Merhaba</p><img src="cid:logo123">',
	'--REL',
	'Content-Type: image/png; name="logo.png"',
	'Content-ID: <logo123>',
	'Content-Disposition: inline; filename="logo.png"',
	'Content-Transfer-Encoding: base64',
	'',
	Buffer.from('PNGDATA').toString('base64'),
	'--REL--',
	'',
].join('\r\n');

const captured = [];
const session = new SmtpSession({ write() {}, on() {}, end() {} }, { cloudMailUrl: 'http://x', smtpDomain: 'smtp.test' });
session.send = () => {};
session.client = {
	login: async () => {},
	resolveAccount: async () => ({ accountId: 7, email: 'me@example.com' }),
	findByMessageId: async () => null,
	request: async (path, opts) => { captured.push({ path, body: opts.body }); return {}; },
};
session.account = { accountId: 7, email: 'me@example.com' };
session.rcptTo = ['alice@example.com'];

session.handleData(raw).then(() => {
	const payload = captured[0] && captured[0].body;
	console.log('content:', payload && payload.content);
	console.log('attachments:', JSON.stringify(payload && payload.attachments, null, 2));
}).catch(e => console.error('hata:', e.message));
