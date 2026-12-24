'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-completion-'));
process.env.DATABASE_PATH = path.join(tempDir, 'completion.db');
process.env.LOG_TO_FILE = 'false';
process.env.ADMIN_IDS = '999';
process.env.REQUIRE_APPROVAL = 'true';
process.env.DATA_ENCRYPTION_KEY = 'completion-test-encryption-key-0123456789';
process.env.TOOL_AUDIO_MAX_BYTES = '1048576';
process.env.TOOL_AUDIO_ENABLED = 'false';

const db = require('../src/db');
const memory = require('../src/memory');
const importer = require('../src/conversationImporter');
const personality = require('../src/personality');
const gemini = require('../src/gemini');
const providerRouter = require('../src/providerRouter');
const { config } = require('../src/config');
const tools = require('../src/tools');
const audioTool = require('../src/tools/audio');
const profileTool = require('../src/tools/profile');
const conversationAnalysisTool = require('../src/tools/conversationAnalysis');
const researchTool = require('../src/tools/research');
const conversation = require('../src/conversation');

function approvedUser(telegramId) {
  db.upsertUser({ telegramId, displayName: `User ${telegramId}` });
  db.setUserStatus(telegramId, 'APPROVED');
  return db.getUserByTelegramId(telegramId);
}

test('completion round: partials and missing pieces', async (t) => {
  db.initDb();
  tools.initPhase2Tools();

  await t.test('expanded memory extractors capture job study goal dislike', () => {
    const categories = memory.extractCandidates('أشتغل في مكتبة وأدرس في الجامعة وهدفي أتعلم التصميم وما أحب الإزعاج')
      .map((item) => item.category);
    assert.ok(categories.includes('job'), categories.join(','));
    assert.ok(categories.includes('study'), categories.join(','));
    assert.ok(categories.includes('goal'), categories.join(','));
    assert.ok(categories.includes('dislike'), categories.join(','));
  });

  await t.test('Arabic-aware relevance ranks the matching memory first', () => {
    const user = approvedUser(88101);
    memory.updateMemoryFromConversation(user.id, 'مشروعي تطبيق البصرة للمواصلات', '', { userConsent: true, policy: 'auto' });
    memory.updateMemoryFromConversation(user.id, 'أسكن في بغداد', '', { userConsent: true, policy: 'auto' });
    assert.equal(memory.normalizeArabicText('إشارةٌ كبيرة'), 'اشاره كبيره');
    const relevant = memory.getRelevantMemories(user.id, 'المشروع مال البصرة');
    assert.ok(relevant.length >= 1);
    assert.ok(relevant[0].content.includes('البصرة'), relevant[0].content);
  });

  await t.test('importer analyses writing style for both parties', () => {
    const draft = importer.analyzeImport(JSON.stringify({ messages: [
      { from: '2001', to: '2002', text: 'أحب القهوة؟ وأنت تحبها؟', timestamp: '2026-01-01T10:00:00Z' },
      { from: '2002', to: '2001', text: 'تمام جداً تمام', timestamp: '2026-01-01T10:01:00Z' },
    ] }), { telegramId: 2001, otherParty: 2002 });
    assert.equal(draft.writingStyles.user.messageCount, 1);
    assert.equal(draft.writingStyles.other.messageCount, 1);
    assert.ok(Array.isArray(draft.writingStyles.other.commonWords));
    assert.ok(draft.writingStyle.messageCount === 1);
  });

  await t.test('personality prompt includes per-user local time', () => {
    personality.loadPersonality();
    const line = personality.localTimeDescription({ timezone: 'Asia/Baghdad' }, new Date('2026-12-24T09:00:00.000Z'));
    assert.ok(line.includes('Asia/Baghdad'));
    assert.ok(line.includes('(ظهر/عصر)'), line);
    assert.equal(personality.localTimeDescription({ timezone: 'Not/AZone' }), null);
    const prompt = personality.buildSystemPrompt({ timezone: 'UTC', status: 'APPROVED' }, [], [], {});
    assert.ok(prompt.includes('الوقت المحلي للمستخدم (UTC)'));
  });

  await t.test('relationship auto-reassessment progresses but protects manual categories', () => {
    const user = approvedUser(88102);
    for (let i = 0; i < 60; i += 1) db.saveMessage(user.id, 'user', `message ${i}`, 'text', 1000 + i);
    const applied = db.applyRelationshipReassessment(user.id);
    assert.equal(applied.familiarity, 3);
    assert.equal(applied.suggestedCategory, 'Familiar Person');
    assert.equal(db.getRelationship(user.id).category, 'Familiar Person');

    db.updateRelationship(user.id, { category: 'Restricted Contact' });
    db.applyRelationshipReassessment(user.id);
    assert.equal(db.getRelationship(user.id).category, 'Restricted Contact');
  });

  await t.test('token usage is recorded and daily token budget blocks', async () => {
    const user = approvedUser(88103);
    providerRouter.registerProvider('fake_tokens', async () => ({
      text: 'ok',
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    }));
    const saved = {
      aiProvider: config.aiProvider,
      geminiMaxTokensPerDay: config.geminiMaxTokensPerDay,
    };
    config.aiProvider = 'fake_tokens';
    config.fake_tokensApiKeys = ['fake-key'];
    config.geminiMaxTokensPerDay = 100;
    try {
      const text = await gemini.generate('sys', 'مرحبا', [], { userId: user.id });
      assert.equal(text, 'ok');
      assert.equal(db.countApiUsageTokensToday(), 15);
      config.geminiMaxTokensPerDay = 15;
      const limit = gemini.checkLimits(user.id);
      assert.equal(limit.ok, false);
      assert.equal(limit.code, 'TOKEN_BUDGET_EXCEEDED');
      const connection = await gemini.testProviderConnection('fake_tokens');
      assert.equal(connection.ok, true);
      assert.equal(JSON.stringify(connection).includes('fake-key'), false);
      const missing = await gemini.testProviderConnection('nope_provider');
      assert.equal(missing.ok, false);
      assert.equal(missing.errorCode, 'PROVIDER_NOT_FOUND');
    } finally {
      config.aiProvider = saved.aiProvider;
      config.geminiMaxTokensPerDay = saved.geminiMaxTokensPerDay;
      delete config.fake_tokensApiKeys;
    }
  });

  await t.test('structured audit stores previous and new values', () => {
    db.audit(999, 'test.action', 'details', true, { previousValue: 'old', newValue: 'new' });
    const row = db.getRecentAudit(5).find((entry) => entry.action === 'test.action');
    assert.equal(row.previous_value, 'old');
    assert.equal(row.new_value, 'new');
  });

  await t.test('intake pause gate saves without replying', async () => {
    db.setIntakePaused(true, 999);
    try {
      assert.equal(db.isIntakePaused(), true);
      const result = await conversation.handleIncoming({
        telegramId: 88104, text: 'مرحبا', messageType: 'text',
      });
      assert.equal(result.action, 'paused');
      assert.equal(result.reply, null);
      const auditRow = db.getRecentAudit(5).find((entry) => entry.action === 'system.intake_pause');
      assert.equal(auditRow.previous_value, 'false');
      assert.equal(auditRow.new_value, 'true');
    } finally {
      db.setIntakePaused(false, 999);
    }
  });

  await t.test('memory reanalysis creates proposals once and dedupes', () => {
    const user = approvedUser(88105);
    db.saveMessage(user.id, 'user', 'اسمي سارة', 'text', 2001);
    db.saveMessage(user.id, 'user', 'أحب الشاي بالنعناع', 'text', 2002);
    const first = memory.reanalyzeUserMessages(user.id, { actorId: 999 });
    assert.ok(first.saved >= 2, JSON.stringify(first));
    assert.ok(first.proposals >= 1);
    const second = memory.reanalyzeUserMessages(user.id, {});
    assert.equal(second.saved, 0);
  });

  await t.test('category management at db layer with Arabic label', () => {
    db.saveRelationshipCategory('Test Cat', { name: 'Test Cat', name_ar: 'تصنيف اختبار' });
    assert.equal(db.getRelationshipCategory('Test Cat').name_ar, 'تصنيف اختبار');
    db.saveRelationshipCategory('Test Cat', { name_ar: 'تصنيف محدث' });
    assert.equal(db.getRelationshipCategory('Test Cat').name_ar, 'تصنيف محدث');
    assert.equal(db.deleteRelationshipCategory('Test Cat').deleted, true);
    assert.equal(db.getRelationshipCategory('Test Cat'), null);
  });

  await t.test('audio tool transcribes through the engine and conversation', async () => {
    const originalGenerateAudio = gemini.generateAudio;
    gemini.generateAudio = async () => JSON.stringify({
      transcript: 'مرحبا بالعالم', analysis: 'رسالة ترحيب قصيرة', tone: 'هادئة', limitations: [],
    });
    try {
      tools.setToolEnabled('audio', true, { roles: ['admin'], adminId: 999 });
      const execution = await tools.executeTool('audio', {
        audio: { data: Buffer.from('fake-audio'), mimeType: 'audio/ogg' },
      }, { roles: ['user'], userId: 1 });
      assert.equal(execution.ok, true, JSON.stringify(execution));
      assert.equal(execution.result.transcript, 'مرحبا بالعالم');
      assert.ok(audioTool.formatAudioResult(execution.result).includes('مرحبا بالعالم'));

      const oversized = await tools.executeTool('audio', {
        audio: { data: Buffer.alloc(2 * 1024 * 1024), mimeType: 'audio/ogg' },
      }, { roles: ['user'], userId: 1 });
      assert.equal(oversized.ok, false);
      assert.equal(oversized.code, 'FILE_TOO_LARGE');
      assert.throws(
        () => audioTool.validateInput({ audio: { data: Buffer.from('x'), mimeType: 'image/png' } }),
        /ليس صوتاً/,
      );

      const user = approvedUser(88106);
      const routed = await conversation.handleIncoming({
        telegramId: user.telegram_id,
        messageType: 'audio',
        media: { kind: 'audio', data: Buffer.from('fake-audio'), mimeType: 'audio/ogg' },
      });
      assert.ok(routed.reply.includes('مرحبا بالعالم'), routed.reply);
    } finally {
      gemini.generateAudio = originalGenerateAudio;
      tools.setToolEnabled('audio', false, { roles: ['admin'], adminId: 999 });
    }
  });

  await t.test('profile tool analyses provided text with honest limits', async () => {
    const originalGenerate = gemini.generate;
    gemini.generate = async () => JSON.stringify({
      displayName: 'متجر البن', username: null, description: 'قهوة مختصة',
      recurringTopics: ['قهوة'], interests: ['بيع القهوة'], writingStyle: 'تسويقي',
      contentType: 'منشورات منتجات', communicationStyle: 'ودودة',
      summary: 'حساب متجر صغير لبيع القهوة المختصة',
      confidence: 0.8, limitations: ['تحليل من نص مقدم فقط'],
    });
    try {
      const result = await profileTool.run(
        { profileText: 'متجر البن - أجود أنواع القهوة المختصة. يومياً منشورات عن القهوة.' },
        { userId: 1 },
      );
      assert.equal(result.summary, 'حساب متجر صغير لبيع القهوة المختصة');
      assert.ok(profileTool.formatProfileResult(result).includes('الثقة: 80%'));
      assert.throws(() => profileTool.validateInput({ profileText: '  ' }), /فارغ/);
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('conversation analysis tool reuses importer analysis', async () => {
    const result = await conversationAnalysisTool.run({
      telegramId: 2001,
      otherParty: 2002,
      text: JSON.stringify({ messages: [
        { from: '2001', to: '2002', text: 'أحب القهوة', timestamp: '2026-01-01T10:00:00Z' },
        { from: '2002', to: '2001', text: 'تمام', timestamp: '2026-01-01T10:01:00Z' },
      ] }),
    });
    assert.equal(result.messageCount, 2);
    assert.equal(result.writingStyles.user.messageCount, 1);
    assert.equal(result.writingStyles.other.messageCount, 1);
    assert.ok(conversationAnalysisTool.formatConversationAnalysisResult(result).includes('رسائل محللة'));
  });

  await t.test('research and trends honour allowlist and configured source', async () => {
    const originalFetch = globalThis.fetch;
    const saved = {
      researchApiUrl: config.researchApiUrl,
      researchAllowedHosts: config.researchAllowedHosts,
      researchApiKey: config.researchApiKey,
    };
    let seenUrl = null;
    let seenAuth = null;
    globalThis.fetch = async (url, opts) => {
      seenUrl = url;
      seenAuth = opts.headers.Authorization;
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ title: 'خبر مثال', url: 'https://api.example.com/a', snippet: 'ملخص الخبر' }] }),
      };
    };
    config.researchApiUrl = 'https://api.example.com/search';
    config.researchAllowedHosts = ['api.example.com'];
    config.researchApiKey = 'research-secret';
    try {
      const result = await researchTool.run({ query: 'أخبار اليوم' });
      assert.equal(result.results[0].title, 'خبر مثال');
      assert.equal(result.sourceHost, 'api.example.com');
      assert.ok(seenUrl.includes('q='), seenUrl);
      assert.equal(seenAuth, 'Bearer research-secret');
      assert.equal(JSON.stringify(result).includes('research-secret'), false);

      const trends = await researchTool.runTrends({ platform: 'TikTok' });
      assert.equal(trends.platform, 'TikTok');
      assert.ok(trends.limitations.some((line) => line.includes('ليست بيانات مباشرة')));

      config.researchAllowedHosts = ['other.example'];
      await assert.rejects(
        researchTool.run({ query: 'x' }),
        (error) => error.code === 'RESEARCH_HOST_NOT_ALLOWED',
      );
    } finally {
      globalThis.fetch = originalFetch;
      Object.assign(config, saved);
    }
  });

  await t.test('conversation injects research results when the tool is enabled', async () => {
    const originalFetch = globalThis.fetch;
    const originalGenerate = gemini.generate;
    const saved = {
      researchApiUrl: config.researchApiUrl,
      researchAllowedHosts: config.researchAllowedHosts,
    };
    let capturedSystemPrompt = '';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: [{ title: 'عنوان خبر', url: 'https://api.example.com/n', snippet: 'تفاصيل' }] }),
    });
    gemini.generate = async (systemPrompt) => {
      capturedSystemPrompt = systemPrompt;
      return 'جواب مع مصادر';
    };
    config.researchApiUrl = 'https://api.example.com/search';
    config.researchAllowedHosts = ['api.example.com'];
    tools.setToolEnabled('research', true, { roles: ['admin'], adminId: 999 });
    try {
      const user = approvedUser(88107);
      const result = await conversation.handleIncoming({
        telegramId: user.telegram_id, text: 'ما أحدث الأخبار؟', messageType: 'text',
      });
      assert.equal(result.reply, 'جواب مع مصادر');
      assert.ok(capturedSystemPrompt.includes('نتائج بحث خارجي'), capturedSystemPrompt.slice(-500));
    } finally {
      globalThis.fetch = originalFetch;
      gemini.generate = originalGenerate;
      Object.assign(config, saved);
      tools.setToolEnabled('research', false, { roles: ['admin'], adminId: 999 });
    }
  });
});
