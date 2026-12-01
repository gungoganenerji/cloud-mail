# cloud-mail IMAP/SMTP Bridge (`mail-bridge`)

Outlook Mobil (iOS / Android) uygulamasının **`cloud-mail`** hesabınıza bağlanabilmesi için geliştirilmiş, **128 MB RAM** limitli ücretsiz hostinglere (`fps.ms` vb.) uygun hafif **IMAP4rev1 + SMTP over TLS** köprüsüdür.

## Mimari

İki çalışma modu vardır:

### Mod A — Ayrı portlar (VPS / serv00) ⭐ önerilen
`IMAP_PORT` veya `SMTP_PORT` tanımlıysa devreye girer. Outlook'ta standart portlar kullanılır, SNI hilesine gerek yoktur.

```
Outlook ──▶ imap.domaininiz.com:993 (TLS) ──▶ IMAP sunucusu ──┐
Outlook ──▶ smtp.domaininiz.com:465 (TLS) ──▶ SMTP sunucusu ──┤
                                                              ▼
                                              cloud-mail REST API (/api/*)
```

### Mod B — Tek port + SNI (fps.ms gibi tek port veren platformlar)
`SERVER_PORT` tanımlıysa devreye girer. TLS el sıkışmasındaki hostname'e bakılarak IMAP/SMTP ayrılır.

```
                 ┌─────────── tek port (SERVER_PORT) ──────────┐
Outlook Mobil ──▶│ TLS handshake → SNI                          │
                 │   imap.domaininiz.com → IMAP sunucusu        │
                 │   smtp.domaininiz.com → SMTP sunucusu        │
                 └──────────────────────┬───────────────────────┘
                                        │ cloud-mail REST API
                                        ▼
                        cloud-mail (/api/login, /api/email/*)
```

- **Gelen mailler:** IMAP köprüsü → `cloud-mail` API → Gelen Kutusu
- **Giden mailler:** SMTP köprüsü → `cloud-mail` `/api/email/send` → **Gönderilenler klasörüne de kaydedilir**

## Özellikler

| Özellik | Durum |
|---|---|
| IMAP4rev1 over TLS (`LOGIN`, `AUTHENTICATE PLAIN`, `AUTHENTICATE LOGIN`, `LIST`, `LSUB`, `NAMESPACE`, `SELECT`, `EXAMINE`, `STATUS`, `SEARCH`, `FETCH`, `STORE`, `EXPUNGE`, `CLOSE`, `IDLE`, `APPEND`, `COPY`, `NOOP`, `LOGOUT`) | ✅ |
| SMTP over TLS (`EHLO`, `AUTH PLAIN/LOGIN`, `MAIL FROM`, `RCPT TO`, `DATA`, `RSET`, `QUIT`) — RFC 5321 dot-unstuffing | ✅ |
| Gelen kutusu + Gönderilenler klasörü senkronizasyonu | ✅ |
| Okundu/okunmadı (`\Seen` ekleme **ve** kaldırma) senkronizasyonu | ✅ |
| Silme (`\Deleted` + `EXPUNGE`) | ✅ |
| **Ek dosyalar (gelen)** — `multipart/mixed`, R2'den 4 MB'a kadar | ✅ |
| **Ek dosyalar (giden)** — SMTP `DATA` içinden ayrıştırılıp gönderilir | ✅ |
| **`IDLE` anlık bildirim** — yeni mail geldiğinde `* N EXISTS` push | ✅ |
| **Yanıt eşleştirme (threading)** — `In-Reply-To` → `cloud-mail` `emailId` çözümlemesi | ✅ |
| **`BODY[1]` / `BODY[2]` bölüm erişimi** — ekler gövdeye sızmaz, doğru part numaralandırması | ✅ |
| **`UID SEARCH 1:*` sequence-set** (RFC 3501 §6.4.4) — Outlook'un kullandığı biçim | ✅ |
| **`full=2` ham içerik modu** — Worker CPU limitini (Cloudflare 1102) aşmamak için | ✅ |
| **`IMAP_TRACE=1`** — çift yönlü IMAP komut/yanıt izleme (parolalar maskelenir) | ✅ |
| Let's Encrypt: certbot dosyaları **veya** Cloudflare DNS-01 | ✅ |
| Sertifika otomatik yenileme — SIGHUP (certbot hook) veya 24 saatlik kontrol | ✅ |
| 128 MB RAM dostu (bayt bütçeli MIME önbelleği) | ✅ |

---

## ⚠️ Cloudflare Worker CPU Limiti (Error 1102)

`cloud-mail` Workers **ücretsiz planında istek başına 10 ms CPU** vardır. Mail listesi
dönerken Worker her mail için `linkedom` ile DOM parse ederse bu limit aşılır ve
Cloudflare `503 / Error 1102` döner. Köprü bu durumda gelen kutusunu hiç yükleyemez.

Köprü bunu **`full=2`** isteyerek önler:

| | `full=1` (web arayüzü) | `full=2` (köprü) |
|---|---|---|
| Dönen sütun sayısı | 26 (tümü) | 18 (yalnızca MIME için gerekli) |
| `star` LEFT JOIN | ✅ | ❌ atlanır |
| `COUNT(*)` toplam | ✅ | ❌ atlanır |
| "En son mail" sorgusu | ✅ | ❌ atlanır |
| Proxy URL yeniden yazımı (DOM parse) | ✅ | ❌ atlanır |

Ek olarak köprü **sayfa başına 10 mail** ister (`pageSize`). 300 mail ≈ 4.9 sn'de
çekilir ve limit aşılmaz. Bu davranışı değiştirmek gerekirse:

```env
# Daha yavaş ama daha güvenli (CPU limiti çok sıkıysa)
MAX_SYNC_EMAILS=100
```

> [!IMPORTANT]
> `full=2` desteği `mail-worker` tarafında `email-service.list()` içinde
> `rawContent` bayrağıyla gelir. Eski bir worker sürümü kullanıyorsanız köprü
> `full=1`'e düşer ve 1102 hatası geri gelir — **worker'ı da güncelleyin**.

---

## Adım 1: Cloudflare DNS

Cloudflare DNS panelinizde **iki** kayıt açın (ikisi de aynı IP'ye):

| Tür | Ad | Hedef | Proxy |
|---|---|---|---|
| `A` | `imap` | *sunucu/konteyner IP'si* | **DNS Only (gri bulut)** |
| `A` | `smtp` | *sunucu/konteyner IP'si* | **DNS Only (gri bulut)** |

> [!IMPORTANT]
> Turuncu bulut (proxied) **kapalı** olmalıdır. Aksi hâlde Cloudflare yalnızca HTTP geçirir ve IMAP/SMTP çalışmaz.

Ardından **My Profile → API Tokens → Create Token** ile yalnızca bu zone için **`Zone:DNS:Edit`** yetkili bir token oluşturun (DNS-01 sertifika doğrulaması için).

---

## Adım 2: Sunucu Kurulumu

### Seçenek A — VPS (Ubuntu + nginx + certbot) ⭐ test edildi
Gerçek bir sunucuda **standart portlar** kullanılır, SNI hilesine gerek yoktur.
Ayrıntılı rehber: [doc/vps-kurulum.md](../doc/vps-kurulum.md)

```env
IMAP_PORT=993
SMTP_PORT=465
IMAP_DOMAIN=imap.domaininiz.com
SMTP_DOMAIN=smtp.domaininiz.com
TLS_CERT_PATH=/etc/cloud-mail-bridge/tls/fullchain.pem
TLS_KEY_PATH=/etc/cloud-mail-bridge/tls/privkey.pem
```

### Seçenek B — Tek port veren platform (fps.ms, Railway…)
`SERVER_PORT` platform tarafından atanır; SNI ile protokol ayrılır.

```env
CLOUD_MAIL_URL=https://mail.domaininiz.com
IMAP_DOMAIN=imap.domaininiz.com
SMTP_DOMAIN=smtp.domaininiz.com
CF_API_TOKEN=<cloudflare_api_token>
ACME_EMAIL=eposta@domaininiz.com
```

### Ortak adımlar

```bash
cd mail-bridge
npm install --omit=dev
npm start
```

İlk açılışta `imap.` ve `smtp.` alan adlarını kapsayan **tek bir SAN sertifikası** `./certs/` altına alınır.

> [!NOTE]
> Tek port modunda (fps.ms) konteyner uyumaz ancak **günde 1 kez panelden "Renew"** gerekir. VPS modunda böyle bir şart yoktur; systemd ile 7/24 çalışır.

---

## Adım 3: Outlook Mobil Ayarları

### Ayrı port modu (VPS — önerilen)

| Alan | Değer |
|---|---|
| E-posta Adresi | `adiniz@domaininiz.com` |
| **IMAP Gelen Sunucu** | `imap.domaininiz.com` |
| **IMAP Port** | `993` |
| IMAP Güvenlik | **SSL/TLS** |
| **SMTP Giden Sunucu** | `smtp.domaininiz.com` |
| **SMTP Port** | `465` (veya `587`) |
| SMTP Güvenlik | **SSL/TLS** |
| Kullanıcı adı / Şifre | `cloud-mail` giriş bilgileriniz |

### Tek port modu (fps.ms gibi)

| Alan | Değer |
|---|---|
| **IMAP Gelen Sunucu** | `imap.domaininiz.com` |
| **IMAP Port** | `<SERVER_PORT>` (platformun verdiği port) |
| IMAP Güvenlik | **SSL/TLS** |
| **SMTP Giden Sunucu** | `smtp.domaininiz.com` |
| **SMTP Port** | `<SERVER_PORT>` (IMAP ile **aynı** port) |
| SMTP Güvenlik | **SSL/TLS** |
| Kullanıcı adı / Şifre | `cloud-mail` giriş bilgileriniz |

---

## Yanıt Eşleştirme (Threading)

Outlook'tan bir maile yanıt verdiğinizde SMTP köprüsü gelen ham mesajdaki `In-Reply-To` başlığını okur ve `cloud-mail`'in yeni uç noktasına sorar:

```
GET /api/email/byMessageId?messageId=<msg-101@example.com>
→ { "code": 200, "data": { "emailId": 101, ... } }
```

Eşleşme bulunursa mail `sendType: "reply"` + `emailId` ile gönderilir; böylece `cloud-mail`:

- gönderilen maili **orijinal konuşmaya bağlar** (`relation` alanı),
- giden maile doğru **`In-Reply-To` / `References`** başlıklarını ekler.

Eşleşme yoksa (veya sunucu bu uç noktayı desteklemiyorsa) mail normal yeni mail olarak gönderilir; Outlook kendi thread görünümünü yine korur.

> [!NOTE]
> `byMessageId` uç noktası `mail-worker` tarafında `email-service.selectByMessageId()` ile gelir. Message-ID'ler `<...>` parantezleri ve büyük/küçük harf farkları normalize edilerek karşılaştırılır.

---

## Yerel Test

```bash
npm test
```

Testler; gerçek TLS el sıkışması, SNI yönlendirmesi **ve** ayrı port modu, IMAP oturumu (login → select → search → fetch → store → expunge → append) ve SMTP oturumunu (auth → mail from → rcpt to → data → ek ayrıştırma) sahte bir `cloud-mail` HTTP sunucusuna karşı doğrular.

```bash
npm run smoke       # köprü açılış dumanı testi
npm run preflight   # canlı cloud-mail'e karşı ön kontrol
```

---

## Ortam Değişkenleri

| Değişken | Zorunlu | Açıklama |
|---|---|---|
| `CLOUD_MAIL_URL` | ✅ | cloud-mail adresiniz (örn. `https://mail.domaininiz.com`) |
| `IMAP_PORT` | ➖ | **Ayrı port modu.** IMAP portu (örn. `993`) |
| `SMTP_PORT` | ➖ | **Ayrı port modu.** SMTP portu (örn. `465` veya `587`) |
| `HEALTH_PORT` | ➖ | HTTP sağlık uç noktası (varsayılan `8080`). Clever Cloud için zorunlu. `0` = kapalı |
| `IMAP_DOMAIN` | ✅* | IMAP alan adı (SNI yönlendirmesi + sertifika) |
| `SMTP_DOMAIN` | ➖ | SMTP alan adı. Boşsa SMTP köprüsü kapalıdır |
| `CF_API_TOKEN` | ✅* | Cloudflare `Zone:DNS:Edit` token (DNS-01 için) |
| `ACME_EMAIL` | ✅* | Let's Encrypt bildirim e-postası |
| `TLS_CERT_PATH` / `TLS_KEY_PATH` | ➖ | Kendi sertifikanız varsa (alternatif) |
| `ALLOW_SELF_SIGNED` | ➖ | `true` → yerel test için self-signed sertifika |
| `SERVER_PORT` / `PORT` | ➖ | **Tek port modu.** Platformun verdiği port |
| `MAX_SYNC_EMAILS` | ➖ | Klasör başına maksimum mail (varsayılan 100) |
| `IMAP_TRACE` | ➖ | `1` → çift yönlü IMAP komut/yanıt logu (parolalar maskelenir). Teşhis için |
| `CACHE_TTL_SECONDS` | ➖ | Liste önbellek süresi (varsayılan 20) |
| `IDLE_POLL_SECONDS` | ➖ | IDLE sırasında yeni mail kontrolü (varsayılan 30) |
| `SOCKET_IDLE_TIMEOUT_SECONDS` | ➖ | Boşta bağlantı zaman aşımı (varsayılan 300, en az 120) |
| `MAX_CONNECTIONS` | ➖ | Eşzamanlı bağlantı tavanı, IMAP+SMTP ortak (varsayılan 200) |

\* Let's Encrypt kullanılıyorsa zorunlu.

> [!IMPORTANT]
> `IMAP_PORT` veya `SMTP_PORT` tanımlıysa köprü **ayrı port moduna** geçer ve `SERVER_PORT` yok sayılır. İkisi de tanımlı değilse tek port + SNI modu kullanılır.
