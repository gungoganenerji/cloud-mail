// IMAP uçtan uca testi: TLS bağlan, LOGIN, SELECT INBOX, ilk maili çek.
// Kullanım: PE=mail PP=sifre node /tmp/imaptest.js
const tls = require('node:tls');

const HOST = process.env.IH || 'imap.yunusgungor.com';
const PORT = Number(process.env.IP || 993);
const user = process.env.PE;
const pass = process.env.PP;

const sock = tls.connect({ host: HOST, port: PORT, servername: HOST, rejectUnauthorized: true }, () => {
	console.log('TLS baglandi, sertifika:', sock.getPeerCertificate().subject?.CN);
});

sock.setEncoding('utf8');
let buf = '';
let step = 0;
const timers = [];

function send(line) {
	console.log('>>', line.replace(/"[^"]*"/g, '"***"'));
	sock.write(line + '\r\n');
}

function done(msg) {
	timers.forEach(clearTimeout);
	console.log(msg);
	sock.end();
	process.exit(0);
}

sock.on('data', (chunk) => {
	buf += chunk;
	process.stdout.write(chunk);

	if (step === 0 && /\* OK/.test(buf)) {
		step = 1;
		send(`A1 LOGIN "${user}" "${pass}"`);
		return;
	}
	if (step === 1 && /^A1 (OK|NO)/m.test(buf)) {
		if (/^A1 NO/m.test(buf)) return done('\nSONUC: LOGIN BASARISIZ');
		step = 2;
		send('A2 SELECT INBOX');
		return;
	}
	if (step === 2 && /^A2 (OK|NO)/m.test(buf)) {
		if (/^A2 NO/m.test(buf)) return done('\nSONUC: SELECT BASARISIZ');
		step = 3;
		send('A3 FETCH 1 (UID FLAGS ENVELOPE)');
		return;
	}
	if (step === 3 && /^A3 (OK|NO)/m.test(buf)) {
		return done('\nSONUC: TAM BASARILI — gelen kutusu okunabiliyor');
	}
});

sock.on('error', (e) => done('SOCKET HATASI: ' + e.message));

timers.push(setTimeout(() => done('ZAMAN ASIMI (adim ' + step + ')'), 40000));
