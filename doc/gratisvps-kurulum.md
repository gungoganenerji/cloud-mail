# GratisVPS Üzerinde Kurulum (Kart Gerektirmez)

Bu rehber, `mail-bridge`'i **GratisVPS** üzerinde kurup Outlook Mobil'e bağlamayı anlatır.

> [!TIP]
> GratisVPS gerçek bir KVM VPS verdiği için **standart portlar (993 / 587)** kullanılabilir. Yani fps.ms'teki tek-port + SNI hilesine gerek kalmaz; Outlook'a özel port numarası girmeniz gerekmez.

---

## Neden GratisVPS?

| Özellik | Değer |
|---|---|
| Kredi kartı | ❌ **istenmiyor** (sadece e-posta) |
| Kaynaklar | 2 vCPU / 2 GB RAM / 40 GB NVMe |
| Süre | 1 yıl ücretsiz |
| Erişim | root SSH |
| Portlar | ✅ **tüm portlar** (993, 587 dahil) |
| Uyku | ❌ yok, 7/24 açık |
| Yenileme | ❌ günlük Renew derdi yok |

> [!WARNING]
> GratisVPS reklamla finanse edilir, SLA vermez ve 1 yıl sonra sunucu silinir. Kritik altyapı için uygun değildir; mail köprüsü gibi yardımcı servisler için idealdir. Ayrıca AUP gereği **proxy/VPN/Tor exit yasak** — IMAP/SMTP köprüsü bu tanıma girmez, ancak **açık relay olarak kullanılmamalıdır** (köprü yalnızca sizin cloud-mail hesabınıza bağlanır, bu yüzden uygundur).

---

## 0. Ön koşullar

- [ ] `cloud-mail` Cloudflare'de yayında (`mail.SENIN-DOMAININ.com`)
- [ ] Domaininiz Cloudflare DNS'te
- [ ] GratisVPS hesabı (kart istemez, e-posta ile kayıt)

---

## 1. GratisVPS sunucusunu hazırla

Kayıt sonrası panelden Ubuntu 22.04/24.04 seçip sunucuyu oluşturun. Size şunlar verilir:

- **IPv4 adresi**
- **SSH portu** (paylaşımlı IP kullanılıyorsa 22 yerine atanmış bir port olabilir)
- root şifresi veya SSH anahtarı

SSH ile bağlanın:

```bash
ssh -p <SSH_PORT> root@<VPS_IP>
```

Sistem güncellemesi ve Node.js 22 kurulumu:

```bash
apt update && apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs git
node -v   # v22.x beklenir
```

---

## 2. Kodu sunucuya alın

```bash
mkdir -p /opt && cd /opt
git clone https://github.com/gungoganenerji/cloud-mail.git
cd cloud-mail/mail-bridge
npm install --omit=dev
```

> Depo özel ise `git clone` yerine dosyaları `scp` ile kopyalayın:
> ```bash
> scp -P <SSH_PORT> -r mail-bridge root@<VPS_IP>:/opt/
> ```

---

## 3. Ortam değişkenleri

```bash
cd /opt/cloud-mail/mail-bridge
cp .env.example .env
nano .env
```

Doldurulacak alanlar:

```env
CLOUD_MAIL_URL=https://mail.SENIN-DOMAININ.com

# AYRI PORT MODU — SNI hilesi yok, standart portlar
IMAP_PORT=993
SMTP_PORT=587
HOST=0.0.0.0

IMAP_DOMAIN=imap.SENIN-DOMAININ.com
SMTP_DOMAIN=smtp.SENIN-DOMAININ.com

# Let's Encrypt (DNS-01, port 80 gerekmez)
CF_API_TOKEN=<cloudflare_token>
ACME_EMAIL=admin@SENIN-DOMAININ.com
CERT_DIR=/opt/cloud-mail/mail-bridge/certs

MAX_SYNC_EMAILS=200
CACHE_TTL_SECONDS=20
IDLE_POLL_SECONDS=30
```

> [!IMPORTANT]
> `SERVER_PORT` **tanımlamayın**. `IMAP_PORT` veya `SMTP_PORT` tanımlıysa köprü otomatik olarak ayrı port moduna geçer.

---

## 4. Cloudflare DNS

Cloudflare → **DNS → Records**:

| Tür | Ad | İçerik | Proxy |
|---|---|---|---|
| `A` | `imap` | `<VPS_IP>` | **DNS only** (gri) |
| `A` | `smtp` | `<VPS_IP>` | **DNS only** (gri) |

> [!WARNING]
> Turuncu bulut (Proxied) **kapalı** olmalı. Açık olursa Cloudflare yalnızca HTTP geçirir; IMAP/SMTP bağlanamaz.

### Cloudflare API Token

1. Cloudflare → profil → **My Profile → API Tokens → Create Token**
2. **Edit zone DNS** şablonu
3. **Zone Resources:** yalnızca kendi domaininiz
4. Token'ı `.env` içindeki `CF_API_TOKEN` alanına yazın

---

## 5. İlk çalıştırma (sertifika alımı)

```bash
cd /opt/cloud-mail/mail-bridge
node src/index.js
```

Beklenen çıktı:

```
[boot] cloud-mail-bridge starting...
[boot] Target cloud-mail: https://mail.SENIN-DOMAININ.com
[boot] Mode: separate ports (no SNI routing needed)
[cert] Requesting Let's Encrypt certificate for imap...., smtp.... via Cloudflare DNS-01...
[cert] Saved Let's Encrypt certificate to /opt/cloud-mail/mail-bridge/certs
[boot] IMAP4rev1 (TLS) listening on 0.0.0.0:993
[boot] SMTP     (TLS) listening on 0.0.0.0:587
[boot] Outlook: IMAP imap.SENIN-DOMAININ.com:993 · SMTP smtp.SENIN-DOMAININ.com:587
```

`Ctrl+C` ile durdurun; şimdi systemd servisine çevirelim.

---

## 6. systemd servisi (7/24 + otomatik restart)

```bash
cat > /etc/systemd/system/mail-bridge.service <<'EOF'
[Unit]
Description=cloud-mail IMAP/SMTP Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/cloud-mail/mail-bridge
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now mail-bridge
systemctl status mail-bridge --no-pager
```

Logları izlemek için:

```bash
journalctl -u mail-bridge -f
```

---

## 7. Firewall

Portların dışarıya açık olduğundan emin olun:

```bash
# UFW kullanıyorsanız
ufw allow 993/tcp
ufw allow 587/tcp
ufw reload
```

> GratisVPS panelinde ayrıca bir firewall varsa oradan da izin verin.

---

## 8. Dışarıdan doğrulama

Kendi bilgisayarınızdan:

```bash
# IMAP
openssl s_client -connect imap.SENIN-DOMAININ.com:993 -servername imap.SENIN-DOMAININ.com
```

Beklenen ilk satır:
```
* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN ID IDLE ...] cloud-mail IMAP bridge ready
```

```bash
# SMTP
openssl s_client -connect smtp.SENIN-DOMAININ.com:587 -servername smtp.SENIN-DOMAININ.com -starttls smtp
```

> [!NOTE]
> `587` portu standart olarak **STARTTLS** bekler. Köprü bu portta **doğrudan TLS** konuşur. Outlook'ta güvenlik türünü **SSL/TLS** seçin (STARTTLS değil). Alternatif olarak SMTP'yi `465` portuna alabilirsiniz — bu port zaten doğrudan TLS'tir ve bazı istemciler için daha sorunsuzdur:
> ```env
> SMTP_PORT=465
> ```

---

## 9. Outlook Mobil

**Outlook → Ayarlar → Hesap Ekle → IMAP** → *Gelişmiş ayarları göster*:

| Alan | Değer |
|---|---|
| E-posta adresi | `ben@SENIN-DOMAININ.com` |
| **IMAP sunucusu** | `imap.SENIN-DOMAININ.com` |
| **IMAP portu** | `993` |
| IMAP güvenlik | **SSL/TLS** |
| IMAP kullanıcı adı | `ben@SENIN-DOMAININ.com` |
| IMAP şifre | cloud-mail şifreniz |
| **SMTP sunucusu** | `smtp.SENIN-DOMAININ.com` |
| **SMTP portu** | `465` (veya `587`) |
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
- [ ] `systemctl status mail-bridge` → **active (running)**

---

## Sorun giderme

| Belirti | Neden | Çözüm |
|---|---|---|
| Outlook bağlanamıyor | DNS proxy açık | `A` kayıtları **DNS only** olmalı |
| Sertifika hatası | LE alınamadı | `CF_API_TOKEN` yetkisi + `journalctl` logları |
| `EADDRINUSE` | Port meşgul | `ss -tlnp \| grep 993` ile kontrol edin |
| 587'de bağlantı reddediliyor | Firewall | `ufw allow 587/tcp` |
| Giriş reddedildi | Şifre hatalı | cloud-mail web'de giriş yapabildiğinizi doğrulayın |
| Gönderilenler boş | `SMTP_DOMAIN` yok | `.env`'e ekleyip servisi yeniden başlatın |
| Servis sürekli restart | Kod hatası | `journalctl -u mail-bridge -n 50` |

---

## Bakım

```bash
# Durum
systemctl status mail-bridge

# Yeniden başlat
systemctl restart mail-bridge

# Loglar
journalctl -u mail-bridge -f

# Güncelleme
cd /opt/cloud-mail && git pull
cd mail-bridge && npm install --omit=dev
systemctl restart mail-bridge
```

- Sertifika 90 günde bir yenilenir; köprü 24 saatte bir kontrol edip **kesintisiz** değiştirir.
- GratisVPS 1 yıl sonra sunucuyu siler — süre bitmeden yedek alın veya taşıyın.
