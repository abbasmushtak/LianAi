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
const scheduler = require('../src/scheduler');
const { config } = require('../src/config');
const openaiCompatible = require('../src/openaiCompatibleProvider');
const providerRouter = require('../src/providerRouter');
const gemini = require('../src/gemini');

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

  await t.test('owner-approved defaults: Arabic relationship labels and no default quiet hours', () => {
    const categories = db.listRelationshipCategories();
    assert.equal(categories.length, 8);
    assert.equal(categories.every((c) => c.name_ar && c.name_ar.trim()), true);
    assert.equal(categories.find((c) => c.key === 'Stranger').name_ar, 'غريب');
    assert.equal(categories.find((c) => c.key === 'Close Friend').name_ar, 'صديق مقرب');

    const legacyUser = db.getUserByTelegramId(7001);
    const preferences = db.getInitiativePreferences(legacyUser.id);
    assert.equal(preferences.quiet_hours_start, '00:00');
    assert.equal(preferences.quiet_hours_end, '00:00');
    assert.equal(scheduler.isQuietHour(preferences, new Date('2026-12-24T03:00:00.000Z')), false);
  });

  await t.test('fallback adapter translates text requests and never leaks keys', async () => {
    assert.equal(typeof providerRouter.getProvider('openai_compatible'), 'function');
    const calls = [];
    const adapter = openaiCompatible.createAdapter({
      baseUrl: 'https://provider.example/v1/',
      model: 'test-model',
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: 'نص بديل' } }] }),
        };
      },
    });
    const result = await adapter({
      apiKey: 'fallback-test-key',
      contents: [
        { role: 'user', parts: [{ text: 'سؤال أول' }] },
        { role: 'model', parts: [{ text: 'جواب أول' }] },
        { role: 'user', parts: [{ text: 'سؤال ثانٍ' }] },
      ],
      config: { systemInstruction: 'تعليمات النظام', temperature: 0.2 },
    });
    assert.equal(result.text, 'نص بديل');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://provider.example/v1/chat/completions');
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer fallback-test-key');
    assert.deepEqual(JSON.parse(calls[0].opts.body), {
      model: 'test-model',
      messages: [
        { role: 'system', content: 'تعليمات النظام' },
        { role: 'user', content: 'سؤال أول' },
        { role: 'assistant', content: 'جواب أول' },
        { role: 'user', content: 'سؤال ثانٍ' },
      ],
      temperature: 0.2,
    });

    await assert.rejects(
      adapter({
        apiKey: 'fallback-test-key',
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] }],
        config: {},
      }),
      (error) => error.code === 'UNSUPPORTED_MEDIA',
    );

    const rateLimited = openaiCompatible.createAdapter({
      baseUrl: 'https://provider.example/v1',
      model: 'test-model',
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => 'rate limited for fallback-test-key',
      }),
    });
    await assert.rejects(
      rateLimited({ apiKey: 'fallback-test-key', contents: [{ role: 'user', parts: [{ text: 'x' }] }], config: {} }),
      (error) => error.status === 429 && !error.message.includes('fallback-test-key'),
    );
  });

  await t.test('generation falls back when the primary provider has no keys', async () => {
    const original = {
      aiProvider: config.aiProvider,
      geminiApiKeys: config.geminiApiKeys,
      aiFallbackProvider: config.aiFallbackProvider,
      aiFallbackApiKeys: config.aiFallbackApiKeys,
      aiFallbackModel: config.aiFallbackModel,
      aiFallbackBaseUrl: config.aiFallbackBaseUrl,
    };
    const originalFetch = globalThis.fetch;
    let seenUrl = null;
    config.aiProvider = 'gemini';
    config.geminiApiKeys = [];
    config.aiFallbackProvider = 'openai_compatible';
    config.aiFallbackApiKeys = ['fallback-integration-key'];
    config.aiFallbackModel = 'integration-model';
    config.aiFallbackBaseUrl = 'https://fallback.example/v1';
    globalThis.fetch = async (url) => {
      seenUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'رد بديل ناجح' } }] }),
      };
    };
    try {
      const text = await gemini.generate('تعليمات', 'مرحبا', []);
      assert.equal(text, 'رد بديل ناجح');
      assert.equal(seenUrl, 'https://fallback.example/v1/chat/completions');
    } finally {
      globalThis.fetch = originalFetch;
      Object.assign(config, original);
    }
  });
});
