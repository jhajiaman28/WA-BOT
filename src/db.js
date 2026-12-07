const { Pool } = require('pg');
const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const { DATABASE_URL, normalizePhone } = require('./config');

let pool = null;
let dbReady = false;

// In-RAM write-through caches so reads are instant (<0.1ms) and never hammer Postgres
const authCache = new Map();
const lidCache = new Map(); // lid -> { phone, waName, sourceGroup }
const sentMsgRamCache = new Map(); // msgId -> proto message object (capped at 2000)

function setCapped(map, key, val, max = 5000) {
  map.set(key, val);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

async function initDb() {
  if (!DATABASE_URL) {
    console.warn('[DB] DATABASE_URL not set. Falling back to legacy local/sheet auth mode.');
    return false;
  }
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  pool.on('error', (err) => {
    console.error('[DB Pool Error]', err.message);
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_auth_keys (
      key_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_sent_messages (
      msg_id TEXT PRIMARY KEY,
      remote_jid TEXT,
      message_json TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_lid_map (
      lid TEXT PRIMARY KEY,
      phone TEXT,
      wa_name TEXT,
      source_group TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS quiz_posters (
      poster_key TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      slot TEXT NOT NULL,
      mime_type TEXT DEFAULT 'image/jpeg',
      data_base64 TEXT NOT NULL,
      dispatched_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS quiz_active_polls (
      poll_msg_id TEXT PRIMARY KEY,
      day_x TEXT NOT NULL,
      post_id TEXT,
      group_jid TEXT NOT NULL,
      correct_option TEXT,
      options_json TEXT NOT NULL,
      secret TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS quiz_msg_map (
      msg_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await loadLidMapIntoMemory();
  dbReady = true;
  console.log(`[DB] Supabase PostgreSQL ready. Loaded ${lidCache.size} LID mappings.`);
  return true;
}

async function usePostgresAuthState(prefix = 'primary') {
  if (!dbReady || !pool) throw new Error('Postgres DB not initialized');

  authCache.clear();
  const { rows } = await pool.query(
    'SELECT key_id, value FROM wa_auth_keys WHERE key_id LIKE $1',
    [`${prefix}:%`]
  );
  for (const r of rows) {
    try {
      setCapped(authCache, r.key_id, JSON.parse(r.value, BufferJSON.reviver));
    } catch (e) {
      console.error(`[DB Auth] Corrupt key ${r.key_id}:`, e.message);
    }
  }
  console.log(`[DB Auth] Loaded ${authCache.size} Signal auth keys into RAM cache.`);

  const writeKey = async (fullKey, data) => {
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    setCapped(authCache, fullKey, data);
    await pool.query(
      `INSERT INTO wa_auth_keys (key_id, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key_id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [fullKey, serialized]
    );
  };

  const deleteKey = async (fullKey) => {
    authCache.delete(fullKey);
    await pool.query('DELETE FROM wa_auth_keys WHERE key_id = $1', [fullKey]);
  };

  const credsKey = `${prefix}:creds`;
  const creds = authCache.get(credsKey) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const fullKey = `${prefix}:${type}-${id}`;
            let value = authCache.get(fullKey) ?? null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          const ops = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const fullKey = `${prefix}:${category}-${id}`;
              if (value) {
                ops.push(writeKey(fullKey, value));
              } else {
                ops.push(deleteKey(fullKey));
              }
            }
          }
          if (ops.length) {
            await Promise.all(ops).catch((e) => console.error('[DB Auth Set Error]', e.message));
          }
        },
      },
    },
    saveCreds: async () => {
      await writeKey(credsKey, creds).catch((e) => console.error('[DB SaveCreds Error]', e.message));
    },
  };
}

async function clearPostgresAuth(prefix = 'primary') {
  authCache.clear();
  if (!dbReady || !pool) return;
  await pool.query('DELETE FROM wa_auth_keys WHERE key_id LIKE $1', [`${prefix}:%`]);
  console.log('[DB Auth] Cleared stale auth keys from Postgres.');
}

async function saveSentMessage(key, message) {
  if (!key?.id || !message) return;
  sentMsgRamCache.set(key.id, message);
  if (sentMsgRamCache.size > 2000) {
    const oldestKey = sentMsgRamCache.keys().next().value;
    if (oldestKey) sentMsgRamCache.delete(oldestKey);
  }
  if (!dbReady || !pool) return;
  try {
    const serialized = JSON.stringify(message, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wa_sent_messages (msg_id, remote_jid, message_json, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (msg_id) DO UPDATE SET message_json = EXCLUDED.message_json, created_at = NOW()`,
      [key.id, key.remoteJid || '', serialized]
    );
  } catch (e) {
    console.error('[DB SaveMsg Error]', e.message);
  }
}

async function getSentMessage(key) {
  if (!key?.id) return undefined;
  if (sentMsgRamCache.has(key.id)) return sentMsgRamCache.get(key.id);
  if (!dbReady || !pool) return undefined;
  try {
    const { rows } = await pool.query(
      'SELECT message_json FROM wa_sent_messages WHERE msg_id = $1 LIMIT 1',
      [key.id]
    );
    if (!rows.length) return undefined;
    const parsed = JSON.parse(rows[0].message_json, BufferJSON.reviver);
    sentMsgRamCache.set(key.id, parsed);
    return parsed;
  } catch (e) {
    console.error('[DB GetMsg Error]', e.message);
    return undefined;
  }
}

async function pruneOldSentMessages() {
  if (!dbReady || !pool) return;
  try {
    const res = await pool.query(`DELETE FROM wa_sent_messages WHERE created_at < NOW() - INTERVAL '48 hours'`);
    if (res.rowCount) console.log(`[DB] Pruned ${res.rowCount} sent messages older than 48h.`);
  } catch (e) {
    console.error('[DB PruneMsg Error]', e.message);
  }
}

async function loadLidMapIntoMemory() {
  if (!pool) return;
  const { rows } = await pool.query('SELECT lid, phone, wa_name, source_group FROM wa_lid_map');
  lidCache.clear();
  for (const r of rows) {
    if (r.lid) {
      setCapped(lidCache, r.lid, {
        phone: r.phone || '',
        waName: r.wa_name || '',
        sourceGroup: r.source_group || '',
      });
    }
  }
}

async function upsertLidMap(rawLid, rawPhone = '', waName = '', sourceGroup = '') {
  if (!rawLid || !String(rawLid).includes('@lid')) return;
  const lid = String(rawLid).split(':')[0].includes('@lid')
    ? String(rawLid).split(':')[0]
    : `${String(rawLid).split(':')[0]}@lid`;
  const cleanPhone = rawPhone && !String(rawPhone).includes('@lid') ? normalizePhone(rawPhone) : '';
  const phone = cleanPhone.length >= 10 ? `+${cleanPhone}` : '';
  const cleanName = (waName || '').trim();

  const existing = lidCache.get(lid);
  const nextPhone = phone || existing?.phone || '';
  const nextName = cleanName || existing?.waName || '';
  const nextGroup = sourceGroup || existing?.sourceGroup || '';

  if (existing && existing.phone === nextPhone && existing.waName === nextName && existing.sourceGroup === nextGroup) {
    return; // No change — skip DB write
  }

  setCapped(lidCache, lid, { phone: nextPhone, waName: nextName, sourceGroup: nextGroup });
  if (!dbReady || !pool) return;
  try {
    await pool.query(
      `INSERT INTO wa_lid_map (lid, phone, wa_name, source_group, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (lid) DO UPDATE SET
         phone = COALESCE(NULLIF(EXCLUDED.phone, ''), wa_lid_map.phone),
         wa_name = COALESCE(NULLIF(EXCLUDED.wa_name, ''), wa_lid_map.wa_name),
         source_group = COALESCE(NULLIF(EXCLUDED.source_group, ''), wa_lid_map.source_group),
         updated_at = NOW()`,
      [lid, nextPhone, nextName, nextGroup]
    );
  } catch (e) {
    console.error('[DB LID Upsert Error]', e.message);
  }
}

function getPhoneForLid(rawLid) {
  if (!rawLid) return '';
  const lid = String(rawLid).split(':')[0].includes('@lid')
    ? String(rawLid).split(':')[0]
    : `${String(rawLid).split(':')[0]}@lid`;
  return lidCache.get(lid)?.phone || '';
}

function getNameForLid(rawLid) {
  if (!rawLid) return '';
  const lid = String(rawLid).split(':')[0].includes('@lid')
    ? String(rawLid).split(':')[0]
    : `${String(rawLid).split(':')[0]}@lid`;
  return lidCache.get(lid)?.waName || '';
}


async function saveQuizPoster(postId, slot, buffer, mimeType = 'image/jpeg') {
  if (!dbReady || !pool || !postId || !buffer) return false;
  const key = `${String(postId).toUpperCase()}:${slot}`;
  const b64 = Buffer.from(buffer).toString('base64');
  await pool.query(
    `INSERT INTO quiz_posters (poster_key, post_id, slot, mime_type, data_base64, dispatched_at, created_at)
     VALUES ($1, $2, $3, $4, $5, NULL, NOW())
     ON CONFLICT (poster_key) DO UPDATE SET
       mime_type = EXCLUDED.mime_type,
       data_base64 = EXCLUDED.data_base64,
       dispatched_at = NULL,
       created_at = NOW()`,
    [key, String(postId).toUpperCase(), slot, mimeType, b64]
  );
  return true;
}

async function getQuizPoster(postId, slot) {
  if (!dbReady || !pool || !postId) return null;
  const key = `${String(postId).toUpperCase()}:${slot}`;
  const { rows } = await pool.query('SELECT mime_type, data_base64 FROM quiz_posters WHERE poster_key = $1 LIMIT 1', [key]);
  if (!rows.length) return null;
  return { mimeType: rows[0].mime_type || 'image/jpeg', buffer: Buffer.from(rows[0].data_base64, 'base64') };
}

async function markQuizPostersDispatched(postId) {
  if (!dbReady || !pool || !postId) return;
  await pool.query('UPDATE quiz_posters SET dispatched_at = NOW() WHERE post_id = $1 AND dispatched_at IS NULL', [String(postId).toUpperCase()]);
}

async function pruneOldQuizPosters() {
  if (!dbReady || !pool) return;
  try {
    const res = await pool.query(`DELETE FROM quiz_posters WHERE dispatched_at IS NOT NULL AND dispatched_at < NOW() - INTERVAL '48 hours'`);
    if (res.rowCount) console.log(`[DB] Pruned ${res.rowCount} quiz poster(s) older than 48h post-dispatch.`);
  } catch (e) {
    console.error('[DB PruneQuizPosters Error]', e.message);
  }
}

async function saveQuizActivePoll({ pollMsgId, dayX, postId, groupJid, correctOption, options, secret }) {
  if (!dbReady || !pool || !pollMsgId) return;
  await pool.query(
    `INSERT INTO quiz_active_polls (poll_msg_id, day_x, post_id, group_jid, correct_option, options_json, secret, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (poll_msg_id) DO UPDATE SET secret = EXCLUDED.secret, options_json = EXCLUDED.options_json`,
    [pollMsgId, String(dayX), postId || '', groupJid, String(correctOption || ''), JSON.stringify(options || []), secret || '']
  );
}

async function getQuizActivePoll(pollMsgId) {
  if (!dbReady || !pool || !pollMsgId) return null;
  const { rows } = await pool.query('SELECT * FROM quiz_active_polls WHERE poll_msg_id = $1 LIMIT 1', [pollMsgId]);
  if (!rows.length) return null;
  const r = rows[0];
  let options = [];
  try { options = JSON.parse(r.options_json || '[]'); } catch {}
  return {
    pollMsgId: r.poll_msg_id,
    dayX: r.day_x,
    postId: r.post_id,
    groupJid: r.group_jid,
    correctOption: r.correct_option,
    options,
    secret: r.secret || '',
  };
}

async function pruneOldQuizPolls() {
  if (!dbReady || !pool) return;
  try {
    const res = await pool.query(`DELETE FROM quiz_active_polls WHERE created_at < NOW() - INTERVAL '14 days'`);
    if (res.rowCount) console.log(`[DB] Pruned ${res.rowCount} quiz active poll(s) older than 14d.`);
  } catch (e) {
    console.error('[DB PruneQuizPolls Error]', e.message);
  }
}


async function saveQuizMsgMap(msgId, kind, payload) {
  if (!dbReady || !pool || !msgId) return;
  try {
    await pool.query(
      `INSERT INTO quiz_msg_map (msg_id, kind, payload_json, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (msg_id) DO UPDATE SET kind = EXCLUDED.kind, payload_json = EXCLUDED.payload_json`,
      [msgId, kind, JSON.stringify(payload)]
    );
  } catch (e) {
    console.error('[DB SaveQuizMsgMap Error]', e.message);
  }
}

async function getQuizMsgMap(msgId) {
  if (!dbReady || !pool || !msgId) return null;
  try {
    const { rows } = await pool.query('SELECT kind, payload_json FROM quiz_msg_map WHERE msg_id = $1 LIMIT 1', [msgId]);
    if (!rows.length) return null;
    return { kind: rows[0].kind, payload: JSON.parse(rows[0].payload_json) };
  } catch {
    return null;
  }
}

async function pruneOldQuizMsgMap() {
  if (!dbReady || !pool) return;
  try {
    await pool.query(`DELETE FROM quiz_msg_map WHERE created_at < NOW() - INTERVAL '14 days'`);
  } catch (e) {
    console.error('[DB PruneQuizMsgMap Error]', e.message);
  }
}

async function closeDb() {
  if (pool) {
    try { await pool.end(); } catch {}
  }
}

module.exports = {
  initDb,
  closeDb,
  isDbReady: () => dbReady,
  usePostgresAuthState,
  clearPostgresAuth,
  saveSentMessage,
  getSentMessage,
  pruneOldSentMessages,
  upsertLidMap,
  getPhoneForLid,
  getNameForLid,
  getLidCount: () => lidCache.size,
  getAuthKeyCount: () => authCache.size,
  saveQuizPoster,
  getQuizPoster,
  markQuizPostersDispatched,
  pruneOldQuizPosters,
  saveQuizActivePoll,
  getQuizActivePoll,
  pruneOldQuizPolls,
  saveQuizMsgMap,
  getQuizMsgMap,
  pruneOldQuizMsgMap,
};

