'use strict';

/**
 * Lightweight HTTP client for cloud-mail REST API using native fetch.
 */
class CloudMailClient {
	constructor(baseUrl, options = {}) {
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.token = null;
		this.maxSyncEmails = options.maxSyncEmails || 100;
		// Worker CPU limiti nedeniyle sayfa boyutu küçük tutulur (Cloudflare 1102).
		// Ücretsiz plan 10 ms CPU/istek verir; 10 mail'lik sayfalar bu bütçeye sığar.
		this.pageSize = Math.max(1, Math.min(25, options.pageSize || 10));
		this.fetchImpl = options.fetchImpl || globalThis.fetch;
		// E-019: asılı bir worker/R2 çağrısı IMAP oturumunun işleme zincirini
		// süresiz kilitliyordu. Her dış çağrı kendi zaman aşımıyla döner.
		this.timeoutMs = options.timeoutMs || 30000;
	}

	/** Zaman aşımı sinyali; fetch AbortError fırlatır, çağıran ayırt edebilir. */
	_signal() {
		return AbortSignal.timeout(this.timeoutMs);
	}

	async request(path, { method = 'GET', body = null, query = null } = {}) {
		const url = new URL(this.baseUrl + '/api' + path);
		if (query) {
			for (const [k, v] of Object.entries(query)) {
				if (v !== undefined && v !== null) {
					url.searchParams.set(k, String(v));
				}
			}
		}

		const headers = {
			'Accept': 'application/json',
		};
		if (this.token) {
			headers['Authorization'] = this.token;
		}
		if (body !== null) {
			headers['Content-Type'] = 'application/json';
		}

		const res = await this.fetchImpl(url.toString(), {
			method,
			headers,
			body: body !== null ? JSON.stringify(body) : undefined,
			signal: this._signal(),
		});

		const json = await res.json().catch(() => null);
		if (!res.ok || !json || json.code !== 200) {
			const msg = (json && json.message) || `HTTP ${res.status}`;
			// 5xx'te gövdeyi de logla: cloud-mail tarafındaki gerçek nedeni görmek için.
			if (res.status >= 500) {
				console.error(`[cloud-mail] ${path} → HTTP ${res.status} body=${JSON.stringify(json)}`);
			}
			const err = new Error(`cloud-mail API error (${path}): ${msg}`);
			err.status = res.status;
			err.code = json && json.code;
			throw err;
		}

		return json.data;
	}

	async login(email, password) {
		const data = await this.request('/login', {
			method: 'POST',
			body: { email, password },
		});
		if (!data || !data.token) {
			throw new Error('Login succeeded but no token returned');
		}
		this.token = data.token;
		return data.token;
	}

	async listAccounts() {
		// E-023: /account/list tek sayfada en çok 30 hesap döner. Giriş adresi
		// 30 dışındaysa eskiden eşleşme bulunamıyor ve sessizce accounts[0]
		// seçiliyordu — kullanıcı başka bir hesabın postasını görüyordu.
		const all = [];
		let cursor = 0;
		for (;;) {
			const page = await this.request('/account/list', {
				query: { accountId: cursor, size: 30 },
			});
			const batch = Array.isArray(page) ? page : [];
			if (batch.length === 0) break;
			all.push(...batch);
			const last = batch[batch.length - 1].accountId;
			if (batch.length < 30 || !(last > cursor)) break;
			cursor = last;
		}
		return all;
	}

	/**
	 * Resolves the account that belongs to the logged-in user.
	 * E-023: eşleşme yoksa artık sessizce başka hesaba düşmüyor — yanlış
	 * hesabın postasını göstermek/silmek yerine oturum kurulmuyor.
	 */
	async resolveAccount(loginEmail) {
		const accounts = await this.listAccounts();
		const normalized = (loginEmail || '').trim().toLowerCase();
		const match = accounts.find(a => (a.email || '').toLowerCase() === normalized);
		if (!match) {
			throw new Error(`No account matches login address ${loginEmail}`);
		}
		return match;
	}

	/**
	 * Fetches up to maxSyncEmails for a folder (type: 0 = INBOX, 1 = Sent).
	 * Returns emails sorted ascending by emailId (required for IMAP UID ordering).
	 */
	async listEmails({ accountId, type = 0, allReceive = 0 }) {
		const collected = [];
		let cursorId = 0;

		while (collected.length < this.maxSyncEmails) {
			// Sayfa boyutu bilinçli olarak küçük: cloud-mail Worker'ın CPU limiti
			// (Cloudflare 1102) tek istekte çok mail döndürünce aşılıyor.
			const pageSize = Math.min(this.pageSize, this.maxSyncEmails - collected.length);
			const data = await this.request('/email/list', {
				query: {
					accountId,
					type,
					allReceive,
					emailId: cursorId,
					size: pageSize,
					timeSort: 0,
					// full=2 → ham içerik modu: worker proxy URL yeniden yazımını
					// atlar. O adım her mail için DOM parse ettiğinden Cloudflare
					// Worker CPU limitini aşıyordu (Error 1102). Outlook ham HTML
					// beklediği için bu mod hem doğru hem çok daha hızlı.
					full: 2,
				},
			});

			const batch = (data && Array.isArray(data.list)) ? data.list : [];
			if (batch.length === 0) break;

			collected.push(...batch);
			cursorId = batch[batch.length - 1].emailId;

			if (batch.length < pageSize) break;
		}

		// Deduplicate and sort ascending by emailId for IMAP UIDs
		const seen = new Set();
		const unique = [];
		for (const item of collected) {
			if (!seen.has(item.emailId)) {
				seen.add(item.emailId);
				unique.push(item);
			}
		}
		unique.sort((a, b) => a.emailId - b.emailId);
		return unique;
	}

	async markRead(emailIds) {
		if (!emailIds || emailIds.length === 0) return;
		await this.request('/email/read', {
			method: 'PUT',
			body: { emailIds: emailIds.map(Number) },
		});
	}

	/** Clears \Seen when the client removes the flag (-FLAGS \Seen). */
	async markUnread(emailIds) {
		if (!emailIds || emailIds.length === 0) return;
		try {
			await this.request('/email/unread', {
				method: 'PUT',
				body: { emailIds: emailIds.map(Number) },
			});
		} catch (err) {
			// Older deployments lack this endpoint; ignore so STORE still succeeds.
			if (err.status !== 404) throw err;
		}
	}

	/**
	 * Looks up one of the user's emails by RFC 5322 Message-ID.
	 * Returns the email row (with emailId/messageId) or null.
	 */
	async findByMessageId(messageId) {
		if (!messageId) return null;
		try {
			const data = await this.request('/email/byMessageId', {
				query: { messageId },
			});
			return data || null;
		} catch (err) {
			// Older cloud-mail deployments don't expose this endpoint; replies
			// then simply go out as new messages.
			if (err.status === 404) return null;
			throw err;
		}
	}

	async deleteEmails(emailIds) {
		if (!emailIds || emailIds.length === 0) return;
		await this.request('/email/delete', {
			method: 'DELETE',
			query: { emailIds: emailIds.map(Number).join(',') },
		});
	}

	/**
	 * Fetches an attachment from cloud-mail R2 storage.
	 * `key` is the R2 key (e.g. "attachments/<hash>.pdf") which the worker
	 * serves directly at "/<key>", so no prefix juggling is needed.
	 * Returns a Buffer, or null when missing/too large.
	 */
	async fetchAttachment(key, maxBytes = 4 * 1024 * 1024) {
		if (!key) return null;
		const encodedPath = String(key).split('/').map(encodeURIComponent).join('/');
		const url = `${this.baseUrl}/${encodedPath}`;
		try {
			const res = await this.fetchImpl(url, {
				headers: this.token ? { Authorization: this.token } : {},
				signal: this._signal(),
			});
			if (!res.ok) return null;
			const contentLength = Number(res.headers.get('content-length') || 0);
			if (contentLength > maxBytes) return null;
			const buf = Buffer.from(await res.arrayBuffer());
			return buf.length <= maxBytes ? buf : null;
		} catch {
			return null;
		}
	}
}

module.exports = { CloudMailClient };
