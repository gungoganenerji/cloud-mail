'use strict';

// E-019 ön kanıtı: worker/R2 çağrısında zaman aşımı var mı?
//
// Köpründe hiçbir yerde AbortSignal/timeout yok. Asılı bir fetch, IMAP
// oturumunun `processing` zincirini süresiz kilitler: istemci yanıt bekler,
// keepalive bile gönderilemez.
//
// Kullanım: node scratch/probe-request-timeout.js

const path = require('node:path');
const { CloudMailClient } = require(path.join(__dirname, '../mail-bridge/src/cloudmail-client.js'));

const results = [];
const rec = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
};

/** Hiç yanıt vermeyen fetch (AbortSignal'ı yok sayar). */
const hangingFetch = (url, opts) => new Promise(() => {});

/** AbortSignal'ı dinleyen, ama hiç yanıt vermeyen fetch. */
const abortableHangingFetch = (url, opts) => new Promise((resolve, reject) => {
	const sig = opts && opts.signal;
	if (!sig) return;   // sinyal yok → süresiz asılı
	if (sig.aborted) return reject(new Error('aborted'));
	sig.addEventListener('abort', () => {
		const err = new Error('The operation was aborted');
		err.name = 'AbortError';
		reject(err);
	});
});

const withDeadline = async (promise, ms) => {
	let timer;
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`__TIMEOUT__ after ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([promise, deadline]);
	} finally {
		clearTimeout(timer);
	}
};

(async () => {
	// 1) request() asılı fetch'te zaman aşımına uğramalı.
	{
		const c = new CloudMailClient('http://x', { fetchImpl: hangingFetch });
		c.token = 'tok';
		let ok = false;
		let detail = '';
		try {
			await withDeadline(c.request('/email/list'), 300);
			detail = 'zaman aşımı yok (asıldı)';
		} catch (err) {
			ok = !/__TIMEOUT__/.test(err.message);
			detail = err.message;
		}
		rec('request: asılı fetch zaman aşımına uğrar', ok, detail);
	}

	// 2) Zaman aşımı hatası ayırt edilebilir olmalı (çağıran 451/NO diyebilsin).
	{
		const c = new CloudMailClient('http://x', { fetchImpl: abortableHangingFetch });
		c.token = 'tok';
		let err = null;
		try {
			await withDeadline(c.request('/email/list'), 300);
		} catch (e) {
			err = e;
		}
		rec('request: zaman aşımı hatası ayırt edilebilir',
			Boolean(err) && !/__TIMEOUT__/.test(err.message) &&
			(/timeout|abort/i.test(err.message) || err.name === 'AbortError' || err.code === 'ETIMEDOUT'),
			err ? `${err.name}: ${err.message}` : 'hata yok');
	}

	// 3) fetchAttachment asılı R2'de zaman aşımına uğramalı.
	{
		const c = new CloudMailClient('http://x', { fetchImpl: hangingFetch });
		let ok = false;
		let detail = '';
		try {
			await withDeadline(c.fetchAttachment('attachments/x.png'), 300);
			detail = 'zaman aşımı yok (asıldı)';
		} catch (err) {
			ok = !/__TIMEOUT__/.test(err.message);
			detail = err.message;
		}
		rec('fetchAttachment: asılı R2 zaman aşımına uğrar', ok, detail);
	}

	// 4) Normal (hızlı) istek etkilenmemeli.
	{
		const fastFetch = async () => ({
			ok: true,
			status: 200,
			json: async () => ({ code: 200, data: { list: [] } }),
		});
		const c = new CloudMailClient('http://x', { fetchImpl: fastFetch });
		c.token = 'tok';
		let ok = false;
		try {
			const data = await withDeadline(c.request('/email/list'), 500);
			ok = data && Array.isArray(data.list);
		} catch { ok = false; }
		rec('normal istek etkilenmez', ok, ok ? 'ok' : 'hata');
	}

	// 5) Abort sinyali fetch'e geçirilmeli.
	{
		let sawSignal = false;
		const spyFetch = (url, opts) => {
			sawSignal = Boolean(opts && opts.signal);
			return new Promise(() => {});
		};
		const c = new CloudMailClient('http://x', { fetchImpl: spyFetch });
		c.token = 'tok';
		try { await withDeadline(c.request('/email/list'), 200); } catch { /* beklenen */ }
		rec('fetch: AbortSignal geçirilir', sawSignal, sawSignal ? 'var' : 'yok');
	}

	// 6) fetchAttachment da sinyal geçirmeli.
	{
		let sawSignal = false;
		const spyFetch = (url, opts) => {
			sawSignal = Boolean(opts && opts.signal);
			return new Promise(() => {});
		};
		const c = new CloudMailClient('http://x', { fetchImpl: spyFetch });
		try { await withDeadline(c.fetchAttachment('attachments/x.png'), 200); } catch { /* beklenen */ }
		rec('fetchAttachment: AbortSignal geçirilir', sawSignal, sawSignal ? 'var' : 'yok');
	}

	const ok = results.filter(r => r.ok).length;
	console.log(`request_timeout_validity=${(ok / results.length).toFixed(2)} (${ok}/${results.length})`);
})().catch(err => { console.error('[probe] hata:', err.stack); process.exit(1); });
