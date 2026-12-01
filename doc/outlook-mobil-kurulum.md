# Outlook Mobil Kurulum Rehberi

Bu rehber, `cloud-mail` hesabınızı **Outlook Mobil** (iOS / Android) uygulamasında IMAP + SMTP olarak kullanmak için gereken tüm adımları sırayla anlatır.

Köprü (`mail-bridge`), `fps.ms` üzerinde çalışır ve **tek bir TLS portunda** hem IMAP hem SMTP sunar:

| Outlook alanı | Değer |
|---|---|
| IMAP sunucusu | `imap.SENIN-DOMAININ.com` |
| IMAP portu | **`<FPS_PORT>`** |
| IMAP güvenlik | SSL/TLS |
| SMTP sunucusu | `smtp.SENIN-DOMAININ.com` |
| SMTP portu | **`<FPS_PORT>`** (IMAP ile aynı) |
| SMTP güvenlik | SSL/TLS |
| Kullanıcı adı | cloud-mail e-posta adresiniz |
| Şifre | cloud-mail şifreniz |

> [!IMPORTANT]
> Outlook varsayılan olarak 993/587 kullanır. `fps.ms` ücretsiz planında **tek port** verdiği için port numarasını fps.ms panelinden alıp **elle** girmeniz gerekir. İki protokol de aynı portu kullanır; ayrımı TLS SNI yapar.

---

## 0. Ön koşullar

- [ ] `cloud-mail` Cloudflare'de yayında ve giriş yapabiliyorsunuz
- [ ] Domaininiz Cloudflare DNS'te yönetiliyor
- [ ] `fps.ms` hesabınız var

`mail-worker`'daki yeni uç noktaların (`/api/email/byMessageId`, `/api/email/unread`) çalışması için **worker'ın güncel sürümü deploy edilmiş** olmalı. Deploy sonrası veritabanı init'i bir kez çağrılmalı:

```
https://mail.SENIN-DOMAININ.com/api/init/<JWT_SECRET>
```

---

## 1. Cloudflare: iki DNS kaydı

Cloudflare → **DNS → Records → Add record**:

| Tür | Ad | İçerik | Proxy durumu |
|---|---|---|---|
| `A` | `imap` | fps.ms konteyner IP'si | **DNS only** (gri) |
| `A` | `smtp` | fps.ms konteyner IP'si | **DNS only** (gri) |

> [!WARNING]
> Turuncu bulut (Proxied) **açık olmamalı**. Cloudflare proxy yalnızca HTTP/HTTPS geçirir; IMAP/SMTP bağlantısı kurulamaz.

---

## 2. Cloudflare API Token (sertifika için)

Let's Encrypt sertifikası DNS-01 doğrulamasıyla alınacağı için port 80 gerekmez.

1. Cloudflare → sağ üst profil → **My Profile → API Tokens → Create Token**
2. **Edit zone DNS** şablonunu seçin
3. **Zone Resources:** yalnızca kendi domaininiz
4. Oluşturulan token'ı kopyalayın → `CF_API_TOKEN`

---

## 3. fps.ms: konteyner oluştur

1. `fps.ms` panelinde **yeni Node.js konteyneri** açın (ücretsiz `c.pico` planı)
2. Node.js sürümü: **20 veya üzeri**
3. Depoyu bağlayın veya `mail-bridge/` klasörünü yükleyin
4. Başlatma komutu: `npm start`
5. Panelden **atanan port numarasını** ve **konteyner IP'sini** not edin
   - Port → `<FPS_PORT>` (1. adımdaki `A` kayıtlarının portu değil, Outlook'a girilecek port)
   - IP → 1. adımdaki `A` kayıtlarının içeriği

### Ortam değişkenleri

| Değişken | Değer |
|---|---|
| `CLOUD_MAIL_URL` | `https://mail.SENIN-DOMAININ.com` |
| `IMAP_DOMAIN` | `imap.SENIN-DOMAININ.com` |
| `SMTP_DOMAIN` | `smtp.SENIN-DOMAININ.com` |
| `CF_API_TOKEN` | 2. adımdaki token |
| `ACME_EMAIL` | `admin@SENIN-DOMAININ.com` |
| `MAX_SYNC_EMAILS` | `100` (128 MB RAM için önerilen) |
| `CACHE_TTL_SECONDS` | `20` |
| `IDLE_POLL_SECONDS` | `30` |

> `SERVER_PORT` değişkenini **fps.ms otomatik atar**, elle girmeyin.

---

## 4. Kurulumu doğrula

Köprü ayağa kalktıktan sonra ilk açılışta `imap.` ve `smtp.` alan adlarını kapsayan tek bir SAN sertifikası `./certs/` altına yazılır. Loglarda şunları görmelisiniz:

```
[boot] cloud-mail-bridge starting...
[boot] SMTP bridge enabled → smtp.SENIN-DOMAININ.com
[cert] Saved Let's Encrypt certificate to .../certs
[boot] IMAP4rev1 (TLS) listening on 0.0.0.0:<PORT> → imap.SENIN-DOMAININ.com
[boot] SMTP     (TLS) listening on 0.0.0.0:<PORT> → smtp.SENIN-DOMAININ.com
```

Yerelde bağlantıyı test etmek için:

```bash
openssl s_client -connect imap.SENIN-DOMAININ.com:<FPS_PORT> -servername imap.SENIN-DOMAININ.com
```

Beklenen ilk satır: `* OK [CAPABILITY IMAP4rev1 ...] cloud-mail IMAP bridge ready`

---

## 5. Outlook Mobil

**Outlook → Ayarlar → Hesap Ekle → IMAP** → *Gelişmiş ayarları göster*:

- **E-posta adresi:** `ben@SENIN-DOMAININ.com`
- **Gelen posta sunucusu:** `imap.SENIN-DOMAININ.com`
- **Port:** `<FPS_PORT>`
- **Güvenlik türü:** SSL/TLS
- **Kullanıcı adı:** `ben@SENIN-DOMAININ.com`
- **Şifre:** cloud-mail şifreniz
- **Giden posta sunucusu:** `smtp.SENIN-DOMAININ.com`
- **Port:** `<FPS_PORT>`
- **Güvenlik türü:** SSL/TLS
- **Giden kullanıcı adı / şifre:** gelen ile aynı

---

## 6. Doğrulama kontrol listesi

- [ ] Gelen kutusu mailleri listelendi
- [ ] Bir mail açıldı → `cloud-mail` web arayüzünde de **okundu** görünüyor
- [ ] Test maili gönderildi → `cloud-mail` → **Gönderilenler**'de görünüyor
- [ ] Outlook'ta **Gönderilenler** klasöründe de görünüyor
- [ ] Bir maile **yanıt** verildi → `cloud-mail` web arayüzünde aynı konuşma altında
- [ ] Bir mail silindi → `cloud-mail`'den de kalktı

---

## Sorun giderme

| Belirti | Olası neden | Çözüm |
|---|---|---|
| Outlook "sunucuya bağlanılamadı" | DNS proxy açık | `A` kayıtlarını **DNS only** yapın |
| Sertifika hatası | Sertifika alınamadı | `CF_API_TOKEN` yetkisi (`Zone:DNS:Edit`) ve `ACME_EMAIL` |
| Giriş reddedildi | Şifre / adres hatalı | cloud-mail web arayüzünde giriş yapabildiğinizi doğrulayın |
| Gönderilenler boş | SMTP köprüsü kapalı | `SMTP_DOMAIN` tanımlı mı? |
| Yeni mail 30 sn'de geliyor | Push yerine poll | Beklenen davranış (`IDLE_POLL_SECONDS`) |
| Konteyner durdu | Günlük yenileme | fps.ms panelinden **Renew** |
| Büyük ek görünmüyor | 4 MB / 10 MB sınırı | `cloud-mail` web arayüzünden indirin |

---

## Bakım

- **Günde 1 kez** fps.ms panelinden **Renew** butonuna basılmalı (ücretsiz plan şartı).
- Sertifika 90 günde bir yenilenir; köprü 24 saatte bir kontrol edip **kesintisiz** değiştirir — yeniden başlatma gerekmez.
- fps.ms 128 MB RAM verir; `MAX_SYNC_EMAILS` değerini 100'ün üzerine çıkarmayın.
