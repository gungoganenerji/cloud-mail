Kod tarafındaki yapısal boşluklar kapandı, ama protokol gereği bilinçli bırakılan sınırlar var. Net tablo:

  ✅ Bu turda kapatılanlar (9bd8da3)

   Boşluk                                      │ Durum

  ─────────────────────────────────────────────┼────────────────────────────────────────────────────────────

   AUTHENTICATE LOGIN yoktu                    │ CAPABILITY'de ilan edildi + base64 Username:/Password:

                                               │ akışı eklendi

   SMTP dot-stuffing (.. → .) geri alınmıyordu │ RFC 5321 unstuffing eklendi, satır başındaki . korunuyor

   -FLAGS \\Seen sunucuya yansımıyordu          │ markUnread() + yeni PUT /api/email/unread + test

   BODY[1] ekleri de döndürüyordu              │ bodySectionRaw ile sadece gövde dönüyor

   Message-ID sorgusu indekssizdi (tam tarama) │ v3_7DB() → idx_email_message_id(user_id, message_id)

  Testler: 2/2 pass — artık AUTHENTICATE LOGIN, -FLAGS \\Seen, dot-stuffing ve reply threading senaryolarını

  da kapsıyor.

  ⚠ Bilinçli bırakılan sınırlar (boşluk değil, tasarım kararı)

   Sınır                          │ Neden                       │ Etki

  ────────────────────────────────┼─────────────────────────────┼───────────────────────────────────────────

   Yalnızca INBOX + Sent          │ cloud-mail'de başka klasör  │ Outlook'ta Taslaklar/Arşiv/Spam görünmez;

   klasörleri                     │ yok                         │ silinen mail cloud-mail'de isDel olur

   APPEND içeriği saklanmıyor     │ Mail zaten cloud-mail'e     │ Taslak kaydetme çalışmaz (Outlook'ta

                                  │ SMTP ile kaydediliyor       │ taslak yerel kalır)

   Tek TLS portu (143/587         │ [fps.ms](http://fps.ms) tek port veriyor     │ Outlook'ta port olarak &lt;SERVER_PORT&gt; +

   STARTTLS yok)                  │                             │ SSL/TLS seçilmeli

   IDLE push değil, 30 sn poll    │ cloud-mail'de WebSocket     │ Yeni mail 30 sn içinde düşer

                                  │ aboneliği yok               │ (IDLE\_POLL\_SECONDS)

   Ek limiti 4 MB/dosya, 10       │ 128 MB RAM bütçesi          │ Büyük ekler metin olarak listelenir

   MB/toplam                      │                             │

   XOAUTH2 yok, sadece şifre      │ cloud-mail OAuth token'ı    │ Outlook'ta "parola" ile giriş

                                  │ IMAP'e uygun değil          │

   CONDSTORE/QRESYNC/UTF8=ACCEPT  │ Karmaşıklık/maliyet         │ Bazı istemciler daha yavaş senkronlar,

   yok                            │                             │ işlev kaybı yok

  🔧 Deploy'da yapılması gereken 1 şey

  mail-worker'ı deploy ettikten sonra indeksin oluşması için init endpoint'ini bir kez çağırın:

    [https://mail.domaininiz.com/api/init/&lt;jwt\_secret&gt;](https://mail.domaininiz.com/api/init/<jwt_secret>)

  Aksi hâlde byMessageId çalışır ama indekssiz (yavaş) sorgular.

  ──────

  Özetle: çalışmayı engelleyen yapısal boşluk kalmadı. Geriye kalan tek şey kurulum — Cloudflare DNS (2 A

  kaydı, DNS-only) + [fps.ms](http://fps.ms) konteyneri + mail-worker deploy/init. İstersen kuruluma geçelim.