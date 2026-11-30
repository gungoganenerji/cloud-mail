# Köprü ↔ Worker REST Sözleşmesi

`mail-bridge` (IMAP/SMTP köprüsü) ile `mail-worker` (Cloudflare Worker) arasındaki
tek yazılı anlaşma bu dosyadır. İki taraf ayrı paketlerde evrimleştiği için
sözleşme bir yerde durmazsa kırılma ancak sahada fark edilir.

Ölçüm: `docs/experiments/E-004.md` — `scripts/bench/bench-bridge-contract.js`
köprünün kaynağından çağırdığı yolları, worker'ın `src/api/` dosyalarından
tanımladığı rotaları tarar ve aşağıdaki maddeleri makinece doğrular.

## Taşıma

| Madde | Değer |
|---|---|
| Taban adres | `CLOUD_MAIL_URL` (sonda `/` yok) |
| Yol öneki | `/api` — worker `index.js` içinde `url.pathname.replace('/api', '')` ile soyar |
| Kimlik doğrulama başlığı | `Authorization: <jwt>` (worker: `constant.TOKEN_HEADER`) |
| Yanıt zarfı | `{ code: 200, message, data }` — köprü `code !== 200` ise hata atar |
| İçerik türü | İstek gövdesi JSON (`Content-Type: application/json`) |

## Köprünün kullandığı uçlar

| Uç | Metot | Ne için | Not |
|---|---|---|---|
| `/login` | POST | IMAP `LOGIN` / SMTP `AUTH` | Gövde `{ email, password }`, yanıt `{ token }` |
| `/account/list` | GET | Giriş yapan adrese karşılık gelen `accountId` | `accountId=0&size=30` |
| `/email/list` | GET | INBOX / Sent senkronizasyonu | `type` 0 = gelen, 1 = giden; `emailId` imleci |
| `/email/read` | PUT | `\Seen` ekleme | Gövde `{ emailIds: number[] }` |
| `/email/unread` | PUT | `\Seen` kaldırma | Worker'ın `requirePerms` listesinde yok |
| `/email/byMessageId` | GET | `In-Reply-To` → `emailId` (yanıt eşleştirme) | Eşleşme yoksa `data: null` |
| `/email/delete` | DELETE | `\Deleted` + `EXPUNGE` | `requirePerms`: `email:delete` izni gerekir |
| `/email/send` | POST | SMTP `DATA` | `requirePerms`: `email:send` izni gerekir |

Ek dosya indirme `/attachments/<key>` yolundan yapılır; worker bunu `r2-service`
üzerinden R2/KV/S3'ten okur, `/api` öneki almaz.

## Gövde sözleşmeleri

### `/email/send`

```jsonc
{
  "accountId": 7,
  "receiveEmail": ["alice@example.com"],   // RCPT TO (asıl alıcılar)
  "ccEmail": ["carol@example.com"],        // Cc başlığından, To ile çakışmayanlar
  "bccEmail": [],
  "subject": "…",
  "text": "…",
  "content": "<p>…</p>",                   // HTML gövde
  "attachments": [
    { "filename": "rapor.pdf", "type": "application/pdf", "content": "<base64>" },
    { "filename": "logo.png", "type": "image/png", "content": "<base64>",
      "contentId": "logo123" }             // satır içi görsel: gövdedeki cid: ile eşleşir
  ],
  "sendType": "reply",                     // yalnızca yanıtlarda
  "emailId": 101                           // yanıtta: özgün mailin emailId'si
}
```

`contentId` alanı satır içi görsellerin tek taşıyıcısıdır. Köprü `Content-ID`
başlığını köşeli parantezlerden arındırıp bu alana koyar; worker
`attService.toImageUrlHtml` ve `email.js` bu alanla `cid:` bağlantısını çözer.
Alan kaybolursa alıcı kırık görsel alır (E-003).

### `/email/byMessageId`

`messageId` parametresi köşeli parantezli veya parantezsiz gelebilir; worker iki
tarafı da normalize edip karşılaştırır ve kullanıcıya ait, silinmemiş maili
döner.

## İzinler

Köprü, kullanıcının kendi hesabıyla giriş yapar. `email:send` ve `email:delete`
izinleri olmayan bir rol bu uçlarda `403` alır ve köprü bunu SMTP `451` olarak
yansıtır. Kurulumda köprü hesabının bu iki izne sahip olduğu doğrulanmalıdır.

## Bilinmeyen uçlar

Köprü, worker'da tanımlı olmayan bir uca istek atarsa `404` alır; bazı çağrılar
(ör. `markUnread`, `findByMessageId`) eski kurulumlarla uyum için `404`'ü yutup
devam eder. Yeni bir uç eklendiğinde bu dosya ve tezgah birlikte güncellenir.
