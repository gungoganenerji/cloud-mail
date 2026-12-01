<div align="center">

# cloud-mail + IMAP/SMTP Köprüsü

**Cloudflare üzerinde çalışan kendi posta sunucunuzu, Outlook Mobil dahil her IMAP istemcisinde kullanın.**

[![Cloudflare](https://img.shields.io/badge/Cloudflare-F38020?logo=cloudflare&logoColor=white)](https://www.cloudflare.com/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Lisans](https://img.shields.io/badge/lisans-MIT-green)](LICENSE)

</div>

---

## Bu proje nedir?

`cloud-mail`, Cloudflare Workers üzerinde çalışan, sunucusuz (serverless) bir posta platformudur:
kendi alan adınızdan sınırsız e-posta adresi açar, gelen/giden mailleri yönetirsiniz. Tüm
veri Cloudflare D1, KV ve R2 üzerinde durur; ayrı bir sunucu kiralamanız gerekmez.

Ancak Cloudflare Workers **IMAP veya SMTP portu dinleyemez**. Bu yüzden `cloud-mail`
hesabınızı Outlook, Thunderbird, Apple Mail gibi istemcilere doğrudan ekleyemezsiniz —
yalnızca web arayüzünden kullanabilirsiniz.

**Bu depo, o boşluğu kapatan `mail-bridge` bileşenini ekler.** Köprü, küçük bir Node.js
servisidir; dışarıya standart IMAP/SMTP sunar ve arka planda `cloud-mail`'in REST API'siyle
konuşur. Sonuç: Cloudflare maliyetiyle, tanıdık bir posta istemcisi deneyimi.

```
┌──────────────┐   IMAP 993 / SMTP 465    ┌──────────────┐    HTTPS     ┌──────────────┐
│   Outlook    │ ───────────────────────► │ mail-bridge  │ ───────────► │ cloud-mail   │
│  (mobil/masa)│ ◄─────────────────────── │  (Node.js)   │ ◄─────────── │  (Worker)    │
└──────────────┘        TLS (certbot)     └──────────────┘   REST API   └──────┬───────┘
                                                                                │
                                                                     ┌──────────┴─────────┐
                                                                     │ D1 · KV · R2 · AI  │
                                                                     └────────────────────┘
```

---

## Özellikler

### Posta köprüsü (`mail-bridge`)

| Özellik | Ayrıntı |
|---|---|
| **IMAP4rev1** (TLS) | `LOGIN`, `AUTHENTICATE PLAIN/LOGIN`, `LIST`, `LSUB`, `NAMESPACE`, `SELECT`, `EXAMINE`, `STATUS`, `SEARCH`, `FETCH`, `STORE`, `EXPUNGE`, `CLOSE`, `IDLE`, `APPEND`, `NOOP`, `LOGOUT` |
| **SMTP** (TLS) | `EHLO`, `AUTH PLAIN/LOGIN`, `MAIL FROM`, `RCPT TO`, `DATA`, `RSET`, `QUIT` + RFC 5321 dot-unstuffing |
| **Klasörler** | Gelen Kutusu (INBOX) ve Gönderilenler (Sent) tam senkron |
| **Okundu durumu** | `\Seen` ekleme **ve** kaldırma iki yönlü senkron |
| **Silme** | `\Deleted` + `EXPUNGE` → `cloud-mail`'de silinmiş olarak işaretlenir |
| **Ek dosyalar** | Gelen: R2'den `multipart/mixed` olarak (4 MB/dosya, 10 MB/toplam)<br>Giden: SMTP `DATA` içinden ayrıştırılıp iletilir |
| **Anlık bildirim** | `IDLE` sırasında yeni mail → `* N EXISTS` push (varsayılan 30 sn) |
| **Yanıt eşleştirme** | `In-Reply-To` → `cloud-mail` `emailId` çözümlenir, mail konuşmaya bağlanır |
| **İki çalışma modu** | Ayrı portlar (VPS) veya tek port + SNI (tek port veren platformlar) |
| **Sertifika** | certbot dosyaları **veya** Cloudflare DNS-01 (port 80 gerekmez) |
| **Kesintisiz yenileme** | certbot `SIGHUP` hook'u → süreç yeniden başlamadan sertifika yüklenir |

### Sunucu tarafı (`mail-worker`)

| Özellik | Ayrıntı |
|---|---|
| **Kullanıcı yönetimi** | RBAC tabanlı roller, izinler, kayıt anahtarları |
| **Çoklu alan adı** | Tek kurulumda birden fazla domain |
| **Gönderim** | Cloudflare Email Service ve/veya Resend |
| **Ek dosya depolama** | R2 (S3 uyumlu alternatif destekli) |
| **Bildirim** | Telegram botu, webhook, e-posta yönlendirme |
| **Doğrulama kodu tanıma** | Workers AI ile otomatik kod çıkarma |
| **İstatistik** | ECharts ile kullanıcı/mail büyüme grafikleri |
| **CAPTCHA** | Cloudflare Turnstile entegrasyonu |
| **Köprü desteği** | `full=2` ham içerik modu, `/email/byMessageId`, `/email/unread` |

### Arayüz (`mail-vue`)

Vue 3 + Element Plus ile yazılmış, mobil uyumlu, PWA olarak kurulabilen web istemcisi.
Türkçe arayüz.

---

## Hızlı başlangıç

### Gereksinimler

- Cloudflare hesabı (Workers, D1, KV, R2, Email Routing)
- Alan adı (Cloudflare DNS'te yönetilen)
- Köprü için: Node.js **20+**, TLS sertifikası alabilen bir ortam

### 1. `cloud-mail`'i yayına alın

```bash
git clone https://github.com/gungoganenerji/cloud-mail.git
cd cloud-mail
```

Cloudflare kaynaklarını oluşturup `wrangler.toml` dosyasını doldurun, ardından:

```bash
cd mail-worker
npm install
npx wrangler deploy
```

İlk kurulumda veritabanını başlatın:

```
https://<worker-adresiniz>/api/init/<JWT_SECRET>
```

> Ayrıntılı dağıtım adımları için `.github/workflows/deploy-cloudflare.yml` dosyasına ve
> `wrangler.toml` içindeki bağlama (binding) tanımlarına bakın.

### 2. Köprüyü kurun

Köprüyü kendi VPS'inizde (Ubuntu + nginx + certbot) çalıştırmanız önerilir. Uçtan uca
rehber: **[docs/vps-kurulum.md](docs/vps-kurulum.md)**

Özet:

```bash
cd mail-bridge
npm install --omit=dev
```

```env
CLOUD_MAIL_URL=https://<worker-adresiniz>
IMAP_PORT=993
SMTP_PORT=465
IMAP_DOMAIN=imap.alanadiniz.com
SMTP_DOMAIN=smtp.alanadiniz.com
TLS_CERT_PATH=/etc/cloud-mail-bridge/tls/fullchain.pem
TLS_KEY_PATH=/etc/cloud-mail-bridge/tls/privkey.pem
MAX_SYNC_EMAILS=300
```

```bash
npm start
```

Sağlık kontrolü:

```bash
curl http://127.0.0.1:8099/health
# {"status":"ok","mode":"separate-ports","imap":"...:993","smtp":"...:465"}
```

### 3. Outlook'a ekleyin

**Outlook → Ayarlar → Hesap Ekle → IMAP → Gelişmiş ayarlar**

| Alan | Değer |
|---|---|
| IMAP sunucusu | `imap.alanadiniz.com` |
| IMAP portu | `993` |
| IMAP güvenlik | **SSL/TLS** |
| SMTP sunucusu | `smtp.alanadiniz.com` |
| SMTP portu | `465` |
| SMTP güvenlik | **SSL/TLS** |
| Kullanıcı adı | `cloud-mail` giriş adresiniz |
| Şifre | `cloud-mail` şifreniz |

> İlk denemede hata alırsanız hesabı silip yeniden ekleyin — Outlook başarısız senkron
> durumunu önbellekte tutar.

---

## Proje yapısı

```
cloud-mail/
├── mail-bridge/                 IMAP/SMTP köprüsü (Node.js)
│   ├── src/
│   │   ├── index.js             Giriş noktası, TLS sunucuları, sertifika yenileme
│   │   ├── imap-server.js       IMAP4rev1 oturum yönetimi
│   │   ├── smtp-server.js       SMTP oturumu, MIME ayrıştırma
│   │   ├── mime-builder.js      JSON → RFC 5322 MIME dönüşümü
│   │   ├── cloudmail-client.js  cloud-mail REST istemcisi
│   │   ├── cert-manager.js      Let's Encrypt / dosya tabanlı sertifika
│   │   └── config.js            Ortam değişkenleri
│   ├── test/                    Birim + entegrasyon + duman testleri
│   ├── scripts/                 Ön kontrol, akış testi, .env üretici
│   └── deploy/vps-setup.sh      Uçtan uca VPS kurulum betiği
│
├── mail-worker/                 Cloudflare Worker (Hono + Drizzle + D1)
│   ├── src/
│   │   ├── api/                 REST uç noktaları
│   │   ├── service/             İş mantığı
│   │   ├── email/               Gelen mail işleme
│   │   ├── entity/              Drizzle şemaları
│   │   ├── security/            JWT + RBAC ara katmanı
│   │   ├── websocket/           Gerçek zamanlı bildirim (Durable Object)
│   │   └── init/                Veritabanı kurulumu ve göçler
│   └── wrangler.toml            Cloudflare yapılandırması
│
├── mail-vue/                    Web arayüzü (Vue 3 + Element Plus + PWA)
│
├── docs/                        Proje kayıtları
│   ├── vps-kurulum.md           VPS kurulum rehberi
│   ├── development/             Geliştirme kayıtları, sözleşmeler, teknik borç
│   ├── experiments/             Ölçüm kayıtları (E-001 … E-024)
│   ├── research/                Araştırma kayıtları
│   ├── design/                  Tasarım belgeleri (PRD, mimari, UX)
│   └── config.toml              Proje yapılandırması
│
└── scripts/bench/               Ölçüm betikleri (24 adet)
```

---

## Ortam değişkenleri

### Köprü (`mail-bridge`)

| Değişken | Zorunlu | Açıklama |
|---|---|---|
| `CLOUD_MAIL_URL` | ✅ | Worker adresi, sonda `/` olmadan |
| `IMAP_DOMAIN` | ✅ | IMAP alan adı (sertifika + SNI) |
| `SMTP_DOMAIN` | ➖ | SMTP alan adı; boşsa SMTP köprüsü kapalı |
| `IMAP_PORT` | ➖ | **Ayrı port modu.** Örn. `993` |
| `SMTP_PORT` | ➖ | **Ayrı port modu.** Örn. `465` |
| `SERVER_PORT` | ➖ | **Tek port modu.** Platformun atadığı port |
| `TLS_CERT_PATH` / `TLS_KEY_PATH` | ➖ | certbot sertifika dosyaları |
| `CF_API_TOKEN` | ➖ | Cloudflare `Zone:DNS:Edit` (DNS-01 için) |
| `ACME_EMAIL` | ➖ | Let's Encrypt bildirim adresi |
| `HEALTH_PORT` | ➖ | HTTP sağlık uç noktası (varsayılan `8080`) |
| `MAX_SYNC_EMAILS` | ➖ | Klasör başına en fazla mail (varsayılan `100`) |
| `CACHE_TTL_SECONDS` | ➖ | Liste önbellek süresi (varsayılan `20`) |
| `IDLE_POLL_SECONDS` | ➖ | IDLE sırasında yoklama aralığı (varsayılan `30`) |
| `MAX_CONNECTIONS` | ➖ | Eşzamanlı bağlantı tavanı (varsayılan `200`) |
| `IMAP_TRACE` | ➖ | `1` → IMAP komut/yanıt izleme (parolalar maskelenir) |

> `IMAP_PORT` veya `SMTP_PORT` tanımlıysa köprü **ayrı port moduna** geçer ve
> `SERVER_PORT` yok sayılır. İkisi de yoksa tek port + SNI kullanılır.

---

## Köprü ↔ Worker sözleşmesi

Köprü ile Worker arasındaki tek yazılı anlaşma
**[docs/development/bridge-worker-contract.md](docs/development/bridge-worker-contract.md)**
dosyasındadır. İki taraf ayrı paketlerde evrildiği için sözleşme merkezî tutulur ve
`scripts/bench/bench-bridge-contract.js` ile makinece doğrulanır.

Kısaca köprünün kullandığı uçlar:

| Uç | Metot | Ne için |
|---|---|---|
| `/api/login` | POST | IMAP `LOGIN` / SMTP `AUTH` |
| `/api/account/list` | GET | Giriş adresine karşılık gelen `accountId` |
| `/api/email/list` | GET | INBOX / Sent senkronu (`full=2` ham içerik modu) |
| `/api/email/read` | PUT | `\Seen` ekleme |
| `/api/email/unread` | PUT | `\Seen` kaldırma |
| `/api/email/byMessageId` | GET | Yanıt eşleştirme |
| `/api/email/delete` | DELETE | Silme |
| `/api/email/send` | POST | SMTP `DATA` |

---

## Bilinen kısıtlar

| Kısıt | Neden | Etki |
|---|---|---|
| **Cloudflare Worker CPU limiti** | Ücretsiz planda 10 ms/istek | Köprü `full=2` + sayfa başına 10 mail ister. Ayrıntı: [mail-bridge/README.md](mail-bridge/README.md) |
| Yalnızca **INBOX + Sent** | `cloud-mail`'de başka klasör yok | Taslaklar, Arşiv, Spam görünmez |
| `APPEND` içeriği saklanmaz | Mail zaten SMTP ile kaydedilir | Outlook'ta taslak yerel kalır |
| Ek limiti 4 MB / 10 MB | Bellek bütçesi | Büyük ekler metin olarak listelenir |
| `IDLE` push değil yoklama | Worker'da WebSocket aboneliği yok | Yeni mail ≤30 sn içinde düşer |
| `XOAUTH2` yok | `cloud-mail` OAuth token'ı IMAP'e uygun değil | Parola ile giriş |

---

## Test ve ölçüm

```bash
cd mail-bridge

npm test          # birim + entegrasyon (3 dosya)
npm run smoke     # açılış duman testi
npm run preflight # canlı cloud-mail'e karşı ön kontrol
```

Ölçüm betikleri proje kökünde:

```bash
node scripts/bench/bench-bridge-contract.js
node scripts/bench/bench-fetch-lazy-mime.js
# ... toplam 24 betik
```

Ölçüm kayıtları `docs/experiments/` altında, her biri bir hipotez ve ölçüt içerir.

---

## Geliştirme yaklaşımı

Bu proje **kayıt odaklı** ilerler: her davranış değişikliği önce bir deney kaydıyla (E-xxx)
ölçülür, ardından yapısal kapsam (STRUCT-xxx) veya hikâye (S-xxx) olarak uygulanır.
Kayıt türleri ve şablonları `docs/development/README.md` dosyasında açıklanmıştır.

| Klasör | İçerik |
|---|---|
| `docs/experiments/` | Ölçüm kayıtları — hipotez, ölçüt, sonuç |
| `docs/development/` | Sözleşme, teknik borç, hikâyeler, olay kayıtları |
| `docs/research/` | Dış araştırma notları |
| `docs/design/` | PRD, mimari, UX tasarımları |
| `docs/quality/` | Kalite kayıtları |

---

## Katkı

1. Bir davranış değişikliği önerecekseniz önce `docs/experiments/` altında bir kayıt açın.
2. `mail-bridge/test/` altına test ekleyin — kabul ölçütü testtir.
3. `docs/development/bridge-worker-contract.md` dosyasını etkileyen değişikliklerde
   `bench-bridge-contract.js` betiğini çalıştırın.

---

## Lisans

[MIT](LICENSE)

Bu proje [maillab/cloud-mail](https://github.com/maillab/cloud-mail) üzerine kuruludur.
Özgün proje MIT lisanslıdır; `mail-bridge` bileşeni bu depoya aittir.
