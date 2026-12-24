'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-provider-'));
process.env.DATABASE_PATH = path.join(tempDir, 'provider.db');
process.env.LOG_TO_FILE = 'false';
process.env.DATA_ENCRYPTION_KEY = 'provider-test-key';
process.env.GEMINI_API_KEYS = 'environment-key';
process.env.ADMIN_IDS = '42';

const db = require('../src/db');
const { config } = require('../src/config');
const providerRouter = require('../src/providerRouter');
const gemini = require('../src/gemini');

function providerError(message, status, code) {
  const error = new Error(message);
  if (status != null) error.status = status;
  if (code) error.code = code;
  return error;
}

test('provider routing, encrypted keys and quota isolation', async (t) => {
  db.initDb();
  const original = {
    maxPerMinute: config.geminiMaxPerMinute,
    maxPerDay: config.geminiMaxPerDay,
    maxPerUserDay: config.geminiMaxPerUserDay,
    maxPerMonth: config.geminiMaxPerMonth,
  };
  config.geminiMaxPerMinute = 1000;
  config.geminiMaxPerDay = 1000;
  config.geminiMaxPerUserDay = 0;
  config.geminiMaxPerMonth = 0;

  t.after(() => {
    Object.assign(config, {
      geminiMaxPerMinute: original.maxPerMinute,
      geminiMaxPerDay: original.maxPerDay,
      geminiMaxPerUserDay: original.maxPerUserDay,
      geminiMaxPerMonth: original.maxPerMonth,
    });
  });

  await t.test('database keys are encrypted and never exposed by metadata', () => {
    const id = db.addApiKeyMetadata('mock_db', 'test key', 'database-secret');
    const metadata = db.listApiKeyMetadata('mock_db')[0];
    assert.equal(metadata.encrypted_key, undefined);
    assert.equal(JSON.stringify(metadata).includes('database-secret'), false);
    assert.equal(db.getApiKeySecret(id), 'database-secret');
    const keys = new providerRouter.KeyManager('mock_db').keys();
    assert.equal(keys.length, 1);
    assert.equal(keys[0].key, 'database-secret');
    assert.equal(keys[0].source, 'database');
  });

  await t.test('invalid keys retry and fallback providers are isolated', async () => {
    providerRouter.registerProvider('mock_retry', async ({ apiKey }) => {
      if (apiKey === 'bad') throw providerError('invalid api key', 401);
      return { text: 'retry ok' };
    });
    config.mock_retryApiKeys = ['bad', 'good'];
    assert.equal(await gemini.generate('system', 'hello', [], { provider: 'mock_retry' }), 'retry ok');

    providerRouter.registerProvider('mock_primary', async () => {
      throw providerError('quota exhausted', 429);
    });
    providerRouter.registerProvider('mock_fallback', async () => ({ text: 'fallback ok' }));
    config.mock_primaryApiKeys = ['primary-key'];
    config.mock_fallbackApiKeys = ['fallback-key'];
    assert.equal(await gemini.generate('system', 'hello', [], {
      provider: 'mock_primary', fallbackProvider: 'mock_fallback',
    }), 'fallback ok');
  });

  await t.test('per-user daily limits do not leak into another user', async () => {
    providerRouter.registerProvider('mock_quota', async () => ({ text: 'quota ok' }));
    db.addApiKeyMetadata('mock_quota', 'quota key', 'quota-secret');
    config.geminiMaxPerUserDay = 1;
    try {
      assert.equal(await gemini.generate('system', 'hello', [], { provider: 'mock_quota', userId: 5001 }), 'quota ok');
      await assert.rejects(
        gemini.generate('system', 'hello', [], { provider: 'mock_quota', userId: 5001 }),
        (error) => error.code === 'QUOTA_EXCEEDED' && error.scope === 'user'
      );
      assert.equal(await gemini.generate('system', 'hello', [], { provider: 'mock_quota', userId: 5002 }), 'quota ok');
    } finally {
      config.geminiMaxPerUserDay = 0;
    }
  });

  await t.test('the global daily limit includes other users', async () => {
    providerRouter.registerProvider('mock_global', async () => ({ text: 'global ok' }));
    config.mock_globalApiKeys = ['global-key'];
    const current = Number(String(gemini.getStatus().perDay).split('/')[0]) || 0;
    config.geminiMaxPerDay = current + 1;
    try {
      assert.equal(await gemini.generate('system', 'hello', [], { provider: 'mock_global', userId: 6001 }), 'global ok');
      await assert.rejects(
        gemini.generate('system', 'hello', [], { provider: 'mock_global', userId: 6002 }),
        (error) => error.code === 'QUOTA_EXCEEDED' && error.scope === 'global'
      );
    } finally {
      config.geminiMaxPerDay = 1000;
    }
  });

  await t.test('a quota database failure fails closed before calling a provider', async () => {
    let calls = 0;
    providerRouter.registerProvider('mock_fail_closed', async () => { calls++; return { text: 'should not run' }; });
    config.mock_fail_closedApiKeys = ['fail-closed-key'];
    const originalToday = db.countApiUsageToday;
    db.countApiUsageToday = () => { throw new Error('database unavailable'); };
    try {
      await assert.rejects(
        gemini.generate('system', 'hello', [], { provider: 'mock_fail_closed', userId: 7001 }),
        (error) => error.code === 'QUOTA_CHECK_FAILED'
      );
      assert.equal(calls, 0);
    } finally {
      db.countApiUsageToday = originalToday;
    }
  });
});

test.after(() => {
  try { db.closeDb(); } catch (e) { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});
