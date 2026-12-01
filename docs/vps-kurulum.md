# Kendi VPS'inizde Kurulum (Ubuntu + nginx + certbot)

Bu rehber, `mail-bridge`'i **kendi VPS'inizde** (Ubuntu 22.04/24.04) nginx ve certbot
kullanarak kurmayı anlatır. Test edilmiş ve çalışır durumdadır.

> [!TIP]
> VPS'te **standart portlar (993 / 465)** kullanılır. Outlook'ta özel port numarası
> girmeniz gerekmez ve SNI hilesine ihtiyaç yoktur.

---

## Neden VPS?

| Özellik | Değer |
|---|---|
| Portlar | ✅ 993 / 465 (standart) |
| Sertifika | ✅ certbot (HTTP-01) — Cloudflare token gerekmez |
| Uyku | ❌ yok |
| Yenileme derdi | ❌ yok (systemd + certbot timer) |
| SNI hilesi | ❌ gerekmez (ayrı portlar) |

---

## 0. Ön koşullar

- [ ] Ubuntu 22.04 / 24.04 VPS, root erişimi
- [ ] Node.js **20+**
- [ ] nginx kurulu ve çalışıyor
- [ ] certbot kurulu (`apt install certbot`)
- [ ] Domaininiz Cloudflare'de, `A` kayıtları VPS IP'sine yönlendirilebilir

```bash
node -v            # v20+
nginx -v
certbot --version
```

---

## 1. DNS kayıtları

Cloudflare → **DNS → Records**:

| Tür | Ad | İçerik | Proxy |
|---|---|---|---|
| `A` | `imap` | `<VPS_IP>` | **DNS only** (gri) |
| `A` | `smtp` | `<VPS_IP>` | **DNS only** (gri) |

> [!WARNING]
> Turuncu bulut **kapalı** olmalı. Açık olursa Cloudflare yalnızca HTTP geçirir;
> IMAP/SMTP bağlanamaz ve certbot HTTP-01 doğrulaması başarısız olur.

Doğrulama:

```bash
getent hosts imap.SENIN-DOMAININ.com   # VPS IP'sini dönmeli
```

---

## 2. Kodu yerleştir

```bash
mkdir -p /opt/cloud-mail-bridge
cd /opt/cloud-mail-bridge
# repodan kopyalayın veya rsync/scp kullanın
npm install --omit=dev
```

---

## 3. Nginx: ACME challenge tanımı

Sertifika alımı için nginx'in `.well-known/acme-challenge/` yolunu sunması gerekir.
IMAP/SMTP trafiği buradan geçmez.

```bash
sudo mkdir -p /var/www/letsencrypt/.well-known/acme-challenge
sudo chown -R www-data:www-data /var/www/letsencrypt

sudo tee /etc/nginx/sites-available/cloud-mail-acme > /dev/null <<'NGINX'
server {
    listen 80;
    listen [::]:80;
    server_name imap.SENIN-DOMAININ.com smtp.SENIN-DOMAININ.com;

    location /.well-known/acme-challenge/ {
        root /var/www/letsencrypt;
        default_type "text/plain";
        try_files $uri =404;
    }

    location / {
        return 404;
    }
}
NGINX

sudo ln -sf /etc/nginx/sites-available/cloud-mail-acme /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

---

## 4. Sertifika al

```bash
sudo certbot certonly --webroot -w /var/www/letsencrypt \
  -d imap.SENIN-DOMAININ.com -d smtp.SENIN-DOMAININ.com \
  --email admin@SENIN-DOMAININ.com --agree-tos --no-eff-email --non-interactive
```

Çıktı: `/etc/letsencrypt/live/imap.SENIN-DOMAININ.com/{fullchain,privkey}.pem`

> [!NOTE]
> İlk denemede `unauthorized` hatası alırsanız DNS henüz yayılmamıştır.
> `--staging` ile altyapıyı doğrulayıp sonra production'a geçebilirsiniz.

### Sertifikayı servis kullanıcısına okut

`/etc/letsencrypt` yalnızca root'a açıktır. Servis root çalıştırmamak için kopyalayın:

```bash
sudo mkdir -p /etc/cloud-mail-bridge/tls
sudo chown root:cmbridge /etc/cloud-mail-bridge/tls
sudo chmod 750 /etc/cloud-mail-bridge/tls
sudo install -o root -g cmbridge -m 640 \
  /etc/letsencrypt/live/imap.SENIN-DOMAININ.com/fullchain.pem \
  /etc/cloud-mail-bridge/tls/fullchain.pem
sudo install -o root -g cmbridge -m 640 \
  /etc/letsencrypt/live/imap.SENIN-DOMAININ.com/privkey.pem \
  /etc/cloud-mail-bridge/tls/privkey.pem
```

---

## 5. Servis kullanıcısı

```bash
sudo useradd --system --shell /usr/sbin/nologin --home /opt/cloud-mail-bridge cmbridge
sudo chown -R cmbridge:cmbridge /opt/cloud-mail-bridge
```

---

## 6. systemd servisi

```bash
sudo tee /etc/systemd/system/cloud-mail-bridge.service > /dev/null <<'SERVICE'
[Unit]
Description=cloud-mail IMAP/SMTP Bridge (Outlook Mobile)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cmbridge
Group=cmbridge
WorkingDirectory=/opt/cloud-mail-bridge
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=cmbridge

Environment=NODE_ENV=production
Environment=CLOUD_MAIL_URL=https://cloud-mail.gigl.workers.dev
Environment=IMAP_PORT=993
Environment=SMTP_PORT=465
Environment=HOST=0.0.0.0
Environment=HEALTH_PORT=8099
Environment=IMAP_DOMAIN=imap.SENIN-DOMAININ.com
Environment=SMTP_DOMAIN=smtp.SENIN-DOMAININ.com
Environment=TLS_CERT_PATH=/etc/cloud-mail-bridge/tls/fullchain.pem
Environment=TLS_KEY_PATH=/etc/cloud-mail-bridge/tls/privkey.pem
Environment=MAX_SYNC_EMAILS=300
Environment=CACHE_TTL_SECONDS=60
Environment=IDLE_POLL_SECONDS=30
Environment=MAX_CONNECTIONS=200

# 993/465 ayrıcalıklı portlar — yalnızca bu yetenek verilir
NoNewPrivileges=true
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE

PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
ReadWritePaths=/opt/cloud-mail-bridge

# Sunucuda başka servisler de var
MemoryMax=512M
TasksMax=256

[Install]
WantedBy=multi-user.target
SERVICE

sudo systemctl daemon-reload
sudo systemctl enable --now cloud-mail-bridge
```

> [!IMPORTANT]
> `AmbientCapabilities=CAP_NET_BIND_SERVICE` **zorunludur**. Yoksa servis
> `EACCES: permission denied 0.0.0.0:993` ile ölür.

---

## 7. Sertifika yenileme (kesintisiz)

certbot sertifikayı yenilediğinde köprünün yeni dosyayı yüklemesi gerekir.
SIGHUP ile süreç **yeniden başlamadan** yükler:

```bash
sudo mkdir -p /etc/letsencrypt/renewal-hooks/deploy
sudo tee /etc/letsencrypt/renewal-hooks/deploy/restart-cloud-mail-bridge.sh > /dev/null <<'HOOK'
#!/usr/bin/env bash
set -e
if systemctl is-active --quiet cloud-mail-bridge; then
  systemctl kill -s HUP cloud-mail-bridge || true
fi
HOOK
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/restart-cloud-mail-bridge.sh
```

`certbot.timer` zaten günde iki kez çalışır; ek bir şey gerekmez.

---

## 8. Firewall

```bash
sudo ufw allow 993/tcp comment 'cloud-mail IMAP'
sudo ufw allow 465/tcp comment 'cloud-mail SMTP'
sudo ufw reload
```

> VPS sağlayıcınızın panelinde ayrı bir firewall varsa oradan da izin verin.

---

## 9. Doğrulama

### Sağlık uç noktası

```bash
curl -s http://127.0.0.1:8099/health
# {"status":"ok","mode":"separate-ports","imap":"...:993","smtp":"...:465",...}
```

### Portlar ve TLS

```bash
sudo ss -tlnp | grep -E ':(993|465) '
openssl s_client -connect imap.SENIN-DOMAININ.com:993 \
  -servername imap.SENIN-DOMAININ.com </dev/null 2>/dev/null | head -3
# * OK [CAPABILITY IMAP4rev1 ...] cloud-mail IMAP bridge ready
```

### Uçtan uca akış testi

```bash
PE='mail@SENIN-DOMAININ.com' PP='sifreniz' node scripts/imap-flow-test.js
```

Beklenen son çıktı:
```
===== TAM BASARILI: SEARCH + FETCH calisiyor =====
```

---

## 10. Outlook Mobil

| Alan | Değer |
|---|---|
| E-posta | `adiniz@SENIN-DOMAININ.com` |
| **IMAP Sunucu** | `imap.SENIN-DOMAININ.com` |
| **IMAP Port** | `993` |
| IMAP Güvenlik | **SSL/TLS** |
| **SMTP Sunucu** | `smtp.SENIN-DOMAININ.com` |
| **SMTP Port** | `465` |
| SMTP Güvenlik | **SSL/TLS** |
| Kullanıcı / Şifre | cloud-mail giriş bilgileriniz |

> [!IMPORTANT]
> İlk kurulumda hesabı eklerken hata alırsanız **hesabı silip yeniden ekleyin**.
> Outlook başarısız bir senkronun durumunu önbellekte tutar ve düzeltilmiş sunucuya
> rağmen eski hatayı tekrarlayabilir.

---

## Sorun giderme

| Belirti | Neden | Çözüm |
|---|---|---|
| `EACCES: permission denied 0.0.0.0:993` | Yetenek yok | `AmbientCapabilities=CAP_NET_BIND_SERVICE` |
| `EACCES ... fullchain.pem` | Sertifika izni | `/etc/cloud-mail-bridge/tls` kopyası (4. adım) |
| certbot `unauthorized` | DNS eski IP'de | `A` kayıtlarını kontrol, DNS yayılmasını bekle |
| Outlook mailleri göstermiyor | `UID SEARCH` reddediliyor | Worker + köprü güncel mi? `IMAP_TRACE=1` ile bak |
| `Error 1102` (503) | Worker CPU limiti | README → "Cloudflare Worker CPU Limiti" |
| Yeni mail gelmiyor | IDLE poll | `IDLE_POLL_SECONDS` düşür (15 sn) |
| Servis sürekli restart | Kod/izin hatası | `journalctl -u cloud-mail-bridge -n 50` |

---

## Teşhis: `IMAP_TRACE`

Outlook'un ne gönderdiğini görmek için:

```bash
sudo systemctl set-environment IMAP_TRACE=1   # veya unit dosyasında
sudo systemctl restart cloud-mail-bridge
sudo journalctl -u cloud-mail-bridge -f | grep '\[imap\]'
```

Çıktı iki yönlüdür (`<` istemci, `>` sunucu), parolalar maskelenir:

```
[imap] < A731 UID SEARCH 1:* SINCE 1-Nov-2026
[imap] > * SEARCH 382 383 384 ...
[imap] > A731 OK SEARCH completed
```

Kararlı çalışınca **kapatın** — log hacmini ciddi artırır.

---

## Bakım

```bash
systemctl status cloud-mail-bridge
journalctl -u cloud-mail-bridge -f
sudo systemctl restart cloud-mail-bridge

# Güncelleme
cd /opt/cloud-mail-bridge && git pull
npm install --omit=dev
sudo chown -R cmbridge:cmbridge /opt/cloud-mail-bridge
sudo systemctl restart cloud-mail-bridge
```
