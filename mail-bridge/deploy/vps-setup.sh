#!/usr/bin/env bash
# cloud-mail IMAP/SMTP köprüsü — VPS kurulum scripti
# Ubuntu 22.04/24.04 + nginx + certbot için tasarlandı.
#
# Kullanım:
#   sudo bash deploy/vps-setup.sh
#
# Yaptıkları:
#   1) Nginx'te imap/smtp için ACME challenge + TLS geçiş noktası oluşturur
#   2) certbot ile imap.<domain> ve smtp.<domain> sertifikası alır
#   3) Sistemi hazırlar (kullanıcı, dizin, izinler)
#   4) systemd servisini kurar
#   5) Sertifika yenileme hook'unu bağlar (köprü kesintisiz yeniden yükler)

set -euo pipefail

# ── Ayarlar (düzenlenebilir) ────────────────────────────────────────────────
DOMAIN="${DOMAIN:-yunusgungor.com}"
IMAP_HOST="${IMAP_HOST:-imap.${DOMAIN}}"
SMTP_HOST="${SMTP_HOST:-smtp.${DOMAIN}}"
ACME_EMAIL="${ACME_EMAIL:-admin@${DOMAIN}}"
APP_DIR="${APP_DIR:-/opt/cloud-mail-bridge}"
APP_USER="${APP_USER:-cmbridge}"
IMAP_PORT="${IMAP_PORT:-993}"
SMTP_PORT="${SMTP_PORT:-465}"
HEALTH_PORT="${HEALTH_PORT:-8099}"
WEBROOT="/var/www/letsencrypt"

log() { echo -e "\n\033[1;36m==> $*\033[0m"; }
ok()  { echo -e "\033[1;32m  ✔ $*\033[0m"; }
warn(){ echo -e "\033[1;33m  ▲ $*\033[0m"; }

# ── 0) Ön kontroller ────────────────────────────────────────────────────────
log "Ön kontroller"
[ "$(id -u)" -eq 0 ] || { echo "root olarak çalıştırın (sudo)"; exit 1; }
command -v nginx >/dev/null || { echo "nginx bulunamadı"; exit 1; }
command -v certbot >/dev/null || { echo "certbot bulunamadı (apt install certbot)"; exit 1; }
command -v node >/dev/null || { echo "node bulunamadı (Node 20+ gerekli)"; exit 1; }
NODE_MAJOR=$(node -v | sed 's/v\([0-9]*\).*/\1/')
[ "$NODE_MAJOR" -ge 20 ] || { echo "Node 20+ gerekli, mevcut: $(node -v)"; exit 1; }
ok "nginx, certbot, node $(node -v)"

# ── 1) ACME webroot ─────────────────────────────────────────────────────────
log "ACME webroot hazırlanıyor: $WEBROOT"
mkdir -p "$WEBROOT/.well-known/acme-challenge"
chown -R www-data:www-data "$WEBROOT"
ok "webroot hazır"

# ── 2) Nginx site tanımı (yalnızca ACME challenge) ──────────────────────────
log "Nginx site tanımı yazılıyor"
NGINX_CONF="/etc/nginx/sites-available/cloud-mail-acme"
cat > "$NGINX_CONF" <<NGINX
# Yalnızca Let's Encrypt HTTP-01 doğrulaması için.
# IMAP/SMTP trafiği buradan geçmez; köprü kendi TLS'ini sonlandırır.
server {
    listen 80;
    listen [::]:80;
    server_name ${IMAP_HOST} ${SMTP_HOST};

    location /.well-known/acme-challenge/ {
        root ${WEBROOT};
        default_type "text/plain";
        try_files \$uri =404;
    }

    location / {
        return 404;
    }
}
NGINX
ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/cloud-mail-acme
nginx -t
systemctl reload nginx
ok "nginx yapılandırıldı ve yeniden yüklendi"

# ── 3) Sertifika al ─────────────────────────────────────────────────────────
log "Let's Encrypt sertifikası alınıyor (${IMAP_HOST}, ${SMTP_HOST})"
if [ -f "/etc/letsencrypt/live/${IMAP_HOST}/fullchain.pem" ]; then
  ok "sertifika zaten var, atlanıyor"
else
  certbot certonly --webroot -w "$WEBROOT" \
    -d "$IMAP_HOST" -d "$SMTP_HOST" \
    --email "$ACME_EMAIL" --agree-tos --no-eff-email \
    --non-interactive
  ok "sertifika alındı"
fi

CERT_PATH="/etc/letsencrypt/live/${IMAP_HOST}/fullchain.pem"
KEY_PATH="/etc/letsencrypt/live/${IMAP_HOST}/privkey.pem"

# ── 4) Uygulama kullanıcısı ve dizin ────────────────────────────────────────
log "Uygulama kullanıcısı ve dizini"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --shell /usr/sbin/nologin --home "$APP_DIR" "$APP_USER"
mkdir -p "$APP_DIR"
ok "kullanıcı: $APP_USER, dizin: $APP_DIR"

# ── 5) systemd servisi ──────────────────────────────────────────────────────
log "systemd servisi yazılıyor"
cat > /etc/systemd/system/cloud-mail-bridge.service <<SERVICE
[Unit]
Description=cloud-mail IMAP/SMTP Bridge (Outlook Mobile)
Documentation=file://${APP_DIR}/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=cmbridge

# ── Ortam ──
Environment=NODE_ENV=production
Environment=CLOUD_MAIL_URL=https://mail.${DOMAIN}
Environment=IMAP_PORT=${IMAP_PORT}
Environment=SMTP_PORT=${SMTP_PORT}
Environment=HOST=0.0.0.0
Environment=HEALTH_PORT=${HEALTH_PORT}
Environment=IMAP_DOMAIN=${IMAP_HOST}
Environment=SMTP_DOMAIN=${SMTP_HOST}
Environment=TLS_CERT_PATH=${CERT_PATH}
Environment=TLS_KEY_PATH=${KEY_PATH}
Environment=MAX_SYNC_EMAILS=200
Environment=CACHE_TTL_SECONDS=20
Environment=IDLE_POLL_SECONDS=30
Environment=MAX_CONNECTIONS=200

# ── Sertleştirme ──
NoNewPrivileges=true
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
MemoryDenyWriteExecute=false
ReadWritePaths=${APP_DIR}

# ── Kaynak limitleri (sunucuda başka servisler de var) ──
MemoryMax=512M
TasksMax=256

[Install]
WantedBy=multi-user.target
SERVICE

systemctl daemon-reload
ok "servis tanımlandı"

# ── 6) Sertifika yenileme hook'u ────────────────────────────────────────────
log "certbot deploy hook (köprü kesintisiz yeniden yükler)"
HOOK_DIR="/etc/letsencrypt/renewal-hooks/deploy"
mkdir -p "$HOOK_DIR"
cat > "$HOOK_DIR/restart-cloud-mail-bridge.sh" <<'HOOK'
#!/usr/bin/env bash
# certbot sertifikayı yenilediğinde köprüyü yeniden başlatmadan
# yeni sertifikayı yüklemesi için SIGHUP gönder.
set -e
if systemctl is-active --quiet cloud-mail-bridge; then
  systemctl kill -s HUP cloud-mail-bridge || true
fi
HOOK
chmod +x "$HOOK_DIR/restart-cloud-mail-bridge.sh"
ok "hook kuruldu"

# ── 7) Firewall ─────────────────────────────────────────────────────────────
log "Firewall kuralları"
if command -v ufw >/dev/null; then
  ufw allow "${IMAP_PORT}/tcp" comment 'cloud-mail IMAP' 2>/dev/null || true
  ufw allow "${SMTP_PORT}/tcp" comment 'cloud-mail SMTP' 2>/dev/null || true
  ok "ufw: ${IMAP_PORT}, ${SMTP_PORT} açıldı"
else
  warn "ufw yok; güvenlik duvarını elle ayarlayın"
fi

log "KURULUM TAMAMLANDI"
cat <<EOF

Sonraki adımlar:
  1) Kodu kopyalayın:
       sudo rsync -a --exclude node_modules --exclude .env ./ ${APP_DIR}/
       cd ${APP_DIR} && sudo npm install --omit=dev
       sudo chown -R ${APP_USER}:${APP_USER} ${APP_DIR}

  2) Servisi başlatın:
       sudo systemctl enable --now cloud-mail-bridge
       sudo journalctl -u cloud-mail-bridge -f

  3) Doğrulayın:
       openssl s_client -connect ${IMAP_HOST}:${IMAP_PORT} -servername ${IMAP_HOST}

  4) Outlook ayarları:
       IMAP: ${IMAP_HOST}:${IMAP_PORT}  (SSL/TLS)
       SMTP: ${SMTP_HOST}:${SMTP_PORT}  (SSL/TLS)

EOF
