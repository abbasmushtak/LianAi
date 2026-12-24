'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-phase2-'));
process.env.DATABASE_PATH = path.join(tempDir, 'test.db');
process.env.LOG_TO_FILE = 'false';
process.env.GEMINI_API_KEYS = 'test-key';
process.env.TOOL_IMAGE_MAX_BYTES = '1024';
process.env.TOOL_IMAGE_ENABLED = 'false';
process.env.REQUIRE_APPROVAL = 'true';

const db = require('../src/db');
const { config } = require('../src/config');
const tools = require('../src/tools');
const gemini = require('../src/gemini');
const imageTool = require('../src/tools/image');
const conversation = require('../src/conversation');

function validImage(extra = {}) {
  return {
    image: {
      data: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      ...extra,
    },
  };
}

test('Phase 2 tool engine and image workflow', async (t) => {
  tools.initPhase2Tools();

  await t.test('registers all seven tools as implemented and disabled by default', () => {
    const list = tools.listTools();
    assert.equal(list.length, 7);
    assert.equal(tools.getTool('image').implemented, true);
    assert.equal(tools.getTool('image').enabled, false);
    // Completion round 2026-12-24: audio/profile/conversation/research/trends
    // are now implemented (still disabled by default until configured).
    for (const name of ['audio', 'profile', 'conversation_analysis', 'research', 'trends']) {
      assert.equal(tools.getTool(name).implemented, true, name);
      assert.equal(tools.getTool(name).enabled, false, name);
    }
  });

  await t.test('disabled tools fail closed without throwing', async () => {
    const result = await tools.executeTool('image', validImage(), { roles: ['user'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TOOL_DISABLED');
  });

  await t.test('only admins can change tool state', () => {
    assert.throws(
      () => tools.setToolEnabled('image', true, { roles: ['user'] }),
      /صلاحيات/
    );
  });

  await t.test('admin can enable image and persist the setting', () => {
    tools.setToolEnabled('image', true, { roles: ['admin'], adminId: 42 });
    assert.equal(tools.isToolEnabled('image'), true);
    assert.equal(db.getSetting('tool.enabled.image'), 'true');
    tools.setToolEnabled('image', false, { roles: ['admin'], adminId: 42 });
    tools.initPhase2Tools();
    assert.equal(tools.isToolEnabled('image'), false);
    tools.setToolEnabled('image', true, { roles: ['admin'], adminId: 42 });
  });

  await t.test('image tool returns validated analysis and OCR', async () => {
    let capturedRequest;
    gemini.generateMultimodal = async (systemPrompt, request) => {
      capturedRequest = request;
      return JSON.stringify({
        analysis: 'صورة تجريبية فيها نص',
        ocrText: 'مرحبا',
        limitations: [],
      });
    };
    const result = await tools.executeTool('image', validImage(), {
      roles: ['user'], telegramId: 100, userId: 123,
    });
    assert.equal(result.ok, true);
    assert.equal(result.result.analysis, 'صورة تجريبية فيها نص');
    assert.equal(result.result.ocrText, 'مرحبا');
    assert.ok(Buffer.isBuffer(capturedRequest.image.data));
    assert.equal(capturedRequest.userId, 123);
    assert.match(imageTool.formatImageResult(result.result), /مرحبا/);
    assert.ok(db.getToolUsage('image').some((row) => row.status === 'success'));
  });

  await t.test('declared oversized media is rejected before download', async () => {
    let downloaded = false;
    const result = await tools.executeTool('image', {
      image: {
        mimeType: 'image/png',
        size: 2048,
        download: async () => {
          downloaded = true;
          return Buffer.from([1]);
        },
      },
    }, { roles: ['user'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FILE_TOO_LARGE');
    assert.equal(downloaded, false);
  });

  await t.test('invalid model output is isolated as a tool error', async () => {
    gemini.generateMultimodal = async () => 'not-json';
    const result = await tools.executeTool('image', validImage(), { roles: ['user'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_MODEL_RESULT');
  });

  await t.test('one failing tool does not stop another tool', async () => {
    tools.registerTool('failing_test', {
      enabled: true,
      allowedRoles: ['user'],
      run: async () => { throw new Error('expected failure'); },
    });
    tools.registerTool('working_test', {
      enabled: true,
      allowedRoles: ['user'],
      run: async () => ({ value: 1 }),
    });
    const failed = await tools.executeTool('failing_test', {}, { roles: ['user'] });
    const worked = await tools.executeTool('working_test', {}, { roles: ['user'] });
    assert.equal(failed.ok, false);
    assert.equal(worked.ok, true);
  });

  await t.test('execution timeout returns a clear error', async () => {
    tools.registerTool('slow_test', {
      enabled: true,
      allowedRoles: ['user'],
      timeoutMs: 20,
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return 'late';
      },
    });
    const result = await tools.executeTool('slow_test', {}, { roles: ['user'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TIMEOUT');
  });

  await t.test('result validation rejects an invalid tool result', async () => {
    tools.registerTool('bad_result_test', {
      enabled: true,
      allowedRoles: ['user'],
      run: async () => ({}),
      validateResult: () => false,
    });
    const result = await tools.executeTool('bad_result_test', {}, { roles: ['user'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_RESULT');
  });

  await t.test('image messages wait for approval before downloading media', async () => {
    gemini.generateMultimodal = async () => JSON.stringify({
      analysis: 'تحليل صورة محادثة',
      ocrText: 'نص الصورة',
      limitations: [],
    });
    let downloads = 0;
    const media = {
      mimeType: 'image/png',
      size: 3,
      download: async () => {
        downloads++;
        return Buffer.from([1, 2, 3]);
      },
    };
    const pending = await conversation.handleIncoming({
      telegramId: 777,
      displayName: 'Image User',
      text: '',
      messageType: 'image',
      media,
      telegramMessageId: 1,
    });
    assert.equal(pending.action, 'pending');
    assert.equal(downloads, 0);
    db.setUserStatus(777, 'APPROVED');
    const approved = await conversation.handleIncoming({
      telegramId: 777,
      displayName: 'Image User',
      text: '',
      messageType: 'image',
      media,
      telegramMessageId: 2,
    });
    assert.equal(approved.action, 'reply');
    assert.equal(downloads, 1);
    assert.match(approved.reply, /تحليل صورة محادثة/);
    const storedMessages = db.getRecentMessages(db.getUserByTelegramId(777).id, 20);
    assert.ok(!storedMessages.some((message) => message.text.includes('نص الصورة')));
    assert.ok(storedMessages.some((message) => message.text.includes('لم تُحفظ نصياً')));
  });

  await t.test('sensitive image captions do not download or send media', async () => {
    let downloads = 0;
    const result = await conversation.handleIncoming({
      telegramId: 777,
      displayName: 'Image User',
      text: 'password is topsecret',
      messageType: 'image',
      media: {
        mimeType: 'image/png',
        download: async () => {
          downloads++;
          return Buffer.from([1, 2, 3]);
        },
      },
    });
    assert.equal(result.sensitive, true);
    assert.equal(downloads, 0);
  });

  await t.test('text conversation remains independent of image tools', async () => {
    db.upsertUser({ telegramId: 888, displayName: 'Text User' });
    db.setUserStatus(888, 'APPROVED');
    let capturedOptions;
    gemini.generate = async (systemPrompt, userText, history, options) => {
      capturedOptions = options;
      return 'رد نصي مستقل';
    };
    const result = await conversation.handleIncoming({
      telegramId: 888,
      displayName: 'Text User',
      text: 'مرحبا',
      messageType: 'text',
    });
    assert.equal(result.action, 'reply');
    assert.equal(result.reply, 'رد نصي مستقل');
    assert.equal(capturedOptions.userId, db.getUserByTelegramId(888).id);
  });

  await t.test('tool state can be disabled and persisted', () => {
    tools.setToolEnabled('image', false, { roles: ['admin'], adminId: 42 });
    assert.equal(tools.isToolEnabled('image'), false);
    assert.equal(db.getSetting('tool.enabled.image'), 'false');
  });

  await t.test('saved admin state wins over environment bootstrap on reinitialization', () => {
    const previous = config.toolImageEnabled;
    config.toolImageEnabled = true;
    try {
      tools.setToolEnabled('image', false, { roles: ['admin'], adminId: 42 });
      tools.initPhase2Tools();
      assert.equal(tools.isToolEnabled('image'), false);
    } finally {
      config.toolImageEnabled = previous;
    }
  });
});

test.after(() => {
  try { db.closeDb(); } catch (e) { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});
