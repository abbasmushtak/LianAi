'use strict';
/**
 * PROJECT L — persistence and migrations.
 *
 * SQLite is deliberately used for the first working deployment.  The schema is
 * versioned and additive so an existing data/project-l.db can be opened without
 * losing its rows.  Raw API keys and Telegram session strings never belong in
 * this database; message/memory fields are optionally encrypted with
 * DATA_ENCRYPTION_KEY.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { config } = require('./config');
const logger = require('./logger');

let db = null;

const USER_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'BLOCKED', 'PAUSED'];
const JSON_FIELDS = new Set(['allowed_days', 'preferred_topics', 'shared_topics', 'boundaries']);

function initDb() {
  if (db) return db;
  const dbPath = config.databasePath;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) { /* filesystem may not support modes */ }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate();
  logger.info('db', `تم فتح قاعدة البيانات: ${dbPath}`);
  return db;
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER UNIQUE NOT NULL,
      username TEXT,
      display_name TEXT,
      preferred_name TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      first_seen TEXT,
      last_seen TEXT,
      total_messages INTEGER NOT NULL DEFAULT 0,
      relationship TEXT NOT NULL DEFAULT 'Stranger',
      familiarity INTEGER NOT NULL DEFAULT 0,
      initiative_enabled INTEGER NOT NULL DEFAULT 1,
      quiet_hours_start TEXT DEFAULT '00:00',
      quiet_hours_end TEXT DEFAULT '00:00',
      admin_notes TEXT DEFAULT '',
      preferred_language TEXT,
      preferred_dialect TEXT,
      message_length_preference TEXT,
      humor_preference TEXT,
      preferred_communication_times TEXT,
      timezone TEXT DEFAULT 'Asia/Baghdad',
      proactive_consent INTEGER NOT NULL DEFAULT 0,
      initiative_max_per_day INTEGER NOT NULL DEFAULT 1,
      allowed_days TEXT,
      preferred_topics TEXT,
      initiative_level TEXT DEFAULT 'medium',
      last_topic TEXT,
      last_conversation_at TEXT,
      unanswered_messages INTEGER NOT NULL DEFAULT 0,
      last_analysis_at TEXT,
      communication_style TEXT,
      boundaries TEXT,
      shared_topics TEXT,
      relationship_updated_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      telegram_chat_id INTEGER,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      last_message_at TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      conversation_id INTEGER,
      telegram_message_id INTEGER,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      processing_status TEXT NOT NULL DEFAULT 'received',
      tool_name TEXT,
      result_summary TEXT,
      processing_error TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, id);
    CREATE TABLE IF NOT EXISTS memory_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      layer TEXT NOT NULL DEFAULT 'long_term',
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'conversation',
      confidence REAL NOT NULL DEFAULT 0.8,
      verified INTEGER NOT NULL DEFAULT 0,
      is_explicit INTEGER NOT NULL DEFAULT 1,
      needs_review INTEGER NOT NULL DEFAULT 0,
      user_consent INTEGER NOT NULL DEFAULT 0,
      consent_status TEXT NOT NULL DEFAULT 'not_requested',
      review_status TEXT NOT NULL DEFAULT 'not_required',
      event_date TEXT,
      metadata_json TEXT,
      import_batch_id TEXT,
      expires_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_user ON memory_items(user_id);
    CREATE TABLE IF NOT EXISTS memory_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL REFERENCES memory_items(id),
      user_id INTEGER NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'conversation',
      source_ref TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS memory_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL REFERENCES memory_items(id),
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_id INTEGER,
      reason TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      reviewed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS relationship_categories (
      key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_ar TEXT,
      description TEXT,
      rules_json TEXT,
      familiarity_min INTEGER DEFAULT 0,
      familiarity_max INTEGER DEFAULT 10,
      communication_style TEXT,
      initiative_level TEXT DEFAULT 'medium',
      boundaries_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_preliminary INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS user_relationships (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      category TEXT,
      familiarity INTEGER NOT NULL DEFAULT 0,
      communication_style TEXT,
      shared_topics_json TEXT,
      shared_topics TEXT,
      boundaries_json TEXT,
      boundaries TEXT,
      admin_notes TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS conversation_topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      conversation_id INTEGER,
      topic_key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      last_message_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_topics_user ON conversation_topics(user_id, status);
    CREATE TABLE IF NOT EXISTS interaction_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      type TEXT NOT NULL,
      metadata_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_events_user ON interaction_events(user_id, created_at);
    CREATE TABLE IF NOT EXISTS initiative_preferences (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      enabled INTEGER NOT NULL DEFAULT 0,
      proactive_consent INTEGER NOT NULL DEFAULT 0,
      max_per_day INTEGER NOT NULL DEFAULT 1,
      quiet_hours_start TEXT DEFAULT '00:00',
      quiet_hours_end TEXT DEFAULT '00:00',
      timezone TEXT DEFAULT 'Asia/Baghdad',
      allowed_days_json TEXT DEFAULT '[0,1,2,3,4,5,6]',
      allowed_days TEXT,
      preferred_topics_json TEXT DEFAULT '[]',
      preferred_topics TEXT,
      level TEXT DEFAULT 'medium',
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      type TEXT NOT NULL,
      payload_json TEXT,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      scheduled_for TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS api_providers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS api_key_metadata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      key_label TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      encrypted_key TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS api_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL DEFAULT 'gemini',
      model TEXT,
      key_index INTEGER,
      key_hash TEXT,
      user_id INTEGER,
      success INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tool_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_name TEXT NOT NULL,
      actor_id INTEGER,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      result_type TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tool_usage_name ON tool_usage(tool_name, id);
    CREATE TABLE IF NOT EXISTS tool_registry (
      name TEXT PRIMARY KEY,
      definition_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tool_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool_name TEXT NOT NULL,
      actor_id INTEGER,
      status TEXT NOT NULL,
      input_metadata_json TEXT,
      result_metadata_json TEXT,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER UNIQUE NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      details TEXT DEFAULT '',
      success INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      content_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(name, version)
    );
    CREATE TABLE IF NOT EXISTS media_metadata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      message_id INTEGER,
      media_type TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER,
      storage_ref TEXT,
      retention_expires_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(message_id, media_type)
    );
    CREATE TABLE IF NOT EXISTS import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT UNIQUE NOT NULL,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      summary_json TEXT,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      reviewed_at TEXT
    );
    -- LAYAN 2.0: Relationship System (LRS) per-user familiarity state.
    CREATE TABLE IF NOT EXISTS lrs_state (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      relationship_level INTEGER NOT NULL DEFAULT 1,
      interaction_count INTEGER NOT NULL DEFAULT 0,
      meaningful_interaction_count INTEGER NOT NULL DEFAULT 0,
      active_days INTEGER NOT NULL DEFAULT 0,
      context_confidence REAL NOT NULL DEFAULT 0,
      style_preferences_json TEXT,
      initiative_preference TEXT DEFAULT 'unknown',
      last_interaction_at TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    -- LAYAN 2.0: Character Lore Memory (CLM) proposals pending owner approval.
    CREATE TABLE IF NOT EXISTS lore_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL,
      subject TEXT,
      value TEXT NOT NULL,
      name TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      proposed_by INTEGER,
      decided_by INTEGER,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lore_proposals_status ON lore_proposals(status);
  `);
  // The following statements are kept separate because some older databases
  // already contain a subset of these tables.
  ensureCoreColumns();
  seedRelationshipCategories();
  const applied = db.prepare('SELECT version FROM schema_migrations').all().map((row) => row.version);
  if (!applied.includes(1)) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
  }
}

function ensureColumn(table, column, definition) {
  if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(column)) throw new Error('Invalid database identifier');
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function ensureCoreColumns() {
  // Additive-only legacy repair: every column of the current schema that an
  // older database might lack. Definitions mirror the CREATE TABLE defaults
  // so ALTER succeeds on populated tables; PK/UNIQUE identity columns are
  // assumed present in any table that already exists (a table created by the
  // CREATE statements above already has the full current shape).
  const additions = {
    users: [
      ['username', 'TEXT'], ['display_name', 'TEXT'], ['preferred_name', 'TEXT'],
      ['status', "TEXT NOT NULL DEFAULT 'PENDING'"], ['first_seen', 'TEXT'], ['last_seen', 'TEXT'],
      ['total_messages', 'INTEGER NOT NULL DEFAULT 0'], ['relationship', "TEXT NOT NULL DEFAULT 'Stranger'"],
      ['familiarity', 'INTEGER NOT NULL DEFAULT 0'], ['initiative_enabled', 'INTEGER NOT NULL DEFAULT 1'],
      ['quiet_hours_start', "TEXT DEFAULT '00:00'"], ['quiet_hours_end', "TEXT DEFAULT '00:00'"],
      ['admin_notes', "TEXT DEFAULT ''"],
      ['preferred_language', 'TEXT'], ['preferred_dialect', 'TEXT'], ['message_length_preference', 'TEXT'],
      ['humor_preference', 'TEXT'], ['preferred_communication_times', 'TEXT'], ['timezone', "TEXT DEFAULT 'Asia/Baghdad'"],
      ['proactive_consent', 'INTEGER NOT NULL DEFAULT 0'], ['initiative_max_per_day', 'INTEGER NOT NULL DEFAULT 1'],
      ['allowed_days', 'TEXT'], ['preferred_topics', 'TEXT'], ['initiative_level', "TEXT DEFAULT 'medium'"],
      ['last_topic', 'TEXT'], ['last_conversation_at', 'TEXT'], ['unanswered_messages', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_analysis_at', 'TEXT'], ['communication_style', 'TEXT'], ['boundaries', 'TEXT'], ['shared_topics', 'TEXT'],
      ['relationship_updated_at', 'TEXT'], ['created_at', 'TEXT'], ['updated_at', 'TEXT'],
    ],
    conversations: [
      ['telegram_chat_id', 'INTEGER'], ['title', 'TEXT'], ['status', "TEXT NOT NULL DEFAULT 'active'"],
      ['created_at', "TEXT"], ['updated_at', "TEXT"],
      ['last_message_at', 'TEXT'],
    ],
    messages: [
      ['telegram_message_id', 'INTEGER'], ['message_type', "TEXT NOT NULL DEFAULT 'text'"],
      ['conversation_id', 'INTEGER'], ['processing_status', "TEXT NOT NULL DEFAULT 'received'"],
      ['tool_name', 'TEXT'], ['result_summary', 'TEXT'], ['processing_error', 'TEXT'],
      ['created_at', 'TEXT'], ['updated_at', 'TEXT'],
    ],
    memory_items: [
      ['layer', "TEXT NOT NULL DEFAULT 'long_term'"], ['source', "TEXT NOT NULL DEFAULT 'conversation'"],
      ['confidence', 'REAL NOT NULL DEFAULT 0.8'], ['verified', 'INTEGER NOT NULL DEFAULT 0'],
      ['is_explicit', 'INTEGER NOT NULL DEFAULT 1'], ['needs_review', 'INTEGER NOT NULL DEFAULT 0'],
      ['user_consent', 'INTEGER NOT NULL DEFAULT 0'], ['consent_status', "TEXT NOT NULL DEFAULT 'not_requested'"],
      ['review_status', "TEXT NOT NULL DEFAULT 'not_required'"], ['event_date', 'TEXT'], ['metadata_json', 'TEXT'],
      ['import_batch_id', 'TEXT'], ['expires_at', 'TEXT'],
      ['created_at', "TEXT"], ['updated_at', "TEXT"],
    ],
    memory_sources: [
      ['source_type', "TEXT NOT NULL DEFAULT 'conversation'"], ['source_ref', 'TEXT'], ['notes', 'TEXT'],
      ['created_at', "TEXT"],
    ],
    memory_reviews: [
      ['status', "TEXT NOT NULL DEFAULT 'pending'"], ['reviewer_id', 'INTEGER'], ['reason', 'TEXT'],
      ['created_at', "TEXT"], ['reviewed_at', 'TEXT'],
    ],
    relationship_categories: [
      ['name_ar', 'TEXT'], ['communication_style', 'TEXT'], ['description', 'TEXT'], ['rules_json', 'TEXT'],
      ['familiarity_min', 'INTEGER DEFAULT 0'], ['familiarity_max', 'INTEGER DEFAULT 10'],
      ['initiative_level', "TEXT DEFAULT 'medium'"], ['boundaries_json', 'TEXT'],
      ['is_active', 'INTEGER NOT NULL DEFAULT 1'], ['is_preliminary', 'INTEGER NOT NULL DEFAULT 1'],
      ['created_at', "TEXT"], ['updated_at', "TEXT"],
    ],
    user_relationships: [
      ['category', 'TEXT'], ['familiarity', 'INTEGER NOT NULL DEFAULT 0'], ['communication_style', 'TEXT'],
      ['shared_topics_json', 'TEXT'], ['boundaries_json', 'TEXT'], ['admin_notes', 'TEXT'],
      ['shared_topics', 'TEXT'], ['boundaries', 'TEXT'], ['updated_at', 'TEXT'],
    ],
    conversation_topics: [
      ['conversation_id', 'INTEGER'], ['topic_key', "TEXT NOT NULL DEFAULT ''"], ['title', "TEXT NOT NULL DEFAULT ''"],
      ['status', "TEXT NOT NULL DEFAULT 'open'"], ['last_message_id', 'INTEGER'],
      ['created_at', "TEXT"], ['updated_at', "TEXT"],
    ],
    interaction_events: [
      ['type', "TEXT NOT NULL DEFAULT ''"], ['metadata_json', 'TEXT'],
      ['created_at', "TEXT"],
    ],
    initiative_preferences: [
      ['enabled', 'INTEGER NOT NULL DEFAULT 0'], ['proactive_consent', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_per_day', 'INTEGER NOT NULL DEFAULT 1'], ['quiet_hours_start', "TEXT DEFAULT '00:00'"],
      ['quiet_hours_end', "TEXT DEFAULT '00:00'"], ['timezone', "TEXT DEFAULT 'Asia/Baghdad'"],
      ['allowed_days_json', 'TEXT'], ['preferred_topics_json', 'TEXT'], ['level', "TEXT DEFAULT 'medium'"],
      ['allowed_days', 'TEXT'], ['preferred_topics', 'TEXT'], ['updated_at', 'TEXT'],
    ],
    scheduled_tasks: [
      ['type', "TEXT NOT NULL DEFAULT ''"], ['payload_json', 'TEXT'], ['payload', 'TEXT'],
      ['status', "TEXT NOT NULL DEFAULT 'pending'"], ['scheduled_for', 'TEXT'],
      ['created_at', 'TEXT'], ['updated_at', 'TEXT'],
    ],
    api_providers: [
      ['enabled', 'INTEGER NOT NULL DEFAULT 1'], ['config_json', 'TEXT'],
      ['created_at', "TEXT"],
    ],
    api_key_metadata: [
      ['provider', 'TEXT'], ['key_label', 'TEXT'], ['key_hash', 'TEXT'], ['encrypted_key', 'TEXT'],
      ['enabled', 'INTEGER NOT NULL DEFAULT 1'], ['created_at', 'TEXT'], ['last_used_at', 'TEXT'],
    ],
    api_usage: [
      ['provider', "TEXT NOT NULL DEFAULT 'gemini'"], ['model', 'TEXT'], ['key_index', 'INTEGER'],
      ['key_hash', 'TEXT'], ['user_id', 'INTEGER'], ['success', 'INTEGER NOT NULL DEFAULT 1'],
      ['error', 'TEXT'], ['created_at', "TEXT"],
      ['prompt_tokens', 'INTEGER NOT NULL DEFAULT 0'], ['completion_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['total_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ],
    tool_usage: [
      ['actor_id', 'INTEGER'], ['status', "TEXT NOT NULL DEFAULT ''"],
      ['duration_ms', 'INTEGER NOT NULL DEFAULT 0'], ['error', 'TEXT'], ['result_type', 'TEXT'],
      ['created_at', "TEXT"],
    ],
    tool_registry: [
      ['definition_json', 'TEXT'], ['enabled', 'INTEGER NOT NULL DEFAULT 0'],
      ['updated_at', "TEXT"],
    ],
    tool_executions: [
      ['actor_id', 'INTEGER'], ['status', "TEXT NOT NULL DEFAULT ''"], ['input_metadata_json', 'TEXT'],
      ['result_metadata_json', 'TEXT'], ['error', 'TEXT'], ['created_at', "TEXT"],
    ],
    admin_users: [
      ['role', "TEXT NOT NULL DEFAULT 'admin'"], ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
      ['created_at', "TEXT"],
    ],
    admin_audit: [
      ['details', "TEXT DEFAULT ''"], ['previous_value', 'TEXT'], ['new_value', 'TEXT'],
      ['success', 'INTEGER NOT NULL DEFAULT 1'],
      ['created_at', "TEXT"],
    ],
    media_metadata: [
      ['message_id', 'INTEGER'], ['media_type', "TEXT NOT NULL DEFAULT ''"], ['mime_type', 'TEXT'],
      ['size', 'INTEGER'], ['storage_ref', 'TEXT'], ['retention_expires_at', 'TEXT'],
      ['created_at', "TEXT"],
    ],
    import_batches: [
      ['user_id', 'INTEGER'], ['status', "TEXT NOT NULL DEFAULT 'draft'"], ['summary_json', 'TEXT'],
      ['created_by', 'INTEGER'], ['created_at', "TEXT"], ['reviewed_at', 'TEXT'],
    ],
  };
  for (const [table, columns] of Object.entries(additions)) {
    // Tables introduced by this version may not exist in a very old database.
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    for (const [column, definition] of columns) ensureColumn(table, column, definition);
  }
}

function seedRelationshipCategories() {
  // D-01 approved 2026-12-24: keys stay English (technical identifiers),
  // Arabic display names are seeded into name_ar. Rules remain preliminary
  // and editable; only the labels were approved.
  const categories = [
    ['Stranger', 'غريب'],
    ['New Contact', 'جهة اتصال جديدة'],
    ['Familiar Person', 'شخص مألوف'],
    ['Friendly Contact', 'جهة اتصال ودودة'],
    ['Close Friend', 'صديق مقرب'],
    ['Special Context', 'سياق خاص'],
    ['Uncomfortable Interaction', 'تفاعل غير مريح'],
    ['Restricted Contact', 'جهة مقيدة'],
  ];
  const insert = db.prepare(`
    INSERT OR IGNORE INTO relationship_categories
      (key, name, name_ar, description, rules_json, is_preliminary)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const fillArabicName = db.prepare(`
    UPDATE relationship_categories SET name_ar = ?
    WHERE key = ? AND (name_ar IS NULL OR name_ar = '')
  `);
  for (const [key, nameAr] of categories) {
    insert.run(key, key, nameAr, 'تصنيف قابل للتعديل — اعتمدت تسميته العربية 2026-12-24', JSON.stringify({ preliminary: true }));
    fillArabicName.run(nameAr, key);
  }
}

function encryptValue(value) {
  if (value === null || value === undefined) return value;
  if (!config.dataEncryptionKey) return String(value);
  return require('./security').encryptText(String(value));
}

function decryptValue(value) {
  if (value === null || value === undefined) return value;
  return require('./security').decryptText(String(value));
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try { return JSON.parse(value); } catch (e) { return fallback; }
}

function stringifyJson(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function safeLimit(value, fallback = 50, max = 500) {
  return Math.max(1, Math.min(max, Math.floor(Number(value) || fallback)));
}

function nowIso() { return new Date().toISOString(); }

// ---------- Users ----------
function getUserByTelegramId(telegramId) {
  initDb();
  return db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(telegramId) || null;
}

function getUserById(id) {
  initDb();
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
}

function listUsers(limit = 50) {
  initDb();
  return db.prepare('SELECT * FROM users ORDER BY last_seen DESC, id DESC LIMIT ?').all(safeLimit(limit, 50, 1000));
}

/** LAYAN 3.0: paginated user list for the interactive admin panel. */
function listUsersPage(offset = 0, limit = 8) {
  initDb();
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  return db.prepare('SELECT * FROM users ORDER BY last_seen DESC, id DESC LIMIT ? OFFSET ?')
    .all(safeLimit(limit, 8, 100), safeOffset);
}

function countUsers() {
  initDb();
  return db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
}

/** Active conversations = users with a message in the recent window. */
function countRecentActiveChats(minutes = 15) {
  initDb();
  const since = new Date(Date.now() - Math.max(1, minutes) * 60 * 1000).toISOString();
  return db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM messages WHERE created_at >= ?').get(since).c;
}

function searchUsers(query, limit = 50) {
  initDb();
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return listUsers(limit);
  return listUsers(1000).filter((user) => [user.telegram_id, user.username, user.display_name, user.preferred_name]
    .some((value) => String(value || '').toLowerCase().includes(needle))).slice(0, safeLimit(limit));
}

function listPendingUsers() {
  initDb();
  return db.prepare("SELECT * FROM users WHERE status = 'PENDING' ORDER BY created_at ASC").all();
}

function upsertUser({ telegramId, username, displayName }) {
  initDb();
  const id = Number(telegramId);
  if (!Number.isSafeInteger(id)) throw new Error('معرف Telegram غير صالح');
  const now = nowIso();
  let user = getUserByTelegramId(id);
  if (!user) {
    const info = db.prepare(`
      INSERT INTO users (telegram_id, username, display_name, first_seen, last_seen, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, username || null, displayName || null, now, now, now, now);
    user = getUserById(info.lastInsertRowid);
    logger.info('db', `مستخدم جديد: ${id}`);
  } else {
    db.prepare('UPDATE users SET username = ?, display_name = ?, last_seen = ?, updated_at = ? WHERE telegram_id = ?')
      .run(username || user.username, displayName || user.display_name, now, now, id);
    user = getUserByTelegramId(id);
  }
  return user;
}

function createUser({ telegramId, username = null, displayName = null, preferredName = null, status = 'PENDING' }) {
  initDb();
  const id = Number(telegramId);
  if (!Number.isSafeInteger(id)) throw new Error('معرف Telegram غير صالح');
  if (!USER_STATUSES.includes(status)) throw new Error('حالة مستخدم غير صالحة');
  const existing = getUserByTelegramId(id);
  if (existing) return existing;
  const now = nowIso();
  const info = db.prepare(`
    INSERT INTO users (telegram_id, username, display_name, preferred_name, status, first_seen, last_seen, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, username, displayName, preferredName, status, now, now, now, now);
  return getUserById(info.lastInsertRowid);
}

function setUserStatus(telegramId, status) {
  initDb();
  if (!USER_STATUSES.includes(status)) throw new Error('حالة مستخدم غير صالحة');
  const result = db.prepare('UPDATE users SET status = ?, updated_at = ? WHERE telegram_id = ?')
    .run(status, nowIso(), telegramId);
  return result.changes > 0;
}

function updateUserField(telegramId, field, value) {
  initDb();
  const allowed = [
    'preferred_name', 'relationship', 'familiarity', 'initiative_enabled', 'quiet_hours_start', 'quiet_hours_end',
    'admin_notes', 'status', 'preferred_language', 'preferred_dialect', 'message_length_preference', 'humor_preference',
    'preferred_communication_times', 'timezone', 'proactive_consent', 'initiative_max_per_day', 'allowed_days',
    'preferred_topics', 'initiative_level', 'last_topic', 'last_conversation_at', 'last_analysis_at', 'unanswered_messages', 'communication_style', 'boundaries', 'shared_topics',
  ];
  if (!allowed.includes(field)) throw new Error(`حقل غير مسموح: ${field}`);
  if (field === 'status' && !USER_STATUSES.includes(value)) throw new Error('حالة مستخدم غير صالحة');
  let stored = JSON_FIELDS.has(field) && typeof value !== 'string' ? stringifyJson(value) : value;
  if (typeof stored === 'boolean') stored = stored ? 1 : 0;
  const result = db.prepare(`UPDATE users SET ${field} = ?, updated_at = ? WHERE telegram_id = ?`)
    .run(stored, nowIso(), telegramId);
  return result.changes > 0;
}

function incrementMessageCount(userId) {
  initDb();
  db.prepare('UPDATE users SET total_messages = total_messages + 1, last_seen = ?, updated_at = ? WHERE id = ?')
    .run(nowIso(), nowIso(), userId);
}

function deleteUser(telegramId) {
  initDb();
  const user = getUserByTelegramId(telegramId);
  if (!user) return false;
  const ids = db.prepare('SELECT id FROM messages WHERE user_id = ?').all(user.id).map((row) => row.id);
  for (const id of ids) deleteMessage(id);
  clearUserMemories(user.id);
  db.prepare('DELETE FROM conversation_topics WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM interaction_events WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM scheduled_tasks WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM initiative_preferences WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM user_relationships WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM media_metadata WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM conversations WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  return true;
}

// ---------- Conversations and messages ----------
function ensureConversation(userId, telegramChatId = null) {
  initDb();
  const user = getUserById(userId);
  if (!user) throw new Error('المستخدم غير موجود');
  let conversation;
  if (telegramChatId != null) {
    conversation = db.prepare("SELECT * FROM conversations WHERE user_id = ? AND telegram_chat_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1")
      .get(userId, telegramChatId);
  }
  if (!conversation) conversation = db.prepare("SELECT * FROM conversations WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(userId);
  if (conversation) return conversation;
  const info = db.prepare(`
    INSERT INTO conversations (user_id, telegram_chat_id, status, created_at, updated_at, last_message_at)
    VALUES (?, ?, 'active', ?, ?, ?)
  `).run(userId, telegramChatId, nowIso(), nowIso(), nowIso());
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(info.lastInsertRowid);
}

function listConversations(userId = null, limit = 100) {
  initDb();
  const safe = safeLimit(limit, 100, 1000);
  if (userId == null) return db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?').all(safe);
  return db.prepare('SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?').all(userId, safe);
}

function getConversationById(id) {
  initDb();
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) || null;
}

function updateConversation(id, fields = {}) {
  initDb();
  const allowed = ['title', 'status', 'telegram_chat_id', 'last_message_at'];
  const updates = [];
  const values = [];
  for (const field of allowed) {
    if (fields[field] !== undefined) {
      updates.push(`${field} = ?`);
      values.push(fields[field]);
    }
  }
  if (!updates.length) return false;
  updates.push('updated_at = ?');
  values.push(nowIso(), id);
  return db.prepare(`UPDATE conversations SET ${updates.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

function saveMessage(userId, role, text, messageType = 'text', telegramMessageId = null, metadata = {}) {
  initDb();
  const conversation = metadata.conversationId
    ? getConversationById(metadata.conversationId)
    : ensureConversation(userId, metadata.telegramChatId || null);
  const timestamp = metadata.createdAt || nowIso();
  const info = db.prepare(`
    INSERT INTO messages
      (user_id, role, text, message_type, telegram_message_id, conversation_id,
       processing_status, tool_name, result_summary, processing_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId, role, encryptValue(String(text ?? '').slice(0, 8000)), messageType, telegramMessageId,
    conversation ? conversation.id : null, metadata.processingStatus || 'received', metadata.toolName || null,
    metadata.resultSummary ? encryptValue(String(metadata.resultSummary).slice(0, 4000)) : null,
    metadata.processingError ? encryptValue(String(metadata.processingError).slice(0, 1000)) : null,
    timestamp, timestamp
  );
  if (conversation) db.prepare('UPDATE conversations SET last_message_at = ?, updated_at = ? WHERE id = ?').run(timestamp, nowIso(), conversation.id);
  return info.lastInsertRowid;
}

function hydrateMessage(message) {
  if (!message) return message;
  return {
    ...message,
    text: decryptValue(message.text),
    result_summary: message.result_summary ? decryptValue(message.result_summary) : message.result_summary,
    processing_error: message.processing_error ? decryptValue(message.processing_error) : message.processing_error,
  };
}

function getRecentMessages(userId, limit = 20) {
  initDb();
  return db.prepare('SELECT * FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, safeLimit(limit, 20, 1000)).reverse().map(hydrateMessage);
}

function getMessageById(messageId) {
  initDb();
  return hydrateMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) || null);
}

function getMessagesByConversation(conversationId, limit = 100) {
  initDb();
  return db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?')
    .all(conversationId, safeLimit(limit, 100, 1000)).reverse().map(hydrateMessage);
}

function searchMessages(userId, query, limit = 50) {
  initDb();
  const needle = String(query || '').trim().toLowerCase();
  return getRecentMessages(userId, 1000).filter((message) => (
    !needle || String(message.text || '').toLowerCase().includes(needle)
  )).slice(0, safeLimit(limit));
}

function updateMessageProcessing(messageId, fields = {}) {
  initDb();
  const allowed = ['processing_status', 'tool_name', 'result_summary', 'processing_error'];
  const updates = [];
  const values = [];
  for (const field of allowed) {
    if (fields[field] !== undefined) {
      updates.push(`${field} = ?`);
      values.push(field === 'result_summary' || field === 'processing_error' ? encryptValue(String(fields[field])) : fields[field]);
    }
  }
  if (!updates.length) return false;
  updates.push('updated_at = ?');
  values.push(nowIso(), messageId);
  return db.prepare(`UPDATE messages SET ${updates.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

function deleteMessage(messageId) {
  initDb();
  return db.prepare('DELETE FROM messages WHERE id = ?').run(messageId).changes > 0;
}

function getUnansweredMessages(userId, limit = 20) {
  initDb();
  return db.prepare(`
    SELECT * FROM messages WHERE user_id = ? AND role = 'user'
      AND processing_status IN ('received', 'processing', 'tool_pending')
    ORDER BY id DESC LIMIT ?
  `).all(userId, safeLimit(limit, 20, 100)).reverse().map(hydrateMessage);
}

function applyRetention(retention = {}) {
  initDb();
  const result = { messages: 0, media: 0 };
  const messageDays = retention.messageDays == null ? config.messageRetentionDays : retention.messageDays;
  const mediaDays = retention.mediaDays == null ? config.mediaRetentionDays : retention.mediaDays;
  if (messageDays > 0) {
    result.messages = db.prepare("DELETE FROM messages WHERE created_at < datetime('now', ?)").run(`-${Number(messageDays)} days`).changes;
  }
  if (mediaDays > 0) {
    result.media = db.prepare("DELETE FROM media_metadata WHERE retention_expires_at IS NOT NULL AND retention_expires_at < datetime('now')").run().changes;
    // Also remove rows whose configured retention window has elapsed.
    result.media += db.prepare("DELETE FROM media_metadata WHERE created_at < datetime('now', ?)").run(`-${Number(mediaDays)} days`).changes;
  }
  return result;
}

// ---------- Memory ----------
function saveMemory(userId, options = {}) {
  initDb();
  const {
    layer = 'long_term', category = 'fact', content, source = 'conversation', confidence = 0.8,
    isExplicit = true, needsReview = false, verified = false, userConsent = false,
    consentStatus = null, reviewStatus = null, eventDate = null, metadata = null,
    sourceRef = null, importBatchId = null,
  } = options;
  if (content == null || !String(content).trim()) throw new Error('محتوى الذاكرة مطلوب');
  const finalReviewStatus = reviewStatus || (needsReview ? 'pending' : 'not_required');
  const finalConsentStatus = consentStatus || (userConsent ? 'approved' : 'not_requested');
  const info = db.prepare(`
    INSERT INTO memory_items
      (user_id, layer, category, content, source, confidence, verified, is_explicit,
       needs_review, user_consent, consent_status, review_status, event_date, metadata_json,
       import_batch_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId, layer, category, encryptValue(String(content).slice(0, 2000)), source,
    Number(confidence) || 0.8, verified ? 1 : 0, isExplicit ? 1 : 0,
    needsReview || finalReviewStatus === 'pending' ? 1 : 0,
    userConsent ? 1 : 0, finalConsentStatus, finalReviewStatus, eventDate,
    metadata ? stringifyJson(metadata) : null, importBatchId, nowIso(), nowIso()
  );
  const memoryId = info.lastInsertRowid;
  if (sourceRef) addMemorySource(memoryId, userId, source, sourceRef);
  return memoryId;
}

function hydrateMemory(memory) {
  if (!memory) return memory;
  return { ...memory, content: decryptValue(memory.content), metadata: parseJson(memory.metadata_json, {}) };
}

function getMemories(userId, limit = 30, options = {}) {
  initDb();
  let sql = 'SELECT * FROM memory_items WHERE user_id = ?';
  const values = [userId];
  if (options.layer) { sql += ' AND layer = ?'; values.push(options.layer); }
  if (options.reviewStatus) { sql += ' AND review_status = ?'; values.push(options.reviewStatus); }
  if (options.excludeReviewPending) sql += " AND review_status <> 'pending'";
  if (options.category) { sql += ' AND category = ?'; values.push(options.category); }
  sql += ' ORDER BY updated_at DESC LIMIT ?';
  values.push(safeLimit(limit, 30, 1000));
  return db.prepare(sql).all(...values).map(hydrateMemory);
}

function getActiveMemories(userId, limit = 100) {
  initDb();
  return db.prepare(`
    SELECT * FROM memory_items WHERE user_id = ?
      AND review_status NOT IN ('pending', 'rejected', 'superseded')
      AND consent_status NOT IN ('pending', 'rejected')
    ORDER BY updated_at DESC LIMIT ?
  `).all(userId, safeLimit(limit, 100, 1000)).map(hydrateMemory);
}

function getMemoryById(memoryId) {
  initDb();
  return hydrateMemory(db.prepare('SELECT * FROM memory_items WHERE id = ?').get(memoryId) || null);
}

function searchMemories(userId, query, limit = 50) {
  initDb();
  const needle = String(query || '').trim().toLowerCase();
  return getMemories(userId, 1000).filter((memory) => (
    !needle || String(memory.content || '').toLowerCase().includes(needle)
  )).slice(0, safeLimit(limit));
}

function updateMemory(memoryId, fields = {}, actorId = null) {
  initDb();
  const allowed = [
    'layer', 'category', 'content', 'source', 'confidence', 'verified', 'is_explicit', 'needs_review',
    'user_consent', 'consent_status', 'review_status', 'event_date', 'metadata_json', 'import_batch_id', 'expires_at',
  ];
  const updates = [];
  const values = [];
  for (const field of allowed) {
    if (fields[field] !== undefined) {
      updates.push(`${field} = ?`);
      let value = fields[field];
      if (field === 'content') value = encryptValue(String(value).slice(0, 2000));
      if (field === 'metadata_json' && typeof value !== 'string') value = stringifyJson(value);
      values.push(value);
    }
  }
  if (!updates.length) return false;
  updates.push('updated_at = ?');
  values.push(nowIso(), memoryId);
  const result = db.prepare(`UPDATE memory_items SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  if (actorId != null) audit(actorId, 'memory.update', `memory_id=${memoryId}; fields=${Object.keys(fields).join(',')}`);
  return result.changes > 0;
}

function deleteMemory(memoryId) {
  initDb();
  db.prepare('DELETE FROM memory_sources WHERE memory_id = ?').run(memoryId);
  db.prepare('DELETE FROM memory_reviews WHERE memory_id = ?').run(memoryId);
  return db.prepare('DELETE FROM memory_items WHERE id = ?').run(memoryId).changes > 0;
}

function clearUserMemories(userId) {
  initDb();
  const ids = db.prepare('SELECT id FROM memory_items WHERE user_id = ?').all(userId).map((row) => row.id);
  for (const id of ids) deleteMemory(id);
  return ids.length;
}

function addMemorySource(memoryId, userId, sourceType, sourceRef, notes = null) {
  initDb();
  return db.prepare(`
    INSERT INTO memory_sources (memory_id, user_id, source_type, source_ref, notes)
    VALUES (?, ?, ?, ?, ?)
  `).run(memoryId, userId, sourceType, sourceRef || null, notes).lastInsertRowid;
}

function getMemorySources(memoryId) {
  initDb();
  return db.prepare('SELECT * FROM memory_sources WHERE memory_id = ? ORDER BY id DESC').all(memoryId);
}

function createMemoryReview(memoryId, userId, reason = null, reviewerId = null) {
  initDb();
  const existing = db.prepare("SELECT id FROM memory_reviews WHERE memory_id = ? AND status = 'pending'").get(memoryId);
  if (existing) return existing.id;
  return db.prepare(`
    INSERT INTO memory_reviews (memory_id, user_id, status, reviewer_id, reason)
    VALUES (?, ?, 'pending', ?, ?)
  `).run(memoryId, userId, reviewerId, reason).lastInsertRowid;
}

function reviewMemory(memoryId, status, reviewerId, reason = null) {
  initDb();
  if (!['approved', 'rejected'].includes(status)) throw new Error('حالة مراجعة غير صالحة');
  const memory = getMemoryById(memoryId);
  if (!memory) return false;
  const approved = status === 'approved';
  updateMemory(memoryId, {
    verified: approved ? 1 : 0,
    needs_review: 0,
    review_status: status,
    consent_status: approved && memory.consent_status === 'not_requested' ? 'admin_approved' : memory.consent_status,
    user_consent: approved && memory.consent_status === 'not_requested' ? 1 : memory.user_consent,
  });
  db.prepare(`
    UPDATE memory_reviews SET status = ?, reviewer_id = ?, reason = ?, reviewed_at = ?
    WHERE id = (SELECT id FROM memory_reviews WHERE memory_id = ? ORDER BY id DESC LIMIT 1)
  `).run(status, reviewerId, reason, nowIso(), memoryId);
  audit(reviewerId, `memory.${status}`, `memory_id=${memoryId}; success=1`);
  return true;
}

function setMemoryConsent(memoryId, consent, actorId = null) {
  initDb();
  const memory = getMemoryById(memoryId);
  if (!memory) return false;
  const approved = Boolean(consent);
  return updateMemory(memoryId, {
    user_consent: approved ? 1 : 0,
    consent_status: approved ? 'approved' : 'rejected',
  }, actorId);
}

function getMemoryReviews(userId = null, limit = 50) {
  initDb();
  const safe = safeLimit(limit);
  const rows = userId == null
    ? db.prepare('SELECT r.*, m.content, m.category, m.layer FROM memory_reviews r JOIN memory_items m ON m.id = r.memory_id ORDER BY r.id DESC LIMIT ?').all(safe)
    : db.prepare('SELECT r.*, m.content, m.category, m.layer FROM memory_reviews r JOIN memory_items m ON m.id = r.memory_id WHERE r.user_id = ? ORDER BY r.id DESC LIMIT ?').all(userId, safe);
  return rows.map((row) => ({ ...row, content: decryptValue(row.content) }));
}

// ---------- Relationships ----------
function listRelationshipCategories() {
  initDb();
  return db.prepare('SELECT * FROM relationship_categories ORDER BY key').all().map((row) => ({
    ...row,
    rules: parseJson(row.rules_json, {}),
    boundaries: parseJson(row.boundaries_json, []),
  }));
}

function saveRelationshipCategory(key, fields = {}) {
  initDb();
  if (!/^[A-Za-z][A-Za-z0-9_ -]{0,60}$/.test(String(key))) throw new Error('مفتاح التصنيف غير صالح');
  const allowed = ['name', 'name_ar', 'description', 'rules_json', 'familiarity_min', 'familiarity_max', 'communication_style', 'initiative_level', 'boundaries_json', 'is_active', 'is_preliminary'];
  const existing = db.prepare('SELECT * FROM relationship_categories WHERE key = ?').get(key);
  const values = {};
  for (const field of allowed) if (fields[field] !== undefined) values[field] = fields[field];
  if (values.rules_json && typeof values.rules_json !== 'string') values.rules_json = stringifyJson(values.rules_json);
  if (values.boundaries_json && typeof values.boundaries_json !== 'string') values.boundaries_json = stringifyJson(values.boundaries_json);
  if (existing) {
    const updates = Object.keys(values).map((field) => `${field} = ?`);
    if (updates.length) db.prepare(`UPDATE relationship_categories SET ${updates.join(', ')}, updated_at = ? WHERE key = ?`).run(...Object.values(values), nowIso(), key);
    else db.prepare('UPDATE relationship_categories SET updated_at = ? WHERE key = ?').run(nowIso(), key);
    return getRelationshipCategory(key);
  }
  db.prepare(`
    INSERT INTO relationship_categories
      (key, name, name_ar, description, rules_json, familiarity_min, familiarity_max, communication_style, initiative_level, boundaries_json, is_active, is_preliminary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(key, values.name || key, values.name_ar || null, values.description || null,
    values.rules_json || null, values.familiarity_min ?? 0, values.familiarity_max ?? 10,
    values.communication_style || null, values.initiative_level || 'medium', values.boundaries_json || null,
    values.is_active ?? 1, values.is_preliminary ?? 1);
  return getRelationshipCategory(key);
}

function getRelationshipCategory(key) {
  initDb();
  const row = db.prepare('SELECT * FROM relationship_categories WHERE key = ?').get(key);
  return row ? { ...row, rules: parseJson(row.rules_json, {}), boundaries: parseJson(row.boundaries_json, []) } : null;
}

function deleteRelationshipCategory(key) {
  initDb();
  const used = db.prepare('SELECT COUNT(*) AS c FROM users WHERE relationship = ?').get(key).c;
  if (used > 0) {
    db.prepare('UPDATE relationship_categories SET is_active = 0, updated_at = ? WHERE key = ?').run(nowIso(), key);
    return { deleted: false, deactivated: true, users: used };
  }
  return { deleted: db.prepare('DELETE FROM relationship_categories WHERE key = ?').run(key).changes > 0, deactivated: false };
}

function ensureRelationship(userId) {
  initDb();
  const user = getUserById(userId);
  if (!user) return null;
  let relationship = db.prepare('SELECT * FROM user_relationships WHERE user_id = ?').get(userId);
  if (!relationship) {
    db.prepare(`INSERT INTO user_relationships (user_id, category, familiarity, updated_at) VALUES (?, ?, ?, ?)`)
      .run(userId, user.relationship || 'Stranger', user.familiarity || 0, nowIso());
    relationship = db.prepare('SELECT * FROM user_relationships WHERE user_id = ?').get(userId);
  }
  return relationship;
}

function getRelationship(userId) {
  initDb();
  const user = getUserById(userId);
  if (!user) return null;
  const relationship = ensureRelationship(userId);
  return {
    ...relationship,
    category: relationship.category || user.relationship,
    familiarity: relationship.familiarity ?? user.familiarity,
    communication_style: relationship.communication_style || user.communication_style,
    shared_topics: parseJson(relationship.shared_topics_json || relationship.shared_topics || user.shared_topics, []),
    boundaries: parseJson(relationship.boundaries_json || relationship.boundaries || user.boundaries, []),
    admin_notes: relationship.admin_notes || user.admin_notes,
    preferred_language: user.preferred_language,
    preferred_dialect: user.preferred_dialect,
    message_length_preference: user.message_length_preference,
    humor_preference: user.humor_preference,
    preferred_communication_times: user.preferred_communication_times,
    proactive_consent: user.proactive_consent,
  };
}

function updateRelationship(userId, fields = {}, actorId = null) {
  initDb();
  ensureRelationship(userId);
  const allowed = ['category', 'familiarity', 'communication_style', 'shared_topics', 'boundaries', 'admin_notes'];
  const values = {};
  for (const field of allowed) if (fields[field] !== undefined) values[field] = fields[field];
  if (values.category !== undefined) {
    const category = getRelationshipCategory(values.category);
    if (!category || !category.is_active) throw new Error('تصنيف العلاقة غير متاح');
  }
  if (values.familiarity !== undefined) {
    const familiarity = Number(values.familiarity);
    if (!Number.isFinite(familiarity)) throw new Error('درجة الألفة غير صالحة');
    values.familiarity = Math.max(0, Math.min(10, Math.round(familiarity)));
  }
  const relationshipUpdates = [];
  const relationshipValues = [];
  const userUpdates = [];
  const userValues = [];
  for (const [field, value] of Object.entries(values)) {
    if (field === 'category') {
      relationshipUpdates.push('category = ?'); relationshipValues.push(value);
      userUpdates.push('relationship = ?'); userValues.push(value);
    } else if (field === 'familiarity') {
      relationshipUpdates.push('familiarity = ?'); relationshipValues.push(value);
      userUpdates.push('familiarity = ?'); userValues.push(value);
    } else if (field === 'communication_style') {
      relationshipUpdates.push('communication_style = ?'); relationshipValues.push(value);
      userUpdates.push('communication_style = ?'); userValues.push(value);
    } else if (field === 'admin_notes') {
      relationshipUpdates.push('admin_notes = ?'); relationshipValues.push(value);
      userUpdates.push('admin_notes = ?'); userValues.push(value);
    } else if (field === 'shared_topics' || field === 'boundaries') {
      const json = stringifyJson(value);
      relationshipUpdates.push(`${field}_json = ?`, `${field} = ?`);
      relationshipValues.push(json, json);
      userUpdates.push(`${field} = ?`); userValues.push(json);
    }
  }
  if (relationshipUpdates.length) {
    relationshipUpdates.push('updated_at = ?'); relationshipValues.push(nowIso(), userId);
    db.prepare(`UPDATE user_relationships SET ${relationshipUpdates.join(', ')} WHERE user_id = ?`).run(...relationshipValues);
  }
  if (userUpdates.length) {
    userUpdates.push('updated_at = ?'); userValues.push(nowIso(), getUserById(userId).telegram_id);
    db.prepare(`UPDATE users SET ${userUpdates.join(', ')} WHERE telegram_id = ?`).run(...userValues);
  }
  if (actorId != null) audit(actorId, 'relationship.update', `user_id=${userId}; fields=${Object.keys(values).join(',')}`);
  return getRelationship(userId);
}

function reassessRelationship(userId) {
  initDb();
  const relationship = getRelationship(userId);
  if (!relationship) return null;
  const events = db.prepare('SELECT type, COUNT(*) AS count FROM interaction_events WHERE user_id = ? GROUP BY type').all(userId);
  const messages = db.prepare('SELECT COUNT(*) AS count FROM messages WHERE user_id = ?').get(userId).count;
  const score = Math.max(0, Math.min(10, Math.round((messages / 20) + (relationship.familiarity || 0) / 2)));
  return { userId, current: relationship, suggestedFamiliarity: score, events, categoryChanged: false };
}

const AUTO_RELATIONSHIP_CATEGORIES = new Set([
  'Stranger', 'New Contact', 'Familiar Person', 'Friendly Contact', 'Close Friend',
]);

function categoryForFamiliarity(score) {
  if (score >= 7) return 'Close Friend';
  if (score >= 5) return 'Friendly Contact';
  if (score >= 3) return 'Familiar Person';
  if (score >= 1) return 'New Contact';
  return 'Stranger';
}

// Applies the reassessment suggestion conservatively: familiarity follows the
// interaction-based score, and the category only auto-progresses within the
// ordinary progression. Manual-only categories (Special Context,
// Uncomfortable Interaction, Restricted Contact) are never changed here.
function applyRelationshipReassessment(userId) {
  initDb();
  const result = reassessRelationship(userId);
  if (!result) return null;
  const current = result.current;
  const score = result.suggestedFamiliarity;
  const suggestedCategory = categoryForFamiliarity(score);
  const fields = { familiarity: score };
  if (AUTO_RELATIONSHIP_CATEGORIES.has(current.category) && suggestedCategory !== current.category) {
    fields.category = suggestedCategory;
  }
  const applied = fields.category !== undefined || score !== (current.familiarity || 0);
  if (applied) updateRelationship(userId, fields, null);
  return {
    ...result,
    applied,
    categoryChanged: fields.category !== undefined,
    suggestedCategory,
    familiarity: score,
  };
}

// ---------- Topics and interaction events ----------
function upsertTopic(userId, topic) {
  initDb();
  const key = String(topic.topicKey || topic.key || `topic-${Date.now()}`).slice(0, 100);
  const title = String(topic.title || key).slice(0, 200);
  const existing = db.prepare('SELECT * FROM conversation_topics WHERE user_id = ? AND topic_key = ?').get(userId, key);
  const conversation = topic.conversationId ? getConversationById(topic.conversationId) : ensureConversation(userId, topic.telegramChatId || null);
  if (existing) {
    db.prepare(`UPDATE conversation_topics SET title = ?, status = ?, conversation_id = ?, last_message_id = ?, updated_at = ? WHERE id = ?`)
      .run(title, topic.status || existing.status, conversation ? conversation.id : existing.conversation_id,
        topic.lastMessageId || existing.last_message_id, nowIso(), existing.id);
    return db.prepare('SELECT * FROM conversation_topics WHERE id = ?').get(existing.id);
  }
  const info = db.prepare(`
    INSERT INTO conversation_topics (user_id, conversation_id, topic_key, title, status, last_message_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(userId, conversation ? conversation.id : null, key, title, topic.status || 'open', topic.lastMessageId || null, nowIso(), nowIso());
  return db.prepare('SELECT * FROM conversation_topics WHERE id = ?').get(info.lastInsertRowid);
}

function getOpenTopics(userId, limit = 20) {
  initDb();
  return db.prepare("SELECT * FROM conversation_topics WHERE user_id = ? AND status = 'open' ORDER BY updated_at DESC LIMIT ?")
    .all(userId, safeLimit(limit, 20, 100));
}

function getTopics(userId, limit = 100) {
  initDb();
  return db.prepare('SELECT * FROM conversation_topics WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?')
    .all(userId, safeLimit(limit, 100, 500));
}

function closeTopic(topicId) {
  initDb();
  return db.prepare("UPDATE conversation_topics SET status = 'closed', updated_at = ? WHERE id = ?").run(nowIso(), topicId).changes > 0;
}

function recordInteractionEvent(userId, type, metadata = {}, createdAt = null) {
  initDb();
  return db.prepare('INSERT INTO interaction_events (user_id, type, metadata_json, created_at) VALUES (?, ?, ?, ?)')
    .run(userId, String(type).slice(0, 100), stringifyJson(metadata), createdAt || nowIso()).lastInsertRowid;
}

function getInteractionEvents(userId, limit = 100) {
  initDb();
  return db.prepare('SELECT * FROM interaction_events WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, safeLimit(limit, 100, 1000)).map((row) => ({ ...row, metadata: parseJson(row.metadata_json, {}) }));
}

// ---------- Initiative and scheduling ----------
function ensureInitiativePreferences(userId) {
  initDb();
  const user = getUserById(userId);
  if (!user) return null;
  let preferences = db.prepare('SELECT * FROM initiative_preferences WHERE user_id = ?').get(userId);
  if (!preferences) {
    db.prepare(`
      INSERT INTO initiative_preferences
        (user_id, enabled, proactive_consent, max_per_day, quiet_hours_start, quiet_hours_end, timezone, allowed_days_json, preferred_topics_json, level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, user.initiative_enabled || 0, user.proactive_consent || 0, user.initiative_max_per_day || 1,
      user.quiet_hours_start || '00:00', user.quiet_hours_end || '00:00', user.timezone || config.timezone,
      user.allowed_days || '[0,1,2,3,4,5,6]', user.preferred_topics || '[]', user.initiative_level || 'medium');
    preferences = db.prepare('SELECT * FROM initiative_preferences WHERE user_id = ?').get(userId);
  }
  return preferences;
}

function getInitiativePreferences(userId) {
  initDb();
  const preferences = ensureInitiativePreferences(userId);
  if (!preferences) return null;
  return {
    ...preferences,
    allowed_days: parseJson(preferences.allowed_days_json || preferences.allowed_days, [0, 1, 2, 3, 4, 5, 6]),
    preferred_topics: parseJson(preferences.preferred_topics_json || preferences.preferred_topics, []),
  };
}

function updateInitiativePreferences(userId, fields = {}, actorId = null) {
  initDb();
  ensureInitiativePreferences(userId);
  const allowed = ['enabled', 'proactive_consent', 'max_per_day', 'quiet_hours_start', 'quiet_hours_end', 'timezone', 'allowed_days', 'preferred_topics', 'level'];
  const values = {};
  for (const field of allowed) if (fields[field] !== undefined) values[field] = fields[field];
  for (const field of ['enabled', 'proactive_consent']) {
    if (values[field] !== undefined) values[field] = values[field] ? 1 : 0;
  }
  if (values.max_per_day !== undefined) values.max_per_day = Math.max(1, Math.min(10, Math.round(Number(values.max_per_day) || 1)));
  if (values.level !== undefined && !['low', 'medium', 'high'].includes(values.level)) throw new Error('مستوى المبادرة غير صالح');
  for (const field of ['quiet_hours_start', 'quiet_hours_end']) {
    if (values[field] !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(values[field])) throw new Error('ساعات الهدوء غير صالحة');
  }
  if (values.timezone !== undefined) {
    try { new Intl.DateTimeFormat('en', { timeZone: values.timezone }).format(); } catch (e) { throw new Error('المنطقة الزمنية غير صالحة'); }
  }
  if (values.allowed_days !== undefined) {
    if (!Array.isArray(values.allowed_days) || values.allowed_days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('الأيام المسموحة غير صالحة');
    values.allowed_days = stringifyJson(values.allowed_days);
  }
  if (values.preferred_topics !== undefined) {
    if (!Array.isArray(values.preferred_topics)) throw new Error('المواضيع المفضلة غير صالحة');
    values.preferred_topics = stringifyJson(values.preferred_topics);
  }
  const updates = [];
  const params = [];
  for (const [field, value] of Object.entries(values)) {
    if (field === 'allowed_days' || field === 'preferred_topics') {
      updates.push(`${field}_json = ?`, `${field} = ?`); params.push(value, value);
    } else {
      updates.push(`${field} = ?`); params.push(value);
    }
  }
  if (updates.length) {
    updates.push('updated_at = ?'); params.push(nowIso(), userId);
    db.prepare(`UPDATE initiative_preferences SET ${updates.join(', ')} WHERE user_id = ?`).run(...params);
  }
  const userFields = {
    enabled: 'initiative_enabled', proactive_consent: 'proactive_consent', max_per_day: 'initiative_max_per_day',
    quiet_hours_start: 'quiet_hours_start', quiet_hours_end: 'quiet_hours_end', timezone: 'timezone',
    allowed_days: 'allowed_days', preferred_topics: 'preferred_topics', level: 'initiative_level',
  };
  for (const [field, userField] of Object.entries(userFields)) {
    if (values[field] !== undefined) updateUserField(getUserById(userId).telegram_id, userField, values[field]);
  }
  if (actorId != null) audit(actorId, 'initiative.update', `user_id=${userId}; fields=${Object.keys(values).join(',')}`);
  return getInitiativePreferences(userId);
}

function countProactiveToday(userId, date = new Date()) {
  initDb();
  const day = date.toISOString().slice(0, 10);
  return db.prepare("SELECT COUNT(*) AS c FROM interaction_events WHERE user_id = ? AND type = 'proactive' AND created_at >= ?")
    .get(userId, `${day}T00:00:00.000Z`).c;
}

function recordProactiveMessage(userId, taskId = null, createdAt = null, metadata = {}) {
  initDb();
  const id = recordInteractionEvent(userId, 'proactive', { ...metadata, taskId }, createdAt);
  const user = getUserById(userId);
  if (user) updateUserField(user.telegram_id, 'last_topic', getOpenTopics(userId, 1)[0]?.title || null);
  return id;
}

function getScheduledTasks(userId = null, limit = 100) {
  initDb();
  const safe = safeLimit(limit, 100, 1000);
  if (userId == null) return db.prepare('SELECT * FROM scheduled_tasks ORDER BY scheduled_for ASC LIMIT ?').all(safe);
  return db.prepare('SELECT * FROM scheduled_tasks WHERE user_id = ? ORDER BY scheduled_for ASC LIMIT ?').all(userId, safe);
}

function createScheduledTask(userId, type, payload = {}, scheduledFor) {
  initDb();
  if (!scheduledFor || Number.isNaN(Date.parse(scheduledFor))) throw new Error('موعد المهمة غير صالح');
  return db.prepare(`
    INSERT INTO scheduled_tasks (user_id, type, payload_json, payload, status, scheduled_for, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
  `).run(userId, String(type).slice(0, 100), stringifyJson(payload), stringifyJson(payload), scheduledFor, nowIso(), nowIso()).lastInsertRowid;
}

function updateScheduledTask(id, fields = {}) {
  initDb();
  const allowed = ['status', 'scheduled_for', 'payload_json', 'payload'];
  const updates = [];
  const values = [];
  for (const field of allowed) if (fields[field] !== undefined) {
    updates.push(`${field} = ?`); values.push(field.startsWith('payload') && typeof fields[field] !== 'string' ? stringifyJson(fields[field]) : fields[field]);
  }
  if (!updates.length) return false;
  updates.push('updated_at = ?'); values.push(nowIso(), id);
  return db.prepare(`UPDATE scheduled_tasks SET ${updates.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

// ---------- Provider keys, tools, admins and prompt versions ----------
function hashApiKey(key) { return crypto.createHash('sha256').update(String(key)).digest('hex'); }

function addApiKeyMetadata(provider, label, key) {
  initDb();
  if (!String(key || '').trim()) throw new Error('مفتاح API مطلوب');
  if (!config.dataEncryptionKey) throw new Error('DATA_ENCRYPTION_KEY مطلوب لتشفير مفاتيح API قبل الحفظ');
  const hash = hashApiKey(key);
  const encrypted = require('./security').encryptText(String(key));
  const existing = db.prepare('SELECT id FROM api_key_metadata WHERE key_hash = ?').get(hash);
  if (existing) {
    db.prepare('UPDATE api_key_metadata SET provider = ?, key_label = ?, encrypted_key = ?, enabled = 1 WHERE id = ?')
      .run(provider, String(label || 'key').slice(0, 100), encrypted, existing.id);
    return existing.id;
  }
  const info = db.prepare('INSERT INTO api_key_metadata (provider, key_label, key_hash, encrypted_key, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(provider, String(label || 'key').slice(0, 100), hash, encrypted);
  return info.lastInsertRowid;
}

function listApiKeyMetadata(provider = null) {
  initDb();
  const rows = provider
    ? db.prepare('SELECT * FROM api_key_metadata WHERE provider = ? ORDER BY id').all(provider)
    : db.prepare('SELECT * FROM api_key_metadata ORDER BY id').all();
  return rows.map((row) => {
    const safe = { ...row, key_hash: `[hash:${String(row.key_hash).slice(0, 12)}...]` };
    delete safe.encrypted_key;
    return safe;
  });
}

function setApiKeyEnabled(id, enabled) {
  initDb();
  return db.prepare('UPDATE api_key_metadata SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
}

function deleteApiKeyMetadata(id) {
  initDb();
  return db.prepare('DELETE FROM api_key_metadata WHERE id = ?').run(id).changes > 0;
}

function getApiKeySecret(id) {
  initDb();
  const row = db.prepare('SELECT * FROM api_key_metadata WHERE id = ? AND enabled = 1').get(id);
  if (!row || !row.encrypted_key) return null;
  return require('./security').decryptText(row.encrypted_key);
}

function markApiKeyUsed(id) {
  initDb();
  db.prepare('UPDATE api_key_metadata SET last_used_at = ? WHERE id = ?').run(nowIso(), id);
}

function getApiKeyByHash(hash) {
  initDb();
  return db.prepare('SELECT * FROM api_key_metadata WHERE key_hash = ? AND enabled = 1').get(hash) || null;
}

function saveToolRegistry(name, definition = {}) {
  initDb();
  const safeDefinition = { ...definition };
  delete safeDefinition.run;
  delete safeDefinition.validateInput;
  delete safeDefinition.validateResult;
  return db.prepare(`INSERT INTO tool_registry (name, definition_json, enabled, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET definition_json = excluded.definition_json, enabled = excluded.enabled, updated_at = excluded.updated_at`)
    .run(name, stringifyJson(safeDefinition), definition.enabled ? 1 : 0, nowIso()).changes > 0;
}

function listToolRegistry() {
  initDb();
  return db.prepare('SELECT * FROM tool_registry ORDER BY name').all().map((row) => ({ ...row, definition: parseJson(row.definition_json, {}) }));
}

function logToolExecution(toolName, actorId, status, metadata = {}) {
  initDb();
  return db.prepare(`INSERT INTO tool_executions (tool_name, actor_id, status, input_metadata_json, result_metadata_json, error)
    VALUES (?, ?, ?, ?, ?, ?)`).run(toolName, actorId, status, stringifyJson(metadata.input || {}), stringifyJson(metadata.result || {}), metadata.error || null).lastInsertRowid;
}

function getToolExecutions(toolName = null, limit = 100) {
  initDb();
  const safe = safeLimit(limit);
  return toolName
    ? db.prepare('SELECT * FROM tool_executions WHERE tool_name = ? ORDER BY id DESC LIMIT ?').all(toolName, safe)
    : db.prepare('SELECT * FROM tool_executions ORDER BY id DESC LIMIT ?').all(safe);
}

function addAdminUser(telegramId, role = 'admin') {
  initDb();
  return db.prepare(`INSERT INTO admin_users (telegram_id, role, enabled) VALUES (?, ?, 1)
    ON CONFLICT(telegram_id) DO UPDATE SET role = excluded.role, enabled = 1`).run(telegramId, role).lastInsertRowid;
}

function setAdminUserEnabled(telegramId, enabled) {
  initDb();
  return db.prepare('UPDATE admin_users SET enabled = ? WHERE telegram_id = ?').run(enabled ? 1 : 0, telegramId).changes > 0;
}

function listAdminUsers() {
  initDb();
  return db.prepare('SELECT * FROM admin_users ORDER BY id').all();
}

function isAdminUser(telegramId) {
  initDb();
  if (config.adminIds.includes(Number(telegramId))) return true;
  const row = db.prepare('SELECT id FROM admin_users WHERE telegram_id = ? AND enabled = 1').get(telegramId);
  return Boolean(row);
}

function savePromptVersion(name, version, content, createdBy = null) {
  initDb();
  const json = typeof content === 'string' ? content : stringifyJson(content);
  db.prepare(`INSERT INTO prompt_versions (name, version, content_json, is_active, created_by, created_at)
    VALUES (?, ?, ?, 0, ?, ?)
    ON CONFLICT(name, version) DO UPDATE SET content_json = excluded.content_json, created_by = excluded.created_by`)
    .run(name, String(version), json, createdBy, nowIso());
  return db.prepare('SELECT * FROM prompt_versions WHERE name = ? AND version = ?').get(name, String(version));
}

function getPromptVersions(name = null) {
  initDb();
  return name
    ? db.prepare('SELECT * FROM prompt_versions WHERE name = ? ORDER BY id DESC').all(name)
    : db.prepare('SELECT * FROM prompt_versions ORDER BY id DESC').all();
}

function setActivePromptVersion(id, active = true) {
  initDb();
  const row = db.prepare('SELECT * FROM prompt_versions WHERE id = ?').get(id);
  if (!row) return false;
  if (active) db.prepare('UPDATE prompt_versions SET is_active = 0 WHERE name = ?').run(row.name);
  db.prepare('UPDATE prompt_versions SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id);
  return true;
}

function getActivePromptVersion(name) {
  initDb();
  const row = db.prepare('SELECT * FROM prompt_versions WHERE name = ? AND is_active = 1 ORDER BY id DESC LIMIT 1').get(name);
  return row ? { ...row, content: parseJson(row.content_json, row.content_json) } : null;
}

// ---------- Media metadata ----------
function saveMediaMetadata(userId, messageId, metadata = {}) {
  initDb();
  const mediaType = metadata.mediaType || metadata.kind || 'unknown';
  return db.prepare(`INSERT INTO media_metadata (user_id, message_id, media_type, mime_type, size, storage_ref, retention_expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id, media_type) DO UPDATE SET mime_type = excluded.mime_type, size = excluded.size, storage_ref = excluded.storage_ref, retention_expires_at = excluded.retention_expires_at`)
    .run(userId, messageId, mediaType, metadata.mimeType || null, metadata.size || null, metadata.storageRef || null, metadata.retentionExpiresAt || null);
}

function getMediaMetadata(userId, messageId = null) {
  initDb();
  return messageId == null
    ? db.prepare('SELECT * FROM media_metadata WHERE user_id = ? ORDER BY id DESC').all(userId)
    : db.prepare('SELECT * FROM media_metadata WHERE user_id = ? AND message_id = ?').all(userId, messageId);
}

function deleteMediaMetadata(id) {
  initDb();
  return db.prepare('DELETE FROM media_metadata WHERE id = ?').run(id).changes > 0;
}

// ---------- Conversation imports ----------
function createImportBatch(batchId, userId, summary, createdBy = null) {
  initDb();
  db.prepare(`INSERT INTO import_batches (batch_id, user_id, status, summary_json, created_by, created_at)
    VALUES (?, ?, 'draft', ?, ?, ?)`).run(batchId, userId, stringifyJson(summary), createdBy, nowIso());
  return getImportBatch(batchId);
}

function getImportBatch(batchId) {
  initDb();
  const row = db.prepare('SELECT * FROM import_batches WHERE batch_id = ?').get(batchId);
  return row ? { ...row, summary: parseJson(row.summary_json, {}) } : null;
}

function updateImportBatch(batchId, fields = {}) {
  initDb();
  const allowed = ['status', 'user_id', 'summary_json', 'reviewed_at'];
  const updates = [];
  const values = [];
  for (const field of allowed) if (fields[field] !== undefined) {
    updates.push(`${field} = ?`);
    values.push(field === 'summary_json' && typeof fields[field] !== 'string' ? stringifyJson(fields[field]) : fields[field]);
  }
  if (!updates.length) return false;
  values.push(batchId);
  return db.prepare(`UPDATE import_batches SET ${updates.join(', ')} WHERE batch_id = ?`).run(...values).changes > 0;
}

// ---------- Usage, audit, settings and statistics ----------
function safeTokenCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function logApiUsage({ model, keyIndex, success, error, keyHash = null, userId = null, provider = 'gemini', promptTokens = 0, completionTokens = 0, totalTokens = 0 }) {
  initDb();
  const prompt = safeTokenCount(promptTokens);
  const completion = safeTokenCount(completionTokens);
  const total = safeTokenCount(totalTokens) || (prompt + completion);
  db.prepare('INSERT INTO api_usage (provider, model, key_index, key_hash, user_id, success, error, prompt_tokens, completion_tokens, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(provider, model || null, keyIndex ?? null, keyHash, userId, success ? 1 : 0, error ? String(error).slice(0, 500) : null, prompt, completion, total);
}

function countApiUsageTokensToday(userId = null) {
  initDb();
  if (userId != null) return db.prepare("SELECT COALESCE(SUM(total_tokens), 0) AS t FROM api_usage WHERE user_id = ? AND date(created_at) = date('now')").get(userId).t;
  return db.prepare("SELECT COALESCE(SUM(total_tokens), 0) AS t FROM api_usage WHERE date(created_at) = date('now')").get().t;
}

function countApiUsageToday(userId = null) {
  initDb();
  if (userId != null) return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE user_id = ? AND date(created_at) = date('now')").get(userId).c;
  return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE date(created_at) = date('now')").get().c;
}

function countApiUsageLastMinute(userId = null) {
  initDb();
  if (userId != null) return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE user_id = ? AND created_at >= datetime('now', '-1 minute')").get(userId).c;
  return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE created_at >= datetime('now', '-1 minute')").get().c;
}

function countApiUsageMonth(userId = null) {
  initDb();
  if (userId != null) return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE user_id = ? AND strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')").get(userId).c;
  return db.prepare("SELECT COUNT(*) AS c FROM api_usage WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')").get().c;
}

function audit(adminId, action, details = '', success = true, extra = {}) {
  initDb();
  const redact = (value) => (value == null ? null : require('./security').redactSensitive(String(value)).slice(0, 500));
  const safeDetails = require('./security').redactSensitive(String(details || '')).slice(0, 1000);
  return db.prepare('INSERT INTO admin_audit (admin_id, action, details, success, previous_value, new_value) VALUES (?, ?, ?, ?, ?, ?)')
    .run(adminId == null ? 0 : Number(adminId), String(action).slice(0, 100), safeDetails, success ? 1 : 0,
      redact(extra.previousValue), redact(extra.newValue)).lastInsertRowid;
}

function isIntakePaused() {
  initDb();
  return getSetting('system.intake_paused', 'false') === 'true';
}

function setIntakePaused(paused, adminId = null) {
  initDb();
  const previous = isIntakePaused();
  const next = Boolean(paused);
  setSetting('system.intake_paused', next ? 'true' : 'false');
  if (adminId != null) {
    audit(adminId, next ? 'system.intake_pause' : 'system.intake_resume',
      `intake_paused=${next}`, true, { previousValue: String(previous), newValue: String(next) });
  }
  return next;
}

function getUserMessages(userId, limit = 200) {
  initDb();
  return db.prepare("SELECT * FROM messages WHERE user_id = ? AND role = 'user' ORDER BY id DESC LIMIT ?")
    .all(userId, safeLimit(limit, 200, 5000))
    .map((row) => ({ ...row, text: decryptValue(row.text) }));
}

function getRecentAudit(limit = 20) {
  initDb();
  return db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?').all(safeLimit(limit, 20, 500));
}

function getSetting(key, fallback = null) {
  initDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  initDb();
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

function logToolUsage({ toolName, actorId = null, status, durationMs = 0, error = null, resultType = null }) {
  initDb();
  db.prepare(`INSERT INTO tool_usage (tool_name, actor_id, status, duration_ms, error, result_type) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(String(toolName).slice(0, 100), actorId == null ? null : Number(actorId), String(status).slice(0, 50),
      Math.max(0, Math.floor(Number(durationMs) || 0)), error ? String(error).slice(0, 500) : null, resultType ? String(resultType).slice(0, 100) : null);
}

function getToolUsage(toolName = null, limit = 50) {
  initDb();
  const safe = safeLimit(limit);
  return toolName
    ? db.prepare('SELECT * FROM tool_usage WHERE tool_name = ? ORDER BY id DESC LIMIT ?').all(String(toolName), safe)
    : db.prepare('SELECT * FROM tool_usage ORDER BY id DESC LIMIT ?').all(safe);
}

function getToolUsageStats() {
  initDb();
  return db.prepare(`SELECT tool_name, COUNT(*) AS executions,
    SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
    SUM(CASE WHEN status <> 'success' THEN 1 ELSE 0 END) AS failures FROM tool_usage GROUP BY tool_name`).all();
}

function getStats() {
  initDb();
  const scalar = (sql) => db.prepare(sql).get().c;
  const users = scalar('SELECT COUNT(*) AS c FROM users');
  const pending = scalar("SELECT COUNT(*) AS c FROM users WHERE status = 'PENDING'");
  const messages = scalar('SELECT COUNT(*) AS c FROM messages');
  const memories = scalar('SELECT COUNT(*) AS c FROM memory_items');
  const conversations = scalar('SELECT COUNT(*) AS c FROM conversations');
  const errors = scalar("SELECT COUNT(*) AS c FROM messages WHERE processing_status IN ('error', 'answered_with_error', 'tool_error')");
  const scheduled = scalar("SELECT COUNT(*) AS c FROM scheduled_tasks WHERE status = 'pending'");
  return { users, pending, messages, memories, conversations, errors, scheduled, apiToday: countApiUsageToday() };
}

function getDatabaseHealth() {
  initDb();
  return { ok: db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', stats: getStats() };
}

function createBackup() {
  initDb();
  if (!config.dataEncryptionKey) throw new Error('DATA_ENCRYPTION_KEY مطلوب قبل إنشاء نسخة احتياطية');
  fs.mkdirSync(config.backupsDir, { recursive: true, mode: 0o700 });
  const filename = `project-l-${new Date().toISOString().replace(/[:.]/g, '-')}.db`;
  const destination = path.join(config.backupsDir, filename);
  const escaped = destination.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  fs.chmodSync(destination, 0o600);
  audit(0, 'backup.create', `file=${filename}`);
  return destination;
}

function restoreBackup(filename) {
  initDb();
  if (!config.dataEncryptionKey) throw new Error('DATA_ENCRYPTION_KEY مطلوب قبل استعادة نسخة');
  const base = path.basename(String(filename || ''));
  if (!base || base !== String(filename || '')) throw new Error('اسم الملف غير صالح');
  const source = path.join(config.backupsDir, base);
  if (!fs.existsSync(source)) throw new Error('النسخة الاحتياطية غير موجودة');
  const destination = path.join(path.dirname(config.databasePath), `project-l-restored-${Date.now()}.db`);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o600);
  const restored = new DatabaseSync(destination);
  try {
    const check = restored.prepare('PRAGMA integrity_check').get();
    if (check.integrity_check !== 'ok') throw new Error('فشل فحص النسخة المستعادة');
  } finally { restored.close(); }
  return destination;
}

// ---------- LAYAN 2.0: LRS (relationship familiarity state) ----------
function ensureLrsState(userId) {
  initDb();
  const user = getUserById(userId);
  if (!user) return null;
  let state = db.prepare('SELECT * FROM lrs_state WHERE user_id = ?').get(userId);
  if (!state) {
    db.prepare(`INSERT INTO lrs_state (user_id, relationship_level, interaction_count, meaningful_interaction_count, active_days, context_confidence, style_preferences_json, initiative_preference, last_interaction_at, updated_at)
      VALUES (?, 1, 0, 0, 0, 0, '{}', 'unknown', NULL, ?)`).run(userId, nowIso());
    state = db.prepare('SELECT * FROM lrs_state WHERE user_id = ?').get(userId);
  }
  return state;
}

function getLrsState(userId) {
  initDb();
  const state = ensureLrsState(userId);
  if (!state) return null;
  return { ...state, style_preferences: parseJson(state.style_preferences_json, {}) };
}

function updateLrsState(userId, fields = {}) {
  initDb();
  ensureLrsState(userId);
  const allowed = ['relationship_level', 'interaction_count', 'meaningful_interaction_count', 'active_days', 'context_confidence', 'style_preferences', 'initiative_preference', 'last_interaction_at'];
  const updates = [];
  const values = [];
  for (const field of allowed) {
    if (fields[field] === undefined) continue;
    if (field === 'relationship_level') {
      const level = Math.max(1, Math.min(8, Math.round(Number(fields[field]) || 1)));
      updates.push('relationship_level = ?'); values.push(level);
    } else if (field === 'style_preferences') {
      updates.push('style_preferences_json = ?'); values.push(stringifyJson(fields[field]));
    } else if (field === 'interaction_count' || field === 'meaningful_interaction_count' || field === 'active_days') {
      updates.push(`${field} = ?`); values.push(Math.max(0, Math.round(Number(fields[field]) || 0)));
    } else if (field === 'context_confidence') {
      updates.push('context_confidence = ?'); values.push(Math.max(0, Math.min(1, Number(fields[field]) || 0)));
    } else {
      updates.push(`${field} = ?`); values.push(fields[field] == null ? null : String(fields[field]));
    }
  }
  if (!updates.length) return getLrsState(userId);
  updates.push('updated_at = ?'); values.push(nowIso(), userId);
  db.prepare(`UPDATE lrs_state SET ${updates.join(', ')} WHERE user_id = ?`).run(...values);
  return getLrsState(userId);
}

function recordLrsInteraction(userId, { meaningful = false, at = null } = {}) {
  initDb();
  const state = ensureLrsState(userId);
  if (!state) return null;
  const when = at || nowIso();
  const last = state.last_interaction_at ? new Date(state.last_interaction_at) : null;
  let activeDays = state.active_days || 0;
  if (last && !Number.isNaN(last.getTime())) {
    const dayMs = 24 * 60 * 60 * 1000;
    const currentDay = new Date(when);
    const diffDays = Math.floor((Date.UTC(currentDay.getUTCFullYear(), currentDay.getUTCMonth(), currentDay.getUTCDate())) -
      Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), last.getUTCDate())) / dayMs;
    if (diffDays >= 1) activeDays += 1; // a new active day; inactivity is never penalized
  } else if (!last) {
    activeDays = Math.max(activeDays, 1);
  }
  return updateLrsState(userId, {
    interaction_count: (state.interaction_count || 0) + 1,
    meaningful_interaction_count: (state.meaningful_interaction_count || 0) + (meaningful ? 1 : 0),
    active_days: activeDays,
    last_interaction_at: when,
  });
}

// ---------- LAYAN 2.0: Character lore proposals ----------
function createLoreProposal({ proposalId, category, subject = null, value, name = null, proposedBy = null, notes = null }) {
  initDb();
  const id = String(proposalId || `lore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  db.prepare(`INSERT INTO lore_proposals (proposal_id, category, subject, value, name, status, proposed_by, notes, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(id, String(category || 'general').slice(0, 60), subject ? String(subject).slice(0, 100) : null,
      String(value).slice(0, 2000), name ? String(name).slice(0, 100) : null,
      proposedBy == null ? null : Number(proposedBy), notes ? String(notes).slice(0, 500) : null, nowIso());
  return getLoreProposal(id);
}

function getLoreProposal(proposalId) {
  initDb();
  return db.prepare('SELECT * FROM lore_proposals WHERE proposal_id = ?').get(String(proposalId)) || null;
}

function listLoreProposals(status = null) {
  initDb();
  return status
    ? db.prepare('SELECT * FROM lore_proposals WHERE status = ? ORDER BY id DESC').all(String(status))
    : db.prepare('SELECT * FROM lore_proposals ORDER BY id DESC').all();
}

function decideLoreProposal(proposalId, status, decidedBy, notes = null) {
  initDb();
  if (!['approved', 'rejected'].includes(status)) throw new Error('حالة اقتراح lore غير صالحة');
  const proposal = getLoreProposal(proposalId);
  if (!proposal) return null;
  db.prepare(`UPDATE lore_proposals SET status = ?, decided_by = ?, decided_at = ?, notes = COALESCE(?, notes) WHERE proposal_id = ?`)
    .run(status, Number(decidedBy), nowIso(), notes ? String(notes).slice(0, 500) : null, String(proposalId));
  return getLoreProposal(proposalId);
}

function closeDb() {
  if (db) { db.close(); db = null; }
}

module.exports = {
  initDb,
  getUserByTelegramId, getUserById, listUsers, listUsersPage, countUsers, countRecentActiveChats, searchUsers, listPendingUsers, upsertUser, createUser,
  setUserStatus, updateUserField, incrementMessageCount, deleteUser,
  ensureConversation, listConversations, getConversationById, updateConversation,
  saveMessage, getRecentMessages, getMessageById, getMessagesByConversation, searchMessages,
  updateMessageProcessing, deleteMessage, getUnansweredMessages, applyRetention,
  saveMemory, getMemories, getActiveMemories, getMemoryById, searchMemories, updateMemory, deleteMemory,
  clearUserMemories, addMemorySource, getMemorySources, createMemoryReview, reviewMemory, setMemoryConsent, getMemoryReviews,
  listRelationshipCategories, saveRelationshipCategory, getRelationshipCategory, deleteRelationshipCategory,
  ensureRelationship, getRelationship, updateRelationship, reassessRelationship, applyRelationshipReassessment, categoryForFamiliarity,
  upsertTopic, getOpenTopics, getTopics, closeTopic, recordInteractionEvent, getInteractionEvents,
  ensureInitiativePreferences, getInitiativePreferences, updateInitiativePreferences,
  countProactiveToday, recordProactiveMessage, getScheduledTasks, createScheduledTask, updateScheduledTask,
  hashApiKey, addApiKeyMetadata, listApiKeyMetadata, setApiKeyEnabled, deleteApiKeyMetadata, getApiKeyByHash, getApiKeySecret, markApiKeyUsed,
  saveToolRegistry, listToolRegistry, logToolExecution, getToolExecutions,
  addAdminUser, setAdminUserEnabled, listAdminUsers, isAdminUser,
  savePromptVersion, getPromptVersions, setActivePromptVersion, getActivePromptVersion,
  saveMediaMetadata, getMediaMetadata, deleteMediaMetadata,
  createImportBatch, getImportBatch, updateImportBatch,
  logApiUsage, countApiUsageToday, countApiUsageLastMinute, countApiUsageMonth, countApiUsageTokensToday,
  audit, getRecentAudit, getSetting, setSetting, isIntakePaused, setIntakePaused, getUserMessages,
  logToolUsage, getToolUsage, getToolUsageStats, getStats, getDatabaseHealth, createBackup, restoreBackup, closeDb,
  ensureLrsState, getLrsState, updateLrsState, recordLrsInteraction,
  createLoreProposal, getLoreProposal, listLoreProposals, decideLoreProposal,
};
