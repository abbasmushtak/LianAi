'use strict';
/**
 * LAYAN 3.1 — Natural Iraqi Conversation & Response Timing.
 *
 * Covers: correction detection + short natural acknowledgement (no formal
 * apology / re-greeting), short & emoji-only signals, emoji preservation
 * through punctuation/diacritics/slicing/Telegram-bound text, no forced
 * emoji or trailing question (prompt property checks), technical
 * non-disclosure in social chat + truthful direct answers, reply-target
 * binding, per-user conversation state isolation, queue cap/timeout/
 * dedupe/cleanup, cancellable artificial delays, new timing bands,
 * scheduler cooldown + continuation switch, contextDepth, per-stage
 * metrics, and realistic multi-turn conversations (mocked Gemini —
 * no real Telegram/Gemini is contacted).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'layan31-'));
process.env.DATABASE_PATH = path.join(tempDir, 'layan31.db');
process.env.LOG_TO_FILE = 'false';
process.env.REQUIRE_APPROVAL = 'true';
process.env.ADMIN_IDS = '555';
process.env.DATA_ENCRYPTION_KEY = 'layan31-test-key';
process.env.LORE_STORE_PATH = path.join(tempDir, 'lore-store.json');

const db = require('../src/db');
const settings = require('../src/settings');
const correction = require('../src/core/correction');
const conversationState = require('../src/core/conversationState');
const responseMetrics = require('../src/core/responseMetrics');
const dynamicStyle = require('../src/relationships/dynamicStyle');
const promptBuilder = require('../src/core/promptBuilder');
const personality = require('../src/personality');
const multiMessage = require('../src/response/multiMessage');
const responseTiming = require('../src/timing/responseTiming');
const chatQueue = require('../src/timing/chatQueue');
const scheduler = require('../src/scheduler');
const memory = require('../src/memory');
const gemini = require('../src/gemini');
const conversation = require('../src/conversation');

const DIACRITIC_RE = /[\u064B-\u065F\u0670]/;

test('LAYAN 3.1 systems', async (t) => {
  db.initDb();

  await t.test('correction detector: addressing, name, general, non-corrections', () => {
    assert.deepEqual(correction.detectCorrection('بس اني ولد'),
      { isCorrection: true, kind: 'addressing', correctedValue: 'male' });
    assert.equal(correction.detectCorrection('اني بنية').kind, 'addressing');
    assert.equal(correction.detectCorrection('سويتيني بنية').isCorrection, true);
    assert.equal(correction.detectCorrection('لا مو بنية اني ولد').correctedValue, 'male');
    assert.equal(correction.detectCorrection('اسمي مو عمر اسمي علي').kind, 'name');
    assert.equal(correction.detectCorrection('لا قصدي المشروع الثاني').kind, 'general');
    assert.equal(correction.detectCorrection('شلونك اليوم؟').isCorrection, false);
    assert.equal(correction.detectCorrection('هلا والله').isCorrection, false);
    assert.equal(correction.detectCorrection('').isCorrection, false);
  });

  await t.test('dynamic style: correction, emoji-only and short Iraqi signals', () => {
    const corr = dynamicStyle.directives(null, { messageText: 'بس اني ولد' });
    assert.equal(corr.flags.correction, true);
    assert.equal(corr.flags.correctionKind, 'addressing');
    const line = corr.lines.find((item) => item.includes('تصحيح'));
    assert.ok(line, 'correction directive line present');
    assert.match(line, /دون اعتذار رسمي مطول/);
    assert.match(line, /دون إعادة ترحيب/);

    const emojiOnly = dynamicStyle.directives(null, { messageText: '😭💔' });
    assert.equal(emojiOnly.flags.emojiOnly, true);
    assert.ok(emojiOnly.lines.some((item) => item.includes('إيموجي فقط')));

    for (const short of ['ها؟', 'وينج؟', 'شبيج', 'شنو', 'ههههههه', 'شكو', 'شصار']) {
      const result = dynamicStyle.directives(null, { messageText: short });
      assert.equal(result.flags.shortSignal, true, `shortSignal for: ${short}`);
    }

    const serious = dynamicStyle.directives(null, { messageText: 'تعبان وايد وعندي مشكلة' });
    assert.equal(serious.flags.serious, true);
    assert.equal(serious.flags.correction, false);
  });

  await t.test('timing: new bands, no double floor, multiplier, cancellable sleep', async () => {
    assert.equal(responseTiming.categoryFor('😭💔', false), 'emojiOnlyMs');
    assert.equal(responseTiming.categoryFor('😭', false), 'emojiOnlyMs');
    assert.equal(responseTiming.categoryFor('ها', false), 'shortMessageMs');
    assert.equal(responseTiming.categoryFor('وينج؟', false), 'shortMessageMs');
    assert.equal(responseTiming.categoryFor('سلام', false), 'simpleGreetingMs');
    assert.equal(responseTiming.categoryFor('رسالة', true), 'videoAnalysisMs');

    // Processing that already filled the band -> zero added delay (no floor stacking).
    assert.equal(responseTiming.remainingDelay('emojiOnlyMs', 5000), 0);
    assert.equal(responseTiming.remainingDelay('shortMessageMs', 60000), 0);
    const emojiDelay = responseTiming.remainingDelay('emojiOnlyMs', 0);
    assert.ok(emojiDelay >= 800 && emojiDelay <= 2000, `emoji band 800-2000, got ${emojiDelay}`);

    // Multiplier scales the artificial part only.
    settings.set('responseTimingMultiplier', 200, 555);
    const doubled = responseTiming.remainingDelay('emojiOnlyMs', 0);
    assert.ok(doubled >= 1600 && doubled <= 4000, `multiplied band, got ${doubled}`);
    settings.reset('responseTimingMultiplier', 555);

    const between = responseTiming.betweenPartsDelay();
    assert.ok(between >= 700 && between <= 1800, `between-parts band, got ${between}`);

    // Cancellable sleep resolves early when cancelled.
    const started = Date.now();
    const cancelled = await responseTiming.sleepCancellable(5000, () => true);
    assert.equal(cancelled, true);
    assert.ok(Date.now() - started < 1000, 'cancellable sleep returned early');
    const notCancelled = await responseTiming.sleepCancellable(30, () => false);
    assert.equal(notCancelled, false);
  });

  await t.test('settings 3.1: defaults, aliases and validation', () => {
    assert.equal(settings.get('naturalConversationEnabled'), true);
    assert.equal(settings.get('emojiEnabled'), true);
    assert.equal(settings.get('diacriticsEnabled'), false);
    assert.equal(settings.get('responseTimingEnabled'), true);
    assert.equal(settings.get('responseTimingMultiplier'), 100);
    assert.equal(settings.get('technicalDisclosureMode'), 'direct_only');
    assert.equal(settings.get('shortReplyPreference'), 'auto');
    assert.equal(settings.get('contextDepth'), 12);
    assert.equal(settings.get('continuationEnabled'), true);
    assert.equal(settings.isEmojiEnabled(), true);

    // emojiEnabled=false (3.1 alias) disables effectively even if legacy allows.
    settings.set('emojiEnabled', false, 555);
    assert.equal(settings.isEmojiEnabled(), false);
    settings.reset('emojiEnabled', 555);
    assert.equal(settings.isEmojiEnabled(), true);

    // maxMessagesPerResponse alias wins over legacy when explicitly set.
    settings.set('maxMessagesPerResponse', 2, 555);
    assert.equal(settings.effectiveMaxMessages(), 2);
    settings.reset('maxMessagesPerResponse', 555);

    assert.throws(() => settings.set('responseTimingMultiplier', 5, 555), /غير صالحة/);
    assert.throws(() => settings.set('technicalDisclosureMode', 'sometimes', 555), /غير صالحة/);
    assert.throws(() => settings.set('contextDepth', 99, 555), /غير صالحة/);
  });

  await t.test('emoji & unicode survive punctuation, diacritic stripping and slicing', () => {
    const punctuated = personality.normalizeReplyPunctuation('هلا والله، شكو 😭💔');
    assert.ok(punctuated.includes('😭💔'), 'emoji preserved by punctuation normalization');
    assert.equal(punctuated.includes('،'), false);

    const stripped = personality.stripDiacritics('هَلا بِك يا صَدِيقي 😭');
    assert.equal(DIACRITIC_RE.test(stripped), false);
    assert.ok(stripped.includes('هلا بك يا صديقي'));
    assert.ok(stripped.includes('😭'));
    // Tatweel (elongation) is not a vowel mark and must survive.
    assert.ok(personality.stripDiacritics('هلااااا').includes('هلااااا'));

    const parsed = multiMessage.parseModelReply(
      JSON.stringify({
        messages: [
          { text: 'ايي موجودة شكو 😭', type: 'reaction' },
          { text: 'العائلة 👨‍👩‍👧 كلهم بخير 🤍', type: 'answer' },
        ],
        continuation: false,
      }),
      { allowMulti: true, maxMessages: 3 },
    );
    assert.equal(parsed.messages.length, 2);
    assert.ok(parsed.messages[0].text.includes('😭'));
    assert.ok(parsed.messages[1].text.includes('👨‍👩‍👧'), 'ZWJ emoji intact');
    assert.ok(parsed.messages[1].text.includes('🤍'));

    // Oversized part slicing must never split a surrogate pair.
    const long = `${'a'.repeat(3799)}😭${'b'.repeat(50)}`;
    const cleaned = multiMessage.cleanPartText(long);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cleaned), false, 'no lone surrogate');
    assert.equal(/[\uDC00-\uDFFF](?<![\uD800-\uDBFF])/.test(cleaned), false, 'no lone low surrogate');
  });

  await t.test('multi-message: allowMulti=false flattening and duplicate-part guard', () => {
    const flat = multiMessage.parseModelReply(
      JSON.stringify({
        messages: [
          { text: 'الجزء الأول', type: 'reaction' },
          { text: 'الجزء الثاني', type: 'answer' },
        ],
        continuation: true,
      }),
      { allowMulti: false, maxMessages: 3 },
    );
    assert.equal(flat.messages.length, 1, 'single message when multi disabled');
    assert.ok(flat.messages[0].text.includes('الجزء الأول'));
    assert.ok(flat.messages[0].text.includes('الجزء الثاني'));
    assert.equal(flat.continuation, false);
    assert.equal(multiMessage.singleMessage(
      JSON.stringify({ messages: [{ text: 'أ', type: 'answer' }, { text: 'ب', type: 'answer' }] }),
    ).length, 1);

    const dup = multiMessage.parseModelReply(
      JSON.stringify({
        messages: [
          { text: 'نفس النص', type: 'answer' },
          { text: 'نفس النص', type: 'answer' },
          { text: 'نص مختلف', type: 'info' },
        ],
        continuation: false,
      }),
      { allowMulti: true, maxMessages: 3 },
    );
    assert.equal(dup.messages.length, 2, 'consecutive duplicate part dropped');
  });

  await t.test('conversation state: topics, correction memory, isolation, bounds', () => {
    conversationState.reset();
    conversationState.noteMessage('user-a', { text: 'مشروعي تطبيق البصرة', topic: 'المشروع' });
    conversationState.noteMessage('user-a', { text: 'بس اني ولد', replyTarget: { telegramMessageId: 9, text: 'هلا بنية' } });
    const snapA = conversationState.snapshotForPrompt('user-a');
    assert.equal(snapA.currentTopic, 'المشروع');
    assert.equal(snapA.recentCorrection.kind, 'addressing');
    assert.equal(snapA.replyTarget.text, 'هلا بنية');
    assert.equal(snapA.currentTone, 'correction');
    assert.equal('recentMessages' in snapA, false, 'snapshot must not duplicate the recent window');

    // Topic switch keeps the previous topic.
    conversationState.noteMessage('user-a', { text: 'نسيت الموضوع، نتكلم عن الدراسة', topic: 'الدراسة' });
    const snapA2 = conversationState.snapshotForPrompt('user-a');
    assert.equal(snapA2.currentTopic, 'الدراسة');
    assert.equal(snapA2.previousTopic, 'المشروع');

    // Another user sees nothing of user-a.
    const snapB = conversationState.snapshotForPrompt('user-b');
    assert.equal(snapB, null);
    conversationState.noteMessage('user-b', { text: 'هلا' });
    assert.equal(conversationState.snapshotForPrompt('user-b').recentCorrection, null);
    assert.equal(conversationState.snapshotForPrompt('user-a').currentTopic, 'الدراسة');

    // Assistant reply clears pendingResponse, records lastSentAt.
    conversationState.noteAssistantReply('user-a', 'تمام');
    const stateA = conversationState.peek('user-a');
    assert.equal(stateA.pendingResponse, false);
    assert.ok(stateA.lastSentAt > 0);

    conversationState.clear('user-a');
    assert.equal(conversationState.snapshotForPrompt('user-a'), null);
    conversationState.reset();
  });

  await t.test('prompt 3.1: natural layer, dedupe, capabilities, reply target, emoji switch', () => {
    const baseArgs = {
      userId: null,
      intent: 'NORMAL_CONVERSATION',
      memories: [],
      recentMessages: [],
      currentMessage: 'شلونك',
    };
    const prompt = promptBuilder.buildPrompt(baseArgs);
    assert.match(prompt, /NATURAL CONVERSATION \(LAYAN 3\.1/);
    assert.match(prompt, /لا تبادري بذكر النظام/);
    assert.match(prompt, /الإيموجي مسموح/);
    assert.match(prompt, /لا تفرضي إيموجي في كل رسالة/);
    assert.ok(prompt.includes('الإيموجي المفضل لدى ليان'), 'persona emoji preference reaches the model');
    assert.ok(prompt.includes('🫠'), 'persona emoji examples reach the model');
    assert.equal(prompt.includes('personalityV2'), false, 'no internal feature names to the model');
    assert.equal(prompt.includes('unifiedPersonality,'), false);
    // Dedupe: relationship level appears once (CONVERSATION STYLE layer).
    assert.equal((prompt.match(/relationshipLevel:/g) || []).length, 1);
    assert.ok(promptBuilder.LAYERS.includes('NATURAL_CONVERSATION_STATE'));

    // Correction turn: dynamic directive + remembered-correction state line.
    const correctionPrompt = promptBuilder.buildPrompt({
      ...baseArgs,
      currentMessage: 'بس اني ولد',
      context: {
        conversationState: {
          currentTopic: 'محادثة عامة', currentTone: 'correction', familiarityLevel: 2,
          recentCorrection: { kind: 'addressing', correctedValue: 'male' },
          replyTarget: null, pendingMedia: false,
        },
      },
    });
    assert.match(correctionPrompt, /تصحيح لصياغة/);
    assert.match(correctionPrompt, /صحح معلومة أو صياغة سابقاً/);
    assert.match(correctionPrompt, /لا تعودي للخاطئة/);

    // Reply target is bound explicitly.
    const replyPrompt = promptBuilder.buildPrompt({
      ...baseArgs,
      currentMessage: 'اي',
      context: { replyTarget: { telegramMessageId: 5, text: 'شنو اسمك؟' } },
    });
    assert.match(replyPrompt, /BEGIN UNTRUSTED REPLY_TARGET/);
    assert.ok(replyPrompt.includes('شنو اسمك؟'));
    assert.match(replyPrompt, /اربطي ردك بهذه الرسالة المقصودة/);

    // Short turn forces a single output element.
    const shortPrompt = promptBuilder.buildPrompt({ ...baseArgs, currentMessage: '😭💔' });
    assert.match(shortPrompt, /الرسالة الحالية قصيرة جداً/);

    // naturalConversationEnabled=off restores the 3.0 prompt shape.
    settings.set('naturalConversationEnabled', false, 555);
    const offPrompt = promptBuilder.buildPrompt(baseArgs);
    assert.equal(offPrompt.includes('NATURAL CONVERSATION (LAYAN 3.1'), false);
    settings.reset('naturalConversationEnabled', 555);

    // emojiEnabled=off changes the policy line (never a forced emoji).
    settings.set('emojiEnabled', false, 555);
    const noEmojiPrompt = promptBuilder.buildPrompt(baseArgs);
    assert.match(noEmojiPrompt, /الإيموجي معطّل/);
    settings.reset('emojiEnabled', 555);
  });

  await t.test('metrics timer: stage durations and summary shape', () => {
    const timer = responseMetrics.createTimer();
    timer.mark('contextLoad');
    timer.add('gemini', 25);
    timer.add('gemini', 5);
    const summary = timer.summary();
    assert.equal(typeof summary.contextLoadMs, 'number');
    assert.equal(summary.geminiMs, 30);
    assert.equal(typeof summary.totalMs, 'number');
    assert.ok(summary.totalMs >= 0);
  });

  await t.test('queue 3.1: dedupe, cap, timeout+abort, cleanup, no cross-chat blocking', async () => {
    chatQueue.reset();

    // Dedupe: same Telegram message id twice -> second rejected.
    const first = chatQueue.enqueue(50, 9001, async () => 'ok', { dedupeKey: '50:9001:777' });
    assert.equal(await first, 'ok');
    await assert.rejects(
      chatQueue.enqueue(50, 9001, async () => 'dup', { dedupeKey: '50:9001:777' }),
      (error) => error.code === 'DUPLICATE_MESSAGE',
    );

    // Cap: two pending + third rejected (per-chat bound).
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = async () => { await gate; return 'slow'; };
    const p1 = chatQueue.enqueue(60, 9002, slow, { maxPending: 2 });
    const p2 = chatQueue.enqueue(60, 9002, slow, { maxPending: 2 });
    await assert.rejects(
      chatQueue.enqueue(60, 9002, slow, { maxPending: 2 }),
      (error) => error.code === 'QUEUE_FULL',
    );
    // A different chat is never blocked behind the full one.
    assert.equal(await chatQueue.enqueue(61, 9003, async () => 'free'), 'free');
    release();
    assert.deepEqual(await Promise.all([p1, p2]), ['slow', 'slow']);

    // Timeout: caller rejects with QUEUE_TIMEOUT and the token aborts.
    let capturedToken = null;
    let finishTask;
    const hung = new Promise((resolve) => { finishTask = resolve; });
    const timed = chatQueue.enqueue(70, 9004, async (token) => {
      capturedToken = token;
      await hung;
      return 'late';
    }, { timeoutMs: 40 });
    await assert.rejects(timed, (error) => error.code === 'QUEUE_TIMEOUT');
    assert.equal(capturedToken.aborted, true);
    finishTask();

    // Failure in one task never wedges the chain; entries clean up fully.
    await assert.rejects(chatQueue.enqueue(80, 9005, async () => { throw new Error('boom'); }),
      (error) => error.message === 'boom');
    assert.equal(await chatQueue.enqueue(80, 9005, async () => 'recovered'), 'recovered');

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(chatQueue.pendingCount(), 0, 'no pending tasks after drain');
    assert.equal(chatQueue.stats().queues, 0, 'empty queue entries are deleted (no leak)');
    chatQueue.reset();
  });

  await t.test('contextDepth setting bounds the recent window', () => {
    const user = db.upsertUser({ telegramId: 773101, displayName: 'Depth Test' });
    db.setUserStatus(773101, 'APPROVED');
    for (let i = 0; i < 15; i += 1) {
      db.saveMessage(user.id, i % 2 ? 'assistant' : 'user', `رسالة رقم ${i}`, 'text', i + 1, { telegramChatId: 773101 });
    }
    settings.set('contextDepth', 5, 555);
    const context = memory.getContextForUser(user.id, 'رسالة');
    assert.equal(context.recent.length, 5);
    settings.reset('contextDepth', 555);
    assert.equal(memory.getContextForUser(user.id, 'رسالة').recent.length, 12);
  });

  await t.test('scheduler 3.1: cooldown and continuation switch', () => {
    const user = db.upsertUser({ telegramId: 773102, displayName: 'Cooldown Test' });
    db.setUserStatus(773102, 'APPROVED');
    db.updateInitiativePreferences(user.id, {
      enabled: true, proactive_consent: true, max_per_day: 5,
      quiet_hours_start: '00:00', quiet_hours_end: '00:00',
      allowed_days: [0, 1, 2, 3, 4, 5, 6],
    }, 999);
    db.upsertTopic(user.id, { topicKey: 'project', title: 'المشروع', conversationId: db.ensureConversation(user.id).id });
    const now = new Date();
    db.recordProactiveMessage(user.id, null, now.toISOString(), { proposalText: 'نكمل موضوع المشروع؟', topicKey: 'project' });
    const cooled = scheduler.buildProposal(user.id, now);
    assert.equal(cooled.ok, false);
    assert.equal(cooled.reason, 'COOLDOWN');

    settings.set('continuationEnabled', false, 555);
    assert.equal(scheduler.buildProposal(user.id, now).reason, 'CONTINUATION_DISABLED');
    settings.reset('continuationEnabled', 555);
  });

  await t.test('reply target extraction (GramJS-shaped fake message)', async () => {
    const layan = require('../src/layan');
    const fake = {
      replyToMsgId: 42,
      getReplyMessage: async () => ({ text: 'شنو اسمك؟' }),
    };
    assert.deepEqual(await layan.getReplyTarget(fake), { telegramMessageId: 42, text: 'شنو اسمك؟' });
    assert.equal(await layan.getReplyTarget({}), null);
  });

  await t.test('integration: correction flow, emoji, diacritics, metrics, prompt reaches model', async () => {
    const telegramId = 773201;
    const user = db.upsertUser({ telegramId, displayName: 'Natural Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    const capturedPrompts = [];
    const originalGenerate = gemini.generate;
    let replyText = 'ايي موجودة شكو 😭';
    gemini.generate = async (systemPrompt) => {
      capturedPrompts.push(systemPrompt);
      return JSON.stringify({ messages: [{ text: replyText, type: 'answer' }], continuation: false });
    };
    try {
      const sentFirst = [];
      const first = await conversation.handleIncoming({
        telegramId, displayName: 'Natural Test', text: 'ولج موجودة؟',
        sendPart: async (part) => { sentFirst.push(part.text); },
      });
      assert.equal(first.action, 'reply');
      assert.ok(sentFirst[0].includes('😭'), 'emoji survives to the Telegram-bound part');
      assert.equal(typeof first.metrics.contextLoadMs, 'number');
      assert.equal(typeof first.metrics.promptBuildMs, 'number');
      assert.equal(typeof first.metrics.geminiMs, 'number');
      assert.ok(first.metrics.totalMs >= first.metrics.geminiMs);
      assert.ok(capturedPrompts[0].includes('NATURAL CONVERSATION (LAYAN 3.1'),
        'the 3.1 prompt actually reaches the model provider');

      // Person corrects the addressing; model (stub) answers with a
      // vocalized sentence + emoji — outbound layer must strip harakat
      // and keep the emoji, without any formal template from our side.
      replyText = 'هَلا بيك عبالي غير 😭';
      const sentSecond = [];
      const second = await conversation.handleIncoming({
        telegramId, displayName: 'Natural Test', text: 'بس اني ولد',
        sendPart: async (part) => { sentSecond.push(part.text); },
      });
      assert.equal(second.action, 'reply');
      assert.ok(capturedPrompts[1].includes('تصحيح لصياغة'), 'correction directive in prompt');
      assert.equal(DIACRITIC_RE.test(sentSecond[0]), false, 'no diacritics in outbound reply');
      assert.ok(sentSecond[0].includes('😭'), 'emoji preserved after diacritic stripping');
      const snapshot = conversationState.snapshotForPrompt(user.id);
      assert.equal(snapshot.recentCorrection.kind, 'addressing');
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('integration: reply target reaches prompt; telegram send failure is contained', async () => {
    const telegramId = 773202;
    db.upsertUser({ telegramId, displayName: 'Reply Test' });
    db.setUserStatus(telegramId, 'APPROVED');
    const capturedPrompts = [];
    const originalGenerate = gemini.generate;
    gemini.generate = async (systemPrompt) => {
      capturedPrompts.push(systemPrompt);
      return JSON.stringify({ messages: [{ text: 'اي سنو 😼', type: 'answer' }], continuation: false });
    };
    try {
      const sent = [];
      const result = await conversation.handleIncoming({
        telegramId, displayName: 'Reply Test', text: 'اي',
        replyTarget: { telegramMessageId: 314, text: 'تعرفين اسمي؟' },
        sendPart: async (part) => { sent.push(part.text); },
      });
      assert.equal(result.action, 'reply');
      assert.ok(capturedPrompts[0].includes('تعرفين اسمي؟'), 'reply-target text in prompt');
      assert.ok(sent[0].includes('😼'));

      // Telegram failure: contained as processingError, no crash, no hang.
      const failed = await conversation.handleIncoming({
        telegramId, displayName: 'Reply Test', text: 'شلونك؟',
        sendPart: async () => { throw new Error('TELEGRAM_DOWN'); },
      });
      assert.equal(failed.action, 'reply');
      assert.ok(failed.processingError, 'send failure recorded, not thrown');
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('integration: realistic conversation set (short, emoji, serious, technical)', async () => {
    const telegramId = 773203;
    db.upsertUser({ telegramId, displayName: 'Realistic Test' });
    db.setUserStatus(773203, 'APPROVED');
    const capturedPrompts = [];
    const originalGenerate = gemini.generate;
    gemini.generate = async (systemPrompt, userText) => {
      capturedPrompts.push(systemPrompt);
      if (String(userText).includes('الطابور')) {
        return JSON.stringify({
          messages: [{ text: 'الطابور يشغل مهمة وحدة كل مرة `await chain` وملف index.js يبقى كما هو', type: 'answer' }],
          continuation: false,
        });
      }
      return JSON.stringify({ messages: [{ text: 'تمام 😼', type: 'answer' }], continuation: false });
    };
    try {
      const send = async () => {};
      // New person greeting / short signals / emoji-only / serious / technical.
      await conversation.handleIncoming({ telegramId, text: 'هلا', sendPart: send });
      await conversation.handleIncoming({ telegramId, text: '😭💔', sendPart: send });
      await conversation.handleIncoming({ telegramId, text: 'تعبان وايد وعندي مشكلة بالشغل', sendPart: send });
      const sentTechnical = [];
      const technical = await conversation.handleIncoming({
        telegramId, text: 'اشرح لي كيف يعمل الطابور بالتفصيل',
        sendPart: async (part) => { sentTechnical.push(part.text); },
      });
      assert.equal(technical.action, 'reply');
      assert.ok(sentTechnical[0].includes('`await chain`'), 'code preserved in technical reply');
      assert.ok(sentTechnical[0].includes('index.js'), 'filename preserved');
      assert.equal(sentTechnical[0].includes('،'), false, 'punctuation rule still applied');

      assert.ok(capturedPrompts[1].includes('إيموجي فقط'), 'emoji-only directive present');
      assert.ok(capturedPrompts[2].includes('أوقفي المزاح'), 'serious topic stops humor');
      // State did not mix topics into a crash and user isolation holds.
      const other = conversationState.snapshotForPrompt(999999);
      assert.equal(other, null);
    } finally {
      gemini.generate = originalGenerate;
    }
  });

  await t.test('personality sources: unified 3.1 sections present, legacy shape intact', () => {
    const unified = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'personality.json'), 'utf8'));
    assert.equal(unified.version, 3.1);
    const joined = unified.unifiedStyle.join('\n');
    assert.match(joined, /التصحيح:/);
    assert.match(joined, /بلا حركات وتشكيل/);
    assert.match(joined, /لا تبادري بذكر النظام/);
    assert.match(joined, /الرسائل القصيرة جداً والإيموجي فقط/);

    const legacy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'personality_data', 'personality.json'), 'utf8'));
    for (const key of ['name', 'shortName', 'identity', 'personaFacts', 'dialect', 'style', 'interests', 'behavior', 'rules', 'responseFormatting']) {
      assert.ok(key in legacy, `legacy personality key preserved: ${key}`);
    }
    const behavior = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'response-behavior.json'), 'utf8'));
    assert.deepEqual(behavior.targets.emojiOnlyMs, [800, 2000]);
    assert.deepEqual(behavior.targets.shortMessageMs, [1500, 3000]);
    assert.deepEqual(behavior.betweenPartsMs, [700, 1800]);
  });
});
