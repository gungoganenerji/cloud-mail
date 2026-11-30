'use strict';

const { CloudMailClient } = require('./cloudmail-client');

const MAX_DATA_BYTES = 20 * 1024 * 1024; // 20 MB

// İstemci kontrollü girdi sınırları (E-006). DATA dışı komut satırı ve alıcı
// sayısı sınırsızdı; ayrıca 552 sonrası gövdenin kalanı komut olarak
// ayrıştırılıyordu (enjeksiyon).
const MAX_LINE_BYTES = 64 * 1024;
const MAX_RCPT_TO = 1000;
// Kimlik denemesi sınırı (E-018): sayaç yokken tek bağlantıda sınırsız
// parola denemesi yapılabiliyor, her biri worker'a bir /login isteği
// gönderiyordu. Köprü brute-force için sınırsız bir vekildi.
const MAX_AUTH_ATTEMPTS = 5;

function parseAddress(str) {
	if (!str) return [];
	const result = [];
	for (const part of str.split(',')) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		// "Name" <email@x.com>  or  <email@x.com>  or  email@x.com
		const m = trimmed.match(/^(?:"?([^"<>]*?)"?\s*)?<([^>]+)>$/) ||
		          trimmed.match(/^([^@\s]+@[^\s,]+)$/);
		if (m && m[2]) {
			result.push({ name: (m[1] || '').trim(), address: m[2].trim() });
		} else if (m && m[1]) {
			result.push({ name: '', address: m[1].trim() });
		} else if (trimmed.includes('@')) {
			result.push({ name: '', address: trimmed });
		}
	}
	return result;
}

function decodeHeaderWord(str) {
	if (!str) return '';
	return str.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, enc, text) => {
		try {
			if (enc.toUpperCase() === 'B') {
				return Buffer.from(text, 'base64').toString('utf8');
			} else {
				return Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g,
					(__, hex) => String.fromCharCode(parseInt(hex, 16))), 'binary').toString('utf8');
			}
		} catch {
			return text;
		}
	});
}

function parseMimeHeaders(raw) {
	const headers = {};
	const lines = raw.split(/\r?\n/);
	let current = '';
	for (const line of lines) {
		if (/^[ \t]/.test(line)) {
			current += ' ' + line.trim();
		} else {
			if (current) {
				const colon = current.indexOf(':');
				if (colon > -1) {
					const key = current.slice(0, colon).trim().toLowerCase();
					const val = current.slice(colon + 1).trim();
					headers[key] = val;
				}
			}
			current = line;
		}
	}
	if (current) {
		const colon = current.indexOf(':');
		if (colon > -1) {
			const key = current.slice(0, colon).trim().toLowerCase();
			const val = current.slice(colon + 1).trim();
			headers[key] = val;
		}
	}
	return headers;
}

function decodeTransfer(content, encoding) {
	const enc = (encoding || '').toLowerCase().trim();
	if (enc === 'base64') {
		return Buffer.from(content.replace(/\s/g, ''), 'base64').toString('utf8');
	}
	if (enc === 'quoted-printable') {
		return content
			.replace(/=\r?\n/g, '')
			.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	}
	return content;
}

function parseMimePart(raw) {
	const sepIdx = raw.search(/\r?\n\r?\n/);
	if (sepIdx === -1) return { headers: {}, body: '' };
	const headerRaw = raw.slice(0, sepIdx);
	const body = raw.slice(sepIdx).replace(/^\r?\n\r?\n/, '');
	return { headers: parseMimeHeaders(headerRaw), body };
}

function extractTextHtml(raw) {
	let textBody = '';
	let htmlBody = '';
	const attachments = [];

	function walk(raw) {
		const { headers, body } = parseMimePart(raw);
		const ct = headers['content-type'] || 'text/plain';
		const enc = headers['content-transfer-encoding'] || '';
		const disp = headers['content-disposition'] || '';

		if (ct.startsWith('multipart/')) {
			const boundaryM = ct.match(/boundary="?([^";]+)"?/i);
			if (!boundaryM) return;
			// E-024: boundary'yi regex olarak DERLEME. Değer gelen mailin
			// başlığından gelir; RFC 2046 metakarakterlere izin verir, yani
			// "(a+)+$" gibi bir değer geri izlemeyi patlatıp tüm köprüyü
			// dondururdu (Node tek iş parçacıklı). Düz string bölme yeterli.
			const delimiter = '--' + boundaryM[1];
			const parts = body.split(delimiter);
			for (const part of parts) {
				const trimmed = part.replace(/^\r?\n/, '');
				if (trimmed && trimmed !== '--' && trimmed.trim() !== '--') {
					walk(trimmed);
				}
			}
			return;
		}

		const isAttachment = /attachment/i.test(disp) ||
			Boolean(headers['content-id'] && /inline/i.test(disp));

		if (isAttachment) {
			const nameM = ct.match(/name="?([^";]+)"?/i) || disp.match(/filename="?([^";]+)"?/i);
			const filename = nameM ? decodeHeaderWord(nameM[1]) : 'attachment';
			const mimeType = ct.split(';')[0].trim() || 'application/octet-stream';
			let contentB64;
			if (enc.toLowerCase().trim() === 'base64') {
				contentB64 = body.replace(/\s/g, '');
			} else {
				contentB64 = Buffer.from(body, 'utf8').toString('base64');
			}
			const attachment = { filename, type: mimeType, content: contentB64 };
			// Satır içi görsel: gövdedeki cid: bağlantısı Content-ID ile eşleşir.
			// Alan kaybolursa alıcı kırık görsel alır (E-003).
			if (headers['content-id']) {
				attachment.contentId = headers['content-id'].trim().replace(/^<|>$/g, '');
			}
			attachments.push(attachment);
			return;
		}

		if (ct.startsWith('text/plain') && !textBody) {
			textBody = decodeTransfer(body, enc);
		} else if (ct.startsWith('text/html') && !htmlBody) {
			htmlBody = decodeTransfer(body, enc);
		}
	}

	walk(raw);
	return { textBody, htmlBody, attachments };
}

class SmtpSession {
	constructor(socket, config) {
		this.socket = socket;
		this.config = config;
		this.state = 'GREETING';
		this.authStep = null;
		this.authUser = null;
		this.authAttempts = 0;   // E-018: bağlantı başına kimlik denemesi
		this.mailFrom = '';
		this.rcptTo = [];
		this.dataMode = false;
		this.dataBuffer = '';
		this.dataBytes = 0;
		this.oversizeDiscard = false;   // 552 sonrası bitiş işaretine kadar yut
		this.rawHeaders = {};
		this.lineBuffer = '';
		this.client = new CloudMailClient(config.cloudMailUrl, {
			maxSyncEmails: config.maxSyncEmails,
		});
	}

	start() {
		this.send(`220 ${this.config.smtpDomain || 'smtp.bridge'} ESMTP cloud-mail-bridge`);

		// E-020: boşta kalan bağlantıyı düşür (bkz. imap-server.js).
		this.socket.setTimeout(Number(this.config.socketIdleTimeoutMs) || 300000);
		this.socket.on('timeout', () => {
			this.send('421 idle timeout');
			this.socket.destroy();
		});

		this.socket.setEncoding('utf8');
		this.socket.on('data', (chunk) => {
			this.lineBuffer += chunk;
			this.processBuffer();
		});

		this.socket.on('error', (err) => {
			if (err.code !== 'ECONNRESET') {
				console.error('[smtp] Socket error:', err.message);
			}
		});
	}

	send(line) {
		if (!this.socket.destroyed) {
			this.socket.write(line + '\r\n');
		}
	}

	processBuffer() {
		if (this.dataMode) {
			this.dataBuffer += this.lineBuffer;
			this.lineBuffer = '';
			this.dataBytes = Buffer.byteLength(this.dataBuffer, 'utf8');

			if (this.dataBytes > MAX_DATA_BYTES && !this.oversizeDiscard) {
				this.send('552 Message too large');
				// Gövdenin kalanı hâlâ sokette. dataMode'u kapatmak onu komut
				// olarak ayrıştırırdı (E-006); bitiş işaretine kadar yut.
				this.oversizeDiscard = true;
				this.dataBuffer = '';
				return;
			}

			// Check for end-of-data: \r\n.\r\n (or a bare ".\r\n" at the very start)
			let endIdx = this.dataBuffer.indexOf('\r\n.\r\n');
			let cutLen = 3; // keep the CRLF that precedes the terminating dot
			if (endIdx === -1 && this.dataBuffer.startsWith('.\r\n')) {
				endIdx = 0;
				cutLen = 0;
			}
			if (endIdx !== -1) {
				if (this.oversizeDiscard) {
					// Boyut aşımı bildirildi; gövde atılır, oturum temiz devam eder.
					this.dataBuffer = '';
					this.dataMode = false;
					this.oversizeDiscard = false;
					this.resetEnvelope();
					return;
				}
				const rawEmail = this.unstuffDots(this.dataBuffer.slice(0, endIdx));
				this.dataBuffer = '';
				this.dataMode = false;
				// Zarfı gönderim başlamadan kopyala ve senkron sıfırla: RFC 2920
				// pipelining'de istemci hemen yeni zarf kurabilir; sıfırlama
				// gönderimin sonunda yapılırsa o yeni zarfı silerdi (E-015).
				const envelope = { rcptTo: this.rcptTo.slice() };
				this.resetEnvelope();
				this.handleData(rawEmail, envelope).catch(err => {
					console.error('[smtp] handleData error:', err.message);
					this.send('451 Temporary failure, please try again');
				});
			}
			return;
		}

		// DATA dışı: satır sonu gelmeden tampon sınırı aştıysa bağlantıyı düşür.
		if (this.lineBuffer.length > MAX_LINE_BYTES) {
			this.send('500 Line too long');
			this.socket.destroy();
			return;
		}

		let nlIdx;
		while ((nlIdx = this.lineBuffer.indexOf('\n')) !== -1) {
			const line = this.lineBuffer.slice(0, nlIdx).replace(/\r$/, '');
			this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
			this.handleLine(line.trim());
			if (this.socket.destroyed) return;
		}
	}

	handleLine(line) {
		const upper = line.toUpperCase();

		if (this.authStep === 'LOGIN_USER') {
			this.authUser = Buffer.from(line, 'base64').toString('utf8');
			this.authStep = 'LOGIN_PASS';
			this.send('334 UGFzc3dvcmQ6'); // "Password:"
			return;
		}

		if (this.authStep === 'LOGIN_PASS') {
			const password = Buffer.from(line, 'base64').toString('utf8');
			this.authStep = null;
			this.doAuth(this.authUser, password);
			return;
		}

		if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
			this.state = 'GREETED';
			this.send(`250-${this.config.smtpDomain || 'smtp.bridge'} greets you`);
			this.send('250-SIZE 20971520');
			this.send('250-AUTH LOGIN PLAIN');
			this.send('250-8BITMIME');
			this.send('250 SMTPUTF8');
			return;
		}

		if (upper.startsWith('AUTH PLAIN')) {
			const b64 = line.slice('AUTH PLAIN'.length).trim();
			if (b64) {
				const decoded = Buffer.from(b64, 'base64').toString('utf8');
				const parts = decoded.split('\0');
				const user = parts[1] || parts[0];
				const pass = parts[2] || '';
				this.doAuth(user, pass);
			} else {
				this.authStep = 'PLAIN_WAIT';
				this.send('334 ');
			}
			return;
		}

		if (this.authStep === 'PLAIN_WAIT') {
			this.authStep = null;
			const decoded = Buffer.from(line, 'base64').toString('utf8');
			const parts = decoded.split('\0');
			const user = parts[1] || parts[0];
			const pass = parts[2] || '';
			this.doAuth(user, pass);
			return;
		}

		if (upper === 'AUTH LOGIN') {
			this.authStep = 'LOGIN_USER';
			this.send('334 VXNlcm5hbWU6'); // "Username:"
			return;
		}

		if (upper.startsWith('MAIL FROM:')) {
			if (!this.client.token) {
				this.send('530 Authentication required');
				return;
			}
			this.mailFrom = line.slice('MAIL FROM:'.length).trim().replace(/^<|>$/g, '');
			this.rcptTo = [];
			this.send('250 Ok');
			return;
		}

		if (upper.startsWith('RCPT TO:')) {
			// MAIL FROM ile aynı sözleşme (E-017): kimliksiz istemci zarf
			// kuramaz. Önceden 250 dönüyor, DATA'ya girip 20 MB'a kadar
			// gövdeyi ayrıştırtabiliyordu.
			if (!this.client.token) {
				this.send('530 Authentication required');
				return;
			}
			const addr = line.slice('RCPT TO:'.length).trim().replace(/^<|>$/g, '');
			if (this.rcptTo.length >= MAX_RCPT_TO) {
				this.send('452 Too many recipients');
				return;
			}
			this.rcptTo.push(addr);
			this.send('250 Ok');
			return;
		}

		if (upper === 'DATA') {
			if (this.rcptTo.length === 0) {
				this.send('503 Need RCPT before DATA');
				return;
			}
			this.dataMode = true;
			this.dataBuffer = '';
			this.dataBytes = 0;
			this.send('354 End data with <CR><LF>.<CR><LF>');
			return;
		}

		if (upper === 'QUIT') {
			this.send('221 Bye');
			this.socket.end();
			return;
		}

		if (upper === 'RSET') {
			this.resetEnvelope();
			this.send('250 Ok');
			return;
		}

		if (upper === 'NOOP') {
			this.send('250 Ok');
			return;
		}

		this.send('502 Command not implemented');
	}

	async doAuth(username, password) {
		// Deneme sayacı worker çağrısından ÖNCE artar (E-018): aksi hâlde
		// başarısız her deneme worker'da bir parola doğrulama maliyeti üretir.
		this.authAttempts++;
		if (this.authAttempts > MAX_AUTH_ATTEMPTS) {
			this.send('421 4.7.0 Too many authentication attempts');
			this.socket.destroy();
			return;
		}
		try {
			await this.client.login(username, password);
			this.account = await this.client.resolveAccount(username);
			this.authAttempts = 0;
			this.send('235 2.7.0 Authentication successful');
		} catch (err) {
			this.send('535 5.7.8 Authentication credentials invalid');
		}
	}

	async handleData(rawEmail, envelope) {
		// Hesap kontrolü ayrıştırmadan ÖNCE: kimlik doğrulanmış ama hesabı
		// çözülememiş oturum 20 MB'lık gövdeyi boşuna ayrıştırmasın (E-017).
		const accountId = this.account ? this.account.accountId : null;
		if (!accountId) {
			this.send('451 No account found, please re-authenticate');
			return;
		}

		const { headers } = parseMimePart(rawEmail);
		const { textBody, htmlBody, attachments } = extractTextHtml(rawEmail);

		// Envelope recipients (RCPT TO) are authoritative for delivery.
		const toAddrs = (envelope ? envelope.rcptTo : this.rcptTo).map(a => ({ name: '', address: a }));

		// Cc/Bcc come from the message headers; drop any that duplicate To.
		const taken = new Set(toAddrs.map(a => a.address.toLowerCase()));
		const ccAddrs = parseAddress(decodeHeaderWord(headers['cc'] || ''))
			.filter(a => !taken.has(a.address.toLowerCase()));
		ccAddrs.forEach(a => taken.add(a.address.toLowerCase()));
		const bccAddrs = parseAddress(decodeHeaderWord(headers['bcc'] || ''))
			.filter(a => !taken.has(a.address.toLowerCase()));

		const subject = decodeHeaderWord(headers['subject'] || '');

		const payload = {
			accountId,
			receiveEmail: toAddrs.map(a => a.address),
			ccEmail: ccAddrs.map(a => a.address),
			bccEmail: bccAddrs.map(a => a.address),
			subject,
			text: textBody || '',
			content: htmlBody || '',
			attachments,
		};

		// Threading: a reply carries In-Reply-To. cloud-mail needs the original
		// emailId (not the Message-ID) to link the sent mail into the thread and
		// to emit proper In-Reply-To/References headers, so resolve it first.
		const inReplyTo = this.extractFirstMessageId(headers['in-reply-to']);
		if (inReplyTo) {
			const original = await this.client.findByMessageId(inReplyTo).catch(err => {
				console.error('[smtp] Message-ID lookup failed:', err.message);
				return null;
			});
			if (original && original.emailId) {
				payload.sendType = 'reply';
				payload.emailId = original.emailId;
			}
		}

		try {
			await this.client.request('/email/send', {
				method: 'POST',
				body: payload,
			});
			this.send('250 2.0.0 Message accepted for delivery');
		} catch (err) {
			console.error('[smtp] send error:', err.message);
			this.send(`451 Temporary failure: ${err.message.slice(0, 60)}`);
		}
	}

	/**
	 * Pulls the first Message-ID out of an In-Reply-To/References header, which
	 * may hold several ids: "<a@x> <b@y>".
	 */
	extractFirstMessageId(raw) {
		if (!raw) return null;
		const match = String(raw).match(/<[^<>]+>/);
		if (match) return match[0];
		const bare = String(raw).trim().split(/\s+/)[0];
		return bare || null;
	}

	/**
	 * RFC 5321 transparency: a line starting with "." is transmitted as "..".
	 * Undo that stuffing before parsing the message.
	 */
	unstuffDots(raw) {
		return raw
			.replace(/(^|\r\n)\.\./g, '$1.')
			.replace(/(^|\r\n)\.(?=\r\n|$)/g, '$1');
	}

	resetEnvelope() {
		this.mailFrom = '';
		this.rcptTo = [];
		this.dataMode = false;
		this.dataBuffer = '';
		this.dataBytes = 0;
		this.oversizeDiscard = false;
	}
}

module.exports = { SmtpSession };
