'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-deploy-'));
const legacyDbPath = path.join(tempDir, 'legacy.db');
process.env.DATABASE_PATH = legacyDbPath;
process.env.LOG_TO_FILE = 'false';
process.env.ADMIN_IDS = '999';
process.env.ADMIN_BOT_TOKEN = 'fake-admin-token-for-preflight-test';
process.env.DATA_ENCRYPTION_KEY = 'fake-encryption-key-for-preflight-test-0123456789';
process.env.REQUIRE_APPROVAL = 'true';

// Fixture: مخطط قاعدة قديم (أعمدة Phase1 الأولى فقط) مع بيانات حقيقية.
// يُبنى قبل تحميل src/db حتى تفتحه طبقة الترحيل الحالية كقاعدة موجودة.
function createLegacyDatabase() {
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(legacyDbPath);
  legacy.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER UNIQUE NOT NULL,
      username TEXT,
      display_name TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT
    );
    CREATE TABLE memory_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    INSERT INTO users (telegram_id, username, display_name, status)
      VALUES (7001, 'legacy', 'Legacy User', 'APPROVED');
    INSERT INTO messages (user_id, role, text) VALUES (1, 'user', 'legacy hello');
    INSERT INTO memory_items (user_id, content) VALUES (1, 'legacy memory fact');
  `);
  legacy.close();
}

createLegacyDatabase();

const db = require('../src/db');
const preflight = require('../scripts/preflight');

test('deployment smoke: legacy migration and preflight', async (t) => {
  await t.test('opens a legacy database, adds new columns, and preserves rows', () => {
    db.initDb();
    const user = db.getUserByTelegramId(7001);
    assert.equal(user.status, 'APPROVED');
    assert.equal(user.display_name, 'Legacy User');
    // أعمدة أُضيفت بالترحيل بقيم افتراضية آمنة بدل فقدان الصف القديم.
    assert.equal(user.proactive_consent, 0);
    assert.equal(user.initiative_max_per_day, 1);
    assert.ok('timezone' in user);

    assert.deepEqual(
      db.getRecentMessages(user.id, 10).map((message) => message.text),
      ['legacy hello'],
    );
    assert.equal(
      db.getMemories(user.id, 10).some((item) => item.content === 'legacy memory fact'),
      true,
    );
    assert.equal(db.getDatabaseHealth().ok, true);

    // الكتابة بالأعمدة الجديدة تعمل بعد الترحيل، وإعادة الفتح آمنة (idempotent).
    const messageId = db.saveMessage(user.id, 'assistant', 'after migration', 'text', 42, {
      processingStatus: 'answered',
    });
    assert.ok(messageId > 0);
    db.initDb();
    assert.equal(db.getUserByTelegramId(7001).id, user.id);
  });

  await t.test('preflight reports checks without leaking secret values', () => {
    assert.deepEqual(preflight.parseNodeVersion('v25.9.0'), [25, 9, 0]);
    assert.deepEqual(preflight.parseNodeVersion('v22.22.3'), [22, 22, 3]);
    assert.equal(preflight.parseNodeVersion('not-a-version'), null);
    assert.equal(preflight.compareVersions([25, 9, 0], [25, 9, 0]), 0);
    assert.equal(preflight.compareVersions([22, 4, 0], [22, 5, 0]), -1);

    const result = preflight.runChecks();
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.equal(Array.isArray(result.warnings), true);
    assert.equal(
      result.info.some((line) => line.includes('ملف قاعدة البيانات موجود وترويسته سليمة')),
      true,
    );

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('fake-admin-token-for-preflight-test'), false);
    assert.equal(serialized.includes('fake-encryption-key-for-preflight-test'), false);
  });
});
