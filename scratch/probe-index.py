import sqlite3

# E-001 öncesi keşif: selectByMessageId sorgusunun indeksi kullanıp
# kullanmadığını gösterir. Üretim kodu değil.
db = sqlite3.connect(":memory:")
db.execute(
    "CREATE TABLE email (email_id INTEGER PRIMARY KEY AUTOINCREMENT, "
    "user_id INTEGER NOT NULL, message_id TEXT NOT NULL DEFAULT '', "
    "is_del INTEGER NOT NULL DEFAULT 0)"
)
db.execute("CREATE INDEX idx_email_message_id ON email(user_id, message_id)")

normalized = (
    "SELECT email_id FROM email WHERE user_id = ? AND is_del = 0 "
    "AND lower(trim(replace(replace(coalesce(message_id,''),'<',''),'>',''))) = ?"
)
plain = "SELECT email_id FROM email WHERE user_id = ? AND is_del = 0 AND message_id = ?"

for label, sql in (("normalized", normalized), ("plain", plain)):
    plan = [row[-1] for row in db.execute("EXPLAIN QUERY PLAN " + sql, (1, "x"))]
    print(f"{label:11s}: {' | '.join(plan)}")
