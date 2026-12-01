# `mail-bridge` — Proje Brief'i

| Alan | Değer |
|---|---|
| **Bileşen** | `mail-bridge` (cloud-mail IMAP/SMTP köprüsü) |
| **Sürüm** | 1.0.0 — üretimde çalışıyor |
| **Durum** | Yayında ve doğrulandı |
| **Son güncelleme** | 2026-12-01 |
| **Dil** | Türkçe |
| **Lisans** | MIT |

---

## 1. Özet

`mail-bridge`, Cloudflare Workers üzerinde çalışan `cloud-mail` platformuna **standart
IMAP ve SMTP erişimi** kazandıran küçük bir Node.js servisidir.

Cloudflare Workers mimarisi gereği ham TCP portu dinleyemez; bu yüzden `cloud-mail`
hesapları yalnızca web arayüzünden kullanılabiliyordu. Köprü bu boşluğu doldurur:
dışarıya `993` (IMAP) ve `465` (SMTP) portlarını açar, arka planda `cloud-mail`'in
REST API'siyle konuşur.

**Sonuç:** Cloudflare'in maliyet avantajı korunarak, Outlook Mobil / Thunderbird /
Apple Mail gibi tanıdık istemcilerle tam posta deneyimi.

---

## 2. Problem

### 2.1 Kısıt

Cloudflare Workers yalnızca HTTP/HTTPS trafiği alır. IMAP (993) veya SMTP (587/465)
gibi ham TCP protokolleri **dinlenemez**. `cloud-mail` bu nedenle yalnızca tarayıcı
üzerinden kullanılabilir.

### 2.2 Kullanıcı etkisi

| İhtiyaç | Karşılanmıyordu |
|---|---|
| Mobilde anlık bildirim | Tarayıcı sekmesi açık kalmalıydı |
| Çevrimdışı okuma | Yok |
| Yerel arşiv/arama | Yok |
| Tanıdık istemci | Yok |

### 2.3 Neden doğrudan çözülemiyor

| Yaklaşım | Neden olmaz |
|---|---|
| Workers'ta TCP dinlemek | Platform desteklemiyor |
| Cloudflare Spectrum | Enterprise plan gerektiriyor |
| IMAP'i HTTP'ye çevirmek | İstemciler HTTP konuşmaz |
| Ayrı posta sunucusu kurmak | Cloudflare maliyet avantajı kaybolur, veri ikiye ayrılır |

---

## 3. Çözüm

### 3.1 Mimari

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

Köprü **durumsuz** bir çevirmendir: kalıcı veri tutmaz, yetki kaynağı `cloud-mail`'dir.
Bellekte yalnızca kısa ömürlü MIME önbelleği ve klasör listesi bulunur.

### 3.2 İki çalışma modu

| Mod | Tetikleyici | Kullanım |
|---|---|---|
| **Ayrı portlar** ⭐ | `IMAP_PORT` / `SMTP_PORT` tanımlı | VPS — standart portlar, SNI gerekmez |
| **Tek port + SNI** | `SERVER_PORT` tanımlı | Tek port veren platformlar |

### 3.3 Bileşenler

| Dosya | Satır | Sorumluluk |
|---|---|---|
| `imap-server.js` | 1 306 | IMAP4rev1 oturum yönetimi, komut ayrıştırma, MIME sunumu |
| `smtp-server.js` | 513 | SMTP oturumu, MIME ayrıştırma, ek çıkarma |
| `mime-builder.js` | 441 | `cloud-mail` JSON → RFC 5322 MIME dönüşümü |
| `index.js` | 313 | TLS sunucuları, SNI yönlendirme, sertifika yenileme, sağlık uç noktası |
| `cert-manager.js` | 269 | certbot dosyaları / Let's Encrypt DNS-01 |
| `cloudmail-client.js` | 240 | REST istemcisi, zaman aşımı, ek indirme |
| `config.js` | 107 | Ortam değişkenleri, yol çözümleme |
| **Toplam** | **2 843** | |

---

## 4. Kapsam

### 4.1 Kapsam içi

- IMAP4rev1 over TLS (22 komut)
- SMTP over TLS (7 komut, RFC 5321 dot-unstuffing)
- INBOX + Sent klasör senkronu
- Okundu/okunmadı iki yönlü senkron
- Silme (`\Deleted` + `EXPUNGE`)
- Ek dosyalar: gelen (R2'den) ve giden (SMTP DATA'dan)
- `IDLE` ile yeni mail bildirimi
- Yanıt eşleştirme (`In-Reply-To` → `emailId`)
- Sertifika: certbot veya DNS-01, kesintisiz yenileme
- HTTP sağlık uç noktası

### 4.2 Kapsam dışı (bilinçli)

| Konu | Gerekçe |
|---|---|
| Taslaklar / Arşiv / Spam klasörleri | `cloud-mail`'de karşılığı yok |
| `APPEND` içeriğinin saklanması | Mail zaten SMTP ile kaydediliyor |
| `XOAUTH2` | `cloud-mail` OAuth token'ı IMAP'e uygun değil |
| `CONDSTORE` / `QRESYNC` / `UTF8=ACCEPT` | Karmaşıklık, işlev kaybı yok |
| Takvim / kişiler (CalDAV/CardDAV) | Ayrı proje konusu |

---

## 5. Teknik kararlar

| Karar | Seçim | Gerekçe |
|---|---|---|
| Dil | Node.js 20+ (bağımlılık: yalnızca `acme-client`) | Kurulum kolaylığı, düşük bellek |
| TLS sonlandırma | **Köprüde** | Ham TCP passthrough; istemci sertifikayı doğrular |
| Sertifika | certbot dosyaları **veya** DNS-01 | VPS'te certbot, platformda DNS-01 |
| Kimlik kaynağı | `cloud-mail` REST | Tek doğruluk kaynağı, ayrı kullanıcı tablosu yok |
| MIME üretimi | İstek üzerine, bayt bütçeli önbellek | 128 MB RAM hedefi |
| `full=2` modu | Worker'a özel ham içerik | DOM parse CPU maliyetini ortadan kaldırır |
| Sayfa boyutu | 10 mail | Worker'ın 10 ms CPU bütçesine sığar |
| Servis yönetimi | systemd + `CAP_NET_BIND_SERVICE` | root çalıştırmadan ayrıcalıklı port |

---

## 6. Ölçüm ve doğrulama

### 6.1 Üretim doğrulaması (2026-12-01, canlı VPS)

| Ölçüt | Sonuç |
|---|---|
| Servis durumu | `active`, **0 restart** |
| Bellek | 24 MB / 512 MB limit (tepe 82 MB) |
| IMAP 993 / SMTP 465 | ✅ Dışarıdan erişilebilir |
| TLS sertifikası | `CN=imap.yunusgungor.com`, **verify 0 (ok)** |
| Sertifika geçerliliği | 2027-03-01'e kadar |
| 300 mail senkronu | **4,9 sn**, hata yok |
| Cloudflare 1102 | **0** |
| Uçtan uca | Mail alma ✅ · gönderme ✅ · yeni mail ≤60 sn ✅ |

### 6.2 Test altyapısı

| Araç | Kapsam |
|---|---|
| `test/bridge.test.js` | IMAP + SMTP uçtan uca, sahte `cloud-mail` sunucusu |
| `test/separate-ports.test.js` | Ayrı port modu, SNI bağımsızlığı |
| `test/smoke-boot.js` | Açılış duman testi (banner, CAPABILITY, EHLO) |
| `scripts/imap-flow-test.js` | Gerçek hesaba karşı Outlook akışı taklidi |
| `scripts/preflight.js` | Canlı `cloud-mail` bağlantı ön kontrolü |

### 6.3 Ölçüm kayıtları

`docs/experiments/` altında **24 deney kaydı** (E-001 … E-024) ve `scripts/bench/`
altında **24 karşılık gelen betik**. Her kayıt hipotez, ölçüt ve sonuç içerir.

Örnek kapsam:
- E-001 — MIME içindeki görsel adreslerinin mutlaklaştırılması
- E-004 — Köprü ↔ Worker REST sözleşmesinin makinece doğrulanması
- E-013 — `UIDNEXT` monotonluğu
- E-021 … E-024 — Bağlantı tavanı, MIME önbellek bütçesi, hesap çözümleme, boundary regex

---

## 7. Sınırlar ve riskler

| Risk | Olasılık | Etki | Azaltma |
|---|---|---|---|
| Worker CPU limiti (1102) | Orta | Gelen kutusu yüklenmez | `full=2` + `pageSize=10`; `MAX_SYNC_EMAILS` düşürülebilir |
| `cloud-mail` uç noktası değişimi | Düşük | Köprü sessizce kırılır | Sözleşme dosyası + `bench-bridge-contract.js` |
| Sertifika süresi dolması | Düşük | TLS hatası | certbot timer + SIGHUP hook; 90 gün önceden yeniler |
| VPS kesintisi | Orta | Posta erişimi durur | systemd `Restart=always`; web arayüzü çalışmaya devam eder |
| Bellek sızıntısı | Düşük | Servis ölür | `MemoryMax=512M`, `Restart=always` |
| `IDLE` yoklaması yetersiz | Düşük | Mail gecikir | `IDLE_POLL_SECONDS` 15'e düşürülebilir |

---

## 8. Üretim ortamı

| Bileşen | Değer |
|---|---|
| Sunucu | `srv.yunusgungor.com` (31.40.199.39) |
| İşletim sistemi | Ubuntu 24.04.5 LTS |
| Kaynaklar | 4 vCPU · 9,9 GB RAM · 96 GB disk |
| Kurulum dizini | `/opt/cloud-mail-bridge` (12 MB) |
| Servis | `/etc/systemd/system/cloud-mail-bridge.service` |
| Sertifika (köprü) | `/etc/cloud-mail-bridge/tls/` (`root:cmbridge 640`) |
| Sertifika (certbot) | `/etc/letsencrypt/live/imap.yunusgungor.com/` |
| Nginx ACME | `/etc/nginx/sites-enabled/cloud-mail-acme` |
| Portlar | 993 · 465 · 8099 (health) |
| Alan adları | `imap.` + `smtp.yunusgungor.com` (DNS-only) |

### 8.1 Çalıştırma komutları

```bash
sudo systemctl status cloud-mail-bridge     # durum
sudo journalctl -u cloud-mail-bridge -f     # canlı log
sudo systemctl restart cloud-mail-bridge    # yeniden başlat
curl -s http://127.0.0.1:8099/health        # sağlık
```

---

## 9. Yol haritası

### Tamamlanan (v1.0)

- [x] IMAP4rev1 + SMTP over TLS
- [x] Klasör, bayrak, silme senkronu
- [x] Ek dosyalar (iki yön)
- [x] Yanıt eşleştirme
- [x] Sertifika otomasyonu
- [x] VPS kurulumu + systemd sertleştirme
- [x] `full=2` CPU optimizasyonu

### Planlanan

| Öncelik | İş | Not |
|---|---|---|
| P1 | WebSocket tabanlı gerçek `IDLE` push | 30 sn yoklamayı kaldırır |
| P2 | Taslak (`APPEND` → Drafts) desteği | `cloud-mail` tarafında alan gerekir |
| P3 | `CONDSTORE` / `QRESYNC` | Büyük kutularda hızlı senkron |
| P3 | Docker imajı | Kurulum kolaylığı |

### Teknik borç

`docs/development/tech-debt.md` defterinde izlenir. Şu an **kayıtlı borç yok**.

---

## 10. Bağımlılıklar

### Çalışma zamanı

| Bağımlılık | Sürüm | Amaç |
|---|---|---|
| Node.js | ≥ 20 | TLS, `crypto.subtle`, fetch |
| `acme-client` | ^5.4 | Yalnızca DNS-01 modunda |

### `cloud-mail` tarafı

Köprü şu Worker özelliklerine **bağımlıdır**:

- `full=2` ham içerik modu (`email-service.list`)
- `GET /api/email/byMessageId`
- `PUT /api/email/unread`
- `emailBridgeColumns` minimal sütun seti
- `idx_email_message_id` indeksi

> Worker güncellenmezse köprü `full=1`'e düşer ve Cloudflare 1102 hatası geri gelir.

---

## 11. İlgili belgeler

| Belge | İçerik |
|---|---|
| [README.md](../../README.md) | Proje genel bakışı |
| [docs/vps-kurulum.md](../vps-kurulum.md) | Uçtan uca kurulum rehberi |
| [mail-bridge/README.md](../../mail-bridge/README.md) | Bileşen belgesi, özellik tablosu |
| [docs/development/bridge-worker-contract.md](../development/bridge-worker-contract.md) | REST sözleşmesi (tek doğruluk kaynağı) |
| [docs/development/tech-debt.md](../development/tech-debt.md) | Teknik borç defteri |
| [docs/experiments/](../experiments/) | 24 ölçüm kaydı |

---

## 12. Sözlük

| Terim | Anlam |
|---|---|
| **Köprü** | `mail-bridge` — IMAP/SMTP çevirmeni |
| **Worker** | Cloudflare üzerinde çalışan `mail-worker` |
| **`full=2`** | Köprünün kullandığı ham içerik modu; proxy URL yeniden yazımını atlar |
| **Ayrı port modu** | IMAP ve SMTP'nin kendi portlarında dinlediği mod (VPS) |
| **SNI** | TLS el sıkışmasında sunucu adı; tek portta protokol ayrımı için |
| **`\Seen`** | IMAP okundu bayrağı |
| **1102** | Cloudflare'in "Worker kaynak limiti aşıldı" hatası |
