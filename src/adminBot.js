'use strict';
/** PROJECT L — separate Telegram administration bot. */
const fs = require('fs');
const path = require('path');
const { Telegraf, Markup } = require('telegraf');
const { config } = require('./config');
const logger = require('./logger');
const db = require('./db');
const gemini = require('./gemini');
const layan = require('./layan');
const personality = require('./personality');
const tools = require('./tools');
const security = require('./security');
const scheduler = require('./scheduler');
const importer = require('./conversationImporter');
const memory = require('./memory');
// LAYAN 3.0 — interactive admin panel
const panel = require('./admin/panel');

let bot = null;
const pendingImports = new Map();
const pendingKeys = new Map();

function isAdmin(ctx) {
  return Boolean(ctx && ctx.from && security.isAdmin(ctx.from.id));
}

/**
 * LAYAN 3.0: the primary UI is the interactive panel opened by /start.
 * Legacy command replies keep a single button that re-opens the panel so old
 * flows stay navigable without duplicating the menu system.
 */
function mainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎛 فتح لوحة التحكم', 'p:home')],
  ]);
}

async function notifyAdmins(text) {
  if (!bot) return;
  for (const id of config.adminIds) {
    try { await bot.telegram.sendMessage(id, String(text || '').slice(0, 4000)); }
    catch (e) { logger.warn('admin', `تعذر إشعار المشرف ${id}: ${e.message}`); }
  }
}

function args(ctx) {
  return String(ctx.message && ctx.message.text || '').trim().split(/\s+/).slice(1);
}

function idArg(ctx, index = 0) {
  const value = Number(args(ctx)[index]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function callbackId(ctx) {
  const match = String(ctx.callbackQuery && ctx.callbackQuery.data || '').match(/(\d+)$/);
  return match ? Number(match[1]) : null;
}

async function answer(ctx, text) {
  if (ctx.callbackQuery) return ctx.answerCbQuery(text, { show_alert: true });
  return ctx.reply(text);
}

async function changeStatus(ctx, telegramId, status) {
  if (!telegramId) return ctx.reply('الاستخدام: <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const previous = user.status;
  db.setUserStatus(telegramId, status);
  db.audit(ctx.from.id, `user.${status.toLowerCase()}`, `telegram_id=${telegramId}; success=1`, true,
    { previousValue: previous, newValue: status });
  if (status === 'APPROVED') {
    try { await layan.sendMessage(telegramId, 'تم قبولك في PROJECT L أرسل رسالتك مرة أخرى لنبدأ المحادثة'); }
    catch (e) { logger.warn('admin', `تم القبول لكن تعذر إشعار المستخدم ${telegramId}`); }
  }
  return ctx.reply(`تم تغيير حالة ${telegramId} من ${previous} إلى ${status}.`, mainMenu());
}

function startAdminBot() {
  if (bot) return bot;
  if (!config.adminBotToken) {
    logger.warn('admin', 'ADMIN_BOT_TOKEN غير مضبوط — بوت الإدارة متوقف');
    return null;
  }
  bot = new Telegraf(config.adminBotToken);
  global.__notifyAdmins = notifyAdmins;
  bot.use(async (ctx, next) => {
    if (!isAdmin(ctx)) {
      // For unauthorized users: a generic message only. Nothing about the
      // admin UI, sections or capabilities is revealed.
      if (ctx.callbackQuery) await ctx.answerCbQuery('⛔ غير مصرح', { show_alert: true });
      else if (ctx.chat && ctx.chat.type === 'private') await ctx.reply('⛔ هذا البوت للمشرفين فقط.');
      // Group/channel traffic from non-admins is silently ignored.
      return;
    }
    // LAYAN 3.0: administrative input is accepted from private chats only.
    if (config.adminPrivateOnly && ctx.chat && ctx.chat.type !== 'private'
        && (ctx.callbackQuery || (ctx.message && String(ctx.message.text || '').startsWith('/')))) {
      if (ctx.callbackQuery) await ctx.answerCbQuery('الإدارة من محادثة خاصة فقط', { show_alert: true });
      else await ctx.reply('الإدارة متاحة من محادثة خاصة مع البوت فقط.');
      return;
    }
    await next();
  });

  // LAYAN 3.0 — interactive panel callbacks first; legacy actions continue
  // through the normal handler chain (backwards compatibility).
  bot.on('callback_query', async (ctx, next) => {
    const data = String(ctx.callbackQuery && ctx.callbackQuery.data || '');
    if (!data.startsWith('p:')) return next();
    try {
      await panel.handleCallback(ctx, data);
    } catch (e) {
      logger.error('admin', `خطأ في لوحة الإدارة: ${e.message}`);
      try { await ctx.answerCbQuery('صار خطأ — حاول مرة ثانية', { show_alert: true }); } catch (e2) { /* ignore */ }
    }
  });

  // /start is the single entry point to the interactive admin panel.
  bot.start(async (ctx) => {
    if (config.enableInteractiveAdmin === false) {
      return ctx.reply('مرحباً بك في مركز إدارة PROJECT L 🎛️', mainMenu());
    }
    try {
      await panel.openPanel(ctx);
    } catch (e) {
      logger.error('admin', `تعذر فتح اللوحة: ${e.message}`);
      await ctx.reply('مرحباً بك في مركز إدارة PROJECT L 🎛️', mainMenu());
    }
  });
  bot.command('panel', async (ctx) => {
    try { await panel.openPanel(ctx); } catch (e) { await ctx.reply('مرحباً بك في مركز إدارة PROJECT L 🎛️', mainMenu()); }
  });
  bot.command('cancel', async (ctx) => {
    const hadSession = panel.getSession(ctx.from.id);
    panel.clearSession(ctx.from.id);
    await ctx.reply(hadSession ? 'تم إلغاء جلسة الإدخال.' : 'لا توجد جلسة إدخال نشطة.');
  });
  bot.command('help', async (ctx) => ctx.reply(
    'الاستخدام الأساسي: أرسل /start لفتح لوحة التحكم التفاعلية — كل العمليات بالأزرار دون حفظ أوامر.\n\n'
    + 'أوامر التوافق القديمة (لا تزال تعمل):\n'
    + '/dashboard /users [بحث] /pending /user <id> /approve <id> /reject <id> /block <id> /unblock <id> /pause <id>\n'
    + '/memory <id> /reviews /relationship <id> /personality /conversations /tools /scheduler /security /audit /backups\n'
    + '/testgemini /reanalyze <id> /categories /systempause /systemresume\n\n'
    + 'أثناء جلسة إدخال: أرسل القيمة المطلوبة، أو /cancel لإلغائها. الجلسات تنتهي تلقائياً بعد المهلة المحددة.',
    mainMenu()
  ));
  bot.command('dashboard', async (ctx) => showDashboard(ctx));
  bot.command('users', async (ctx) => showUsers(ctx));
  bot.command('pending', async (ctx) => showPending(ctx));
  bot.command('status', async (ctx) => showSystem(ctx));
  bot.command('user', async (ctx) => showUser(ctx, idArg(ctx)));
  bot.command('approve', async (ctx) => changeStatus(ctx, idArg(ctx), 'APPROVED'));
  bot.command('reject', async (ctx) => changeStatus(ctx, idArg(ctx), 'REJECTED'));
  bot.command('block', async (ctx) => changeStatus(ctx, idArg(ctx), 'BLOCKED'));
  bot.command('unblock', async (ctx) => changeStatus(ctx, idArg(ctx), 'APPROVED'));
  bot.command('pause', async (ctx) => changeStatus(ctx, idArg(ctx), 'PAUSED'));
  bot.command('adduser', async (ctx) => addUser(ctx));
  bot.command('deleteuser', async (ctx) => deleteUser(ctx));
  bot.command('memory', async (ctx) => showMemory(ctx, idArg(ctx)));
  bot.command('reviews', async (ctx) => showReviews(ctx));
  bot.command('addmemory', async (ctx) => addMemory(ctx));
  bot.command('editmemory', async (ctx) => editMemory(ctx));
  bot.command('deletememory', async (ctx) => deleteMemory(ctx));
  bot.command('relationship', async (ctx) => showRelationship(ctx, idArg(ctx)));
  bot.command('familiarity', async (ctx) => setFamiliarity(ctx));
  bot.command('style', async (ctx) => setRelationshipStyle(ctx));
  bot.command('initiative', async (ctx) => showInitiative(ctx, idArg(ctx)));
  bot.command('setinitiative', async (ctx) => setInitiative(ctx));
  bot.command('personality', async (ctx) => showPersonality(ctx));
  bot.command('setdialect', async (ctx) => editPersonalityField(ctx, 'dialect'));
  bot.command('setstyle', async (ctx) => editPersonalityField(ctx, 'style.writing'));
  bot.command('sethumor', async (ctx) => editPersonalityField(ctx, 'style.humor'));
  bot.command('addrule', async (ctx) => addPersonalityRule(ctx));
  bot.command('disablerule', async (ctx) => disablePersonalityRule(ctx));
  bot.command('restorepersonality', async (ctx) => restorePersonality(ctx));
  bot.command('conversations', async (ctx) => showConversations(ctx));
  bot.command('conversation', async (ctx) => showConversation(ctx, idArg(ctx)));
  bot.command('search', async (ctx) => searchConversation(ctx));
  bot.command('import', async (ctx) => importConversation(ctx));
  bot.command('importcommit', async (ctx) => commitConversation(ctx));
  bot.command('tools', async (ctx) => showTools(ctx));
  bot.command('tool', async (ctx) => setTool(ctx));
  bot.command('gemini', async (ctx) => showGemini(ctx));
  bot.command('apikeys', async (ctx) => showApiKeys(ctx));
  bot.command('addkey', async (ctx) => addApiKey(ctx));
  bot.command('disablekey', async (ctx) => setApiKey(ctx, false));
  bot.command('deletekey', async (ctx) => setApiKey(ctx, null));
  bot.command('model', async (ctx) => setModel(ctx));
  bot.command('scheduler', async (ctx) => showScheduler(ctx));
  bot.command('security', async (ctx) => showSecurity(ctx));
  bot.command('export', async (ctx) => exportUser(ctx));
  bot.command('backup', async (ctx) => createBackup(ctx));
  bot.command('restore', async (ctx) => restoreBackup(ctx));
  bot.command('audit', async (ctx) => showAudit(ctx));
  bot.command('logs', async (ctx) => showLogs(ctx));
  bot.command('testgemini', async (ctx) => testGemini(ctx));
  bot.command('reanalyze', async (ctx) => reanalyzeMemory(ctx));
  bot.command('categories', async (ctx) => showRelationships(ctx));
  bot.command('addcategory', async (ctx) => addCategory(ctx));
  bot.command('editcategory', async (ctx) => editCategory(ctx));
  bot.command('deletecategory', async (ctx) => deleteCategory(ctx));
  bot.command('systempause', async (ctx) => setIntake(ctx, true));
  bot.command('systemresume', async (ctx) => setIntake(ctx, false));

  bot.action('dash', async (ctx) => { await ctx.answerCbQuery(); await showDashboard(ctx); });
  bot.action('users', async (ctx) => { await ctx.answerCbQuery(); await showUsers(ctx); });
  bot.action('pending', async (ctx) => { await ctx.answerCbQuery(); await showPending(ctx); });
  bot.action('gemini', async (ctx) => { await ctx.answerCbQuery(); await showGemini(ctx); });
  bot.action('system', async (ctx) => { await ctx.answerCbQuery(); await showSystem(ctx); });
  bot.action('personality', async (ctx) => { await ctx.answerCbQuery(); await showPersonality(ctx); });
  bot.action('audit', async (ctx) => { await ctx.answerCbQuery(); await showAudit(ctx); });
  bot.action('tools', async (ctx) => { await ctx.answerCbQuery(); await showTools(ctx); });
  bot.action('relationships', async (ctx) => { await ctx.answerCbQuery(); await showRelationships(ctx); });
  bot.action('conversations', async (ctx) => { await ctx.answerCbQuery(); await showConversations(ctx); });
  bot.action('scheduler', async (ctx) => { await ctx.answerCbQuery(); await showScheduler(ctx); });
  bot.action('security', async (ctx) => { await ctx.answerCbQuery(); await showSecurity(ctx); });
  bot.action('backups', async (ctx) => { await ctx.answerCbQuery(); await showBackups(ctx); });
  bot.action('reviews', async (ctx) => { await ctx.answerCbQuery(); await showReviews(ctx); });
  bot.action('memhelp', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply('استخدم /memory <telegram_id> لعرض الذاكرة و/reviews لمراجعة الاقتراحات.', mainMenu());
  });
  bot.action('back', async (ctx) => { await ctx.answerCbQuery(); await ctx.reply('القائمة الرئيسية:', mainMenu()); });
  bot.action(/^tool:toggle:(.+)$/, async (ctx) => {
    const name = ctx.match[1];
    const tool = tools.getTool(name);
    if (!tool) return ctx.answerCbQuery('الأداة غير موجودة', { show_alert: true });
    try {
      const nextState = !tool.enabled;
      tools.setToolEnabled(name, nextState, { roles: ['admin'], adminId: ctx.from.id });
      await ctx.answerCbQuery(nextState ? 'تم تفعيل الأداة' : 'تم تعطيل الأداة');
    } catch (e) { await ctx.answerCbQuery(e.publicMessage || 'تعذر تغيير حالة الأداة', { show_alert: true }); }
    await showTools(ctx);
  });
  bot.action(/^approve:(\d+)$/, async (ctx) => changeStatus(ctx, Number(ctx.match[1]), 'APPROVED'));
  bot.action(/^reject:(\d+)$/, async (ctx) => changeStatus(ctx, Number(ctx.match[1]), 'REJECTED'));
  bot.action(/^user:(\d+)$/, async (ctx) => { await ctx.answerCbQuery(); await showUser(ctx, Number(ctx.match[1])); });
  bot.action(/^review:(approve|reject):(\d+)$/, async (ctx) => {
    const status = ctx.match[1] === 'approve' ? 'approved' : 'rejected';
    const memoryId = Number(ctx.match[2]);
    db.reviewMemory(memoryId, status, ctx.from.id, 'مراجعة بوت الإدارة');
    await ctx.answerCbQuery(status === 'approved' ? 'تم اعتماد المراجعة' : 'تم رفض الاقتراح');
    await showReviews(ctx);
  });
  bot.action(/^relationship:(\d+)$/, async (ctx) => { await ctx.answerCbQuery(); await showRelationship(ctx, Number(ctx.match[1])); });

  // LAYAN 3.0: panel input sessions take priority; the legacy one-shot key
  // flow remains as a compatibility fallback. Key values are never logged or
  // echoed and are encrypted before metadata is persisted.
  bot.on('text', async (ctx) => {
    let handled = false;
    try {
      handled = await panel.handleTextInput(ctx);
    } catch (e) {
      logger.error('admin', `خطأ في جلسة إدخال اللوحة: ${e.message}`);
      await ctx.reply('صار خطأ أثناء معالجة الإدخال — أعد المحاولة أو /cancel');
      handled = true;
    }
    if (handled) return;
    const pending = pendingKeys.get(ctx.from.id);
    if (!pending) return;
    pendingKeys.delete(ctx.from.id);
    try {
      const id = db.addApiKeyMetadata(pending.provider, pending.label, String(ctx.message.text || '').trim());
      db.audit(ctx.from.id, 'apikey.add', `id=${id}; provider=${pending.provider}; label=${pending.label}`);
      await ctx.reply(`تم حفظ المفتاح المشفر بالمعرف ${id}. لن يظهر المفتاح في السجلات.`);
    } catch (e) { await ctx.reply(`تعذر حفظ المفتاح: ${e.message}`); }
  });

  bot.launch().then(() => logger.info('admin', 'بوت الإدارة يعمل')).catch((e) => logger.error('admin', `فشل بوت الإدارة: ${e.message}`));
  return bot;
}

function stopAdminBot() {
  if (bot) {
    try { bot.stop('SIGTERM'); } catch (e) { /* already stopped */ }
    bot = null;
  }
  pendingImports.clear();
  pendingKeys.clear();
  // LAYAN 3.0: admin input sessions are deliberately NOT restored after a
  // restart — dropping them safely is the documented behavior.
  panel.resetPanel();
  if (global.__notifyAdmins === notifyAdmins) delete global.__notifyAdmins;
}

async function showDashboard(ctx) {
  const s = db.getStats();
  const health = db.getDatabaseHealth();
  const g = gemini.getStatus();
  const text = `📊 لوحة المعلومات\n\n`
    + `حالة قاعدة البيانات: ${health.ok ? 'سليمة' : 'تحتاج مراجعة'}\n`
    + `المستخدمون: ${s.users} (منتظر: ${s.pending})\n`
    + `المحادثات: ${s.conversations} | الرسائل: ${s.messages}\n`
    + `الذاكرة: ${s.memories} | الأخطاء: ${s.errors}\n`
    + `المهام المجدولة: ${s.scheduled}\n`
    + `Gemini اليوم: ${s.apiToday} | النموذج: ${g.model} | المفاتيح: ${g.keys}\n`
    + `حساب ليان: ${layan.isRunning() ? 'متصل' : 'متوقف'}\n`
    + `الأدوات المفعلة: ${tools.listTools().filter((tool) => tool.enabled && tool.implemented).length}`;
  await ctx.reply(text, mainMenu());
}

async function addUser(ctx) {
  const values = args(ctx);
  const telegramId = Number(values.shift());
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0) return ctx.reply('الاستخدام: /adduser <telegram_id> [الاسم]');
  const user = db.createUser({ telegramId, displayName: values.join(' ') || null, status: 'PENDING' });
  db.audit(ctx.from.id, 'user.add', `telegram_id=${telegramId}; status=${user.status}; success=1`);
  await ctx.reply(`تمت إضافة الملف ${telegramId} بانتظار الموافقة.`);
}

async function deleteUser(ctx) {
  const telegramId = idArg(ctx);
  if (!telegramId || args(ctx)[1] !== 'confirm') return ctx.reply('للتأكيد: /deleteuser <telegram_id> confirm');
  const deleted = db.deleteUser(telegramId);
  db.audit(ctx.from.id, 'user.delete', `telegram_id=${telegramId}; success=${deleted ? 1 : 0}`);
  await ctx.reply(deleted ? `تم حذف ملف ${telegramId} وفق الطلب المؤكد.` : 'المستخدم غير موجود.');
}

async function showUsers(ctx) {
  const query = args(ctx).join(' ');
  const users = query ? db.searchUsers(query, 30) : db.listUsers(30);
  if (!users.length) return ctx.reply('لا يوجد مستخدمون بعد.', mainMenu());
  const lines = users.map((user) => `• ${user.preferred_name || user.display_name || user.username || 'بدون اسم'} — ${user.status} — ${user.telegram_id}`);
  await ctx.reply(`👥 المستخدمون\n\n${lines.join('\n')}`, mainMenu());
}

async function showPending(ctx) {
  const pending = db.listPendingUsers();
  if (!pending.length) return ctx.reply('لا توجد طلبات منتظرة ✅', mainMenu());
  for (const user of pending) {
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('✅ قبول', `approve:${user.telegram_id}`), Markup.button.callback('❌ رفض', `reject:${user.telegram_id}`)],
      [Markup.button.callback('تفاصيل', `user:${user.telegram_id}`), Markup.button.callback('القائمة', 'back')],
    ]);
    await ctx.reply(`⏳ طلب جديد:\n${user.display_name || user.username || '-'}\n${user.telegram_id}\n${user.created_at}`, keyboard);
  }
}

async function showUser(ctx, telegramId) {
  if (!telegramId) return ctx.reply('الاستخدام: /user <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const memories = db.getMemories(user.id, 5);
  const topics = db.getTopics(user.id, 5);
  const relationship = db.getRelationship(user.id);
  const initiative = db.getInitiativePreferences(user.id);
  const text = `👤 ${user.display_name || user.username || user.telegram_id}\n`
    + `المعرف: ${user.telegram_id} | الحالة: ${user.status}\n`
    + `آخر نشاط: ${user.last_seen || '-'}\n`
    + `العلاقة: ${relationship.category} | الألفة: ${relationship.familiarity}/10\n`
    + `المبادرة: ${initiative.enabled ? 'مفعلة' : 'متوقفة'} | موافقة استباقية: ${initiative.proactive_consent ? 'نعم' : 'لا'}\n`
    + `المواضيع: ${topics.map((topic) => topic.title).join(' | ') || '-'}\n`
    + `الذاكرة الأخيرة: ${memories.map((memory) => memory.category).join(' | ') || '-'}`;
  await ctx.reply(text, mainMenu());
}

async function showMemory(ctx, telegramId) {
  if (!telegramId) return ctx.reply('الاستخدام: /memory <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const memories = db.getMemories(user.id, 50);
  const lines = memories.length ? memories.map((memory) => {
    const sources = db.getMemorySources(memory.id).map((source) => source.source_ref || source.source_type).join(',');
    return `• #${memory.id} [${memory.layer}/${memory.category}] ${memory.content}\n  حالة: ${memory.review_status} | موافقة: ${memory.consent_status} | مصدر: ${sources || memory.source}`;
  }) : ['لا توجد ذاكرة محفوظة بعد.'];
  const keyboard = memories.some((memory) => memory.review_status === 'pending')
    ? Markup.inlineKeyboard([[Markup.button.callback('مراجعة الاقتراحات', 'reviews')], [Markup.button.callback('القائمة', 'back')]])
    : mainMenu();
  await ctx.reply(`🧠 ذاكرة ${user.display_name || user.telegram_id}\n\n${lines.join('\n')}`.slice(0, 4000), keyboard);
}

async function showReviews(ctx) {
  const reviews = db.getMemoryReviews(null, 30).filter((review) => review.status === 'pending');
  if (!reviews.length) return ctx.reply('لا توجد اقتراحات بانتظار المراجعة.', mainMenu());
  for (const review of reviews) {
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('✅ اعتماد المراجعة', `review:approve:${review.memory_id}`), Markup.button.callback('❌ رفض', `review:reject:${review.memory_id}`)],
    ]);
    await ctx.reply(`🧠 اقتراح #${review.memory_id} للمستخدم ${review.user_id}\n${review.content}\nالمصدر/الحالة: ${review.category} | ${review.layer}`, keyboard);
  }
}

async function addMemory(ctx) {
  const values = args(ctx);
  const telegramId = Number(values.shift());
  const category = values.shift();
  const content = values.join(' ');
  const user = db.getUserByTelegramId(telegramId);
  if (!user || !category || !content) return ctx.reply('الاستخدام: /addmemory <telegram_id> <category> <content>');
  const memory = require('./memory').addAdminMemory(user.id, { category, content }, ctx.from.id);
  await ctx.reply(`تمت إضافة ذاكرة إدارية #${memory.id}.`);
}

async function editMemory(ctx) {
  const values = args(ctx);
  const memoryId = Number(values.shift());
  const field = values.shift();
  const value = values.join(' ');
  if (!memoryId || !field || !value || !['content', 'category', 'layer'].includes(field)) {
    return ctx.reply('الاستخدام: /editmemory <memory_id> <content|category|layer> <value>');
  }
  const updated = require('./memory').updateAdminMemory(memoryId, { [field]: value }, ctx.from.id);
  await ctx.reply(updated ? `تم تعديل الذاكرة #${memoryId}.` : 'الذاكرة غير موجودة.');
}

async function deleteMemory(ctx) {
  const memoryId = idArg(ctx);
  if (!memoryId) return ctx.reply('الاستخدام: /deletememory <memory_id>');
  const deleted = db.deleteMemory(memoryId);
  db.audit(ctx.from.id, 'memory.delete', `memory_id=${memoryId}; success=${deleted ? 1 : 0}`);
  await ctx.reply(deleted ? `تم حذف الذاكرة #${memoryId}.` : 'الذاكرة غير موجودة.');
}

async function showRelationships(ctx) {
  const categories = db.listRelationshipCategories();
  await ctx.reply(`🔗 تصنيفات العلاقات:\n${categories.map((category) => `• ${category.name_ar || category.name} (${category.key}) — ${category.is_active ? 'نشط' : 'غير نشط'}`).join('\n')}`, mainMenu());
}

async function showRelationship(ctx, telegramId) {
  if (!telegramId) return ctx.reply('الاستخدام: /relationship <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const relationship = db.getRelationship(user.id);
  await ctx.reply(`🔗 سياق التعامل\n${JSON.stringify({
    category: relationship.category, familiarity: relationship.familiarity,
    communicationStyle: relationship.communication_style, boundaries: relationship.boundaries,
    sharedTopics: relationship.shared_topics, adminNotes: relationship.admin_notes,
  }, null, 2)}`.slice(0, 4000), mainMenu());
}

async function setFamiliarity(ctx) {
  const values = args(ctx);
  const telegramId = Number(values[0]);
  const familiarity = Number(values[1]);
  const user = db.getUserByTelegramId(telegramId);
  if (!user || !Number.isFinite(familiarity)) return ctx.reply('الاستخدام: /familiarity <telegram_id> <0-10>');
  db.updateRelationship(user.id, { familiarity }, ctx.from.id);
  await ctx.reply(`تم تحديث الألفة إلى ${familiarity}.`);
}

async function setRelationshipStyle(ctx) {
  const values = args(ctx);
  const telegramId = Number(values.shift());
  const style = values.join(' ');
  const user = db.getUserByTelegramId(telegramId);
  if (!user || !style) return ctx.reply('الاستخدام: /style <telegram_id> <أسلوب التواصل>');
  db.updateRelationship(user.id, { communication_style: style }, ctx.from.id);
  await ctx.reply('تم تحديث أسلوب التواصل.');
}

async function showInitiative(ctx, telegramId) {
  if (!telegramId) return ctx.reply('الاستخدام: /initiative <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const preferences = db.getInitiativePreferences(user.id);
  await ctx.reply(`⏰ المبادرة\n${JSON.stringify(preferences, null, 2)}`.slice(0, 4000), mainMenu());
}

async function setInitiative(ctx) {
  const values = args(ctx);
  const telegramId = Number(values[0]);
  const enabled = values[1] === 'on' || values[1] === 'true';
  const consent = values[2] === 'consent' || values[2] === 'yes';
  const max = Number(values[3] || 1);
  const user = db.getUserByTelegramId(telegramId);
  if (!user || !values[1] || !values[2]) return ctx.reply('الاستخدام: /setinitiative <telegram_id> <on|off> <consent|no> [max]');
  db.updateInitiativePreferences(user.id, { enabled, proactive_consent: consent, max_per_day: max }, ctx.from.id);
  await ctx.reply('تم تحديث إعدادات المبادرة.');
}

async function showPersonality(ctx) {
  const p = personality.getPersonality();
  const versions = db.getPromptVersions('personality');
  await ctx.reply(`🎭 ${p.name || 'Layan'}\nاللهجة: ${p.dialect || '-'}\nالهوية: ${p.identity || '-'}\nالأسلوب: ${p.style && p.style.writing || '-'}\nالمزاح: ${p.style && p.style.humor || '-'}\nالقواعد: ${(p.rules || []).length}\nالنسخ المحفوظة: ${versions.length}\nمرجع الملف: ${personality.getPersonalityRevision()}`, mainMenu());
}

async function editPersonalityField(ctx, field) {
  const value = args(ctx).join(' ');
  if (!value) return ctx.reply(`أرسل قيمة بعد الأمر. الحقل: ${field}`);
  try {
    personality.updatePersonality({ [field]: value }, ctx.from.id);
    await ctx.reply(`تم تحديث ${field} وحفظ نسخة جديدة.`);
  } catch (e) { await ctx.reply(`تعذر التحديث: ${e.message}`); }
}

async function addPersonalityRule(ctx) {
  const rule = args(ctx).join(' ');
  if (!rule) return ctx.reply('الاستخدام: /addrule <قاعدة>');
  const p = personality.getPersonality();
  try {
    personality.updatePersonality({ rules: [...(p.rules || []), rule] }, ctx.from.id);
    await ctx.reply('تمت إضافة القاعدة وحفظ نسخة.');
  } catch (e) { await ctx.reply(e.message); }
}

async function disablePersonalityRule(ctx) {
  const index = Number(args(ctx)[0]);
  const p = personality.getPersonality();
  if (!Number.isInteger(index) || index < 0 || index >= (p.rules || []).length) return ctx.reply('فهرس القاعدة غير صالح.');
  const disabled = new Set(Array.isArray(p.disabledRules) ? p.disabledRules : []);
  disabled.add(index);
  try {
    personality.updatePersonality({ disabledRules: [...disabled] }, ctx.from.id);
    await ctx.reply(`تم تعطيل القاعدة ${index} مؤقتاً.`);
  } catch (e) { await ctx.reply(e.message); }
}

async function restorePersonality(ctx) {
  const version = args(ctx).join(' ');
  if (!version) return ctx.reply('الاستخدام: /restorepersonality <version>');
  try { personality.restorePersonalityVersion(version, ctx.from.id); await ctx.reply('تمت استعادة النسخة.'); }
  catch (e) { await ctx.reply(e.message); }
}

async function showConversations(ctx) {
  const rows = db.listConversations(null, 30);
  if (!rows.length) return ctx.reply('لا توجد محادثات.', mainMenu());
  await ctx.reply(`💬 المحادثات\n${rows.map((row) => `• #${row.id} — مستخدم ${row.user_id} — ${row.updated_at || row.created_at}`).join('\n')}`, mainMenu());
}

async function showConversation(ctx, conversationId) {
  if (!conversationId) return ctx.reply('الاستخدام: /conversation <conversation_id>');
  const conversation = db.getConversationById(conversationId);
  if (!conversation) return ctx.reply('المحادثة غير موجودة.');
  const messages = db.getMessagesByConversation(conversationId, 50);
  const text = messages.map((message) => `#${message.id} ${message.role}: ${message.text}`).join('\n');
  await ctx.reply(text ? text.slice(0, 4000) : 'لا توجد رسائل.', mainMenu());
}

async function searchConversation(ctx) {
  const values = args(ctx);
  const telegramId = Number(values.shift());
  const query = values.join(' ');
  const user = db.getUserByTelegramId(telegramId);
  if (!user || !query) return ctx.reply('الاستخدام: /search <telegram_id> <query>');
  const messages = db.searchMessages(user.id, query, 30);
  await ctx.reply(messages.length ? messages.map((message) => `#${message.id} ${message.role}: ${message.text}`).join('\n').slice(0, 4000) : 'لا توجد نتائج.', mainMenu());
}

function resolveImportPath(filename) {
  const root = path.resolve(config.importsDir);
  const resolved = path.resolve(root, String(filename || ''));
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error('الملف يجب أن يكون داخل مجلد imports');
  if (!/\.(json|csv|txt)$/i.test(resolved)) throw new Error('صيغة الملف غير مدعومة');
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size > 10 * 1024 * 1024) throw new Error('الملف غير موجود أو أكبر من 10MB');
  return resolved;
}

async function importConversation(ctx) {
  const values = args(ctx);
  const telegramId = Number(values.shift());
  const filename = values.join(' ');
  try {
    const file = resolveImportPath(filename);
    const draft = importer.analyzeImport(fs.readFileSync(file), { telegramId, format: path.extname(file).slice(1).toLowerCase() });
    pendingImports.set(`${ctx.from.id}:${telegramId}`, draft);
    await ctx.reply(`تم تحليل الملف دون حفظ شيء.\nالرسائل: ${draft.messageCount} | رسائل المستخدم: ${draft.ownMessageCount}\nالمواضيع: ${draft.topics.length} | مسودات الذاكرة: ${draft.memoryDrafts.length}\n${draft.warnings.join('\n')}\nاستخدم /importcommit ${telegramId} بعد المراجعة.`, mainMenu());
  } catch (e) { await ctx.reply(`تعذر الاستيراد: ${e.message}`); }
}

async function commitConversation(ctx) {
  const telegramId = idArg(ctx);
  const key = `${ctx.from.id}:${telegramId}`;
  const draft = pendingImports.get(key);
  if (!draft) return ctx.reply('أعد /import أولاً لمراجعة المسودة.');
  try {
    const result = importer.commitImport(draft, { adminId: ctx.from.id, telegramId });
    pendingImports.delete(key);
    await ctx.reply(`تم إنشاء دفعة ${result.batchId} ورسائل ${result.messageCount}. الذاكرة تبقى للمراجعة.`);
  } catch (e) { await ctx.reply(`تعذر الاعتماد: ${e.message}`); }
}

async function showTools(ctx) {
  const list = tools.listTools();
  const lines = list.map((tool) => {
    const state = !tool.implemented ? 'غير منفذة' : (tool.enabled ? 'مفعلة' : 'معطلة');
    const metrics = tool.implemented ? ` | نجح ${tool.successes} / فشل ${tool.failures}` : '';
    return `• ${tool.enabled ? '🟢' : '🔴'} ${tool.label} — ${state}${metrics}`;
  });
  const rows = list.filter((tool) => tool.implemented).map((tool) => [Markup.button.callback(`${tool.enabled ? '❌ تعطيل' : '✅ تفعيل'} ${tool.label}`, `tool:toggle:${tool.name}`)]);
  rows.push([Markup.button.callback('🔙 القائمة', 'back')]);
  await ctx.reply(`🛠️ إدارة الأدوات\n\n${lines.join('\n')}\n\nلا تُحفظ المدخلات أو نتائج OCR في سجل الاستخدام.`, Markup.inlineKeyboard(rows));
}

async function setTool(ctx) {
  const values = args(ctx);
  const name = values[0];
  const enabled = values[1] === 'on' || values[1] === 'true';
  try {
    tools.setToolEnabled(name, enabled, { roles: ['admin'], adminId: ctx.from.id });
    await ctx.reply(`تم تغيير حالة ${name}.`);
  } catch (e) { await ctx.reply(e.publicMessage || e.message); }
}

async function showGemini(ctx) {
  const status = gemini.getStatus();
  await ctx.reply(`🤖 Gemini\nالنموذج: ${status.model}\nالمفاتيح: ${status.keys}\nالطلبات/دقيقة: ${status.perMinute}\nالطلبات/يوم: ${status.perDay}\nاستهلاك اليوم: ${status.todayDb}`, mainMenu());
}

async function showApiKeys(ctx) {
  const rows = db.listApiKeyMetadata();
  await ctx.reply(rows.length ? `🔑 مفاتيح API (لا تظهر القيم):\n${rows.map((row) => `#${row.id} ${row.provider} | ${row.key_label} | ${row.enabled ? 'نشط' : 'معطل'}`).join('\n')}` : 'لا توجد مفاتيح مخزنة. استخدم /addkey.', mainMenu());
}

async function addApiKey(ctx) {
  const values = args(ctx);
  const provider = values[0] || 'gemini';
  const label = values.slice(1).join(' ') || 'key';
  if (!config.dataEncryptionKey) return ctx.reply('افتح DATA_ENCRYPTION_KEY قبل إضافة مفاتيح.');
  pendingKeys.set(ctx.from.id, { provider, label });
  await ctx.reply('أرسل المفتاح الآن مرة واحدة. لن يتم تكراره أو تسجيله.');
}

async function setApiKey(ctx, enabled) {
  const id = idArg(ctx);
  if (!id) return ctx.reply('الاستخدام: /disablekey <id> أو /deletekey <id>');
  const changed = enabled === null ? db.deleteApiKeyMetadata(id) : db.setApiKeyEnabled(id, enabled);
  db.audit(ctx.from.id, enabled === null ? 'apikey.delete' : 'apikey.disable', `id=${id}; success=${changed ? 1 : 0}`);
  await ctx.reply(changed ? 'تم تحديث المفتاح.' : 'المفتاح غير موجود.');
}

async function setModel(ctx) {
  const model = args(ctx).join(' ');
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(model)) return ctx.reply('الاستخدام: /model <model-id>');
  config.geminiModel = model;
  db.setSetting('gemini.model', model);
  db.audit(ctx.from.id, 'gemini.model', `model=${model}`);
  await ctx.reply(`تم تغيير النموذج إلى ${model}.`);
}

async function showScheduler(ctx) {
  const tasks = db.getScheduledTasks(null, 30);
  await ctx.reply(`⏰ المهام\n${tasks.length ? tasks.map((task) => `#${task.id} ${task.type} | ${task.status} | ${task.scheduled_for}`).join('\n') : 'لا توجد مهام.'}`, mainMenu());
}

async function showSystem(ctx) {
  const stats = db.getStats();
  await ctx.reply(`⚙️ النظام\nحساب ليان: ${layan.isRunning() ? 'يعمل' : 'متوقف'}\nالمستخدمون: ${stats.users}\nالرسائل: ${stats.messages}\nالذاكرة: ${stats.memories}\nالمنطقة: ${config.timezone}\nالموافقة مطلوبة: ${config.requireApproval ? 'نعم' : 'لا'}\nاستقبال الطلبات: ${db.isIntakePaused() ? 'متوقف إدارياً' : 'يعمل'}`, mainMenu());
}

async function showSecurity(ctx) {
  const health = db.getDatabaseHealth();
  await ctx.reply(`🔐 الأمان والخصوصية\nقاعدة البيانات: ${health.ok ? 'سليمة' : 'غير سليمة'}\nتشفير الحقول: ${config.dataEncryptionKey ? 'مفعّل' : 'غير مفعّل'}\nالاحتفاظ بالرسائل: ${config.messageRetentionDays || 'غير مضبوط في البيئة'}\nالاحتفاظ بالوسائط: ${config.mediaRetentionDays || 'غير مضبوط في البيئة'}\nسياسة الذاكرة: ${config.memoryConsentPolicy} (D-04 معتمد: review)`, mainMenu());
}

async function exportUser(ctx) {
  const telegramId = idArg(ctx);
  if (!telegramId) return ctx.reply('الاستخدام: /export <telegram_id>');
  try {
    const file = security.writeUserExport(telegramId, ctx.from.id);
    if (!file) return ctx.reply('المستخدم غير موجود.');
    await ctx.replyWithDocument({ source: file }, { caption: `تصدير بيانات المستخدم ${telegramId}` });
  } catch (e) { await ctx.reply(`تعذر التصدير: ${e.message}`); }
}

async function createBackup(ctx) {
  try {
    const file = db.createBackup();
    await ctx.replyWithDocument({ source: file }, { caption: 'نسخة احتياطية مشفرة' });
  } catch (e) { await ctx.reply(`تعذر إنشاء النسخة: ${e.message}`); }
}

async function restoreBackup(ctx) {
  const filename = args(ctx).join(' ');
  try {
    const restored = db.restoreBackup(filename);
    await ctx.reply(`تم فحص واستعادة نسخة جديدة دون استبدال القاعدة الحالية: ${path.basename(restored)}`);
  } catch (e) { await ctx.reply(`تعذر الاستعادة: ${e.message}`); }
}

async function showBackups(ctx) {
  let files = [];
  try { files = fs.readdirSync(config.backupsDir).filter((file) => file.endsWith('.db')); } catch (e) { /* empty */ }
  await ctx.reply(files.length ? `💾 النسخ\n${files.join('\n')}\nاستخدم /restore <filename>` : 'لا توجد نسخ احتياطية.', mainMenu());
}

async function testGemini(ctx) {
  const provider = args(ctx)[0] || null;
  const result = await gemini.testProviderConnection(provider);
  await ctx.reply(result.ok
    ? `✅ اتصال ${result.provider} ناجح (${result.durationMs}ms)`
    : `❌ اتصال ${result.provider} فشل: ${result.errorCode} (${result.durationMs}ms)`, mainMenu());
}

async function reanalyzeMemory(ctx) {
  const telegramId = idArg(ctx);
  if (!telegramId) return ctx.reply('الاستخدام: /reanalyze <telegram_id>');
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.reply('المستخدم غير موجود.');
  const result = memory.reanalyzeUserMessages(user.id, { actorId: ctx.from.id });
  return ctx.reply(`🔁 إعادة تحليل ذاكرة ${telegramId}: فُحصت ${result.scanned} رسالة، مقترحات جديدة ${result.saved} (منها بانتظار المراجعة ${result.proposals}).`, mainMenu());
}

function categoryKeyArg(ctx) {
  const text = String(ctx.message && ctx.message.text || '');
  const quoted = text.match(/"([^"]+)"/);
  if (quoted) return quoted[1];
  return args(ctx)[0] || null;
}

async function addCategory(ctx) {
  const key = categoryKeyArg(ctx);
  const parts = args(ctx);
  const nameAr = parts.slice(1).join(' ').trim();
  if (!key || !nameAr) return ctx.reply('الاستخدام: /addcategory <Key> <الاسم العربي> — للمفاتيح متعددة الكلمات ضعها بين علامتي تنصيص');
  try {
    db.saveRelationshipCategory(key, { name: key, name_ar: nameAr });
    db.audit(ctx.from.id, 'category.add', `key=${key}`, true, { previousValue: null, newValue: nameAr });
    return ctx.reply(`تمت إضافة التصنيف ${key} (${nameAr}).`, mainMenu());
  } catch (e) { return ctx.reply(`تعذر الإضافة: ${e.message}`); }
}

async function editCategory(ctx) {
  const key = categoryKeyArg(ctx);
  const field = args(ctx).find((part, index) => index > 0 && !String(ctx.message.text).includes(`"${part}"`));
  const allowed = ['name', 'name_ar', 'description', 'communication_style', 'initiative_level', 'familiarity_min', 'familiarity_max', 'is_active'];
  if (!key || !field || !allowed.includes(field)) {
    return ctx.reply(`الاستخدام: /editcategory <Key> <${allowed.join('|')}> <القيمة>`);
  }
  const text = String(ctx.message.text || '');
  const valueText = text.slice(text.indexOf(field) + field.length).trim();
  if (!valueText) return ctx.reply('القيمة مفقودة.');
  const value = ['familiarity_min', 'familiarity_max', 'is_active'].includes(field) ? Number(valueText) : valueText;
  try {
    const before = db.getRelationshipCategory(key);
    if (!before) return ctx.reply('التصنيف غير موجود.');
    db.saveRelationshipCategory(key, { [field]: value });
    db.audit(ctx.from.id, 'category.edit', `key=${key}; field=${field}`, true,
      { previousValue: String(before[field] ?? ''), newValue: String(value) });
    return ctx.reply(`تم تحديث ${field} للتصنيف ${key}.`, mainMenu());
  } catch (e) { return ctx.reply(`تعذر التعديل: ${e.message}`); }
}

async function deleteCategory(ctx) {
  const key = args(ctx).join(' ');
  const quoted = String(ctx.message && ctx.message.text || '').match(/"([^"]+)"/);
  const categoryKey = quoted ? quoted[1] : key.trim();
  if (!categoryKey) return ctx.reply('الاستخدام: /deletecategory <Key> — للمفاتيح متعددة الكلمات ضعها بين علامتي تنصيص');
  try {
    const result = db.deleteRelationshipCategory(categoryKey);
    db.audit(ctx.from.id, 'category.delete', `key=${categoryKey}`, true,
      { previousValue: categoryKey, newValue: result.deactivated ? 'deactivated' : 'deleted' });
    return ctx.reply(result.deactivated
      ? `التصنيف ${categoryKey} مستخدم من ${result.users} مستخدم؛ تم تعطيله بدل حذفه.`
      : `تم حذف التصنيف ${categoryKey}.`, mainMenu());
  } catch (e) { return ctx.reply(`تعذر الحذف: ${e.message}`); }
}

async function setIntake(ctx, paused) {
  db.setIntakePaused(paused, ctx.from.id);
  await ctx.reply(paused
    ? '⏸ تم إيقاف استقبال الطلبات مؤقتاً. ستُحفظ الرسائل دون رد حتى الاستئناف.'
    : '▶ تم استئناف استقبال الطلبات.', mainMenu());
}

async function showAudit(ctx) {
  const rows = db.getRecentAudit(20);
  if (!rows.length) return ctx.reply('لا يوجد سجل تدقيق بعد.', mainMenu());
  await ctx.reply(`📝 سجل التدقيق\n\n${rows.map((row) => `• ${row.created_at} — ${row.action} — ${row.details}${row.previous_value != null || row.new_value != null ? ` (${row.previous_value ?? '—'} ← ${row.new_value ?? '—'})` : ''}`).join('\n')}`.slice(0, 4000), mainMenu());
}

async function showLogs(ctx) {
  try {
    const file = path.join(config.logsDir, 'app.log');
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-30) : [];
    const text = lines.map((line) => security.redactSensitive(line)).join('\n');
    await ctx.reply(text ? text.slice(-4000) : 'لا توجد سجلات.', mainMenu());
  } catch (e) { await ctx.reply(`تعذر قراءة السجلات: ${e.message}`); }
}

module.exports = {
  startAdminBot,
  stopAdminBot,
  notifyAdmins,
  isAdmin,
  showDashboard,
  showUsers,
  showPending,
  showMemory,
  showReviews,
  showPersonality,
  showTools,
  showAudit,
};
