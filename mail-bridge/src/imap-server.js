'use strict';

const tls = require('tls');
const { CloudMailClient } = require('./cloudmail-client');
const {
	buildRawMime,
	buildEnvelope,
	buildBodyStructure,
	formatImapInternalDate,
} = require('./mime-builder');

const CAPABILITIES = 'IMAP4rev1 AUTH=PLAIN AUTH=LOGIN ID IDLE LITERAL+ UNSELECT NAMESPACE';

// İstemci kontrollü girdi sınırları (E-005). Köprü 128 MB RAM bütçesiyle
// çalışır; SMTP'de MAX_DATA_BYTES var, burada karşılığı yoktu: kimlik
// doğrulamasından önce bile tek bağlantı süreci OOM'a sürükleyebiliyordu.
const MAX_LINE_BYTES = 64 * 1024;            // CRLF'e kadar tek komut satırı
const MAX_LITERAL_BYTES = 1024 * 1024;       // APPEND dışı literal gövdesi
const MAX_AUTH_ATTEMPTS = 5;                 // bağlantı başına kimlik denemesi (E-018)
// E-022: MIME önbelleği bayt bütçesiyle sınırlanır. Girdi sayısı belleği
// belirlemiyordu; 128 MB süreç bütçesinin yarısı tek oturuma ayrıldı.
const MAX_MIME_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_MIME_CACHE_ENTRIES = 20;

const MAILBOXES = [
	{ name: 'INBOX', type: 0, attrs: '\\HasNoChildren' },
	{ name: 'Sent', type: 1, attrs: '\\HasNoChildren \\Sent' },
];

function findMailbox(name) {
	const clean = String(name || '').replace(/^"|"$/g, '').trim();
	if (clean.toUpperCase() === 'INBOX') return MAILBOXES[0];
	if (clean.toLowerCase() === 'sent' || clean.toLowerCase() === 'sent items') return MAILBOXES[1];
	return null;
}

/**
 * Parses an IMAP sequence/UID set like "1:5,7,10:*" against a sorted list of numbers.
 */
function parseIdSet(setStr, allIds) {
	if (!setStr || allIds.length === 0) return new Set();
	const maxVal = allIds[allIds.length - 1];
	const result = new Set();

	for (const part of setStr.split(',')) {
		if (!part) continue;
		const colonIdx = part.indexOf(':');
		if (colonIdx === -1) {
			const n = part === '*' ? maxVal : Number(part);
			if (!Number.isNaN(n)) result.add(n);
		} else {
			const aRaw = part.slice(0, colonIdx);
			const bRaw = part.slice(colonIdx + 1);
			const a = aRaw === '*' ? maxVal : Number(aRaw);
			const b = bRaw === '*' ? maxVal : Number(bRaw);
			if (Number.isNaN(a) || Number.isNaN(b)) continue;
			const lo = Math.min(a, b);
			const hi = Math.max(a, b);
			for (const id of allIds) {
				if (id >= lo && id <= hi) result.add(id);
			}
		}
	}
	return result;
}

/**
 * Tokenizes an IMAP command line (after tag & command) respecting quotes and parentheses.
 */
function tokenizeArgs(str) {
	const tokens = [];
	let i = 0;
	const len = str.length;

	while (i < len) {
		while (i < len && str[i] === ' ') i++;
		if (i >= len) break;

		const ch = str[i];
		if (ch === '"') {
			i++;
			let val = '';
			while (i < len && str[i] !== '"') {
				if (str[i] === '\\' && i + 1 < len) {
					i++;
				}
				val += str[i++];
			}
			i++; // skip closing quote
			tokens.push(val);
		} else if (ch === '(') {
			let depth = 0;
			const start = i;
			while (i < len) {
				if (str[i] === '"') {
					i++;
					while (i < len && str[i] !== '"') {
						if (str[i] === '\\') i++;
						i++;
					}
				} else if (str[i] === '(') {
					depth++;
				} else if (str[i] === ')') {
					depth--;
					if (depth === 0) {
						i++;
						break;
					}
				}
				i++;
			}
			tokens.push(str.slice(start, i));
		} else {
			let val = '';
			while (i < len && str[i] !== ' ') {
				val += str[i++];
			}
			tokens.push(val);
		}
	}
	return tokens;
}

function expandFetchItems(rawItem) {
	let str = rawItem.trim();
	if (str.startsWith('(') && str.endsWith(')')) {
		str = str.slice(1, -1).trim();
	}

	// Split top-level items respecting [...] and (...)
	const items = [];
	let i = 0;
	while (i < str.length) {
		while (i < str.length && str[i] === ' ') i++;
		if (i >= str.length) break;

		let start = i;
		let bracketDepth = 0;
		let parenDepth = 0;
		while (i < str.length) {
			const c = str[i];
			if (c === '[') bracketDepth++;
			else if (c === ']') bracketDepth = Math.max(0, bracketDepth - 1);
			else if (c === '(') parenDepth++;
			else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
			else if (c === ' ' && bracketDepth === 0 && parenDepth === 0) break;
			i++;
		}
		const token = str.slice(start, i);
		const upper = token.toUpperCase();
		if (upper === 'ALL') {
			items.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE');
		} else if (upper === 'FAST') {
			items.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE');
		} else if (upper === 'FULL') {
			items.push('FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY');
		} else {
			items.push(token);
		}
	}
	return items;
}

function extractHeaderFields(headerBuf, fieldNames) {
	const wanted = new Set(fieldNames.map(f => f.toLowerCase()));
	const lines = headerBuf.toString('utf8').split('\r\n');
	const out = [];
	let keep = false;
	for (const line of lines) {
		if (line === '') break;
		if (/^[ \t]/.test(line)) {
			if (keep) out.push(line);
		} else {
			const colon = line.indexOf(':');
			const name = colon > -1 ? line.slice(0, colon).trim().toLowerCase() : '';
			keep = wanted.has(name);
			if (keep) out.push(line);
		}
	}
	return Buffer.from(out.join('\r\n') + '\r\n\r\n', 'utf8');
}

function slicePartial(buf, partialSpec) {
	if (!partialSpec) return buf;
	const m = partialSpec.match(/^<(\d+)\.(\d+)>$/);
	if (!m) return buf;
	const offset = Number(m[1]);
	const length = Number(m[2]);
	return buf.subarray(offset, offset + length);
}

/** Bu FETCH öğesi MIME gövdesi kurmayı gerektiriyor mu? (E-008) */
function needsMime(item) {
	return !['UID', 'FLAGS', 'INTERNALDATE', 'ENVELOPE'].includes(item.toUpperCase());
}

class ImapSession {
	constructor(socket, config) {
		this.socket = socket;
		this.config = config;
		this.state = 'NON_AUTH'; // NON_AUTH | AUTH | SELECTED
		this.client = new CloudMailClient(config.cloudMailUrl, {
			maxSyncEmails: config.maxSyncEmails,
		});
		this.account = null;
		this.selectedMailbox = null;
		this.readOnly = false;
		this.messages = []; // sorted ascending by emailId
		this.deletedUids = new Set();
		this.folderCache = new Map(); // type -> { ts, messages }
		this.mimeCache = new Map(); // emailId -> Promise<mime> (cleared on folder switch)
		this.mimeCacheBytes = new Map(); // emailId -> çözülmüş MIME boyutu (E-022)
		this.uidNextHighWater = new Map(); // type -> UIDNEXT yüksek-su işareti (E-013)
		this.idleTag = null;
		this.idleTimer = null;
		this.idlePollTimer = null;

		// APPEND drain state
		this.appendTag = null;
		this.appendDrainRemaining = 0;

		// Stream parsing state for IMAP literals
		this.buffer = Buffer.alloc(0);
		this.pendingLine = '';
		this.literalRemaining = 0;
		this.literalChunks = [];
		this.pendingAuthTag = null;
		this.authLoginTag = null;
		this.authLoginStep = null;
		this.authLoginUser = null;
		this.authAttempts = 0;   // E-018: bağlantı başına kimlik denemesi
		this.processing = Promise.resolve();
	}

	start() {
		this.send(`* OK [CAPABILITY ${CAPABILITIES}] cloud-mail IMAP bridge ready`);

		// E-020: boşta kalan bağlantıyı düşür. IDLE keepalive'ı 60 sn olduğu için
		// varsayılan ondan uzun (config.js); aksi hâlde meşru IDLE düşerdi.
		this.socket.setTimeout(Number(this.config.socketIdleTimeoutMs) || 300000);
		this.socket.on('timeout', () => {
			this.send('* BYE idle timeout');
			this.socket.destroy();
		});

		this.socket.on('data', (chunk) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.processing = this.processing.then(() => this.consumeBuffer()).catch(err => {
				console.error('[imap] Session error:', err.message);
			});
		});

		this.socket.on('error', (err) => {
			if (err.code !== 'ECONNRESET') {
				console.error('[imap] Socket error:', err.message);
			}
		});

		this.socket.on('close', () => {
			if (this.idleTimer) clearInterval(this.idleTimer);
			if (this.idlePollTimer) clearInterval(this.idlePollTimer);
			this.mimeCache.clear();
			this.mimeCacheBytes.clear();
			this.folderCache.clear();
		});
	}

	send(line) {
		if (this.config.imapTrace) {
			console.log(`[imap] > ${String(line).slice(0, 200)}`);
		}
		if (!this.socket.destroyed) {
			this.socket.write(line + '\r\n');
		}
	}

	sendRaw(buf) {
		if (!this.socket.destroyed) {
			this.socket.write(buf);
		}
	}

	/**
	 * Sınırı aşan istemci girdisinde: hata bildir, tamponu boşalt, bağlantıyı
	 * kapat. Aynı akışta devam etmek, kalan baytları komut sanıp ayrıştırmak
	 * olurdu. Ölçüm: docs/experiments/E-005.md
	 */
	rejectOversized(reason) {
		this.send('* BYE ' + reason);
		this.buffer = Buffer.alloc(0);
		this.pendingLine = '';
		this.literalChunks = [];
		this.literalRemaining = 0;
		this.socket.destroy();
	}

	async consumeBuffer() {
		while (this.buffer.length > 0) {

			// ── APPEND drain mode: discard literal bytes without storing ──────────
			if (this.appendDrainRemaining > 0) {
				const take = Math.min(this.appendDrainRemaining, this.buffer.length);
				this.buffer = this.buffer.subarray(take);
				this.appendDrainRemaining -= take;
				if (this.appendDrainRemaining === 0 && this.appendTag) {
					// Drain done — flush trailing \r\n then acknowledge
					const tag = this.appendTag;
					this.appendTag = null;
					// Skip one CRLF that follows the literal
					if (this.buffer.length >= 2 && this.buffer[0] === 0x0d && this.buffer[1] === 0x0a) {
						this.buffer = this.buffer.subarray(2);
					} else if (this.buffer.length >= 1 && this.buffer[0] === 0x0a) {
						this.buffer = this.buffer.subarray(1);
					}
					this.send(`${tag} OK [APPENDUID 1 1] APPEND completed`);
				}
				continue;
			}

			if (this.literalRemaining > 0) {
				const take = Math.min(this.literalRemaining, this.buffer.length);
				this.literalChunks.push(this.buffer.subarray(0, take));
				this.buffer = this.buffer.subarray(take);
				this.literalRemaining -= take;

				if (this.literalRemaining === 0) {
					const litVal = Buffer.concat(this.literalChunks).toString('utf8');
					this.literalChunks = [];
					// Append as quoted string so tokenizer keeps it intact
					const escaped = litVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
					this.pendingLine += `"${escaped}"`;
				} else {
					break;
				}
			}

			const crlfIdx = this.buffer.indexOf('\r\n');
			const lfIdx = this.buffer.indexOf('\n');
			let lineEnd = -1;
			let sepLen = 0;
			if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
				lineEnd = crlfIdx;
				sepLen = 2;
			} else if (lfIdx !== -1) {
				lineEnd = lfIdx;
				sepLen = 1;
			}

			if (lineEnd === -1) {
				// Satır sonu gelmeden tampon sınırı aştıysa bağlantıyı düşür.
				if (this.buffer.length + this.pendingLine.length > MAX_LINE_BYTES) {
					this.rejectOversized('command line too long');
				}
				break;
			}

			const linePart = this.buffer.subarray(0, lineEnd).toString('utf8');
			this.buffer = this.buffer.subarray(lineEnd + sepLen);
			if (lineEnd + this.pendingLine.length > MAX_LINE_BYTES) {
				this.rejectOversized('command line too long');
				break;
			}
			const fullLine = this.pendingLine + linePart;

			// Check for IMAP literal marker {N} or {N+} at end of line
			const litMatch = fullLine.match(/\{(\d+)(\+)?\}$/);
			if (litMatch) {
				const literalSize = Number(litMatch[1]);
				const head = fullLine.slice(0, litMatch.index);

				// APPEND: discard the literal bytes instead of buffering them in
				// RAM. cloud-mail persists sent mails itself, so the copy Outlook
				// uploads is redundant — we only need to acknowledge it.
				if (/\bAPPEND\b/i.test(head)) {
					const tagMatch = head.trim().match(/^(\S+)/);
					this.appendTag = tagMatch ? tagMatch[1] : null;
					this.appendDrainRemaining = literalSize;
					this.pendingLine = '';
					if (!litMatch[2]) {
						this.send('+ Ready for literal data');
					}
					continue;
				}

				// APPEND gövdesi akıtılıp atıldığı için sınırsız kalabilir; diğer
				// literaller RAM'de biriktiğinden duyuru anında reddedilir.
				if (literalSize > MAX_LITERAL_BYTES) {
					this.pendingLine = '';
					this.rejectOversized(`literal too large (max ${MAX_LITERAL_BYTES} bytes)`);
					continue;
				}

				this.pendingLine = head;
				this.literalRemaining = literalSize;
				if (!litMatch[2]) {
					this.send('+ Ready for literal data');
				}
				continue;
			}

			this.pendingLine = '';
			await this.handleLine(fullLine);
		}
	}

	async handleLine(line) {
		const trimmed = line.trim();
		if (!trimmed) return;

		// Teşhis: hangi IMAP komutlarının geldiğini görmek için. Parola
		// içeren satırlar maskelenir. IMAP_TRACE=1 ile açılır.
		if (this.config.imapTrace) {
			const safe = trimmed.replace(/("(?:LOGIN|AUTHENTICATE)[^"]*")\s+"[^"]*"/i, '$1 "***"');
			console.log(`[imap] < ${safe.slice(0, 160)}`);
		}

		if (this.idleTag) {
			if (trimmed.toUpperCase() === 'DONE') {
				if (this.idleTimer) {
					clearInterval(this.idleTimer);
					this.idleTimer = null;
				}
				if (this.idlePollTimer) {
					clearInterval(this.idlePollTimer);
					this.idlePollTimer = null;
				}
				const tag = this.idleTag;
				this.idleTag = null;
				this.send(`${tag} OK IDLE terminated`);
			}
			return;
		}

		if (this.authLoginTag) {
			const tag = this.authLoginTag;
			const value = Buffer.from(trimmed, 'base64').toString('utf8');
			if (this.authLoginStep === 'USER') {
				this.authLoginUser = value;
				this.authLoginStep = 'PASS';
				this.send(Buffer.from('Password:').toString('base64'));
				return;
			}
			this.authLoginTag = null;
			this.authLoginStep = null;
			await this.authenticate(tag, this.authLoginUser || '', value);
			this.authLoginUser = null;
			return;
		}

		if (this.pendingAuthTag) {
			const tag = this.pendingAuthTag;
			this.pendingAuthTag = null;
			await this.handleAuthenticatePlain(tag, trimmed);
			return;
		}

		const firstSpace = trimmed.indexOf(' ');
		if (firstSpace === -1) {
			this.send('* BAD Invalid command');
			return;
		}

		const tag = trimmed.slice(0, firstSpace);
		const rest = trimmed.slice(firstSpace + 1).trim();
		const secondSpace = rest.indexOf(' ');
		let cmd = (secondSpace === -1 ? rest : rest.slice(0, secondSpace)).toUpperCase();
		let argStr = secondSpace === -1 ? '' : rest.slice(secondSpace + 1).trim();

		// Handle UID prefix
		let isUid = false;
		if (cmd === 'UID' && argStr) {
			isUid = true;
			const sp = argStr.indexOf(' ');
			cmd = (sp === -1 ? argStr : argStr.slice(0, sp)).toUpperCase();
			argStr = sp === -1 ? '' : argStr.slice(sp + 1).trim();
		}

		try {
			await this.dispatch(tag, cmd, argStr, isUid);
		} catch (err) {
			console.error(`[imap] Command ${cmd} failed:`, err.message);
			this.send(`${tag} NO ${err.message}`);
		}
	}

	async dispatch(tag, cmd, argStr, isUid) {
		switch (cmd) {
			case 'CAPABILITY':
				this.send(`* CAPABILITY ${CAPABILITIES}`);
				this.send(`${tag} OK CAPABILITY completed`);
				return;

			case 'NOOP':
				this.send(`${tag} OK NOOP completed`);
				return;

			case 'ID':
				this.send('* ID ("name" "cloud-mail-bridge" "version" "1.0.0")');
				this.send(`${tag} OK ID completed`);
				return;

			case 'LOGOUT':
				this.send('* BYE cloud-mail IMAP bridge signing off');
				this.send(`${tag} OK LOGOUT completed`);
				this.socket.end();
				return;

			case 'LOGIN': {
				const args = tokenizeArgs(argStr);
				if (args.length < 2) {
					this.send(`${tag} BAD LOGIN requires username and password`);
					return;
				}
				await this.authenticate(tag, args[0], args[1]);
				return;
			}

			case 'AUTHENTICATE': {
				const args = tokenizeArgs(argStr);
				const mech = (args[0] || '').toUpperCase();
				if (mech === 'PLAIN') {
					if (args[1]) {
						await this.handleAuthenticatePlain(tag, args[1]);
					} else {
						this.pendingAuthTag = tag;
						this.send('+ ');
					}
					return;
				}
				if (mech === 'LOGIN') {
					this.authLoginTag = tag;
					this.authLoginStep = 'USER';
					this.send(Buffer.from('Username:').toString('base64'));
					return;
				}
				this.send(`${tag} NO Unsupported authentication mechanism`);
				return;
			}
		}

		if (this.state === 'NON_AUTH') {
			this.send(`${tag} NO Authenticate first`);
			return;
		}

		switch (cmd) {
			case 'LIST':
			case 'LSUB':
				this.handleList(tag, cmd, argStr);
				return;

			case 'NAMESPACE':
				this.send('* NAMESPACE (("" "/")) NIL NIL');
				this.send(`${tag} OK NAMESPACE completed`);
				return;

			case 'APPEND':
				this.handleAppend(tag, argStr);
				return;

			case 'SUBSCRIBE':
			case 'UNSUBSCRIBE':
			case 'CREATE':
			case 'DELETE':
			case 'RENAME':
				this.send(`${tag} OK ${cmd} completed`);
				return;

			case 'SELECT':
			case 'EXAMINE':
				await this.handleSelect(tag, argStr, cmd === 'EXAMINE');
				return;

			case 'STATUS':
				await this.handleStatus(tag, argStr);
				return;

			case 'UNSELECT':
				this.selectedMailbox = null;
				this.messages = [];
				this.mimeCache.clear();
				this.mimeCacheBytes.clear();
				this.state = 'AUTH';
				this.send(`${tag} OK UNSELECT completed`);
				return;

			case 'IDLE':
				this.idleTag = tag;
				this.send('+ idling');
				this.startIdlePolling();
				return;
		}

		if (this.state !== 'SELECTED') {
			this.send(`${tag} NO Select a mailbox first`);
			return;
		}

		switch (cmd) {
			case 'SEARCH':
				this.handleSearch(tag, argStr, isUid);
				return;

			case 'FETCH':
				await this.handleFetch(tag, argStr, isUid);
				return;

			case 'STORE':
				await this.handleStore(tag, argStr, isUid);
				return;

			case 'EXPUNGE':
				await this.handleExpunge(tag, true);
				return;

			case 'CLOSE':
				await this.handleExpunge(tag, false);
				this.selectedMailbox = null;
				this.messages = [];
				this.mimeCache.clear();
				this.mimeCacheBytes.clear();
				this.state = 'AUTH';
				this.send(`${tag} OK CLOSE completed`);
				return;

			case 'CHECK':
				this.send(`${tag} OK CHECK completed`);
				return;

			case 'COPY':
				// cloud-mail has no cross-folder copy: Sent is written by the
				// worker itself. Reporting OK here made a client "move" (COPY +
				// \Deleted + EXPUNGE) delete the source while nothing appeared in
				// the target — silent mail loss. Refuse instead.
				this.send(`${tag} NO [CANNOT] Cross-folder copy is not supported`);
				return;

			default:
				this.send(`${tag} BAD Unknown or unsupported command ${cmd}`);
		}
	}

	/**
	 * APPEND is sent by Outlook right after SMTP delivery to store a copy in
	 * the Sent folder. cloud-mail already persists the sent mail itself, so the
	 * literal is drained in consumeBuffer() and we simply acknowledge it.
	 * Reaching this method means the literal was already consumed inline.
	 */
	handleAppend(tag, argStr) {
		this.send(`${tag} OK [APPENDUID 1 1] APPEND completed`);
	}

	async handleAuthenticatePlain(tag, b64) {
		const decoded = Buffer.from(b64, 'base64').toString('utf8');
		const parts = decoded.split('\0');
		const username = parts[1] || parts[0] || '';
		const password = parts[2] || '';
		await this.authenticate(tag, username, password);
	}

	async authenticate(tag, email, password) {
		// Deneme sayacı worker çağrısından ÖNCE artar (E-018): sayaç yokken
		// tek bağlantıda sınırsız parola denemesi yapılabiliyordu.
		this.authAttempts++;
		if (this.authAttempts > MAX_AUTH_ATTEMPTS) {
			this.send('* BYE Too many authentication attempts');
			this.socket.destroy();
			return;
		}
		try {
			await this.client.login(email, password);
			this.account = await this.client.resolveAccount(email);
			this.authAttempts = 0;
			this.state = 'AUTH';
			this.send(`${tag} OK [CAPABILITY ${CAPABILITIES}] Logged in`);
		} catch (err) {
			this.send(`${tag} NO [AUTHENTICATIONFAILED] ${err.message}`);
		}
	}

	handleList(tag, cmd, argStr) {
		const args = tokenizeArgs(argStr);
		const pattern = args[1] || '*';
		if (pattern === '') {
			this.send(`* ${cmd} (\\Noselect) "/" ""`);
		} else {
			for (const mb of MAILBOXES) {
				if (pattern === '*' || pattern === '%' || mb.name.toLowerCase() === pattern.toLowerCase()) {
					this.send(`* ${cmd} (${mb.attrs}) "/" "${mb.name}"`);
				}
			}
		}
		this.send(`${tag} OK ${cmd} completed`);
	}

	async loadFolderMessages(mailbox, forceRefresh = false) {
		const cached = this.folderCache.get(mailbox.type);
		if (!forceRefresh && cached && (Date.now() - cached.ts) < this.config.cacheTtlMs) {
			return cached.messages;
		}
		const messages = await this.client.listEmails({
			accountId: this.account.accountId,
			type: mailbox.type,
			allReceive: this.account.allReceive || 0,
		});
		this.folderCache.set(mailbox.type, { ts: Date.now(), messages });
		return messages;
	}

	/**
	 * IDLE support: while the client sits in IDLE we poll cloud-mail for new
	 * mail and push untagged EXISTS / RECENT responses so Outlook refreshes
	 * without the user pulling to refresh.
	 */
	startIdlePolling() {
		const intervalMs = Math.max(15, Number(this.config.idlePollSeconds || 30)) * 1000;

		// Keepalive so proxies don't drop an idle connection.
		this.idleTimer = setInterval(() => {
			this.send('* OK still here');
		}, 60000);

		this.idlePollTimer = setInterval(async () => {
			if (!this.selectedMailbox || !this.idleTag) return;
			try {
				const fresh = await this.loadFolderMessages(this.selectedMailbox, true);

				// Yerel \Seen bayraklarını koru (istemciye bildirdiğimiz durum).
				const seenIds = new Set(
					this.messages.filter(m => m.unread !== 0).map(m => m.emailId)
				);
				for (const m of fresh) {
					if (seenIds.has(m.emailId)) m.unread = 1;
				}

				// Silinenleri EXPUNGE ile bildir (azalan sıra: önceki numaralar kaymasın).
				const freshIds = new Set(fresh.map(m => m.emailId));
				const removed = this.messages
					.map((m, idx) => ({ id: m.emailId, seq: idx + 1 }))
					.filter(x => !freshIds.has(x.id))
					.sort((a, b) => b.seq - a.seq);

				// Bayrak değişimini bildir (E-012): sunucuda okunan mail
				// Outlook'ta okunmamış kalıyordu. Yerel \Seen işareti korunur
				// (seenIds), yalnızca sunucunun okundu dediği yayınlanır.
				const flagChanges = [];
				for (let idx = 0; idx < fresh.length; idx++) {
					const before = this.messages.find(m => m.emailId === fresh[idx].emailId);
					if (before && before.unread !== fresh[idx].unread) {
						flagChanges.push({ seq: idx + 1, msg: fresh[idx] });
					}
				}

				const prevLen = this.messages.length;
				if (removed.length === 0 && fresh.length === prevLen
					&& flagChanges.length === 0) return;

				for (const r of removed) this.send(`* ${r.seq} EXPUNGE`);
				this.messages = fresh;
				// EXISTS mutlak sayıdır; EXPUNGE'lardan sonra göndermek güvenli.
				if (removed.length > 0 || fresh.length !== prevLen) {
					this.send(`* ${fresh.length} EXISTS`);
				}
				for (const f of flagChanges) {
					this.send(`* ${f.seq} FETCH (FLAGS (${this.getFlagsList(f.msg).join(' ')}) UID ${f.msg.emailId})`);
				}
			} catch (err) {
				console.error('[imap] IDLE poll failed:', err.message);
			}
		}, intervalMs);
	}

	async handleSelect(tag, argStr, readOnly) {
		const args = tokenizeArgs(argStr);
		const mailbox = findMailbox(args[0]);
		if (!mailbox) {
			this.send(`${tag} NO [TRYCREATE] Mailbox does not exist`);
			return;
		}

		this.mimeCache.clear();
		this.mimeCacheBytes.clear();
		this.deletedUids.clear();
		this.messages = await this.loadFolderMessages(mailbox, true);
		this.selectedMailbox = mailbox;
		this.readOnly = readOnly;
		this.state = 'SELECTED';

		const exists = this.messages.length;
		const firstUnseenIdx = this.messages.findIndex(m => m.unread === 0);
		const uidNext = this.computeUidNext();

		this.send(`* ${exists} EXISTS`);
		this.send(`* 0 RECENT`);
		if (firstUnseenIdx !== -1) {
			this.send(`* OK [UNSEEN ${firstUnseenIdx + 1}]`);
		}
		this.send(`* OK [UIDVALIDITY 1]`);
		this.send(`* OK [UIDNEXT ${uidNext}]`);
		this.send(`* FLAGS (\\Seen \\Deleted \\Flagged \\Answered)`);
		this.send(`* OK [PERMANENTFLAGS (\\Seen \\Deleted \\*)]`);
		this.send(`${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${readOnly ? 'EXAMINE' : 'SELECT'} completed`);
	}

	async handleStatus(tag, argStr) {
		const args = tokenizeArgs(argStr);
		const mailbox = findMailbox(args[0]);
		if (!mailbox) {
			this.send(`${tag} NO Mailbox does not exist`);
			return;
		}
		const msgs = await this.loadFolderMessages(mailbox);
		const unseen = msgs.filter(m => m.unread === 0).length;
		const uidNext = this.computeUidNext(msgs, mailbox);
		const reqItems = (args[1] || 'MESSAGES UNSEEN').replace(/[()]/g, '').toUpperCase().split(/\s+/);

		const parts = [];
		for (const item of reqItems) {
			if (item === 'MESSAGES') parts.push(`MESSAGES ${msgs.length}`);
			else if (item === 'RECENT') parts.push('RECENT 0');
			else if (item === 'UNSEEN') parts.push(`UNSEEN ${unseen}`);
			else if (item === 'UIDNEXT') parts.push(`UIDNEXT ${uidNext}`);
			else if (item === 'UIDVALIDITY') parts.push('UIDVALIDITY 1');
		}
		this.send(`* STATUS "${mailbox.name}" (${parts.join(' ')})`);
		this.send(`${tag} OK STATUS completed`);
	}

	/**
	 * SEARCH: her ölçüt gerçekten uygulanır, uygulanamayan ölçüt ise BAD ile
	 * reddedilir. Önceden tanınmayan anahtar sessizce atlanıyordu, bu yüzden
	 * "SUBJECT Fatura" gibi sorgular tüm kutuyu döndürüyordu — istemci filtreyi
	 * uygulanmış sanıyordu. Ölçüm: docs/experiments/E-002.md
	 */
	handleSearch(tag, argStr, isUid) {
		const tokens = tokenizeArgs(argStr);
		let pos = 0;

		// emailId → sequence numarası; sequence-set ölçütünde O(1) arama için.
		const seqOf = new Map();
		this.messages.forEach((m, i) => seqOf.set(m.emailId, i + 1));

		const text = value => String(value ?? '').toLowerCase();
		const contains = (value, needle) => text(value).includes(text(needle));

		// cloud-mail'in sakladığı alanlardan türetilebilen tek yaprak ölçüt.
		const leaf = (key) => {
			switch (key) {
				case 'ALL': return () => true;
				case 'SEEN': return m => m.unread !== 0;
				case 'UNSEEN': return m => m.unread === 0;
				// Cevap/flaş bayrakları cloud-mail'de tutulmuyor: yok sayılır,
				// uydurulmaz (RFC 3501: bayrak yoksa ANSWERED/FLAGGED yanlıştır).
				case 'ANSWERED': return () => false;
				case 'UNANSWERED': return () => true;
				case 'FLAGGED': return () => false;
				case 'UNFLAGGED': return () => true;
				case 'DELETED': return m => this.deletedUids.has(m.emailId);
				case 'UNDELETED': return m => !this.deletedUids.has(m.emailId);
				case 'NEW': return () => false;
				case 'OLD': return () => true;
				case 'RECENT': return () => false;
				case 'UID': {
					const set = parseIdSet(tokens[pos++], this.messages.map(m => m.emailId));
					return m => set.has(m.emailId);
				}
				case 'FROM': {
					const needle = tokens[pos++];
					return m => contains(m.sendEmail, needle) || contains(m.name, needle);
				}
				case 'TO': {
					const needle = tokens[pos++];
					return m => contains(m.toEmail, needle) || contains(m.toName, needle) || contains(m.recipient, needle);
				}
				case 'CC': {
					const needle = tokens[pos++];
					return m => contains(m.cc, needle);
				}
				case 'BCC': {
					const needle = tokens[pos++];
					return m => contains(m.bcc, needle);
				}
				case 'SUBJECT': {
					const needle = tokens[pos++];
					return m => contains(m.subject, needle);
				}
				case 'BODY': {
					const needle = tokens[pos++];
					return m => contains(m.text, needle) || contains(m.content, needle);
				}
				case 'TEXT': {
					const needle = tokens[pos++];
					return m => contains(m.subject, needle) || contains(m.text, needle) || contains(m.content, needle);
				}
				case 'HEADER': {
					const field = text(tokens[pos++]);
					const needle = tokens[pos++];
					const source = {
						'subject': m => m.subject,
						'from': m => `${m.name} ${m.sendEmail}`,
						'to': m => `${m.toName} ${m.toEmail}`,
						'cc': m => m.cc,
						'bcc': m => m.bcc,
						'message-id': m => m.messageId,
						'date': m => m.createTime,
					}[field];
					if (!source) return null;
					return m => contains(source(m), needle);
				}
				case 'SINCE': case 'BEFORE': case 'ON':
				case 'SENTSINCE': case 'SENTBEFORE': case 'SENTON': {
					const day = new Date(tokens[pos++]);
					if (Number.isNaN(day.getTime())) return null;
					const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
					const end = start + 24 * 60 * 60 * 1000;
					return m => {
						const at = new Date(m.createTime).getTime();
						if (Number.isNaN(at)) return false;
						if (key === 'SINCE' || key === 'SENTSINCE') return at >= start;
						if (key === 'BEFORE' || key === 'SENTBEFORE') return at < start;
						return at >= start && at < end;
					};
				}
				default: return null;
			}
		};

		const parseKey = () => {
			const raw = tokens[pos++];
			if (raw === undefined) return null;
			const key = String(raw).toUpperCase();

			if (key === 'CHARSET') {
				pos++; // UTF-8 dışı bir kodlama saklamıyoruz; istemciye reddetmek yerine kabul edilir.
				return parseKey();
			}
			if (key === 'NOT') {
				const inner = parseKey();
				return inner ? m => !inner(m) : null;
			}
			if (key === 'OR') {
				const left = parseKey();
				const right = parseKey();
				return left && right ? m => left(m) || right(m) : null;
			}
			// RFC 3501 §6.4.4: bir sequence-set (ör. "1:*", "1:100,200")
			// doğrudan anahtar olarak da verilebilir — UID SEARCH'te UID
			// aralığı, normal SEARCH'te sequence numarası aralığı anlamına
			// gelir. Outlook "UID SEARCH 1:* SINCE ..." gönderiyor; bunu
			// tanımamak tüm senkronu düşürüyordu.
			if (/^[\d*:,]+$/.test(raw) && /\d|\*/.test(raw)) {
				if (isUid) {
					const set = parseIdSet(raw, this.messages.map(m => m.emailId));
					return m => set.has(m.emailId);
				}
				const maxSeq = this.messages.length;
				const seqSet = parseIdSet(raw, Array.from({ length: maxSeq }, (_, i) => i + 1));
				return m => seqSet.has(seqOf.get(m.emailId));
			}
			return leaf(key);
		};

		let predicate = () => true;
		while (pos < tokens.length) {
			const next = parseKey();
			if (!next) {
				const bad = tokens[pos - 1];
				this.send(`${tag} BAD [CANNOT] Unsupported SEARCH key: ${bad}`);
				return;
			}
			const previous = predicate;
			predicate = m => previous(m) && next(m);
		}

		const ids = this.messages
			.map((m, idx) => ({ msg: m, seq: idx + 1 }))
			.filter(x => predicate(x.msg))
			.map(x => (isUid ? x.msg.emailId : x.seq));

		this.send(`* SEARCH${ids.length ? ' ' + ids.join(' ') : ''}`);
		this.send(`${tag} OK SEARCH completed`);
	}

	/**
	 * Returns a cached Promise<mime> so concurrent FETCHes share one build.
	 * Önbellek bayt bütçesiyle sınırlanır (E-022): girdi sayısı belleği
	 * belirlemiyordu — 20 girdi × 10 MB ek = 200 MB, 128 MB bütçesinin üstü.
	 */
	getMime(msg) {
		let promise = this.mimeCache.get(msg.emailId);
		if (!promise) {
			const fetcher = (key, maxBytes) => this.client.fetchAttachment(key, maxBytes);
			promise = buildRawMime(msg, fetcher, this.config.cloudMailUrl).catch(err => {
				console.error('[imap] buildRawMime failed:', err.message);
				return buildRawMime(msg, null, this.config.cloudMailUrl);
			});
			// Boyut ancak çözülünce bilinir; çözülünce bütçe yeniden uygulanır.
			promise.then(mime => {
				this.mimeCacheBytes.set(msg.emailId, mime.raw.length);
				this.evictMimeCache();
			}).catch(() => {});
			this.mimeCache.set(msg.emailId, promise);
		}
		return promise;
	}

	evictMimeCache() {
		// Map ekleme sırasını korur: ilk anahtar en eskidir (FIFO).
		for (const id of this.mimeCache.keys()) {
			if (this.mimeCacheBytesTotal() <= MAX_MIME_CACHE_BYTES && this.mimeCache.size <= MAX_MIME_CACHE_ENTRIES) break;
			if (this.mimeCache.size <= 1) break;   // son girdiyi asla tahliye etme
			this.mimeCache.delete(id);
			this.mimeCacheBytes.delete(id);
		}
	}

	mimeCacheBytesTotal() {
		let total = 0;
		for (const n of this.mimeCacheBytes.values()) total += n;
		return total;
	}

	/**
	 * RFC 3501 §2.3.1.1: UIDNEXT hiçbir zaman azalmaz. Son mailin emailId'sinden
	 * türetmek, en yeni mail silinince değeri geriye götürüyordu; istemci
	 * UIDNEXT'i yüksek-su işareti olarak önbelleğe aldığı için yeni mail
	 * aralığı boşalıyordu (E-013). İşaret klasör başına tutulur: INBOX'ın
	 * yüksek emailId'si Sent'in UIDNEXT'ini şişirmemeli.
	 */
	computeUidNext(messages = this.messages, mailbox = this.selectedMailbox) {
		const type = mailbox ? mailbox.type : -1;
		const last = messages.length > 0 ? messages[messages.length - 1].emailId + 1 : 1;
		const high = Math.max(last, this.uidNextHighWater.get(type) || 1);
		this.uidNextHighWater.set(type, high);
		return high;
	}

	getFlagsList(msg) {
		const flags = [];
		if (msg.unread !== 0) flags.push('\\Seen');
		if (this.deletedUids.has(msg.emailId)) flags.push('\\Deleted');
		return flags;
	}

	async handleFetch(tag, argStr, isUid) {
		const sp = argStr.indexOf(' ');
		if (sp === -1) {
			this.send(`${tag} BAD Invalid FETCH syntax`);
			return;
		}
		const setStr = argStr.slice(0, sp).trim();
		const itemsStr = argStr.slice(sp + 1).trim();
		const items = expandFetchItems(itemsStr);
		if (isUid && !items.some(i => i.toUpperCase() === 'UID')) {
			items.unshift('UID');
		}

		const allKeys = isUid
			? this.messages.map(m => m.emailId)
			: this.messages.map((_, idx) => idx + 1);
		const wanted = parseIdSet(setStr, allKeys);
		const newlySeenIds = [];

		for (let idx = 0; idx < this.messages.length; idx++) {
			const msg = this.messages[idx];
			const seq = idx + 1;
			const key = isUid ? msg.emailId : seq;
			if (!wanted.has(key)) continue;

			// MIME yalnızca gerektiğinde kurulur: FLAGS/UID/ENVELOPE sorgusu
			// tüm ekleri R2'den indirmemeli (E-008).
			const mime = items.some(needsMime) ? await this.getMime(msg) : null;
			const chunks = [];
			let markSeen = false;

			for (let k = 0; k < items.length; k++) {
				const rawItem = items[k];
				const upper = rawItem.toUpperCase();

				if (k > 0) chunks.push(Buffer.from(' ', 'utf8'));

				if (upper === 'UID') {
					chunks.push(Buffer.from(`UID ${msg.emailId}`, 'utf8'));
				} else if (upper === 'FLAGS') {
					chunks.push(Buffer.from(`FLAGS (${this.getFlagsList(msg).join(' ')})`, 'utf8'));
				} else if (upper === 'INTERNALDATE') {
					chunks.push(Buffer.from(`INTERNALDATE "${formatImapInternalDate(msg.createTime)}"`, 'utf8'));
				} else if (upper === 'RFC822.SIZE') {
					chunks.push(Buffer.from(`RFC822.SIZE ${mime.raw.length}`, 'utf8'));
				} else if (upper === 'ENVELOPE') {
					chunks.push(Buffer.from(`ENVELOPE ${buildEnvelope(msg)}`, 'utf8'));
				} else if (upper === 'BODYSTRUCTURE' || upper === 'BODY') {
					chunks.push(Buffer.from(`${upper} ${buildBodyStructure(mime)}`, 'utf8'));
				} else if (upper === 'RFC822') {
					markSeen = true;
					chunks.push(Buffer.from(`RFC822 {${mime.raw.length}}\r\n`, 'utf8'), mime.raw);
				} else if (upper === 'RFC822.HEADER') {
					chunks.push(Buffer.from(`RFC822.HEADER {${mime.headerRaw.length}}\r\n`, 'utf8'), mime.headerRaw);
				} else if (upper === 'RFC822.TEXT') {
					markSeen = true;
					chunks.push(Buffer.from(`RFC822.TEXT {${mime.bodyRaw.length}}\r\n`, 'utf8'), mime.bodyRaw);
				} else if (upper.startsWith('BODY.PEEK[') || upper.startsWith('BODY[')) {
					const isPeek = upper.startsWith('BODY.PEEK[');
					if (!isPeek) markSeen = true;

					const closeIdx = rawItem.indexOf(']');
					const section = closeIdx > -1 ? rawItem.slice(rawItem.indexOf('[') + 1, closeIdx) : '';
					const partialSpec = closeIdx > -1 ? rawItem.slice(closeIdx + 1) : '';
					const secUpper = section.trim().toUpperCase();

					let dataBuf = mime.raw;
					if (secUpper === 'HEADER') {
						dataBuf = mime.headerRaw;
					} else if (secUpper.startsWith('HEADER.FIELDS (')) {
						const fieldList = section.slice(section.indexOf('(') + 1, section.lastIndexOf(')')).split(/\s+/);
						dataBuf = extractHeaderFields(mime.headerRaw, fieldList);
					} else if (secUpper === 'TEXT') {
						dataBuf = mime.bodyRaw;
					} else if (mime.hasAtts) {
						// multipart/mixed → part 1 = body (alternative or single),
						// part 2..N = attachments
						if (secUpper === '1') {
							dataBuf = mime.bodySectionRaw || mime.bodyRaw;
						} else if (secUpper === '1.1') {
							dataBuf = mime.textPartRaw || mime.bodyRaw;
						} else if (secUpper === '1.2') {
							dataBuf = mime.htmlPartRaw || mime.bodyRaw;
						} else if (/^\d+$/.test(secUpper)) {
							const entry = mime.attData[Number(secUpper) - 2];
							if (entry) dataBuf = entry.buf;
						}
					} else if (mime.hasBoth) {
						// multipart/alternative → part 1 = text, part 2 = html
						if (secUpper === '1' || secUpper === '1.1') {
							dataBuf = mime.textPartRaw || mime.bodyRaw;
						} else if (secUpper === '2' || secUpper === '1.2') {
							dataBuf = mime.htmlPartRaw || mime.bodyRaw;
						}
					} else if (secUpper === '1') {
						dataBuf = mime.bodyRaw;
					}

					dataBuf = slicePartial(dataBuf, partialSpec);
					const respLabel = `BODY[${section}]${partialSpec.replace(/\.\d+>$/, '>')}`;
					chunks.push(Buffer.from(`${respLabel} {${dataBuf.length}}\r\n`, 'utf8'), dataBuf);
				}
			}

			if (markSeen && msg.unread === 0 && !this.readOnly) {
				msg.unread = 1;
				newlySeenIds.push(msg.emailId);
			}

			const header = Buffer.from(`* ${seq} FETCH (`, 'utf8');
			const footer = Buffer.from(`)\r\n`, 'utf8');
			this.sendRaw(Buffer.concat([header, ...chunks, footer]));
		}

		// Worker yazımı başarısızsa OK denmez (E-009 STORE'da, E-016 FETCH'te):
		// istemci aksi hâlde maili okundu sayar, sonraki senkronda yeniden
		// okunmamış görür. Yerel \Seen de geri alınır ki sunucuyla uyuşsun.
		if (newlySeenIds.length > 0) {
			try {
				await this.client.markRead(newlySeenIds);
			} catch (err) {
				for (const id of newlySeenIds) {
					const m = this.messages.find(x => x.emailId === id);
					if (m) m.unread = 0;
				}
				throw err;
			}
		}

		this.send(`${tag} OK FETCH completed`);
	}

	async handleStore(tag, argStr, isUid) {
		// RFC 3501 §6.4.2: read-only mailbox'ta STORE hata verir. Önceden
		// yalnızca worker çağrısı atlanıyor, yerel bayrak yine değişiyor ve
		// OK dönüyordu — istemci okundu sanıyordu (E-010).
		if (this.readOnly) {
			this.send(`${tag} NO [READ-ONLY] Mailbox is read-only`);
			return;
		}

		const args = tokenizeArgs(argStr);
		if (args.length < 3) {
			this.send(`${tag} BAD Invalid STORE syntax`);
			return;
		}
		const setStr = args[0];
		const mode = args[1].toUpperCase();
		const flagTokens = args[2].replace(/[()]/g, '').split(/\s+/).filter(Boolean);
		const isSilent = mode.includes('.SILENT');

		const allKeys = isUid
			? this.messages.map(m => m.emailId)
			: this.messages.map((_, idx) => idx + 1);
		const wanted = parseIdSet(setStr, allKeys);
		const toMarkRead = [];
		const toMarkUnread = [];

		for (let idx = 0; idx < this.messages.length; idx++) {
			const msg = this.messages[idx];
			const seq = idx + 1;
			const key = isUid ? msg.emailId : seq;
			if (!wanted.has(key)) continue;

			const hasSeen = flagTokens.some(f => f.toLowerCase() === '\\seen');
			const hasDel = flagTokens.some(f => f.toLowerCase() === '\\deleted');

			if (mode.startsWith('+FLAGS')) {
				if (hasSeen && msg.unread === 0) {
					msg.unread = 1;
					toMarkRead.push(msg.emailId);
				}
				if (hasDel) this.deletedUids.add(msg.emailId);
			} else if (mode.startsWith('-FLAGS')) {
				if (hasSeen && msg.unread !== 0) {
					msg.unread = 0;
					toMarkUnread.push(msg.emailId);
				}
				if (hasDel) this.deletedUids.delete(msg.emailId);
			} else if (mode.startsWith('FLAGS')) {
				if (hasSeen && msg.unread === 0) {
					msg.unread = 1;
					toMarkRead.push(msg.emailId);
				} else if (!hasSeen && msg.unread !== 0) {
					msg.unread = 0;
					toMarkUnread.push(msg.emailId);
				}
				if (hasDel) this.deletedUids.add(msg.emailId);
				else this.deletedUids.delete(msg.emailId);
			}

			if (!isSilent) {
				this.send(`* ${seq} FETCH (FLAGS (${this.getFlagsList(msg).join(' ')}) UID ${msg.emailId})`);
			}
		}

		// Worker yazımı başarısızsa OK denmez: istemci aksi hâlde maili okundu
		// sayar, sonraki senkronda yeniden okunmamış görür (E-009). Hata
		// handleLine'ın try/catch'ine düşer, tıpkı EXPUNGE'daki gibi.
		if (toMarkRead.length > 0) {
			await this.client.markRead(toMarkRead);
		}

		if (toMarkUnread.length > 0) {
			await this.client.markUnread(toMarkUnread);
		}

		this.send(`${tag} OK STORE completed`);
	}

	async handleExpunge(tag, sendResponses) {
		if (this.readOnly || this.deletedUids.size === 0) {
			if (sendResponses) this.send(`${tag} OK EXPUNGE completed`);
			return;
		}

		const idsToDelete = Array.from(this.deletedUids);
		await this.client.deleteEmails(idsToDelete);

		// Remove from local list & emit EXPUNGE sequence numbers (adjusted as removed)
		let offset = 0;
		const remaining = [];
		for (let idx = 0; idx < this.messages.length; idx++) {
			const msg = this.messages[idx];
			if (this.deletedUids.has(msg.emailId)) {
				if (sendResponses) {
					this.send(`* ${idx + 1 - offset} EXPUNGE`);
				}
				this.mimeCache.delete(msg.emailId);
				this.mimeCacheBytes.delete(msg.emailId);
				offset++;
			} else {
				remaining.push(msg);
			}
		}

		this.messages = remaining;
		this.deletedUids.clear();
		this.folderCache.delete(this.selectedMailbox.type);

		if (sendResponses) {
			this.send(`${tag} OK EXPUNGE completed`);
		}
	}
}

function createImapServer(config, tlsCredentials) {
	const server = tls.createServer(
		{
			key: tlsCredentials.key,
			cert: tlsCredentials.cert,
			minVersion: 'TLSv1.2',
		},
		(socket) => {
			const session = new ImapSession(socket, config);
			session.start();
		}
	);
	return server;
}

module.exports = { createImapServer, ImapSession, parseIdSet, tokenizeArgs };
