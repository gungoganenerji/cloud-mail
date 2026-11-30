# cloud-mail IMAP Bridge (`mail-bridge`)

Outlook Mobil (iOS / Android) uygulamasının **`cloud-mail`** hesabınıza bağlanabilmesi için geliştirilmiş, **128 MB RAM** limitli ücretsiz hostinglere (`fps.ms` vb.) uygun hafif **IMAP4rev1-over-TLS** köprüsüdür.

## Mimari

- **Gelen Mailler (IMAP):** Outlook Mobil ➔ `imap.domaininiz.com:<SERVER_PORT>` (TLS) ➔ `mail-bridge` ➔ `cloud-mail` REST API
- **Giden Mailler (SMTP):** Outlook Mobil ➔ `smtp.resend.com:465` (Resend SMTP)

> `fps.ms` tek konteynera tek port verdiği için IMAP `mail-bridge` üzerinden, giden mail (SMTP) ise doğrudan Resend üzerinden çalışır.

---

## Adım 1: Cloudflare DNS Ayarı

Cloudflare DNS panelinizde `fps.ms` konteynerinizin IP adresine yönlenen bir kayıt açın:

- **Tür:** `A` (veya panel size domain verdiyse `CNAME`)
- **Ad:** `imap` (tam adres: `imap.domaininiz.com`)
- **Proxy Durumu:** **DNS Only (Gri Bulut)** — *Turuncu bulut mutlaka kapalı olmalıdır!*

Ardından Cloudflare → **My Profile → API Tokens → Create Token** üzerinden yalnızca bu domain için **`Zone:DNS:Edit`** yetkili bir API Token oluşturun (otomatik Let's Encrypt sertifikası için).

---

## Adım 2: `fps.ms` Kurulumu

1. `fps.ms` üzerinde ücretsiz Node.js (`c.pico`, Node.js 20+ LTS) konteyneri oluşturun.
2. `mail-bridge/` klasöründeki dosyaları konteynera yükleyin ve bağımlılıkları kurun:
   ```bash
   npm install --omit=dev
   ```
3. Ortam değişkenlerini (`.env` dosyası veya panel üzerinden) ayarlayın:
   ```env
   CLOUD_MAIL_URL=https://mail.domaininiz.com
   IMAP_DOMAIN=imap.domaininiz.com
   CF_API_TOKEN=cloudflare_api_token_buraya
   ACME_EMAIL=eposta@domaininiz.com
   ```
   *(Not: `SERVER_PORT` değişkenini `fps.ms` otomatik atar, elle değiştirmenize gerek yoktur.)*
4. Başlatın:
   ```bash
   npm start
   ```
   İlk açılışta Cloudflare DNS-01 doğrulaması ile `imap.domaininiz.com` için ücretsiz Let's Encrypt sertifikası `./certs/` klasörüne otomatik alınacaktır.

> **Hatırlatma:** `fps.ms` ücretsiz planında konteynerin kapanmaması için günde 1 kez panelden **Renew** butonuna basmanız gerekir.

---

## Adım 3: Outlook Mobil Ayarları

Outlook (iOS / Android) → **Hesap Ekle → IMAP** → **Gelişmiş Ayarları Göster**:

- **E-posta Adresi:** `adiniz@domaininiz.com`
- **IMAP Gelen Posta Sunucusu:** `imap.domaininiz.com:<SERVER_PORT>` *(Örn: `imap.domaininiz.com:25810`)*
- **IMAP Güvenlik:** SSL/TLS
- **IMAP Kullanıcı Adı / Şifre:** `cloud-mail` giriş e-postanız ve şifreniz
- **SMTP Giden Posta Sunucusu:** `smtp.resend.com:465`
- **SMTP Güvenlik:** SSL/TLS
- **SMTP Kullanıcı Adı:** `resend`
- **SMTP Şifre:** Resend API Key (`re_...`)
