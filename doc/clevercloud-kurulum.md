# Clever Cloud Üzerinde Kurulum (Kayıtta Kart Gerektirmez)

Bu rehber, `mail-bridge`'i **Clever Cloud** üzerinde kurup Outlook Mobil'e bağlamayı anlatır.

> [!TIP]
> Clever Cloud kayıt sırasında **kredi kartı istemez**; ücretsiz kredi verir. **TCP Redirection** özelliği ücretsizdir ve ham TCP passthrough yapar — yani TLS'i uygulamamız sonlandırır, mevcut tasarım aynen çalışır.

---

## Neden Clever Cloud?

| Özellik | Değer |
|---|---|
| Kayıtta kredi kartı | ❌ **istenmiyor** (ücretsiz kredi verilir) |
| TCP redirection | ✅ **ücretsiz**, ham byte passthrough |
| TLS | Uygulamada sonlanır (bizim tasarım) |
| Uyku | ❌ yok (kalıcı instance) |
| Bölgeler | Paris / Gravelines / Roubaix (TR'den erişilebilir) |
| Ödeme (kredi bitince) | Kart / PayPal / **havale (SEPA)** |

> [!WARNING]
> Ücretsiz kredi bittiğinde uygulama durur ve ücretli plana geçmek gerekir. Ödeme için **havale/SEPA** kabul edilir, yani kart şart değildir. Uzun vadede aylık ~€4.5 (pico 256 MB) ile kalıcı olarak çalışır.

---

## 0. Ön koşullar

- [ ] Clever Cloud hesabı ([clever-cloud.com](https://www.clever-cloud.com))
- [ ] `cloud-mail` Cloudflare'de yayında
- [ ] Domaininiz Cloudflare DNS'te
- [ ] Cloudflare `Zone:DNS:Edit` API token'ı

---

## 1. Uygulama oluştur

1. Clever Cloud konsolunda **Create → an application**
2. Tür: **Node.js**
3. Bölge: **Paris** (veya Gravelines)
4. Instance: **pico** (256 MB) — ücretsiz krediyle başlamak için yeterli
5. Uygulama adı: `mail-bridge`

### Kod dağıtımı

**Seçenek A — Git ile:**
```bash
git remote add clever <CLEVER_GIT_URL>
git subtree push --prefix mail-bridge clever master
```

**Seçenek B — Clever Tools CLI:**
```bash
npm install -g clever-tools
clever login
clever link <APP_ID>
cd mail-bridge
clever deploy
```

---

## 2. Ortam değişkenleri

Clever konsolunda **Environment variables** bölümüne ekleyin:

```env
CLOUD_MAIL_URL=https://mail.SENIN-DOMAININ.com

# AYRI PORT MODU — Clever TCP redirection 4040'a yönlendirecek
IMAP_PORT=4040
SMTP_PORT=4041
HOST=0.0.0.0

# Clever'ın HTTP health check'i için (ZORUNLU)
HEALTH_PORT=8080

IMAP_DOMAIN=imap.SENIN-DOMAININ.com
SMTP_DOMAIN=smtp.SENIN-DOMAININ.com

CF_API_TOKEN=<cloudflare_token>
ACME_EMAIL=admin@SENIN-DOMAININ.com
CERT_DIR=/home/bas/app_<APP_ID>/certs

MAX_SYNC_EMAILS=100
CACHE_TTL_SECONDS=20
IDLE_POLL_SECONDS=30
MAX_CONNECTIONS=50
```

> [!IMPORTANT]
> **`HEALTH_PORT=8080` zorunludur.** Clever Cloud dağıtım sırasında `8080`'de HTTP sağlık kontrolü yapar; bu port açık değilse dağıtım başarısız olur. Köprü bu portta `/health` JSON uç noktası sunar (IMAP/SMTP trafiği buradan geçmez).

### Başlatma komutu

`package.json` içindeki `start` zaten doğru:
```json
"start": "node src/index.js"
```

Clever bunu otomatik kullanır.

---

## 3. TCP Redirection tanımla

Uygulama dağıtıldıktan sonra iki TCP redirection ekleyin.

### Konsoldan

**Application → TCP redirections → Add a redirection**
- Namespace: varsayılan (`clever-cloud`)
- Port: otomatik atanır (ör. `24950`)
- Target port: **4040**

İkinci redirection için aynısını **4041** hedefiyle yapın.

### CLI ile

```bash
clever tcp-redirs list-namespaces
clever tcp-redirs add --namespace clever-cloud --port 4040
clever tcp-redirs add --namespace clever-cloud --port 4041
```

Size iki public port verilir (ör. `24950` ve `24951`). Bunları not edin.

> [!NOTE]
> Public portlar **rastgele atanır** ve sabit kalır. `app-<id>.cleverapps.io:24950` biçiminde erişilir.

---

## 4. Cloudflare DNS

| Tür | Ad | İçerik | Proxy |
|---|---|---|---|
| `CNAME` | `imap` | `<app-id>.cleverapps.io` | **DNS only** (gri) |
| `CNAME` | `smtp` | `<app-id>.cleverapps.io` | **DNS only** (gri) |

> [!WARNING]
> Turuncu bulut **kapalı** olmalı. Clever Cloud'un verdiği hostname'i CNAME hedefi olarak kullanın.

### Cloudflare API Token

Cloudflare → **My Profile → API Tokens → Create Token** → **Edit zone DNS** → sadece kendi domaininiz.

---

## 5. Sertifika alımı

İlk dağıtımda köprü otomatik olarak Let's Encrypt sertifikası ister (Cloudflare DNS-01). Loglarda:

```
[cert] Requesting Let's Encrypt certificate for imap...., smtp.... via Cloudflare DNS-01...
[cert] Saved Let's Encrypt certificate to .../certs
[boot] IMAP4rev1 (TLS) listening on 0.0.0.0:4040
[boot] SMTP     (TLS) listening on 0.0.0.0:4041
[boot] Health HTTP listening on 0.0.0.0:8080
```

---

## 6. Dışarıdan doğrulama

```bash
# IMAP
openssl s_client -connect imap.SENIN-DOMAININ.com:24950 -servername imap.SENIN-DOMAININ.com
```

Beklenen:
```
* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN ID IDLE ...] cloud-mail IMAP bridge ready
```

```bash
# SMTP
openssl s_client -connect smtp.SENIN-DOMAININ.com:24951 -servername smtp.SENIN-DOMAININ.com
```

Beklenen:
```
220 smtp.SENIN-DOMAININ.com ESMTP cloud-mail-bridge
```

```bash
# Health
curl https://app-<id>.cleverapps.io/health
```

---

## 7. Outlook Mobil

| Alan | Değer |
|---|---|
| E-posta adresi | `ben@SENIN-DOMAININ.com` |
| **IMAP sunucusu** | `imap.SENIN-DOMAININ.com` |
| **IMAP portu** | `24950` (Clever'ın verdiği port) |
| IMAP güvenlik | **SSL/TLS** |
| **SMTP sunucusu** | `smtp.SENIN-DOMAININ.com` |
| **SMTP portu** | `24951` (Clever'ın verdiği port) |
| SMTP güvenlik | **SSL/TLS** |
| Kullanıcı adı / Şifre | cloud-mail giriş bilgileriniz |

---

## 8. Doğrulama kontrol listesi

- [ ] Gelen kutusu listeleniyor
- [ ] Mail açıldı → cloud-mail web'de **okundu**
- [ ] Test maili gönderildi → cloud-mail **Gönderilenler**'de
- [ ] Outlook **Gönderilenler**'de de görünüyor
- [ ] Yanıt verildi → cloud-mail'de **aynı konuşmada**
- [ ] `/health` uç noktası `{"status":"ok"}` döndürüyor

---

## Sorun giderme

| Belirti | Neden | Çözüm |
|---|---|---|
| Dağıtım başarısız | Health check | `HEALTH_PORT=8080` tanımlı mı? |
| Dağıtım "waiting for HTTP" | 8080 dinlenmiyor | Loglarda `Health HTTP listening` var mı? |
| TCP bağlanmıyor | Redirection yok | `clever tcp-redirs list` ile kontrol |
| Sertifika hatası | LE alınamadı | `CF_API_TOKEN` yetkisi + log |
| Uygulama durdu | Ücretsiz kredi bitti | Havale ile ödeme yapın veya plan yükseltin |
| Outlook bağlanamıyor | DNS proxy açık | CNAME'ler **DNS only** olmalı |

---

## Maliyet

| Kalem | Tutar |
|---|---|
| Kayıt | Ücretsiz kredi |
| pico instance (256 MB) | ~€4.5/ay |
| TCP redirection | **Ücretsiz** |
| Ödeme yöntemi | Kart / PayPal / **havale (SEPA)** |

> Uzun vadeli kullanım için havale ile ödeme yaparak kart şartından tamamen kurtulabilirsiniz.
