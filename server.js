import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile?.(path.join(__dirname, '.env'));
} catch {
  // .env file is optional (hosting platforms inject env vars directly)
}

const NODE_ENV = process.env.NODE_ENV || 'production';
const IS_PROD = NODE_ENV === 'production';
const DB_PATH = process.env.DB_PATH
  ? path.resolve(__dirname, process.env.DB_PATH)
  : path.join(__dirname, 'bills.db');
const PORT = Number(process.env.PORT) || 5001;
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 120;
const TRANSLATE_RATE_LIMIT_MAX = Number(process.env.TRANSLATE_RATE_LIMIT_MAX) || 30;
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 15_000;
const SESSION_TTL_DAYS = Number(process.env.SESSION_TTL_DAYS) || 7;
const ALLOW_REGISTRATION = String(process.env.ALLOW_REGISTRATION ?? 'true').toLowerCase() !== 'false';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

const ALLOWED_ORIGINS =
  CORS_ORIGIN === '*'
    ? null
    : CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);

function resolveCorsOrigin(req) {
  if (!ALLOWED_ORIGINS) return '*';
  const reqOrigin = req?.headers?.origin;
  if (reqOrigin && ALLOWED_ORIGINS.includes(reqOrigin)) {
    return reqOrigin;
  }
  return ALLOWED_ORIGINS[0] || '*';
}

const rateBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets.entries()) {
    if (bucket.resetAt <= now) rateBuckets.delete(key);
  }
}, 60_000).unref();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(req, pathname) {
  const isTranslate = pathname === '/api/translate';
  const limit = isTranslate ? TRANSLATE_RATE_LIMIT_MAX : RATE_LIMIT_MAX;
  const key = `${getClientIp(req)}::${isTranslate ? 'translate' : 'api'}`;
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return {
    allowed: bucket.count <= limit,
    limit,
    remaining: Math.max(0, limit - bucket.count),
    resetAt: bucket.resetAt
  };
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

db.exec(`
  CREATE TABLE IF NOT EXISTS bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bill_no TEXT,
    bill_date TEXT,
    party_name TEXT,
    business_name TEXT,
    grand_total_rs INTEGER DEFAULT 0,
    grand_total_p TEXT DEFAULT '00',
    paper_tint TEXT DEFAULT 'pink',
    ink_style TEXT DEFAULT 'printed',
    bill_lang TEXT DEFAULT 'en',
    bill_json TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT DEFAULT (datetime('now', 'localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_bills_bill_no ON bills(bill_no);
  CREATE INDEX IF NOT EXISTS idx_bills_party_name ON bills(party_name);
  CREATE INDEX IF NOT EXISTS idx_bills_business_name ON bills(business_name);
  CREATE INDEX IF NOT EXISTS idx_bills_bill_date ON bills(bill_date);

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'staff',
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`);

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, origHash] = String(stored || '').split(':');
  if (!salt || !origHash) return false;
  const derived = scryptSync(String(password), salt, 64);
  const origBuf = Buffer.from(origHash, 'hex');
  if (derived.length !== origBuf.length) return false;
  return timingSafeEqual(derived, origBuf);
}

function seedDefaultAdmin() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (count === 0) {
    db.prepare(
      'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)'
    ).run(ADMIN_USERNAME.toLowerCase(), 'Administrator', hashPassword(ADMIN_PASSWORD), 'admin');
  }
}
seedDefaultAdmin();

// Clean up expired sessions periodically
setInterval(() => {
  try {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  } catch {
    // ignore
  }
}, 300_000).unref();

function formatUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    createdAt: u.created_at
  };
}

function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    expiresAt
  );
  return { token, expiresAt };
}

function authenticateRequest(req) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.created_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token);
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { token, user: formatUser(row) };
}

function sendJson(res, statusCode, payload, req, extraHeaders = {}) {
  const json = statusCode === 204 ? '' : JSON.stringify(payload);
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': resolveCorsOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    ...extraHeaders
  };

  if (req?.headers?.['x-forwarded-proto'] === 'https') {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }

  if (ALLOWED_ORIGINS) {
    headers['Vary'] = 'Origin';
  }

  if (statusCode === 204) {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (acceptEnc.includes('gzip') && json.length > 1024) {
    const gz = gzipSync(json);
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = headers['Vary'] ? `${headers['Vary']}, Accept-Encoding` : 'Accept-Encoding';
    res.writeHead(statusCode, headers);
    res.end(gz);
    return;
  }

  res.writeHead(statusCode, headers);
  res.end(json);
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Payload too large'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function formatRow(row) {
  return {
    id: row.id,
    billNo: row.bill_no,
    billDate: row.bill_date,
    partyName: row.party_name,
    businessName: row.business_name,
    grandTotalRs: row.grand_total_rs,
    grandTotalP: row.grand_total_p,
    paperTint: row.paper_tint,
    inkStyle: row.ink_style,
    billLang: row.bill_lang,
    data: JSON.parse(row.bill_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const translationCache = new Map();

function needsTranslation(text, targetLang) {
  if (!text || !text.trim()) return false;
  if (targetLang === 'en') {
    return /[^\x00-\x7F]/.test(text);
  }
  if (targetLang === 'hi') {
    return /[a-zA-Z]/.test(text);
  }
  return true;
}

function detectSourceLang(text, targetLang) {
  if (targetLang === 'en' && /[\u0900-\u097F]/.test(text)) return 'hi';
  if (targetLang === 'hi' && /[a-zA-Z]/.test(text) && !/[\u0900-\u097F]/.test(text)) return 'en';
  return 'auto';
}

async function translateSingleChunk(text, targetLang, sourceLang = 'auto') {
  const sl = sourceLang || detectSourceLang(text, targetLang);
  const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${targetLang}&dt=t&q=${encodeURIComponent(
    text
  )}`;
  try {
    const gRes = await fetch(gUrl);
    if (gRes.ok) {
      const gData = await gRes.json();
      if (Array.isArray(gData?.[0])) {
        const out = gData[0].map((seg) => seg[0] || '').join('');
        if (out && out.trim() !== text.trim()) return out;
      }
    }
  } catch {
    // Fallback below
  }

  try {
    const src = sl === 'auto' ? (targetLang === 'hi' ? 'en' : 'hi') : sl;
    const mUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
      text
    )}&langpair=${src}|${targetLang}`;
    const mRes = await fetch(mUrl);
    if (mRes.ok) {
      const mData = await mRes.json();
      if (mData?.responseData?.translatedText) {
        return mData.responseData.translatedText;
      }
    }
  } catch {
    // Ignore
  }
  return text;
}

async function translateBatch(texts, targetLang) {
  const results = new Array(texts.length);
  const uncachedByLang = new Map();

  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] || '');
    const key = `${targetLang}::${t}`;
    if (!t.trim() || !needsTranslation(t, targetLang)) {
      results[i] = t;
    } else if (translationCache.has(key)) {
      results[i] = translationCache.get(key);
    } else {
      const sl = detectSourceLang(t, targetLang);
      if (!uncachedByLang.has(sl)) uncachedByLang.set(sl, []);
      uncachedByLang.get(sl).push(i);
    }
  }

  if (uncachedByLang.size === 0) return results;

  const DELIM = '\n[[[BILL_SEP]]]\n';

  for (const [sl, indices] of uncachedByLang.entries()) {
    let chunkIndices = [];
    let chunkLen = 0;

    const flushChunk = async () => {
      if (chunkIndices.length === 0) return;
      const joined = chunkIndices.map((idx) => String(texts[idx])).join(DELIM);
      const translatedJoined = await translateSingleChunk(joined, targetLang, sl);
      const parts = translatedJoined.split(/\n?\[\[\[\s*BILL_SEP\s*\]\]\]\n?/i);

      if (parts.length === chunkIndices.length) {
        for (let j = 0; j < chunkIndices.length; j++) {
          const idx = chunkIndices[j];
          const orig = String(texts[idx]);
          let val = (parts[j] ?? orig).trim() || orig;
          if (val === orig && needsTranslation(orig, targetLang)) {
            val = await translateSingleChunk(orig, targetLang, sl);
          }
          results[idx] = val;
          if (val.trim() !== orig.trim()) {
            translationCache.set(`${targetLang}::${orig}`, val);
          }
        }
      } else {
        await Promise.all(
          chunkIndices.map(async (idx) => {
            const orig = String(texts[idx]);
            const val = await translateSingleChunk(orig, targetLang, sl);
            results[idx] = val;
            if (val.trim() !== orig.trim()) {
              translationCache.set(`${targetLang}::${orig}`, val);
            }
          })
        );
      }
      chunkIndices = [];
      chunkLen = 0;
    };

    for (const idx of indices) {
      const str = String(texts[idx]);
      if (chunkLen + str.length > 1500 && chunkIndices.length > 0) {
        await flushChunk();
      }
      chunkIndices.push(idx);
      chunkLen += str.length + DELIM.length;
    }
    await flushChunk();
  }

  return results;
}

const server = http.createServer(async (req, res) => {
  req.setTimeout(REQUEST_TIMEOUT_MS);
  res.setTimeout(REQUEST_TIMEOUT_MS);

  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {}, req);
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  const rl = checkRateLimit(req, pathname);
  const rlHeaders = {
    'X-RateLimit-Limit': String(rl.limit),
    'X-RateLimit-Remaining': String(rl.remaining),
    'X-RateLimit-Reset': String(Math.ceil(rl.resetAt / 1000))
  };

  if (!rl.allowed) {
    const retryAfter = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
    sendJson(
      res,
      429,
      { success: false, message: 'Too many requests, please try again later.' },
      req,
      { ...rlHeaders, 'Retry-After': String(retryAfter) }
    );
    return;
  }

  try {
    // Public health check
    if (req.method === 'GET' && (pathname === '/' || pathname === '/health' || pathname === '/api/health')) {
      const totalBills = db.prepare('SELECT COUNT(*) AS count FROM bills').get().count;
      sendJson(
        res,
        200,
        {
          success: true,
          service: 'invoice-generator-backend',
          status: 'ok',
          totalBills,
          allowRegistration: ALLOW_REGISTRATION,
          timestamp: new Date().toISOString()
        },
        req
      );
      return;
    }

    // POST /api/auth/login (multiple concurrent logins allowed)
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!username || !password) {
        sendJson(res, 400, { success: false, message: 'Username and password are required' }, req);
        return;
      }
      const userRow = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        sendJson(res, 401, { success: false, message: 'Invalid username or password' }, req);
        return;
      }
      const session = createSession(userRow.id);
      sendJson(
        res,
        200,
        {
          success: true,
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatUser(userRow)
        },
        req
      );
      return;
    }

    // POST /api/auth/register
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const caller = authenticateRequest(req);
      if (!ALLOW_REGISTRATION && caller?.user?.role !== 'admin') {
        sendJson(res, 403, { success: false, message: 'Public registration is disabled' }, req);
        return;
      }
      const body = await readBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      const displayName = String(body.displayName || username).trim();
      const password = String(body.password || '');
      if (username.length < 3 || !/^[a-z0-9_@.-]+$/.test(username)) {
        sendJson(
          res,
          400,
          { success: false, message: 'Username/Email must be at least 3 chars (letters, numbers, @ _ . -)' },
          req
        );
        return;
      }
      if (password.length < 4) {
        sendJson(res, 400, { success: false, message: 'Password must be at least 4 characters' }, req);
        return;
      }
      const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (existing) {
        sendJson(res, 409, { success: false, message: 'Username already exists' }, req);
        return;
      }
      const role = caller?.user?.role === 'admin' && body.role === 'admin' ? 'admin' : 'staff';
      const info = db
        .prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(username, displayName, hashPassword(password), role);
      const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      const session = createSession(created.id);
      sendJson(
        res,
        201,
        {
          success: true,
          token: session.token,
          expiresAt: session.expiresAt,
          user: formatUser(created)
        },
        req
      );
      return;
    }

    // GET /api/auth/me
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const auth = authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { success: false, message: 'Unauthorized' }, req);
        return;
      }
      sendJson(res, 200, { success: true, user: auth.user }, req);
      return;
    }

    // POST /api/auth/logout (only revokes current session token; other logins remain active)
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const auth = authenticateRequest(req);
      if (auth) {
        db.prepare('DELETE FROM sessions WHERE token = ?').run(auth.token);
      }
      sendJson(res, 200, { success: true }, req);
      return;
    }

    // GET /api/auth/users
    if (req.method === 'GET' && pathname === '/api/auth/users') {
      const auth = authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { success: false, message: 'Unauthorized' }, req);
        return;
      }
      const users = db.prepare('SELECT * FROM users ORDER BY id ASC').all().map(formatUser);
      sendJson(res, 200, { success: true, data: users }, req);
      return;
    }

    // Require authentication for all /api/bills* and /api/translate endpoints
    if (pathname.startsWith('/api/bills') || pathname === '/api/translate') {
      const auth = authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { success: false, message: 'Authentication required. Please log in.' }, req);
        return;
      }
    }

    // POST /api/translate (supports single `text` or batch `texts`)
    if (req.method === 'POST' && pathname === '/api/translate') {
      const body = await readBody(req);
      const targetLang = body.targetLang === 'hi' ? 'hi' : 'en';

      if (Array.isArray(body.texts)) {
        const translatedList = await translateBatch(body.texts, targetLang);
        sendJson(res, 200, { success: true, translatedList });
        return;
      }

      const text = String(body.text || '');
      if (!text.trim()) {
        sendJson(res, 200, { success: true, translated: text });
        return;
      }
      const [translated] = await translateBatch([text], targetLang);
      sendJson(res, 200, { success: true, translated });
      return;
    }

    // GET /api/bills?q=
    if (req.method === 'GET' && pathname === '/api/bills') {
      const q = (url.searchParams.get('q') || '').trim();
      let rows;
      if (q) {
        const like = `%${q}%`;
        rows = db
          .prepare(
            `SELECT * FROM bills
             WHERE bill_no LIKE ? OR party_name LIKE ? OR bill_date LIKE ? OR business_name LIKE ?
             ORDER BY id DESC`
          )
          .all(like, like, like, like);
      } else {
        rows = db.prepare(`SELECT * FROM bills ORDER BY id DESC`).all();
      }
      sendJson(res, 200, { success: true, data: rows.map(formatRow) }, req);
      return;
    }

    // POST /api/bills
    if (req.method === 'POST' && pathname === '/api/bills') {
      const body = await readBody(req);
      const data = body.data || {};
      const stmt = db.prepare(`
        INSERT INTO bills (
          bill_no, bill_date, party_name, business_name,
          grand_total_rs, grand_total_p, paper_tint, ink_style, bill_lang, bill_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const result = stmt.run(
        String(data.billNo || ''),
        String(data.date || ''),
        String(data.partyName || ''),
        String(data.businessName || ''),
        Number(body.grandTotalRs || 0),
        String(body.grandTotalP || '00'),
        String(body.paperTint || 'pink'),
        String(body.inkStyle || 'printed'),
        String(body.billLang || 'en'),
        JSON.stringify(data)
      );

      const saved = db
        .prepare(`SELECT * FROM bills WHERE id = ?`)
        .get(result.lastInsertRowid);
      sendJson(res, 201, { success: true, data: formatRow(saved) });
      return;
    }

    // PUT /api/bills/:id
    const putMatch = pathname.match(/^\/api\/bills\/(\d+)$/);
    if (req.method === 'PUT' && putMatch) {
      const id = Number(putMatch[1]);
      const body = await readBody(req);
      const data = body.data || {};

      const stmt = db.prepare(`
        UPDATE bills SET
          bill_no = ?,
          bill_date = ?,
          party_name = ?,
          business_name = ?,
          grand_total_rs = ?,
          grand_total_p = ?,
          paper_tint = ?,
          ink_style = ?,
          bill_lang = ?,
          bill_json = ?,
          updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `);

      stmt.run(
        String(data.billNo || ''),
        String(data.date || ''),
        String(data.partyName || ''),
        String(data.businessName || ''),
        Number(body.grandTotalRs || 0),
        String(body.grandTotalP || '00'),
        String(body.paperTint || 'pink'),
        String(body.inkStyle || 'printed'),
        String(body.billLang || 'en'),
        JSON.stringify(data),
        id
      );

      const updated = db.prepare(`SELECT * FROM bills WHERE id = ?`).get(id);
      if (!updated) {
        sendJson(res, 404, { success: false, message: 'Bill not found' });
        return;
      }
      sendJson(res, 200, { success: true, data: formatRow(updated) });
      return;
    }

    // GET /api/bills/:id
    const getOneMatch = pathname.match(/^\/api\/bills\/(\d+)$/);
    if (req.method === 'GET' && getOneMatch) {
      const id = Number(getOneMatch[1]);
      const row = db.prepare(`SELECT * FROM bills WHERE id = ?`).get(id);
      if (!row) {
        sendJson(res, 404, { success: false, message: 'Bill not found' });
        return;
      }
      sendJson(res, 200, { success: true, data: formatRow(row) });
      return;
    }

    // DELETE /api/bills/:id
    const delMatch = pathname.match(/^\/api\/bills\/(\d+)$/);
    if (req.method === 'DELETE' && delMatch) {
      const id = Number(delMatch[1]);
      db.prepare(`DELETE FROM bills WHERE id = ?`).run(id);
      sendJson(res, 200, { success: true });
      return;
    }

    sendJson(res, 404, { success: false, message: 'Not found' });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.statusCode, { success: false, message: err.message }, req);
      return;
    }
    console.error('SQLite server error:', err);
    sendJson(
      res,
      500,
      { success: false, message: IS_PROD ? 'Internal server error' : err.message },
      req
    );
  }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, HOST, () => {
  console.log(`SQLite Bill Server listening on http://${HOST}:${PORT} (DB: ${DB_PATH})`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
