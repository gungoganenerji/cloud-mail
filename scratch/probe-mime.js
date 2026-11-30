'use strict';
// Keşif: buildRawMime, cloud-mail'in gerçekten döndürdüğü göreli img
// adreslerini olduğu gibi mi gömüyor? Üretim kodu değil.
const { buildRawMime } = require('../mail-bridge/src/mime-builder');

const cases = [
	['{{domain}}/attachments/abc/logo.png', 'inbound inline (imgReplace çıktısı)'],
	['/attachments/abc/logo.png', 'köke göreli'],
	['/oss/attachments/abc/logo.png', 'oss köke göreli'],
	['/proxy?url=https%3A%2F%2Fe.com%2Fa.png&exp=1&sig=x', 'harici görsel proxy'],
	['https://e.com/b.png', 'mutlak harici'],
	['cid:inline1', 'cid'],
	['data:image/png;base64,AAAA', 'data URI'],
];

(async () => {
	for (const [src, label] of cases) {
		const email = {
			emailId: 1,
			sendEmail: 'a@x.com',
			name: 'A',
			recipient: JSON.stringify([{ address: 'me@d.com', name: 'Me' }]),
			subject: 't',
			text: 'hi',
			content: `<p>x</p><img src="${src}">`,
			createTime: '2026-11-30 12:00:00',
			messageId: '<m@x>',
			attList: [],
		};
		const built = await buildRawMime(email, null);
		const html = built.htmlPartRaw ? built.htmlPartRaw.toString('utf8') : '(html yok)';
		const decoded = Buffer.from(html.replace(/\r\n/g, ''), 'base64').toString('utf8');
		const m = decoded.match(/<img src="([^"]*)"/);
		const got = m ? m[1] : '(yok)';
		console.log(`${/^(https?:|data:|cid:)/i.test(got) ? 'MUTLAK' : 'GORELI'} | ${label} | ${got}`);
	}
})();
