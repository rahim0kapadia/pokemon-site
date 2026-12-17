-- Rate-limit store for functions/api/order.js: one row per counted order per key (hashed IP, hashed buyer email, 'all').
CREATE TABLE IF NOT EXISTS hits (k TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS hits_k_t ON hits (k, t);
