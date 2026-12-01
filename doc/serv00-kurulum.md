# serv00.com Üzerinde Kurulum (Kart Gerektirmez)

Bu rehber, `mail-bridge`'i **serv00.com** üzerinde kurup Outlook Mobil'e bağlamayı anlatır.

> [!TIP]
> serv00.com **3 adet TCP portu** rezerve etmenize izin verir. Bu sayede IMAP ve SMTP **ayrı portlarda** çalışır — SNI hilesine gerek kalmaz ve Outlook'ta neredeyse standart ayarlar kullanılır.

---

## Neden serv00.com?

| Özellik | Değer |
|---|---|
| Kredi kartı / telefon / kimlik | ❌ **istenmiyor** (sadece e-posta) |
| Disk | 3 GB SSD |
| RAM | 512 MB |
| Trafik | Sınırsız |
| **TCP portu** | ✅ **3 adet** (1024-64000 arası rezerve edilebilir) |
| Node.js | v22 varsayılan (v16-v26 mevcut) |
| SSH | ✅ var |
| Binexec | ✅ var (kendi binary'nizi çalıştırma) |
| Uyku | ❌ yok |
| Süre | Kalıcı (kayıt kontenjanı dönemsel) |

> [!WARNING]
> serv00 paylaşımlı bir hostingdir. AUP gereği **spam ve açık relay yasaktır**. Köprü yalnızca sizin cloud-mail hesabınıza bağlandığı için bu tanıma girmez; yine de mail trafiğini kötüye kullanmayın. Ayrıca **15 process** limiti vardır.

---

## 0. Ön koşullar

- [ ] serv00.com hesabı ([serv00.com](https://serv00.com) → Register)
- [ ] `cloud-mail` Cloudflare'de yayında
- [ ] Domaininiz Cloudflare DNS'te
- [ ] Cloudflare `Zone:DNS:Edit` API token'ı (sertifika için)

---

## 1. Port rezervasyonu

serv00 panelinde **iki** port rezerve edin:

1. Panel → **DevilWEB** → **Port reservation** → **Add port**
2. İlk port: tip **TCP**, örnek `9930` (IMAP için)
3. İkinci port: tip **TCP**, örnek `5870` (SMTP için)

Veya SSH üzerinden:

```bash
devil port add 9930 TCP
devil port add 5870 TCP
devil port list
```

> [!IMPORTANT]
> 1024 altındaki portlar (993, 587 gibi) rezerve **edilemez**. Bu yüzden yüksek portlar kullanacağız ve Outlook'a bu portları elle gireceğiz.

Rezerve ettiğiniz portları not edin — `.env` dosyasında kullanacaksınız.

---

## 2. Node.js sürümünü ayarla

```bash
devil www options          # mevcut ayarları göster
```

Node.js v22 varsayılan gelir. Farklı sürüm isterseniz:

```bash
devil www options nodejs_version 22
```

---

## 3. Kodu sunucuya alın

SSH ile bağlanın (serv00 panelinde SSH bilgileri **DevilWEB → SSH** altında):

```bash
ssh <kullanici>@<sunucu>.serv00.com
```

Kodu alın:

```bash
cd ~/domains
mkdir -p mail-bridge && cd mail-bridge
git clone https://github.com/gungoganenerji/cloud-mail.git repo
cd repo/mail-bridge
npm install --omit=dev
```

> Depo özel ise `scp` ile kopyalayın.

---

## 4. Ortam değişkenleri

```bash
cd ~/domains/mail-bridge/repo/mail-bridge
cp .env.example .env
nano .env
```

Doldurulacak alanlar:

```env
CLOUD_MAIL_URL=https://mail.SENIN-DOMAININ.com

# AYRI PORT MODU — serv00'de rezerve ettiğiniz portlar
IMAP_PORT=9930
SMTP_PORT=5870
HOST=0.0.0.0

IMAP_DOMAIN=imap.SENIN-DOMAININ.com
SMTP_DOMAIN=smtp.SENIN-DOMAININ.com

# Let's Encrypt (DNS-01 — port 80 gerekmez)
CF_API_TOKEN=<cloudflare_token>
ACME_EMAIL=admin@SENIN-DOMAININ.com
CERT_DIR=/usr/home/<kullanici>/domains/mail-bridge/repo/mail-bridge/certs

# serv00 kaynakları sınırlı — muhafazakâr değerler
MAX_SYNC_EMAILS=100
CACHE_TTL_SECONDS=20
IDLE_POLL_SECONDS=30
MAX_CONNECTIONS=50
```

> [!IMPORTANT]
> `SERVER_PORT` **tanımlamayın**. `IMAP_PORT`/`SMTP_PORT` tanımlıysa köprü otomatik olarak ayrı port moduna geçer.

---

## 5. Cloudflare DNS

| Tür | Ad | İçerik | Proxy |
|---|---|---|---|
| `A` | `imap` | `<serv00 sunucu IP'si>` | **DNS only** (gri) |
| `A` | `smtp` | `<serv00 sunucu IP'si>` | **DNS only** (gri) |

serv00 sunucu IP'sini öğrenmek için SSH'de:

```bash
devil vhost list
# veya
curl -s ifconfig.me
```

> [!WARNING]
> Turuncu bulut (Proxied) **kapalı** olmalı.

### Cloudflare API Token

Cloudflare → profil → **My Profile → API Tokens → Create Token** → **Edit zone DNS** → sadece kendi domaininiz.

---

## 6. İlk çalıştırma (sertifika alımı)

```bash
cd ~/domains/mail-bridge/repo/mail-bridge
node src/index.js
```

Beklenen çıktı:

```
[boot] cloud-mail-bridge starting...
[boot] Mode: separate ports (no SNI routing needed)
[cert] Requesting Let's Encrypt certificate for imap...., smtp.... via Cloudflare DNS-01...
[cert] Saved Let's Encrypt certificate to .../certs
[boot] IMAP4rev1 (TLS) listening on 0.0.0.0:9930
[boot] SMTP     (TLS) listening on 0.0.0.0:5870
[boot] Outlook: IMAP imap.SENIN-DOMAININ.com:9930 · SMTP smtp.SENIN-DOMAININ.com:5870
```

`Ctrl+C` ile durdurun.

---

## 7. Arka planda sürekli çalıştırma

serv00'de systemd yok; `screen` veya `tmux` kullanılır.

### screen ile

```bash
screen -dmS mailbridge bash -c 'cd ~/domains/mail-bridge/repo/mail-bridge && node src/index.js >> bridge.log 2>&1'
```

Kontrol:

```bash
screen -ls
tail -f ~/domains/mail-bridge/repo/mail-bridge/bridge.log
```

### Otomatik yeniden başlatma (cron)

serv00'de **crontab** var. Köprü çökerse yeniden başlatmak için:

```bash
crontab -e
```

Ekle:

```
*/5 * * * * pgrep -f "mail-bridge/src/index.js" > /dev/null || screen -dmS mailbridge bash -c 'cd $HOME/domains/mail-bridge/repo/mail-bridge && node src/index.js >> bridge.log 2>&1'
```

> [!NOTE]
> serv00'de `Binexec` özelliği de var; kendi binary'nizi derleyip çalıştırabilirsiniz. Ama `screen` + cron çoğu durumda yeterlidir.

---

## 8. Dışarıdan doğrulama

Kendi bilgisayarınızdan:

```bash
# IMAP
openssl s_client -connect imap.SENIN-DOMAININ.com:9930 -servername imap.SENIN-DOMAININ.com
```

Beklenen:
```
* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN ID IDLE ...] cloud-mail IMAP bridge ready
```

```bash
# SMTP
openssl s_client -connect smtp.SENIN-DOMAININ.com:5870 -servername smtp.SENIN-DOMAININ.com
```

Beklenen:
```
220 smtp.SENIN-DOMAININ.com ESMTP cloud-mail-bridge
```

---

## 9. Outlook Mobil

**Outlook → Ayarlar → Hesap Ekle → IMAP** → *Gelişmiş ayarları göster*:

| Alan | Değer |
|---|---|
| E-posta adresi | `ben@SENIN-DOMAININ.com` |
| **IMAP sunucusu** | `imap.SENIN-DOMAININ.com` |
| **IMAP portu** | `9930` (rezerve ettiğiniz port) |
| IMAP güvenlik | **SSL/TLS** |
| IMAP kullanıcı adı | `ben@SENIN-DOMAININ.com` |
| IMAP şifre | cloud-mail şifreniz |
| **SMTP sunucusu** | `smtp.SENIN-DOMAININ.com` |
| **SMTP portu** | `5870` (rezerve ettiğiniz port) |
| SMTP güvenlik | **SSL/TLS** |
| SMTP kullanıcı adı | gelen ile aynı |
| SMTP şifre | gelen ile aynı |

---

## 10. Doğrulama kontrol listesi

- [ ] Gelen kutusu listeleniyor
- [ ] Mail açıldı → cloud-mail web'de **okundu**
- [ ] Test maili gönderildi → cloud-mail **Gönderilenler**'de
- [ ] Outlook **Gönderilenler**'de de görünüyor
- [ ] Yanıt verildi → cloud-mail'de **aynı konuşmada**
- [ ] Mail silindi → cloud-mail'den de kalktı
- [ ] `screen -ls` → oturum **Attached/Detached** görünüyor

---

## Sorun giderme

| Belirti | Neden | Çözüm |
|---|---|---|
| Outlook bağlanamıyor | DNS proxy açık | `A` kayıtları **DNS only** olmalı |
| Port bağlanmıyor | Port rezerve edilmemiş | `devil port list` ile kontrol |
| `EADDRINUSE` | Port meşgul | Başka port rezerve edin |
| Sertifika hatası | LE alınamadı | `CF_API_TOKEN` yetkisi + log |
| Süreç ölüyor | 15 process limiti | `MAX_CONNECTIONS=50` düşürün, gereksiz süreçleri kapatın |
| Giriş reddedildi | Şifre hatalı | cloud-mail web'de giriş yapabildiğinizi doğrulayın |
| Gönderilenler boş | `SMTP_DOMAIN` yok | `.env`'e ekleyip yeniden başlatın |
| screen oturumu kayboldu | Sunucu yeniden başladı | Cron job otomatik başlatır (7. adım) |

---

## Bakım

```bash
# Durum
screen -ls

# Loglar
tail -f ~/domains/mail-bridge/repo/mail-bridge/bridge.log

# Yeniden başlat
screen -S mailbridge -X quit
screen -dmS mailbridge bash -c 'cd ~/domains/mail-bridge/repo/mail-bridge && node src/index.js >> bridge.log 2>&1'

# Güncelleme
cd ~/domains/mail-bridge/repo && git pull
cd mail-bridge && npm install --omit=dev
# sonra yeniden başlat
```

- Sertifika 90 günde bir yenilenir; köprü 24 saatte bir kontrol edip **kesintisiz** değiştirir.
- serv00 kaynakları paylaşımlıdır; `MAX_CONNECTIONS` değerini düşük tutun.
