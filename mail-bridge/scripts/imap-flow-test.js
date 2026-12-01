// Outlook akışını birebir taklit eder. Kullanım: PE=mail PP=sifre node /tmp/flow.js
const tls = require('node:tls');

const HOST = process.env.IH || 'imap.yunusgungor.com';
const PORT = Number(process.env.IP || 993);
const user = process.env.PE;
const pass = process.env.PP;

const sock = tls.connect({ host: HOST, port: PORT, servername: HOST, rejectUnauthorized: true }, () => {
	console.log('TLS OK —', sock.getPeerCertificate().subject?.CN);
});
sock.setEncoding('utf8');

let buf = '';
let tag = 0;

function cmd(name, line) {
	tag++;
	const t = `T${tag}`;
	console.log(`\n>> ${t} ${line.replace(/"[^"]*"$/, '"***"')}`);
	sock.write(`${t} ${line}\r\n`);
	return t;
}

function waitFor(t, cb) {
	const re = new RegExp(`^${t} (OK|NO|BAD)`, 'm');
	const started = Date.now();
	const timer = setInterval(() => {
		if (re.test(buf)) {
			clearInterval(timer);
			const out = buf;
			buf = '';
			console.log(out.trim().split('\n').slice(0, 15).join('\n'));
			cb(out);
		} else if (Date.now() - started > 20000) {
			clearInterval(timer);
			console.log('(zaman asimi, biriken cikti:)');
			console.log(buf.trim().split('\n').slice(-10).join('\n'));
			process.exit(1);
		}
	}, 50);
}

sock.on('data', (c) => { buf += c; });
sock.on('error', (e) => { console.log('SOCKET HATASI:', e.message); process.exit(1); });

setTimeout(() => {
	console.log('===== BANNER =====');
	console.log(buf.trim());
	buf = '';

	let t = cmd('LOGIN', `LOGIN "${user}" "${pass}"`);
	waitFor(t, () => {
		t = cmd('LIST', 'LIST "" "*"');
		waitFor(t, () => {
			t = cmd('SELECT', 'SELECT "INBOX"');
			waitFor(t, () => {
				t = cmd('SEARCH', 'UID SEARCH 1:* SINCE 1-Nov-2026');
				waitFor(t, (out) => {
					const m = out.match(/\* SEARCH ([0-9 ]+)/);
					if (!m) {
						console.log('\n!!! SEARCH bos sonuc dondurdu');
						process.exit(1);
					}
					const uids = m[1].trim().split(/\s+/).slice(0, 3);
					console.log(`\n(${m[1].trim().split(/\s+/).length} UID bulundu, ilk 3: ${uids.join(',')})`);
					t = cmd('FETCH', `UID FETCH ${uids.join(',')} (UID FLAGS ENVELOPE RFC822.SIZE)`);
					waitFor(t, () => {
						console.log('\n===== TAM BASARILI: SEARCH + FETCH calisiyor =====');
						process.exit(0);
					});
				});
			});
		});
	});
}, 2500);
