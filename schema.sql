-- Rate-limit store for functions/api/order.js: one row per counted order or wish per key (order: hashed IP, hashed buyer email, 'all'; wish: hashed IP, 'wish-all').
CREATE TABLE IF NOT EXISTS hits (k TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS hits_k_t ON hits (k, t);
-- "What are you out of?": one row per product a store picked, and one with no product for its own words. wish: the number in both mails;
-- tried, told: when a check took the row and when its alert mail was accepted. Private: names and phone numbers.
CREATE TABLE IF NOT EXISTS wanted (id INTEGER PRIMARY KEY, wish TEXT NOT NULL, store TEXT NOT NULL, phone TEXT NOT NULL,
  product TEXT, words TEXT, t INTEGER NOT NULL, tried INTEGER, told INTEGER);
