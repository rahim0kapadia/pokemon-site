-- Rate-limit store for functions/api/order.js: one row per counted order or wish per key (order: hashed IP, hashed buyer email, 'all'; wish: hashed IP, 'wish-all').
CREATE TABLE IF NOT EXISTS hits (k TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS hits_k_t ON hits (k, t);
-- "What are you out of?": one row per product a store picked, and one with no product for its own words. wish: the number in both mails;
-- tried, told: when a check took the row and when its alert mail was accepted. Private: names and phone numbers.
CREATE TABLE IF NOT EXISTS wanted (id INTEGER PRIMARY KEY, wish TEXT NOT NULL, store TEXT NOT NULL, phone TEXT NOT NULL,
  product TEXT, words TEXT, t INTEGER NOT NULL, tried INTEGER, told INTEGER);
-- Units an order took off the site, one row per order line, until the stock file shows that they left the store list,
-- the refresh job says so, or 60 days are over. ord: the number in the order mail;
-- rowId: the row's rowId in the stock file; qty0: that row's stock when the order came in, less the units of other orders ended by the job or by age since. Private: store names.
-- To put an order's units back on the site: DELETE FROM taken WHERE ord = '<number>'
CREATE TABLE IF NOT EXISTS taken (id INTEGER PRIMARY KEY, ord TEXT NOT NULL, list TEXT NOT NULL, rowId TEXT NOT NULL,
  qty INTEGER NOT NULL, qty0 INTEGER NOT NULL, store TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS taken_rowId ON taken (rowId);
