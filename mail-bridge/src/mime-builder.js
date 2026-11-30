'use strict';

const crypto = require('crypto');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Encodes non-ASCII header text using RFC 2047 UTF-8 Base64.
 */
function encodeHeaderWord(str) {
	if (!str) return '';
	const clean = String(str).replace(/[\r\n]+/g, ' ');
	if (/^[\x20-\x7E]*$/.test(clean)) return clean;
	return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function formatAddress(name, email) {
	const addr = (email || 'unknown@localhost').replace(/[<> \r\n]/g, '');
	if (!name || name === addr) return `<${addr}>`;
	return `${encodeHeaderWord(name)} <${addr}>`;
}

function parseJsonList(raw) {
	if (!raw) return [];
	if (Array.isArray(raw)) return raw;
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function formatAddressList(rawList, fallbackEmail, fallbackName) {
	const list = parseJsonList(rawList);
	if (list.length > 0) {
		return list
			.map(item => {
				if (typeof item === 'string') return formatAddress('', item);
				return formatAddress(item.name || '', item.address || item.email || '');
			})
			.filter(Boolean)
			.join(', ');
	}
	if (fallbackEmail) {
		return formatAddress(fallbackName || '', fallbackEmail);
	}
	return '<unknown@localhost>';
}

function parseDate(createTime) {
	if (!createTime) return new Date();
	// cloud-mail stores SQLite CURRENT_TIMESTAMP as "YYYY-MM-DD HH:MM:SS" (UTC)
	const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(createTime)
		? createTime.replace(' ', 'T') + 'Z'
		: createTime;
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? new Date() : d;
}

function formatRfc2822Date(createTime) {
	return parseDate(createTime).toUTCString().replace('GMT', '+0000');
}

function formatImapInternalDate(createTime) {
	const d = parseDate(createTime);
	const day = String(d.getUTCDate()).padStart(2, ' ');
	const mon = MONTHS[d.getUTCMonth()];
	const year = d.getUTCFullYear();
	const hh = String(d.getUTCHours()).padStart(2, '0');
	const mm = String(d.getUTCMinutes()).padStart(2, '0');
	const ss = String(d.getUTCSeconds()).padStart(2, '0');
	return `${day}-${mon}-${year} ${hh}:${mm}:${ss} +0000`;
}

function wrapBase64(str) {
	const b64 = Buffer.from(str || '', 'utf8').toString('base64');
	return b64.replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
}

function stripHtml(html) {
	if (!html) return '';
	return String(html)
		.replace(/<style[\s\S]*?<\/style>/gi, '')
		.replace(/<script[\s\S]*?<\/script>/gi, '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.trim();
}

/**
 * Builds an RFC 5322 MIME message (headers + body) from a cloud-mail email row.
 */
function buildRawMime(email) {
	const fromEmail = email.sendEmail || email.senderEmail || 'unknown@localhost';
	const fromHeader = formatAddress(email.name || '', fromEmail);
	const toHeader = formatAddressList(email.recipient, email.toEmail, email.toName);
	const ccList = parseJsonList(email.cc);
	const ccHeader = ccList.length > 0 ? formatAddressList(ccList) : '';

	const subject = encodeHeaderWord(email.subject || '(Konu Yok)');
	const dateHeader = formatRfc2822Date(email.createTime);
	const msgId = email.messageId
		? (email.messageId.startsWith('<') ? email.messageId : `<${email.messageId}>`)
		: `<cm-${email.emailId}@cloud-mail.local>`;

	const headers = [
		`From: ${fromHeader}`,
		`To: ${toHeader}`,
	];
	if (ccHeader) headers.push(`Cc: ${ccHeader}`);
	headers.push(
		`Subject: ${subject}`,
		`Date: ${dateHeader}`,
		`Message-ID: ${msgId}`,
		`MIME-Version: 1.0`,
	);
	if (email.inReplyTo) {
		const replyTo = email.inReplyTo.startsWith('<') ? email.inReplyTo : `<${email.inReplyTo}>`;
		headers.push(`In-Reply-To: ${replyTo}`);
	}

	const htmlBody = (email.content || '').trim();
	let textBody = (email.text || '').trim();
	if (!textBody && htmlBody) {
		textBody = stripHtml(htmlBody);
	}

	// Append attachment info cleanly if attachments exist
	const attList = Array.isArray(email.attList) ? email.attList : [];
	if (attList.length > 0) {
		const attLines = attList.map(a => `- ${a.filename || 'dosya'} (${a.size || 0} bytes)`);
		textBody = `${textBody}\n\n--- Ekler ---\n${attLines.join('\n')}`.trim();
	}

	let bodyPart = '';
	if (htmlBody && textBody) {
		const boundary = 'cm_' + crypto.randomBytes(12).toString('hex');
		headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
		bodyPart = [
			`--${boundary}`,
			`Content-Type: text/plain; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
			``,
			wrapBase64(textBody),
			``,
			`--${boundary}`,
			`Content-Type: text/html; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
			``,
			wrapBase64(htmlBody),
			``,
			`--${boundary}--`,
			``,
		].join('\r\n');
	} else if (htmlBody) {
		headers.push(
			`Content-Type: text/html; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
		);
		bodyPart = wrapBase64(htmlBody) + '\r\n';
	} else {
		headers.push(
			`Content-Type: text/plain; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
		);
		bodyPart = wrapBase64(textBody || '') + '\r\n';
	}

	const headerText = headers.join('\r\n') + '\r\n\r\n';
	const fullText = headerText + bodyPart;
	return {
		raw: Buffer.from(fullText, 'utf8'),
		headerRaw: Buffer.from(headerText, 'utf8'),
		bodyRaw: Buffer.from(bodyPart, 'utf8'),
		hasMultipart: Boolean(htmlBody && textBody),
		hasHtml: Boolean(htmlBody),
	};
}

function imapQuote(val) {
	if (val === null || val === undefined) return 'NIL';
	const s = String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');
	return `"${s}"`;
}

function imapAddressStruct(name, email) {
	const addr = (email || 'unknown@localhost').trim();
	const atIdx = addr.indexOf('@');
	const mailbox = atIdx > -1 ? addr.slice(0, atIdx) : addr;
	const host = atIdx > -1 ? addr.slice(atIdx + 1) : 'localhost';
	return `(${name ? imapQuote(encodeHeaderWord(name)) : 'NIL'} NIL ${imapQuote(mailbox)} ${imapQuote(host)})`;
}

function imapAddressListStruct(rawList, fallbackEmail, fallbackName) {
	const list = parseJsonList(rawList);
	if (list.length > 0) {
		const structs = list.map(item => {
			if (typeof item === 'string') return imapAddressStruct('', item);
			return imapAddressStruct(item.name || '', item.address || item.email || '');
		});
		return `(${structs.join('')})`;
	}
	if (fallbackEmail) {
		return `(${imapAddressStruct(fallbackName || '', fallbackEmail)})`;
	}
	return 'NIL';
}

/**
 * Builds IMAP ENVELOPE response string.
 */
function buildEnvelope(email) {
	const date = imapQuote(formatRfc2822Date(email.createTime));
	const subject = imapQuote(encodeHeaderWord(email.subject || ''));
	const fromEmail = email.sendEmail || email.senderEmail || 'unknown@localhost';
	const from = `(${imapAddressStruct(email.name || '', fromEmail)})`;
	const sender = from;
	const replyTo = from;
	const to = imapAddressListStruct(email.recipient, email.toEmail, email.toName);
	const ccList = parseJsonList(email.cc);
	const cc = ccList.length > 0 ? imapAddressListStruct(ccList) : 'NIL';
	const bcc = 'NIL';
	const inReplyTo = email.inReplyTo ? imapQuote(email.inReplyTo) : 'NIL';
	const msgId = imapQuote(email.messageId || `<cm-${email.emailId}@cloud-mail.local>`);

	return `(${date} ${subject} ${from} ${sender} ${replyTo} ${to} ${cc} ${bcc} ${inReplyTo} ${msgId})`;
}

/**
 * Builds IMAP BODYSTRUCTURE response string matching buildRawMime().
 */
function buildBodyStructure(mime) {
	if (mime.hasMultipart) {
		const part1 = `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${mime.bodyRaw.length} 1 NIL NIL NIL NIL)`;
		const part2 = `("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${mime.bodyRaw.length} 1 NIL NIL NIL NIL)`;
		return `(${part1}${part2} "ALTERNATIVE" ("BOUNDARY" "cm") NIL NIL NIL)`;
	}
	const subtype = mime.hasHtml ? 'HTML' : 'PLAIN';
	return `("TEXT" "${subtype}" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${mime.bodyRaw.length} 1 NIL NIL NIL NIL)`;
}

module.exports = {
	buildRawMime,
	buildEnvelope,
	buildBodyStructure,
	formatImapInternalDate,
	DAYS,
};
