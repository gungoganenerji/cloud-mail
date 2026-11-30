'use strict';

const crypto = require('crypto');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function encodeHeaderWord(str) {
	if (!str) return '';
	const clean = String(str).replace(/[\r\n]+/g, ' ');
	if (/^[\x20-\x7E]*$/.test(clean)) return clean;
	return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/**
 * Message-ID / In-Reply-To gibi ham yazılan başlık değerlerinden CRLF'i atar.
 * Bu değerler gelen mailin başlığından geliyor: gönderen seçebiliyor, o yüzden
 * temizlenmezlerse MIME'e yeni başlık enjekte edilebilir. Ölçüm: E-007.
 */
function stripHeaderBreaks(str) {
	return String(str).replace(/[\r\n]+/g, '');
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
	if (fallbackEmail) return formatAddress(fallbackName || '', fallbackEmail);
	return '<unknown@localhost>';
}

function parseDate(createTime) {
	if (!createTime) return new Date();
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

function bufToBase64Lines(buf) {
	const b64 = buf.toString('base64');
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

const ATT_MAX_BYTES = 4 * 1024 * 1024;   // 4 MB per attachment
const ATT_TOTAL_MAX = 10 * 1024 * 1024;  // 10 MB total per email

function decodeEntities(value) {
	return String(value)
		.replace(/&amp;/gi, '&')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>');
}

/** /proxy?url=<encoded> → özgün harici adres; değilse null. */
function originalFromProxy(src) {
	if (!src || !src.includes('/proxy?')) return null;
	const query = src.slice(src.indexOf('?') + 1);
	for (const pair of query.split('&')) {
		const eq = pair.indexOf('=');
		if (eq === -1) continue;
		if (pair.slice(0, eq) !== 'url') continue;
		try {
			const url = decodeURIComponent(pair.slice(eq + 1));
			return /^https?:\/\//i.test(url) ? url : null;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Tek bir görsel adresini istemcinin çözebileceği biçime çevirir.
 *
 * cloud-mail içeriği göreli saklıyor: `{{domain}}/attachments/<key>` (yer
 * tutucu yalnızca Vue şablonunda '/' olur), `/attachments/<key>`, `/oss/<key>`
 * ve harici görseller için imzalı `/proxy?url=...` sarmalı. IMAP istemcisinin
 * taban adresi yoktur; ham MIME'de bu adresler kırıktır.
 * Ölçüm: docs/experiments/E-001.md
 */
function resolveImageSrc(src, baseUrl) {
	const value = decodeEntities(String(src || '').trim());
	if (!value) return src;

	// İstemcinin kendi çözdüğü biçimler dokunulmadan geçer.
	if (/^(https?:|data:|cid:)/i.test(value)) return src;

	// Protokol-göreli //host/yol → https:
	if (value.startsWith('//')) return 'https:' + value;

	// İmzalı proxy bağlantısı 1 saat yaşar; kalıcı MIME'e özgün adres gömülür.
	const proxied = originalFromProxy(value);
	if (proxied) return proxied;

	if (!baseUrl) return src;
	const base = String(baseUrl).replace(/\/+$/, '');

	const rooted = value.replace(/^\{\{domain\}\}/, '');
	if (rooted.startsWith('/')) return base + rooted;

	return src;
}

/** HTML'deki <img src> ve <img srcset> adreslerini mutlaklaştırır. */
function resolveImageUrls(html, baseUrl) {
	if (!html) return html;

	const resolveSet = (value) => value
		.split(',')
		.map(part => part.trim())
		.filter(Boolean)
		.map(part => {
			const space = part.search(/\s/);
			const url = space === -1 ? part : part.slice(0, space);
			const descriptor = space === -1 ? '' : part.slice(space);
			return resolveImageSrc(url, baseUrl) + descriptor;
		})
		.join(', ');

	return String(html).replace(/<img\b[^>]*>/gi, (tag) => tag
		.replace(/(\bsrc\s*=\s*")([^"]*)(")/gi, (m, open, value, close) => open + resolveImageSrc(value, baseUrl) + close)
		.replace(/(\bsrc\s*=\s*')([^']*)(')/gi, (m, open, value, close) => open + resolveImageSrc(value, baseUrl) + close)
		.replace(/(\bsrcset\s*=\s*")([^"]*)(")/gi, (m, open, value, close) => open + resolveSet(value) + close)
		.replace(/(\bsrcset\s*=\s*')([^']*)(')/gi, (m, open, value, close) => open + resolveSet(value) + close));
}

/**
 * Builds an RFC 5322 MIME message from a cloud-mail email row.
 * fetchAttachment(key) → Buffer | null  (optional; pass null to skip)
 * baseUrl: cloud-mail sunucu adresi — göreli görsel adreslerini mutlaklaştırır.
 */
async function buildRawMime(email, fetchAttachment = null, baseUrl = '') {
	const fromEmail = email.sendEmail || email.senderEmail || 'unknown@localhost';
	const fromHeader = formatAddress(email.name || '', fromEmail);
	const toHeader = formatAddressList(email.recipient, email.toEmail, email.toName);
	const ccList = parseJsonList(email.cc);
	const ccHeader = ccList.length > 0 ? formatAddressList(ccList) : '';

	const subject = encodeHeaderWord(email.subject || '(Konu Yok)');
	const dateHeader = formatRfc2822Date(email.createTime);
	const msgId = email.messageId
		? stripHeaderBreaks(email.messageId.startsWith('<') ? email.messageId : `<${email.messageId}>`)
		: `<cm-${email.emailId}@cloud-mail.local>`;

	const baseHeaders = [
		`From: ${fromHeader}`,
		`To: ${toHeader}`,
	];
	if (ccHeader) baseHeaders.push(`Cc: ${ccHeader}`);
	baseHeaders.push(
		`Subject: ${subject}`,
		`Date: ${dateHeader}`,
		`Message-ID: ${msgId}`,
		`MIME-Version: 1.0`,
	);
	if (email.inReplyTo) {
		const raw = stripHeaderBreaks(email.inReplyTo);
		const replyTo = raw.startsWith('<') ? raw : `<${raw}>`;
		baseHeaders.push(`In-Reply-To: ${replyTo}`);
	}

	const htmlBody = resolveImageUrls((email.content || '').trim(), baseUrl);
	let textBody = (email.text || '').trim();
	if (!textBody && htmlBody) textBody = stripHtml(htmlBody);

	// ── Fetch attachment data ──────────────────────────────────────────────────
	const attList = Array.isArray(email.attList) ? email.attList : [];
	const attData = []; // { att, buf }

	if (fetchAttachment && attList.length > 0) {
		let totalFetched = 0;
		for (const att of attList) {
			if (!att.key) continue;
			if (totalFetched >= ATT_TOTAL_MAX) break;
			const remaining = ATT_TOTAL_MAX - totalFetched;
			const limit = Math.min(ATT_MAX_BYTES, remaining);
			const buf = await fetchAttachment(att.key, limit).catch(() => null);
			if (buf) {
				attData.push({ att, buf });
				totalFetched += buf.length;
			}
		}
	}

	// If we have attachments that couldn't be fetched, note them in text
	const skippedAtts = attList.filter(a => !attData.find(d => d.att.key === a.key));
	if (skippedAtts.length > 0) {
		const lines = skippedAtts.map(a => `- ${a.filename || 'dosya'} (${a.size ? Math.round(a.size / 1024) + ' KB' : '?'})`);
		textBody = `${textBody}\n\n--- Ekler (cloud-mail üzerinden görüntüleyiniz) ---\n${lines.join('\n')}`.trim();
	}

	// ── Build body parts ──────────────────────────────────────────────────────
	const outerBoundary = 'cm_outer_' + crypto.randomBytes(8).toString('hex');
	const innerBoundary = 'cm_inner_' + crypto.randomBytes(8).toString('hex');
	const hasAtts = attData.length > 0;
	const hasHtml = Boolean(htmlBody);
	const hasBoth = Boolean(htmlBody && textBody);

	let headerLines;
	let bodyStr;
	let bodySectionStr = null; // part 1 of multipart/mixed (body only, no attachments)

	if (hasAtts) {
		// multipart/mixed → (multipart/alternative | text/plain) + attachments
		headerLines = [...baseHeaders, `Content-Type: multipart/mixed; boundary="${outerBoundary}"`];

		// Part 1: the body on its own, so BODY[1] does not leak attachments.
		const sectionLines = [];
		if (hasBoth) {
			sectionLines.push(
				`Content-Type: multipart/alternative; boundary="${innerBoundary}"`,
				``,
				`--${innerBoundary}`,
				`Content-Type: text/plain; charset="UTF-8"`,
				`Content-Transfer-Encoding: base64`,
				``,
				wrapBase64(textBody),
				``,
				`--${innerBoundary}`,
				`Content-Type: text/html; charset="UTF-8"`,
				`Content-Transfer-Encoding: base64`,
				``,
				wrapBase64(htmlBody),
				``,
				`--${innerBoundary}--`,
			);
		} else {
			sectionLines.push(
				`Content-Type: ${hasHtml ? 'text/html' : 'text/plain'}; charset="UTF-8"`,
				`Content-Transfer-Encoding: base64`,
				``,
				wrapBase64(htmlBody || textBody),
			);
		}
		bodySectionStr = sectionLines.join('\r\n') + '\r\n';

		const bodyPartLines = [];
		bodyPartLines.push(`--${outerBoundary}`);
		bodyPartLines.push(bodySectionStr.replace(/\r\n$/, ''));

		// Attachment sections
		for (const { att, buf } of attData) {
			const mime = att.mimeType || 'application/octet-stream';
			const fname = encodeHeaderWord(att.filename || 'attachment');
			bodyPartLines.push(`--${outerBoundary}`);
			bodyPartLines.push(`Content-Type: ${mime}; name="${fname}"`);
			bodyPartLines.push(`Content-Transfer-Encoding: base64`);
			bodyPartLines.push(`Content-Disposition: attachment; filename="${fname}"`);
			bodyPartLines.push('');
			bodyPartLines.push(bufToBase64Lines(buf));
		}
		bodyPartLines.push(`--${outerBoundary}--`);
		bodyStr = bodyPartLines.join('\r\n') + '\r\n';

	} else if (hasBoth) {
		headerLines = [...baseHeaders, `Content-Type: multipart/alternative; boundary="${innerBoundary}"`];
		bodyStr = [
			`--${innerBoundary}`,
			`Content-Type: text/plain; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
			``,
			wrapBase64(textBody),
			``,
			`--${innerBoundary}`,
			`Content-Type: text/html; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
			``,
			wrapBase64(htmlBody),
			``,
			`--${innerBoundary}--`,
			``,
		].join('\r\n');

	} else {
		const subtype = hasHtml ? 'HTML' : 'PLAIN';
		headerLines = [
			...baseHeaders,
			`Content-Type: text/${subtype.toLowerCase()}; charset="UTF-8"`,
			`Content-Transfer-Encoding: base64`,
		];
		bodyStr = wrapBase64(htmlBody || textBody || '') + '\r\n';
	}

	const headerText = headerLines.join('\r\n') + '\r\n\r\n';
	const fullText = headerText + bodyStr;
	const rawBuf = Buffer.from(fullText, 'utf8');
	const headerBuf = Buffer.from(headerText, 'utf8');
	const bodyBuf = Buffer.from(bodyStr, 'utf8');

	return {
		raw: rawBuf,
		headerRaw: headerBuf,
		bodyRaw: bodyBuf,
		bodySectionRaw: bodySectionStr ? Buffer.from(bodySectionStr, 'utf8') : bodyBuf,
		textPartRaw: hasBoth ? Buffer.from(wrapBase64(textBody), 'utf8') : (hasHtml ? null : bodyBuf),
		htmlPartRaw: hasHtml ? Buffer.from(wrapBase64(htmlBody), 'utf8') : null,
		hasAtts,
		hasHtml,
		hasBoth,
		attData,
		outerBoundary,
		innerBoundary,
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
	if (fallbackEmail) return `(${imapAddressStruct(fallbackName || '', fallbackEmail)})`;
	return 'NIL';
}

function buildEnvelope(email) {
	const date = imapQuote(formatRfc2822Date(email.createTime));
	const subject = imapQuote(encodeHeaderWord(email.subject || ''));
	const fromEmail = email.sendEmail || email.senderEmail || 'unknown@localhost';
	const from = `(${imapAddressStruct(email.name || '', fromEmail)})`;
	const to = imapAddressListStruct(email.recipient, email.toEmail, email.toName);
	const ccList = parseJsonList(email.cc);
	const cc = ccList.length > 0 ? imapAddressListStruct(ccList) : 'NIL';
	const inReplyTo = email.inReplyTo ? imapQuote(email.inReplyTo) : 'NIL';
	const msgId = imapQuote(email.messageId || `<cm-${email.emailId}@cloud-mail.local>`);
	return `(${date} ${subject} ${from} ${from} ${from} ${to} ${cc} NIL ${inReplyTo} ${msgId})`;
}

function buildBodyStructure(mime) {
	const textSize = mime.textPartRaw ? mime.textPartRaw.length : mime.bodyRaw.length;
	const htmlSize = mime.htmlPartRaw ? mime.htmlPartRaw.length : mime.bodyRaw.length;

	if (mime.hasAtts) {
		const textPart = mime.hasBoth
			? `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${textSize} 1)("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${htmlSize} 1) "ALTERNATIVE" ("BOUNDARY" "${mime.innerBoundary}") NIL NIL NIL)`
			: `("TEXT" "${mime.hasHtml ? 'HTML' : 'PLAIN'}" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${(mime.bodySectionRaw || mime.bodyRaw).length} 1)`;

		const attParts = mime.attData.map(({ att, buf }) => {
			const mimeType = att.mimeType || 'application/octet-stream';
			const [type, sub] = mimeType.split('/');
			const fname = att.filename ? imapQuote(att.filename) : 'NIL';
			const b64Size = Math.ceil(buf.length / 3) * 4;
			return `("${(type || 'APPLICATION').toUpperCase()}" "${(sub || 'OCTET-STREAM').toUpperCase()}" NIL NIL NIL "BASE64" ${b64Size} NIL ("ATTACHMENT" ("FILENAME" ${fname})) NIL NIL)`;
		}).join('');

		return `(${textPart}${attParts} "MIXED" ("BOUNDARY" "${mime.outerBoundary}") NIL NIL NIL)`;
	}

	if (mime.hasBoth) {
		return `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${textSize} 1)("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${htmlSize} 1) "ALTERNATIVE" ("BOUNDARY" "${mime.innerBoundary}") NIL NIL NIL)`;
	}

	const subtype = mime.hasHtml ? 'HTML' : 'PLAIN';
	return `("TEXT" "${subtype}" ("CHARSET" "UTF-8") NIL NIL "BASE64" ${mime.bodyRaw.length} 1 NIL NIL NIL NIL)`;
}

module.exports = {
	buildRawMime,
	buildEnvelope,
	buildBodyStructure,
	formatImapInternalDate,
};
