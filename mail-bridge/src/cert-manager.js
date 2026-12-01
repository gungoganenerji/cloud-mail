'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RENEW_BEFORE_DAYS = 15;

function isCertExpiringSoon(certPem) {
	try {
		const x509 = new crypto.X509Certificate(certPem);
		const validTo = new Date(x509.validTo).getTime();
		const threshold = Date.now() + RENEW_BEFORE_DAYS * 24 * 60 * 60 * 1000;
		return validTo <= threshold;
	} catch {
		return true;
	}
}

async function cfRequest(token, endpoint, options = {}) {
	const res = await fetch(`https://api.cloudflare.com/client/v4${endpoint}`, {
		method: options.method || 'GET',
		headers: {
			'Authorization': `Bearer ${token}`,
			'Content-Type': 'application/json',
		},
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	const json = await res.json();
	if (!json.success) {
		throw new Error(`Cloudflare DNS API error: ${JSON.stringify(json.errors)}`);
	}
	return json.result;
}

async function findCloudflareZoneId(token, domain) {
	const parts = domain.split('.');
	for (let i = 0; i <= parts.length - 2; i++) {
		const candidate = parts.slice(i).join('.');
		const zones = await cfRequest(token, `/zones?name=${encodeURIComponent(candidate)}`);
		if (zones && zones.length > 0) {
			return zones[0].id;
		}
	}
	throw new Error(`Cloudflare zone not found for domain: ${domain}`);
}

/**
 * Obtains or renews a Let's Encrypt certificate using Cloudflare DNS-01 challenge.
 * Does not require Port 80 to be open (ideal for fps.ms).
 */
async function obtainLetsEncryptCert(config, domains) {
	const acme = require('acme-client');
	const { cfApiToken, acmeEmail, certDir } = config;
	const primaryDomain = domains[0];
	const slug = domains.join('_').replace(/[^a-z0-9_.]/gi, '_');

	fs.mkdirSync(certDir, { recursive: true });
	const certPath = path.join(certDir, `${slug}.fullchain.pem`);
	const keyPath = path.join(certDir, `${slug}.privkey.pem`);
	const acctKeyPath = path.join(certDir, 'account.key.pem');

	if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
		const existingCert = fs.readFileSync(certPath, 'utf8');
		if (!isCertExpiringSoon(existingCert)) {
			console.log(`[cert] Using valid Let's Encrypt certificate for ${domains.join(', ')}`);
			return {
				cert: existingCert,
				key: fs.readFileSync(keyPath, 'utf8'),
			};
		}
		console.log(`[cert] Certificate for ${domains.join(', ')} is expiring soon; renewing...`);
	}

	console.log(`[cert] Requesting Let's Encrypt certificate for ${domains.join(', ')} via Cloudflare DNS-01...`);

	let accountKey;
	if (fs.existsSync(acctKeyPath)) {
		accountKey = fs.readFileSync(acctKeyPath);
	} else {
		accountKey = await acme.crypto.createPrivateKey();
		fs.writeFileSync(acctKeyPath, accountKey);
	}

	const client = new acme.Client({
		directoryUrl: acme.directory.letsencrypt.production,
		accountKey,
	});

	const [privateKey, csr] = await acme.crypto.createCsr({
		commonName: primaryDomain,
		altNames: domains,
	});

	const zoneId = await findCloudflareZoneId(cfApiToken, primaryDomain);
	const createdRecords = new Map();

	const cert = await client.auto({
		csr,
		email: acmeEmail,
		termsOfServiceAgreed: true,
		challengePriority: ['dns-01'],
		challengeCreateFn: async (authz, challenge, keyAuthorization) => {
			if (challenge.type !== 'dns-01') return;
			const recordName = `_acme-challenge.${authz.identifier.value}`;
			const record = await cfRequest(cfApiToken, `/zones/${zoneId}/dns_records`, {
				method: 'POST',
				body: {
					type: 'TXT',
					name: recordName,
					content: keyAuthorization,
					ttl: 60,
				},
			});
			createdRecords.set(challenge.token, record.id);
			await new Promise(r => setTimeout(r, 8000));
		},
		challengeRemoveFn: async (_authz, challenge) => {
			const recordId = createdRecords.get(challenge.token);
			if (recordId) {
				await cfRequest(cfApiToken, `/zones/${zoneId}/dns_records/${recordId}`, {
					method: 'DELETE',
				}).catch(() => {});
				createdRecords.delete(challenge.token);
			}
		},
	});

	const keyStr = privateKey.toString();
	fs.writeFileSync(certPath, cert, 'utf8');
	fs.writeFileSync(keyPath, keyStr, 'utf8');
	console.log(`[cert] Saved Let's Encrypt certificate to ${certDir}`);

	return { cert, key: keyStr };
}

function derLen(len) {
	if (len < 128) return Buffer.from([len]);
	const bytes = [];
	let n = len;
	while (n > 0) {
		bytes.unshift(n & 0xff);
		n >>= 8;
	}
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
	const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
	return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

function derSeq(...items) {
	return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
	return derTag(0x31, Buffer.concat(items));
}

function derInt(buf) {
	let b = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
	if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
	return derTag(0x02, b);
}

function derUtcTime(date) {
	const pad = (n) => String(n).padStart(2, '0');
	const y = String(date.getUTCFullYear()).slice(-2);
	const s = `${y}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
	return derTag(0x17, Buffer.from(s, 'ascii'));
}

function generateSelfSignedCertPureJs(commonName = 'localhost') {
	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
	const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

	// OIDs: sha256WithRSAEncryption (1.2.840.113549.1.1.11), commonName (2.5.4.3)
	const sha256RsaOid = derTag(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]));
	const algId = derSeq(sha256RsaOid, derTag(0x05, Buffer.alloc(0)));
	const cnOid = derTag(0x06, Buffer.from([0x55, 0x04, 0x03]));
	const name = derSeq(derSet(derSeq(cnOid, derTag(0x0c, Buffer.from(commonName, 'utf8')))));

	const now = new Date();
	const later = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
	const serial = crypto.randomBytes(8);
	serial[0] &= 0x7f;

	const tbs = derSeq(
		derTag(0xa0, derInt(2)), // v3
		derInt(serial),
		algId,
		name,
		derSeq(derUtcTime(now), derUtcTime(later)),
		name,
		spkiDer
	);

	const sig = crypto.sign('sha256', tbs, privateKey);
	const certDer = derSeq(tbs, algId, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
	const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n').trim();
	const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

	return { cert: certPem, key: keyPem };
}

function getOrCreateSelfSignedCert(certDir, commonName = 'localhost') {
	fs.mkdirSync(certDir, { recursive: true });
	const certPath = path.join(certDir, 'selfsigned.crt.pem');
	const keyPath = path.join(certDir, 'selfsigned.key.pem');

	if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
		return {
			cert: fs.readFileSync(certPath, 'utf8'),
			key: fs.readFileSync(keyPath, 'utf8'),
		};
	}

	const { cert, key } = generateSelfSignedCertPureJs(commonName);
	fs.writeFileSync(certPath, cert, 'utf8');
	fs.writeFileSync(keyPath, key, 'utf8');
	return { cert, key };
}

/**
 * Sertifika dosyalarının son değişiklik zamanını döner.
 * certbot gibi dış araçlar sertifikayı yenilediğinde değişimi yakalamak için.
 */
function statCredentials(config) {
	if (!config.tlsCertPath || !config.tlsKeyPath) return null;
	try {
		const c = fs.statSync(config.tlsCertPath);
		const k = fs.statSync(config.tlsKeyPath);
		return `${c.mtimeMs}:${k.mtimeMs}:${c.size}:${k.size}`;
	} catch {
		return null;
	}
}

async function loadTlsCredentials(config) {
	if (config.tlsCertPath && config.tlsKeyPath) {
		return {
			cert: fs.readFileSync(config.tlsCertPath, 'utf8'),
			key: fs.readFileSync(config.tlsKeyPath, 'utf8'),
		};
	}

	if (config.imapDomain && config.cfApiToken && config.acmeEmail) {
		// Build domain list: always include IMAP domain, add SMTP if configured
		const domains = [config.imapDomain];
		if (config.smtpDomain && config.smtpDomain !== config.imapDomain) {
			domains.push(config.smtpDomain);
		}
		return await obtainLetsEncryptCert(config, domains);
	}

	if (config.allowSelfSigned) {
		console.warn('[cert] WARNING: Using self-signed TLS certificate (for local testing only).');
		return getOrCreateSelfSignedCert(config.certDir, config.imapDomain || 'localhost');
	}

	throw new Error(
		'TLS certificate not configured. Set IMAP_DOMAIN + CF_API_TOKEN + ACME_EMAIL for Let\'s Encrypt, ' +
		'or TLS_CERT_PATH + TLS_KEY_PATH, or ALLOW_SELF_SIGNED=true for local testing.'
	);
}

module.exports = { loadTlsCredentials, statCredentials };
