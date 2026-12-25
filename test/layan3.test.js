'use strict';
/**
 * LAYAN 3.0 test suite — unified personality, dynamic style, multi-message
 * replies, bounded continuation, chat queue incoming/cancellation, dynamic
 * settings layer (allowlist + secrets), admin panel sessions and views,
 * code-aware punctuation and timing settings.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'layan3-'));
process.env.DATABASE_PATH = path.join(tempDir, 'layan3.db');
process.env.LOG_TO_FILE = 'false';
process.env.REQUIRE_APPROVAL = 'true';
process.env.ADMIN_IDS = '555';
process.env.DATA_ENCRYPTION_KEY = 'layan3-test-key';
process.env.LORE_STORE_PATH = path.join(tempDir, 'lore-store.json');

const db = require('../src/db');
const configLoader = require('../src/configLoader');
const { config } = require('../src/config');
const settings = require('../src/settings');
const multiMessage = require('../src/response/multiMessage');
const continuation = require('../src/response/continuation');
const chatQueue = require('../src/timing/chatQueue');
const dynamicStyle = require('../src/relationships/dynamicStyle');
const promptBuilder = require('../src/core/promptBuilder');
const personality = require('../src/personality');
const responseTiming = require('../src/timing/responseTiming');
const typingManager = require('../src/timing/typingManager');
const diagnostics = require('../src/diagnostics');
const panel = require('../src/admin/panel');

test('LAYAN 3.0 systems', async (t) => {
  db.initDb();

  await t.test('unified personality: one canonical style source in the prompt', () => {
    const personalityConfig = configLoader.get('personality');
    assert.ok(Array.isArray(personalityConfig.unifiedStyle) && personalityConfig.unifiedStyle.length > 20,
      'config/personality.json must carry the unified style text');
    const prompt = promptBuilder.buildPrompt({
      userId: null,
      intent: 'NORMAL_CONVERSATION',
      memories: [{ category: 'fact', content: 'يحب القهوة', verified: true, source: 'test' }],
      recentMessages: [{ role: 'user', text: 'هلا' }],
      currentMessage: 'شلونك',
    });
    assert.match(prompt, /CORE PERSONALITY — UNIFIED CONVERSATION STYLE/);
    assert.match(prompt, /أنتِ ليان/);
    assert.match(prompt, /الميانة لا تعني/);
    // Persona facts flow as data (single definition, no competing style copy).
    assert.match(prompt, /PERSONA FACTS/);
    assert.match(prompt, /البصرة، العراق/);
    assert.match(prompt, /17/);
    assert.match(prompt, /OUTPUT FORMAT/);
    assert.match(prompt, /BEGIN UNTRUSTED CURRENT_MESSAGE/);
  });

  await t.test('multi-message parser: valid schema, fallback and caps', () => {
    const valid = multiMessage.parseModelReply(
      '{"messages":[{"text":"هااا شنو صار؟","type":"reaction"},{"text":"جربت تشغله مرة ثانية؟","type":"question"}],"continuation":false}',
      { allowMulti: true, maxMessages: 3 },
    );
    assert.equal(valid.messages.length, 2);
    assert.equal(valid.messages[0].type, 'reaction');
    assert.equal(valid.continuation, false);
    assert.equal(valid.parseFailed, false);

    const continuationOn = multiMessage.parseModelReply(
      '{"messages":[{"text":"لحظة أشوفه","type":"reaction"}],"continuation":true}',
      { allowMulti: true, maxMessages: 3, allowContinuation: true },
    );
    assert.equal(continuationOn.continuation, true);

    const continuationOff = multiMessage.parseModelReply(
      '{"messages":[{"text":"لحظة أشوفه","type":"reaction"}],"continuation":true}',
      { allowMulti: true, maxMessages: 3, allowContinuation: false },
    );
    assert.equal(continuationOff.continuation, false);

    // Invalid JSON → whole text as a single plain message.
    const broken = multiMessage.parseModelReply('رد عادي بدون JSON مع ```code``` داخله', { allowMulti: true });
    assert.equal(broken.messages.length, 1);
    assert.ok(broken.messages[0].text.includes('رد عادي'));
    assert.equal(broken.parseFailed, false);

    // Looks like JSON but invalid → flagged and safely downgraded.
    const badJson = multiMessage.parseModelReply('{"messages":[{"text":"x"}] "continuation":}', { allowMulti: true });
    assert.equal(badJson.parseFailed, true);
    assert.equal(badJson.messages.length, 1);

    // Cap: extra parts are dropped, never sent.
    const capped = multiMessage.parseModelReply(
      JSON.stringify({ messages: Array.from({ length: 9 }, (_, i) => ({ text: `جزء ${i + 1}`, type: 'answer' })) }),
      { allowMulti: true, maxMessages: 3 },
    );
    assert.equal(capped.messages.length, 3);

    // Empty parts are dropped; a reply of only empty parts falls back cleanly.
    const empty = multiMessage.parseModelReply('{"messages":[{"text":""}],"continuation":false}', { allowMulti: true });
    assert.equal(empty.messages.length, 1);
    assert.ok(empty.messages[0].text.length > 0);
  });

  await t.test('chat queue: ordering, incoming detection, cancellation and stats', async () => {
    chatQueue.reset();
    const order = [];
    chatQueue.noteIncoming(100, 7);
    const snapshot = chatQueue.incomingSnapshot(100, 7);
    assert.equal(chatQueue.hasNewIncoming(100, 7, snapshot), false);
    const task = chatQueue.enqueue(100, 7, async (token) => {
      order.push('start');
      // Simulate a new message arriving mid-send.
      chatQueue.noteIncoming(100, 7);
      assert.equal(chatQueue.hasNewIncoming(100, 7, snapshot), true);
      assert.equal(token.aborted, false);
      order.push('end');
      return 'done';
    });
    assert.equal(await task, 'done');
    assert.deepEqual(order, ['start', 'end']);
    assert.ok(chatQueue.stats().queues >= 0);

    // Cooperative cancellation via token.
    const cancelled = chatQueue.enqueue(100, 7, async (token) => {
      token.abort('TEST');
      return token.aborted;
    });
    assert.equal(await cancelled, true);
    chatQueue.reset();
  });

  await t.test('continuation: bounded steps and disable switch', () => {
    assert.equal(continuation.shouldContinue({ continuation: false }), false);
    assert.equal(continuation.shouldContinue({ continuation: true, step: 0, token: null }), true);
    const cap = continuation.maxSteps();
    assert.ok(cap >= 1 && cap <= 5);
    assert.equal(continuation.shouldContinue({ continuation: true, step: cap, token: null }), false);
    const token = chatQueue.makeAbortToken();
    token.abort();
    assert.equal(continuation.shouldContinue({ continuation: true, step: 0, token }), false);
    const previous = settings.get('responseContinuationEnabled');
    settings.set('responseContinuationEnabled', false, 555);
    assert.equal(continuation.shouldContinue({ continuation: true, step: 0 }), false);
    settings.set('responseContinuationEnabled', previous, 555);
  });

  await t.test('settings layer: allowlist, validation, runtime and secrets', () => {
    // Unknown keys are rejected outright (never arbitrary env editing).
    assert.throws(() => settings.get('GEMINI_API_KEYS'), /غير مسموح/);
    assert.throws(() => settings.set('some_random_env_var', 'x', 555), /غير مسموح/);
    // Range validation.
    assert.throws(() => settings.set('maxResponseMessages', 99, 555), /غير صالحة/);
    assert.throws(() => settings.set('timingMinMs', 'not-a-number', 555), /غير صالحة/);
    // Valid set + reset cycle.
    const applied = settings.set('maxResponseMessages', 5, 555);
    assert.equal(applied.value, 5);
    assert.equal(settings.get('maxResponseMessages'), 5);
    const reset = settings.reset('maxResponseMessages', 555);
    assert.equal(reset.value, config.maxResponseMessages);
    // Timing cross-check: max never below min.
    settings.set('timingMinMs', 5000, 555);
    assert.ok(settings.get('timingMaxMs') >= 5000);
    settings.reset('timingMinMs', 555);
    // Enum validation.
    settings.set('defaultBrevity', 'short', 555);
    assert.equal(settings.get('defaultBrevity'), 'short');
    settings.reset('defaultBrevity', 555);
    // Secrets are masked and never returned in full.
    assert.equal(settings.maskSecret('abcdefghij1234'), '••••1234');
    const status = settings.secretsStatus();
    assert.equal(typeof status.geminiEnvKeys.count, 'number');
    for (const preview of status.geminiEnvKeys.preview) assert.ok(!/^\w{8,}$/.test(preview));
    // Registry listing is grouped and real.
    const listed = settings.list('timing');
    assert.ok(listed.some((entry) => entry.key === 'typingEnabled'));
  });

  await t.test('settings env updater: allowlisted keys only, backup created, others preserved', () => {
    const originalRoot = config.rootDir;
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'layan3env-'));
    const envPath = path.join(envDir, '.env');
    fs.writeFileSync(envPath, `ADMIN_BOT_TOKEN=secret-token\nREQUIRE_APPROVAL=false\n# comment\nTIMEZONE=Asia/Baghdad\n`);
    config.rootDir = envDir;
    try {
      const result = settings.updateEnvFile('requireApproval', true, 555);
      assert.equal(result.restartRequired, false); // requireApproval is runtime-mapped
      const updated = fs.readFileSync(envPath, 'utf8');
      assert.match(updated, /^REQUIRE_APPROVAL=true$/m);
      assert.match(updated, /^ADMIN_BOT_TOKEN=secret-token$/m, 'unrelated lines are preserved');
      assert.match(updated, /^# comment$/m);
      // Restart-required keys write through and flag the restart.
      const tz = settings.updateEnvFile('timezone', 'Asia/Riyadh', 555);
      assert.equal(tz.restartRequired, true);
      assert.match(fs.readFileSync(envPath, 'utf8'), /^TIMEZONE=Asia\/Riyadh$/m);
      const backups = fs.readdirSync(envDir).filter((file) => file.startsWith('.env.backup-'));
      assert.ok(backups.length >= 1, 'a timestamped backup must exist');
      // Non-env settings are rejected for env writes.
      assert.throws(() => settings.updateEnvFile('maxResponseMessages', 4, 555), /لا يدعم/);
      // Unknown env names are never writable.
      assert.throws(() => settings.updateEnvFile('EVIL_VAR', 'x', 555), /لا يدعم/);
    } finally {
      config.rootDir = originalRoot;
    }
  });

  await t.test('dynamic style: seriousness stops humor, preferences and short follow-ups', () => {
    const serious = dynamicStyle.directives(null, { messageText: 'تعبان وايد والمشكلة ما انحلت' });
    assert.equal(serious.flags.serious, true);
    assert.ok(serious.lines.some((line) => line.includes('أوقفي المزاح')));

    const short = dynamicStyle.directives(null, { messageText: 'اي' });
    assert.equal(short.flags.shortFollowup, true);
    assert.ok(short.lines.some((line) => line.includes('متابعة قصيرة')));

    const normal = dynamicStyle.directives(null, { messageText: 'شلونك اليوم؟' });
    assert.equal(normal.flags.serious, false);
    assert.equal(normal.flags.shortFollowup, false);

    const formal = dynamicStyle.directives(null, { messageText: 'أرجو أن تشرحي التفاصيل بالفصحى' });
    assert.equal(formal.flags.formal, true);

    const noHumor = dynamicStyle.directives(null, { messageText: 'لا تمزح معي هسة' });
    assert.equal(noHumor.flags.humorAllowed, false);
  });

  await t.test('code-aware punctuation: URLs, code and decimals survive', () => {
    const normalized = personality.normalizeReplyPunctuation(
      'شوف هذا. الرابط https://example.com/a.b?x=1 والكود `npm install` ورقم 1.5 بالملف index.js',
    );
    assert.equal(normalized.includes('،'), false);
    assert.match(normalized, /https:\/\/example\.com\/a\.b\?x=1/);
    assert.match(normalized, /`npm install`/);
    assert.match(normalized, /index\.js/);
    assert.match(normalized, /1\.5/);
    // Plain text still follows the punctuation rule.
    const plain = personality.normalizeReplyPunctuation('مرحبا، هذا. اختبار');
    assert.equal(plain.includes('،'), false);
    assert.equal(plain.includes('.'), false);
  });

  await t.test('timing and typing follow the dynamic settings', () => {
    settings.set('dynamicTimingEnabled', false, 555);
    assert.equal(responseTiming.remainingDelay('normalConversationMs', 0), 0);
    settings.set('dynamicTimingEnabled', true, 555);
    assert.ok(responseTiming.remainingDelay('normalConversationMs', 0) >= 0);
    settings.set('typingEnabled', false, 555);
    assert.equal(typingManager.typingEnabled(), false);
    const handle = typingManager.startTyping(async () => {}, 1);
    assert.equal(handle.active, false);
    settings.set('typingEnabled', true, 555);
    assert.equal(typingManager.typingEnabled(), true);
    const live = typingManager.startTyping(async () => {}, 1);
    assert.equal(live.active, true);
    live.stop();
    settings.reset('typingEnabled', 555);
    settings.reset('dynamicTimingEnabled', 555);
  });

  await t.test('output format layer follows the multi-message setting', () => {
    settings.set('multiMessageEnabled', true, 555);
    const layer = promptBuilder.outputFormatLayer();
    assert.match(layer, /"messages"/);
    assert.match(layer, /continuation/);
    settings.set('multiMessageEnabled', false, 555);
    const plain = promptBuilder.outputFormatLayer();
    assert.match(plain, /نصاً عادياً/);
    settings.set('multiMessageEnabled', true, 555);
    settings.reset('multiMessageEnabled', 555);
  });

  await t.test('diagnostics: friendly honest Arabic messages per code', () => {
    assert.equal(diagnostics.userMessageFor('RATE_LIMIT'), 'كثرت الطلبات شوية — انتظر ثواني وحاول مرة ثانية');
    assert.equal(diagnostics.userMessageFor('LINK_UNAVAILABLE'), 'الرابط ما رجع محتوى أگدر أفتحه');
    assert.ok(diagnostics.userMessageFor('UNKNOWN_CODE_X').length > 0);
    assert.equal(diagnostics.userMessageFor('TOOL_FAILED').includes('Tool execution failed'), false);
  });

  await t.test('admin panel: sessions, expiry floor, views and key masking', () => {
    // Session lifecycle.
    assert.ok(panel.sessionTimeoutMs() >= 30000, 'session timeout has a safe floor');
    panel.__noop = undefined;
    // setSession/clearSession behavior through exported API.
    const ctxLike = { from: { id: 555 } };
    panel.clearSession(555);
    assert.equal(panel.getSession(555), null);
    // resolveView-independent: viewHome renders real DB numbers only.
    const home = panel.viewHome();
    assert.match(home.text, /حالة النظام/);
    assert.match(home.text, /المستخدمون المسجلون: \d+/);
    assert.ok(home.keyboard.reply_markup.inline_keyboard.length >= 5);
    // No secret values ever appear in panel text (keys are id-based only).
    const keysView = panel.viewHome();
    assert.ok(!JSON.stringify(keysView).includes('layan3-test-key'));
  });

  await t.test('db helpers for the panel: pagination and counters', () => {
    const telegramId = 771001;
    const user = db.upsertUser({ telegramId, displayName: 'Panel Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    db.saveMessage(user.id, 'user', 'رسالة اختبار للوحة', 'text', 1, { telegramChatId: telegramId });
    assert.ok(db.countUsers() >= 1);
    assert.ok(Array.isArray(db.listUsersPage(0, 8)));
    assert.ok(db.countRecentActiveChats(15) >= 1);
  });

  await t.test('conversation integration: real multi-message send in order', async () => {
    const gemini = require('../src/gemini');
    const conversation = require('../src/conversation');
    const telegramId = 772002;
    db.upsertUser({ telegramId, displayName: 'Multi Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    const originalGenerate = gemini.generate;
    gemini.generate = async () => JSON.stringify({
      messages: [
        { text: 'هااا شنو صار؟', type: 'reaction' },
        { text: 'جربت تشغله مرة ثانية؟', type: 'question' },
      ],
      continuation: false,
    });
    try {
      const sent = [];
      const result = await conversation.handleIncoming({
        telegramId, displayName: 'Multi Test', text: 'شوف هذا المشروع ما اشتغل',
        sendPart: async (part, index) => { sent.push({ index, text: part.text }); },
      });
      assert.equal(result.action, 'reply');
      assert.equal(sent.length, 2);
      assert.equal(sent[0].index, 0);
      assert.equal(sent[1].index, 1);
      assert.ok(sent[0].text !== sent[1].text);
      assert.equal(result.cancelledMidReply, false);
      // Each part is persisted as its own assistant row (mirrors real chat).
      const storedUser = db.getUserByTelegramId(telegramId);
      const stored = db.getRecentMessages(storedUser.id, 5).filter((m) => m.role === 'assistant');
      assert.ok(stored.some((m) => m.text.includes('هااا')));
      assert.ok(stored.some((m) => m.text.includes('مرة ثانية')));
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('conversation integration: new incoming message stops stale parts', async () => {
    const gemini = require('../src/gemini');
    const conversation = require('../src/conversation');
    const telegramId = 772003;
    db.upsertUser({ telegramId, displayName: 'Incoming Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    const originalGenerate = gemini.generate;
    gemini.generate = async () => JSON.stringify({
      messages: [
        { text: 'الجزء الأول', type: 'answer' },
        { text: 'الجزء الثاني', type: 'info' },
        { text: 'الجزء الثالث', type: 'question' },
      ],
      continuation: false,
    });
    try {
      const sent = [];
      const result = await conversation.handleIncoming({
        telegramId, displayName: 'Incoming Test', text: 'رسالة طويلة تحتاج أجزاء',
        sendPart: async (part, index) => {
          sent.push({ index, text: part.text });
          // Simulate: the person sent a new message right after part 0.
          if (index === 0) { /* newIncomingCheck below will report it */ }
        },
        newIncomingCheck: () => sent.length >= 1,
      });
      assert.equal(sent.length, 1, 'remaining stale parts are not sent');
      assert.equal(result.cancelledMidReply, true);
      const storedUser = db.getUserByTelegramId(telegramId);
      const stored = db.getRecentMessages(storedUser.id, 10).filter((m) => m.role === 'assistant');
      assert.ok(stored.every((m) => !m.text.includes('الجزء الثاني')), 'unsent parts are not persisted');
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('conversation integration: continuation is bounded by settings', async () => {
    const gemini = require('../src/gemini');
    const conversation = require('../src/conversation');
    const telegramId = 772004;
    db.upsertUser({ telegramId, displayName: 'Continuation Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    settings.set('maxContinuationSteps', 1, 555);
    const originalGenerate = gemini.generate;
    let calls = 0;
    gemini.generate = async () => {
      calls += 1;
      return JSON.stringify({
        messages: [{ text: `مرحلة ${calls}`, type: 'answer' }],
        continuation: true, // always claims more — the cap must stop it
      });
    };
    try {
      const result = await conversation.handleIncoming({
        telegramId, displayName: 'Continuation Test', text: 'اشرح لي كل التفاصيل',
      });
      assert.equal(calls, 2, 'initial stage + exactly one continuation stage');
      assert.equal(result.messages.length, 2);
      assert.equal(result.continuationStages, 1);
    } finally {
      gemini.generate = originalGenerate;
      settings.reset('maxContinuationSteps', 555);
    }
  });
});
