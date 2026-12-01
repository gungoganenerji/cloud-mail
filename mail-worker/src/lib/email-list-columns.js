import { getTableColumns, sql } from 'drizzle-orm';
import email from '../entity/email';

export const EMAIL_LIST_TEXT_LEN = 300;

/** 去掉换行/回车/制表符，并压缩连续空格、标签间空白 */
function sqlStripWhitespace(column) {
	return sql`trim(replace(replace(replace(replace(replace(replace(
		coalesce(${column}, ''),
		char(13), ''),
		char(10), ''),
		char(9), ' '),
		'  ', ' '),
		'  ', ' '),
		'> <', '><'))`;
}

/** 完整查询：全部字段 */
export const emailListColumns = getTableColumns(email);

/** 摘要查询：列表 + 详情头部；有 text 则不读 content，没有才查 content（去空白），响应里不返回 content */
export const emailBriefColumns = {
	emailId: email.emailId,
	sendEmail: email.sendEmail,
	name: email.name,
	subject: email.subject,
	code: email.code,
	recipient: email.recipient,
	cc: email.cc,
	toEmail: email.toEmail,
	type: email.type,
	status: email.status,
	message: email.message,
	unread: email.unread,
	createTime: email.createTime,
	isDel: email.isDel,
	content: sql`CASE WHEN trim(coalesce(${email.text}, '')) != '' THEN NULL ELSE ${sqlStripWhitespace(email.content)} END`.as('content'),
	text: sql`substr(coalesce(${email.text}, ''), 1, ${EMAIL_LIST_TEXT_LEN})`.as('text'),
};

/**
 * IMAP/SMTP köprüsü için minimal sütun seti (full=2).
 *
 * Köprü yalnızca MIME üretmek için gereken alanları kullanır. `bcc`, `code`,
 * `status`, `message`, `resendEmailId`, `relation` gibi sütunlar hiç
 * okunmaz. D1'den daha az sütun çekmek Worker'ın CPU/bellek tüketimini
 * düşürür — Cloudflare'in 10 ms CPU limitinde (Error 1102) bu kritik.
 */
export const emailBridgeColumns = {
	emailId: email.emailId,
	sendEmail: email.sendEmail,
	name: email.name,
	senderEmail: email.senderEmail,
	accountId: email.accountId,
	userId: email.userId,
	subject: email.subject,
	text: email.text,
	content: email.content,
	cc: email.cc,
	recipient: email.recipient,
	toEmail: email.toEmail,
	toName: email.toName,
	inReplyTo: email.inReplyTo,
	messageId: email.messageId,
	type: email.type,
	unread: email.unread,
	createTime: email.createTime,
};
