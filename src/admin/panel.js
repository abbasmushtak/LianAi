'use strict';
/**
 * LAYAN 3.0 — Interactive admin panel (a small app inside the admin bot).
 *
 * Design rules enforced here:
 *  - Entry via /start; everything else is inline buttons, nested menus, a
 *    persistent back/home row and in-place message editing (no message spam).
 *  - Every callback is authorized by the adminBot middleware (verified admin
 *    id + private chat) BEFORE reaching this code; this module never trusts
 *    callback data alone for sensitive operations — value inputs run through
 *    per-admin input sessions with expiry, and destructive operations ask
 *    for explicit confirmation.
 *  - Callback data contains ids/names only — never secrets, never values.
 *  - Secrets (API keys) are only ever stored via the encrypted keys store
 *    and displayed as status/masked, never in full, never in logs.
 *  - Numbers shown are real DB counters — nothing invented.
 */
const fs = require('fs');
const path = require('path');
const { Markup } = require('telegraf');
const { config } = require('../config');
const logger = require('../logger');
const db = require('../db');
const gemini = require('../gemini');
const layan = require('../layan');
const personality = require('../personality');
const tools = require('../tools');
const security = require('../security');
const memory = require('../memory');
const chatQueue = require('../timing/chatQueue');
const settings = require('../settings');
const configLoader = require('../configLoader');

const HOME_TITLE = 'LAYAN AI — لوحة التحكم';
const PAGE_SIZE = 8;
const LOG_PAGE_SIZE = 25;

const sessions = new Map(); // adminId -> { kind, key, prompt, expiresAt, meta }
const confirms = new Map(); // adminId -> { action, arg, label, expiresAt }
const panelMessages = new Map(); // chatId -> message id of the panel view
const lastCallback = new Map(); // adminId -> { data, at } (debounce)

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------
function sessionTimeoutMs() {
  return Math.max(30, config.adminSessionTimeoutSeconds) * 1000;
}

function setSession(adminId, session) {
  sessions.set(adminId, { ...session, expiresAt: Date.now() + sessionTimeoutMs() });
}

function getSession(adminId) {
  const session = sessions.get(adminId);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    sessions.delete(adminId);
    return null;
  }
  return session;
}

function clearSession(adminId) {
  sessions.delete(adminId);
}

function sessionDeadlineMinutes() {
  return Math.max(1, Math.round(sessionTimeoutMs() / 60000));
}

// ---------------------------------------------------------------------------
// Small rendering helpers
// ---------------------------------------------------------------------------
function navRow(viewKey, { home = true, refresh = true } = {}) {
  const row = [];
  if (viewKey && viewKey !== 'home') row.push(Markup.button.callback('🔙 رجوع', `p:back`));
  if (refresh) row.push(Markup.button.callback('🔄 تحديث', `p:refresh`));
  if (home) row.push(Markup.button.callback('🏠 الرئيسية', `p:home`));
  return row;
}

function mainKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('👤 المستخدمون', 'p:users'), Markup.button.callback('🧠 الشخصية', 'p:personality')],
    [Markup.button.callback('💬 المحادثات', 'p:conversations'), Markup.button.callback('⚙️ الإعدادات', 'p:settings')],
    [Markup.button.callback('🤖 الذكاء الاصطناعي', 'p:ai'), Markup.button.callback('🛠 الأدوات', 'p:tools')],
    [Markup.button.callback('📊 الإحصائيات', 'p:stats'), Markup.button.callback('📋 السجلات', 'p:logs')],
    [Markup.button.callback('🔐 الأمان', 'p:security'), Markup.button.callback('⏳ الطلبات', 'p:pending')],
    [Markup.button.callback('🔄 تحديث الحالة', 'p:refresh')],
  ]);
}

function fmtUser(user) {
  return user.preferred_name || user.display_name || user.username || `#${user.telegram_id}`;
}

function boolText(value) { return value ? 'مفعّل' : 'معطل'; }

function settingValueText(entry, value) {
  if (entry.type === 'bool') return boolText(value);
  if (entry.type === 'enum') {
    const labels = { short: 'مختصر', balanced: 'متوازن', detailed: 'مفصل عند الحاجة', iraqi_basra: 'عراقية بصرية', iraqi_light: 'عراقية خفيفة', clear_arabic: 'عربية واضحة' };
    return labels[value] || String(value);
  }
  return String(value);
}

// ---------------------------------------------------------------------------
// Views — each returns { text, keyboard }
// ---------------------------------------------------------------------------
function viewHome() {
  const s = db.getStats();
  const g = gemini.getStatus();
  const health = db.getDatabaseHealth();
  const text = [
    `${HOME_TITLE}`,
    '',
    `حالة النظام: ${layan.isRunning() ? 'متصل ✅' : 'غير متصل ⚠️'}`,
    `حالة ليان: ${layan.isRunning() ? 'نشطة' : 'متوقفة'}`,
    `استقبال الطلبات: ${db.isIntakePaused() ? 'متوقف إدارياً' : 'يعمل'}`,
    `المحادثات النشطة (آخر 15 دقيقة): ${db.countRecentActiveChats(15)}`,
    `طوابير الرسائل الحالية: ${chatQueue.stats().queues}`,
    `المستخدمون المسجلون: ${s.users} (منتظرون: ${s.pending})`,
    `مزود الذكاء الاصطناعي: ${g.provider} — النموذج: ${g.model}`,
    `حالة قاعدة البيانات: ${health.ok ? 'سليمة' : 'تحتاج مراجعة'}`,
    '',
    'اختر القسم:',
  ].join('\n');
  return { text, keyboard: mainKeyboard() };
}

function viewUsers(page = 1) {
  const total = db.countUsers();
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const users = db.listUsersPage((current - 1) * PAGE_SIZE, PAGE_SIZE);
  const lines = users.length
    ? users.map((user, index) => `${(current - 1) * PAGE_SIZE + index + 1}. ${fmtUser(user)} — ${user.telegram_id} — ${user.status}`)
    : ['لا يوجد مستخدمون بعد.'];
  const rows = [];
  if (users.length) {
    const pageButtons = users.slice(0, 4).map((user) => Markup.button.callback(`${fmtUser(user).slice(0, 12)}`, `p:u:${user.telegram_id}`));
    rows.push(pageButtons);
  }
  const nav = [];
  if (current > 1) nav.push(Markup.button.callback('السابق', `p:users:${current - 1}`));
  nav.push(Markup.button.callback(`${current}/${pages}`, 'p:noop'));
  if (current < pages) nav.push(Markup.button.callback('التالي', `p:users:${current + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback('🔍 بحث', 'p:usearch')]);
  rows.push(navRow('users'));
  return {
    text: `👥 المستخدمون — الصفحة ${current} من ${pages}\nالمجموع: ${total}\n\n${lines.join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows),
  };
}

function viewUser(telegramId) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const relationship = db.getRelationship(user.id);
  const lrsState = db.getLrsState(user.id);
  const memories = db.getMemories(user.id, 200);
  const text = [
    `👤 ملف المستخدم`,
    '',
    `الاسم: ${fmtUser(user)}`,
    `المعرف: ${user.telegram_id}`,
    `اسم المستخدم: ${user.username || '—'}`,
    `الحالة: ${user.status}`,
    `أول تواصل: ${user.first_seen || 'غير مسجل'}`,
    `آخر نشاط: ${user.last_seen || 'غير مسجل'}`,
    `عدد الرسائل (إحصائي): ${user.total_messages ?? 0}`,
    `مستوى الميانة (LRS): ${lrsState ? lrsState.relationship_level : 1}/8`,
    `تصنيف العلاقة: ${relationship.category}`,
    `الذاكرة: ${memories.length} عنصر`,
    `تفضيل الأسلوب: ${relationship.communication_style || 'غير مسجل'}`,
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('📄 البيانات الأساسية', `p:u:${telegramId}:basic`), Markup.button.callback('🧠 الذاكرة', `p:u:${telegramId}:mem`)],
    [Markup.button.callback('💚 الميانة والأسلوب', `p:u:${telegramId}:miana`), Markup.button.callback('✏️ تعديل البيانات', `p:u:${telegramId}:edit`)],
    [Markup.button.callback('🔒 الخصوصية والحذف', `p:u:${telegramId}:privacy`)],
    navRow(`u:${telegramId}`),
  ]);
  return { text, keyboard };
}

function viewUserBasic(telegramId) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const topics = db.getTopics(user.id, 10);
  const initiative = db.getInitiativePreferences(user.id);
  const text = [
    `📄 البيانات الأساسية — ${fmtUser(user)}`,
    '',
    `المعرف: ${user.telegram_id}`,
    `الحالة: ${user.status}`,
    `الاسم المفضل: ${user.preferred_name || 'غير مسجل'}`,
    `اللغة المفضلة: ${user.preferred_language || 'غير مسجل'}`,
    `اللهجة المفضلة: ${user.preferred_dialect || 'غير مسجل'}`,
    `تفضيل طول الردود: ${user.message_length_preference || 'غير مسجل'}`,
    `المواضيع المفتوحة: ${topics.map((topic) => topic.title).join(' | ') || 'لا يوجد'}`,
    `المبادرة: ${initiative.enabled ? 'مفعلة' : 'متوقفة'} | موافقة استباقية: ${initiative.proactive_consent ? 'نعم' : 'لا'}`,
  ].join('\n');
  return { text, keyboard: Markup.inlineKeyboard([[Markup.button.callback('🔙 رجوع للملف', `p:u:${telegramId}`)], navRow(`u:${telegramId}:basic`)]) };
}

function viewUserMemory(telegramId, page = 1) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const memories = db.getMemories(user.id, 200);
  const pages = Math.max(1, Math.ceil(memories.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const slice = memories.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const lines = slice.length
    ? slice.map((item) => `#${item.id} [${item.category}] ${String(item.content).slice(0, 60)} — ${item.review_status}`)
    : ['لا توجد ذاكرة محفوظة.'];
  const rows = slice.map((item) => [
    Markup.button.callback(`✏️ تعديل #${item.id}`, `p:memedit:${item.id}:${telegramId}`),
    Markup.button.callback(`🗑 حذف #${item.id}`, `p:memdel:${item.id}:${telegramId}`),
  ]);
  const nav = [];
  if (current > 1) nav.push(Markup.button.callback('السابق', `p:u:${telegramId}:mem:${current - 1}`));
  nav.push(Markup.button.callback(`${current}/${pages}`, 'p:noop'));
  if (current < pages) nav.push(Markup.button.callback('التالي', `p:u:${telegramId}:mem:${current + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback('🧹 حذف كل الذاكرة', `p:memclear:${telegramId}`), Markup.button.callback('🔕 تعطيل الذاكرة', `p:memdisable:${telegramId}`)]);
  rows.push([Markup.button.callback('🔙 رجوع للملف', `p:u:${telegramId}`)]);
  rows.push(navRow(`u:${telegramId}:mem:${current}`));
  return { text: `🧠 ذاكرة ${fmtUser(user)} — صفحة ${current}/${pages}\n\n${lines.join('\n')}`, keyboard: Markup.inlineKeyboard(rows) };
}

function viewUserMiana(telegramId) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const relationship = db.getRelationship(user.id);
  const state = db.getLrsState(user.id);
  const prefs = (state && state.style_preferences) || {};
  const text = [
    `💚 الميانة والأسلوب — ${fmtUser(user)}`,
    '',
    `مستوى الميانة: ${state ? state.relationship_level : 1}/8`,
    `التفاعلات المفيدة: ${state ? state.meaningful_interaction_count : 0}`,
    `الأيام النشطة: ${state ? state.active_days : 0}`,
    `تفضيل المزاح: ${prefs.humor === false ? 'معطل' : 'حسب السياق'}`,
    `تفضيل الطول: ${prefs.brevity || user.message_length_preference || 'افتراضي'}`,
    `تفضيل الإيموجي: ${prefs.emoji === false ? 'معطل' : 'حسب السياق'}`,
    `أسلوب التواصل المسجل: ${relationship.communication_style || 'غير مسجل'}`,
    '',
    'التعديلات اليدوية من هنا مصدرها واضح ومسجل في التدقيق.',
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('📈 تعديل مستوى الميانة', `p:miana:set:${telegramId}:level`)],
    [Markup.button.callback(`😵 المزاح: ${prefs.humor === false ? 'معطل → تفعيل' : 'مسموح → تعطيل'}`, `p:miana:humor:${telegramId}`)],
    [Markup.button.callback('📏 تفضيل الطول', `p:miana:set:${telegramId}:brevity`)],
    [Markup.button.callback('💬 أسلوب التواصل', `p:miana:set:${telegramId}:style`)],
    [Markup.button.callback('♻️ إعادة ضبط الميانة', `p:miana:reset:${telegramId}`)],
    [Markup.button.callback('🔙 رجوع للملف', `p:u:${telegramId}`)],
    navRow(`u:${telegramId}:miana`),
  ]);
  return { text, keyboard };
}

function viewUserEdit(telegramId) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const text = [
    `✏️ تعديل البيانات — ${fmtUser(user)}`,
    '',
    'الحقول التي يديرها النظام فقط. معرف Telegram الرسمي واسم المستخدم على منصة Telegram لا يُعدلان.',
    '',
    `الاسم الإداري الحالي: ${user.preferred_name || 'غير مسجل'}`,
    `الحالة الحالية: ${user.status}`,
    `الملاحظات الداخلية: ${user.admin_notes || 'لا يوجد'}`,
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('📝 تعديل الاسم الإداري', `p:uedit:${telegramId}:preferred_name`)],
    [Markup.button.callback('🗒 تعديل الملاحظات', `p:uedit:${telegramId}:admin_notes`)],
    [Markup.button.callback(`🔄 الحالة: ${user.status}`, `p:ustatus:${telegramId}`)],
    [Markup.button.callback('🔙 رجوع للملف', `p:u:${telegramId}`)],
    navRow(`u:${telegramId}:edit`),
  ]);
  return { text, keyboard };
}

function viewUserPrivacy(telegramId) {
  const user = db.getUserByTelegramId(Number(telegramId));
  if (!user) return { text: 'المستخدم غير موجود.', keyboard: Markup.inlineKeyboard([navRow('users')]) };
  const text = [
    `🔒 الخصوصية والحذف — ${fmtUser(user)}`,
    '',
    'حذف الذاكرة أو الحساب عمليات حساسة وتطلب تأكيداً.',
    'التصدير يوفر بيانات هذا المستخدم دون أي مفاتيح أو أسرار.',
    '',
    `الحالة: ${user.status}`,
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('📤 تصدير بياناته', `p:uexport:${telegramId}`)],
    [Markup.button.callback('🗑 حذف الحساب نهائياً', `p:udel:${telegramId}`)],
    [Markup.button.callback('🔙 رجوع للملف', `p:u:${telegramId}`)],
    navRow(`u:${telegramId}:privacy`),
  ]);
  return { text, keyboard };
}

function viewPending() {
  const pending = db.listPendingUsers();
  if (!pending.length) {
    return { text: '⏳ لا توجد طلبات منتظرة ✅', keyboard: Markup.inlineKeyboard([navRow('pending')]) };
  }
  const rows = pending.slice(0, 8).map((user) => [
    Markup.button.callback(`✅ ${fmtUser(user)}`, `p:approve:${user.telegram_id}`),
    Markup.button.callback('❌', `p:reject:${user.telegram_id}`),
  ]);
  rows.push(navRow('pending'));
  return { text: `⏳ الطلبات المنتظرة (${pending.length})\n\nاضغط ✅ للقبول أو ❌ للرفض:`, keyboard: Markup.inlineKeyboard(rows) };
}

function viewPersonality() {
  const p = personality.getPersonality();
  const versions = db.getPromptVersions('personality');
  const text = [
    '🧠 الشخصية والأسلوب',
    '',
    `الاسم: ${p.name || 'Layan'} (${p.shortName || 'L'})`,
    `اللهجة: ${p.dialect || '—'}`,
    `الهوية: ${String(p.identity || '').slice(0, 90)}...`,
    `عدد القواعد النشطة: ${(p.rules || []).length}`,
    `النسخ المحفوظة: ${versions.length}`,
    `مرجع الملف: ${personality.getPersonalityRevision()}`,
    '',
    'المصدر الموحد للأسلوب: config/personality.json (unifiedStyle).',
    'الحقائق أعلاه بيانات قابلة للتحديث ولا تعيد تعريف الأسلوب.',
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🗣 تعديل اللهجة', 'p:pers:dialect'), Markup.button.callback('🪪 تعديل الهوية', 'p:pers:identity')],
    [Markup.button.callback('✍️ تعديل الأسلوب الكتابي', 'p:pers:style.writing')],
    [Markup.button.callback('😄 تعديل المزاح', 'p:pers:style.humor'), Markup.button.callback('✂️ تعديل الاختصار', 'p:pers:style.abbreviation')],
    [Markup.button.callback('➕ إضافة قاعدة', 'p:pers:rule-add')],
    [Markup.button.callback('↩️ استعادة نسخة', 'p:pers:restore')],
    [Markup.button.callback('⚙️ إعدادات الأسلوب العامة', 'p:settings:style')],
    navRow('personality'),
  ]);
  return { text, keyboard };
}

function viewConversations() {
  const queueStats = chatQueue.stats();
  const conversations = db.listConversations(null, 10);
  const toolStats = db.getToolUsageStats();
  const g = gemini.getStatus();
  const text = [
    '💬 المحادثات والطوابير',
    '',
    `طوابير نشطة: ${queueStats.queues}`,
    `إيقاف كلي: ${queueStats.shuttingDown ? 'قيد الإيقاف' : 'لا'}`,
    `المحادثات المسجلة: ${db.getStats().conversations}`,
    `نشطة آخر 15 دقيقة: ${db.countRecentActiveChats(15)}`,
    '',
    'حالة أدوات الوسائط:',
    ...(Array.isArray(toolStats) && toolStats.length
      ? toolStats.map((stat) => `• ${stat.tool_name}: نجاح ${stat.successes || 0} / فشل ${stat.failures || 0}`)
      : ['• لا توجد بيانات أدوات بعد']),
    '',
    `المزود: ${g.provider} — استهلاك اليوم: ${g.todayDb} طلب`,
  ].join('\n');
  const rows = conversations.slice(0, 5).map((conversation) => [
    Markup.button.callback(`🛑 إلغاء عمل مستخدم ${conversation.user_id}`, `p:qcancel:${conversation.user_id}`),
  ]);
  rows.push(navRow('conversations'));
  return { text, keyboard: Markup.inlineKeyboard(rows) };
}

function viewSettings(category = null) {
  const categories = settings.categories();
  if (!category) {
    const labels = { behavior: '💬 السلوك', timing: '⏱ التوقيت', style: '🧠 الأسلوب', media: '🖼 الوسائط', ai: '🤖 الذكاء الاصطناعي', general: '🌍 عام' };
    const rows = categories.map((cat) => [Markup.button.callback(labels[cat] || cat, `p:settings:${cat}`)]);
    rows.push([Markup.button.callback('🔑 حالة الأسرار', 'p:secrets')]);
    rows.push(navRow('settings'));
    return { text: '⚙️ الإعدادات\n\nاختر القسم — كل الإعدادات هنا قيم حقيقية قابلة للتعديل والتحقق:', keyboard: Markup.inlineKeyboard(rows) };
  }
  const items = settings.list(category);
  const rows = items.map((entry) => [
    Markup.button.callback(`${entry.label}: ${settingValueText(entry, entry.value)}${entry.overridden ? ' ✏️' : ''}`, `p:setting:${entry.key}`),
  ]);
  rows.push(navRow(`settings:${category}`));
  const titles = { behavior: 'السلوك', timing: 'التوقيت', style: 'الأسلوب', media: 'الوسائط', ai: 'الذكاء الاصطناعي', general: 'عام' };
  return {
    text: `⚙️ الإعدادات — ${titles[category] || category}\n\n${items.map((entry) => `• ${entry.label} = ${settingValueText(entry, entry.value)}${entry.restartRequired ? ' (يتطلب إعادة تشغيل)' : ''}`).join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows),
  };
}

function viewSetting(key) {
  let entry;
  try {
    entry = settings.list().find((item) => item.key === key);
  } catch (e) {
    entry = null;
  }
  if (!entry) return { text: 'الإعداد غير موجود أو غير مسموح.', keyboard: Markup.inlineKeyboard([navRow('settings')]) };
  const lines = [
    `⚙️ ${entry.label}`,
    '',
    `الوصف: ${entry.description}`,
    `القيمة الحالية: ${settingValueText(entry, entry.value)}`,
    `الافتراضي: ${settingValueText(entry, entry.defaultValue)}`,
    entry.type === 'int' ? `النطاق المسموح: ${entry.min} إلى ${entry.max}` : '',
    entry.type === 'enum' ? `القيم المسموحة: ${entry.values.join(' / ')}` : '',
    entry.overridden ? 'معدّل يدوياً (✏️)' : 'قيمة افتراضية',
    entry.restartRequired ? '⚠️ تعديله يتطلب إعادة تشغيل الخدمة' : 'التعديل يطبق فوراً',
  ].filter(Boolean);
  const rows = [];
  if (entry.type === 'bool') {
    rows.push([Markup.button.callback(entry.value ? '⚫ تعطيل' : '🟢 تفعيل', `p:settingset:${key}:${entry.value ? 'false' : 'true'}`)]);
  }
  if (entry.type === 'enum') {
    for (const value of entry.values) {
      if (value !== entry.value) rows.push([Markup.button.callback(`اختيار: ${settingValueText(entry, value)}`, `p:settingset:${key}:${value}`)]);
    }
  }
  if (entry.type === 'int') rows.push([Markup.button.callback('✏️ إدخال قيمة رقمية', `p:settinginput:${key}`)]);
  if (entry.type === 'string') rows.push([Markup.button.callback('✏️ إدخال قيمة', `p:settinginput:${key}`)]);
  if (entry.restartRequired && entry.key === 'timezone') rows.push([Markup.button.callback('💾 تحديث ملف البيئة', `p:settingenv:${key}`)]);
  if (entry.overridden) rows.push([Markup.button.callback('♻️ إعادة الافتراضي', `p:settingreset:${key}`)]);
  rows.push([Markup.button.callback('🔙 رجوع', `p:settings:${entry.category}`)]);
  rows.push(navRow(`setting:${key}`));
  return { text: lines.join('\n'), keyboard: Markup.inlineKeyboard(rows) };
}

function viewSecrets() {
  const status = settings.secretsStatus();
  const text = [
    '🔑 حالة الأسرار (لا تُعرض القيم)',
    '',
    `${status.geminiEnvKeys.label}: ${status.geminiEnvKeys.count} مفتاح ${status.geminiEnvKeys.preview.length ? `(${status.geminiEnvKeys.preview.join(' , ')})` : ''}`,
    `${status.fallbackEnvKeys.label}: ${status.fallbackEnvKeys.count} مفتاح ${status.fallbackEnvKeys.preview.length ? `(${status.fallbackEnvKeys.preview.join(' , ')})` : ''}`,
    `${status.dataEncryptionKey.label}: ${status.dataEncryptionKey.set ? 'مضبوط ✅' : 'غير مضبوط ⚠️'}`,
    '',
    status.dataEncryptionKey.note,
    '',
    'المفاتيح القابلة للإدارة تُدار من قسم الذكاء الاصطناعي → مفاتيح API.',
  ].join('\n');
  return { text, keyboard: Markup.inlineKeyboard([[Markup.button.callback('🔙 رجوع', 'p:settings')], navRow('secrets')]) };
}

function viewAi() {
  const g = gemini.getStatus();
  const text = [
    '🤖 إدارة الذكاء الاصطناعي',
    '',
    `المزود الحالي: ${g.provider}`,
    `المزود البديل: ${g.fallbackProvider || 'لا يوجد'}`,
    `النموذج الحالي: ${g.model}`,
    `حالة الاتصال: ${g.keys > 0 ? 'مفاتيح متوفرة ✅' : 'لا توجد مفاتيح ⚠️'}`,
    `الحد اليومي: ${g.perDay} | الحد الدقيق: ${g.perMinute}`,
    '',
    'المزودون المدعومون فعلياً: ' + (g.providers || []).map((provider) => provider.name).join(', '),
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔑 مفاتيح API', 'p:aikeys')],
    [Markup.button.callback('🧩 النماذج', 'p:aimodels')],
    [Markup.button.callback('🔌 اختبار الاتصال', 'p:aitest')],
    [Markup.button.callback('📈 حدود الاستخدام', 'p:settings:ai')],
    navRow('ai'),
  ]);
  return { text, keyboard };
}

function viewAiKeys() {
  const rows = db.listApiKeyMetadata();
  const lines = rows.length
    ? rows.map((row) => `#${row.id} — ${row.provider} — ${row.key_label} — ${row.enabled ? 'نشط' : 'معطل'}`)
    : ['لا توجد مفاتيح مخزنة في القاعدة المشفرة.'];
  const envStatus = settings.secretsStatus();
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('➕ إضافة مفتاح Gemini', 'p:aiadd:gemini')],
    [Markup.button.callback('➕ إضافة مفتاح للمزود البديل', 'p:aiadd:openai_compatible')],
    ...(rows.length ? rows.slice(0, 5).map((row) => [
      Markup.button.callback(row.enabled ? `⏸ تعطيل #${row.id}` : `▶ تفعيل #${row.id}`, `p:aitoggle:${row.id}`),
      Markup.button.callback(`🗑 حذف #${row.id}`, `p:aidel:${row.id}`),
    ]) : []),
    [Markup.button.callback('🔙 رجوع', 'p:ai')],
    navRow('aikeys'),
  ]);
  return {
    text: [
      '🔑 مفاتيح API',
      '',
      'من القاعدة المشفرة (لا تُعرض القيم أبداً):',
      ...lines,
      '',
      `من البيئة: ${envStatus.geminiEnvKeys.count} مفتاح Gemini — ${envStatus.geminiEnvKeys.preview.join(' , ') || 'لا يوجد'}`,
      '',
      'المفاتيح تُستقبل في محادثة خاصة وتُحفظ مشفرة وتُحذف رسالة الإدخال إن أمكن.',
    ].join('\n'),
    keyboard,
  };
}

function viewAiModels() {
  const g = gemini.getStatus();
  const modelConfig = configLoader.get('model') || {};
  const text = [
    '🧩 النماذج',
    '',
    `النموذج الرئيسي الحالي: ${g.model}`,
    `مزود الرؤية/الوسائط: نفس النموذج متعدد الوسائط (${modelConfig.multimodal && modelConfig.multimodal.images ? 'يدعم الصور ✅' : 'غير محدد'})`,
    '',
    'لا يتم ادعاء دعم فيديو أو رؤية ل نموذج غير مدعوم فعلياً.',
    '',
    'لتغيير النموذج: أدخل معرف نموذجاً صالحاً (حروف وأرقام ونقاط وشرطات فقط).',
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('✏️ تغيير النموذج الرئيسي', 'p:aimodel:set')],
    [Markup.button.callback('🔌 اختبار استجابة بسيطة', 'p:aitest')],
    [Markup.button.callback('↩️ إعادة تعيين (افتراضي gemini-2.0-flash)', 'p:aimodel:reset')],
    [Markup.button.callback('🔙 رجوع', 'p:ai')],
    navRow('aimodels'),
  ]);
  return { text, keyboard };
}

function viewTools() {
  const list = tools.listTools();
  const lines = list.map((tool) => {
    const state = !tool.implemented ? 'غير منفذة' : (tool.enabled ? 'مفعلة' : 'معطلة');
    const metrics = tool.implemented ? ` — نجح ${tool.successes}/فشل ${tool.failures}` : '';
    return `• ${tool.enabled ? '🟢' : '🔴'} ${tool.label} — ${state}${metrics}`;
  });
  const rows = list.filter((tool) => tool.implemented).map((tool) => [
    Markup.button.callback(`${tool.enabled ? '❌ تعطيل' : '✅ تفعيل'} ${tool.label}`, `p:tool:${tool.name}`),
  ]);
  rows.push(navRow('tools'));
  return { text: `🛠 الأدوات\n\n${lines.join('\n')}\n\nلا تُحفظ مدخلات المستخدم في سجل الاستخدام.`, keyboard: Markup.inlineKeyboard(rows) };
}

function viewStats() {
  const s = db.getStats();
  const g = gemini.getStatus();
  const health = db.getDatabaseHealth();
  const toolStats = db.getToolUsageStats();
  const uptimeMinutes = process.uptime() / 60;
  const memoryUsage = process.memoryUsage();
  const text = [
    '📊 الإحصائيات (أرقام حقيقية من قاعدة البيانات فقط)',
    '',
    `المستخدمون: ${s.users} | المنتظرون: ${s.pending}`,
    `المحادثات: ${s.conversations} | الرسائل: ${s.messages}`,
    `الذاكرة: ${s.memories} عنصر`,
    `الأخطاء المسجلة: ${s.errors}`,
    `المهام المجدولة المعلقة: ${s.scheduled}`,
    `طلبات المزود اليوم: ${s.apiToday} (${g.perDay})`,
    `مدة التشغيل الحالية: ${Math.floor(uptimeMinutes)} دقيقة`,
    `استهلاك الذاكرة (Node): ${Math.round(memoryUsage.heapUsed / 1048576)} MB`,
    `قاعدة البيانات: ${health.ok ? 'سليمة' : 'غير سليمة'}`,
    ...(Array.isArray(toolStats) && toolStats.length
      ? ['', 'الأدوات:', ...toolStats.map((stat) => `• ${stat.tool_name}: نجاح ${stat.successes || 0} / فشل ${stat.failures || 0}`)]
      : []),
  ].join('\n');
  return { text, keyboard: Markup.inlineKeyboard([navRow('stats')]) };
}

function viewLogs(level = 'all', page = 1) {
  let lines = [];
  try {
    const file = path.join(config.logsDir, 'app.log');
    if (fs.existsSync(file)) {
      const all = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const filtered = level === 'all' ? all : all.filter((line) => line.includes(`[${level.toUpperCase()}]`));
      const pages = Math.max(1, Math.ceil(filtered.length / LOG_PAGE_SIZE));
      const current = Math.min(Math.max(1, page), pages);
      lines = filtered.slice((current - 1) * LOG_PAGE_SIZE, current * LOG_PAGE_SIZE)
        .map((line) => security.redactSensitive(line));
      const nav = [];
      if (current > 1) nav.push(Markup.button.callback('السابق', `p:logs:${level}:${current - 1}`));
      nav.push(Markup.button.callback(`${current}/${pages}`, 'p:noop'));
      if (current < pages) nav.push(Markup.button.callback('التالي', `p:logs:${level}:${current + 1}`));
      const keyboard = Markup.inlineKeyboard([
        [
          Markup.button.callback('الكل', 'p:logs:all'),
          Markup.button.callback('INFO', 'p:logs:info'),
          Markup.button.callback('WARN', 'p:logs:warn'),
          Markup.button.callback('ERROR', 'p:logs:error'),
        ],
        ...(nav.length ? [nav] : []),
        navRow(`logs:${level}`),
      ]);
      return { text: `📋 السجلات (${level}) — ${filtered.length} سطر\n\n${lines.join('\n') || 'لا توجد سجلات.'}`.slice(0, 4000), keyboard };
    }
  } catch (e) {
    lines = [`تعذر قراءة السجلات: ${e.message}`];
  }
  return { text: `📋 السجلات\n\n${lines.join('\n') || 'لا توجد سجلات.'}`, keyboard: Markup.inlineKeyboard([navRow('logs')]) };
}

function viewSecurity() {
  const health = db.getDatabaseHealth();
  const admins = db.listAdminUsers();
  const text = [
    '🔐 الأمان والخصوصية',
    '',
    `قاعدة البيانات: ${health.ok ? 'سليمة' : 'غير سليمة'}`,
    `تشفير الحقول: ${config.dataEncryptionKey ? 'مفعّل ✅' : 'غير مفعّل ⚠️'}`,
    `الاحتفاظ بالرسائل: ${config.messageRetentionDays || 'بلا حذف تلقائي'} يوم`,
    `الاحتفاظ بالوسائط: ${config.mediaRetentionDays || 'بلا حذف تلقائي'} يوم`,
    `سياسة الذاكرة: ${config.memoryConsentPolicy}`,
    `الإدارة من محادثة خاصة فقط: ${config.adminPrivateOnly ? 'نعم' : 'لا'}`,
    `حسابات الإدارة في القاعدة: ${admins.filter((admin) => admin.enabled).length}`,
    `استقبال الطلبات: ${db.isIntakePaused() ? 'متوقف إدارياً' : 'يعمل'}`,
    '',
    'العمليات الحساسة (حذف/إعادة ضبط) تطلب تأكيداً دائماً.',
  ].join('\n');
  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback(db.isIntakePaused() ? '▶ استئناف استقبال الطلبات' : '⏸ إيقاف استقبال الطلبات', `p:intake:${db.isIntakePaused() ? 'resume' : 'pause'}`)],
    [Markup.button.callback('💾 نسخة احتياطية جديدة', 'p:backup')],
    [Markup.button.callback('📝 سجل التدقيق', 'p:audit')],
    navRow('security'),
  ]);
  return { text, keyboard };
}

function viewAudit(page = 1) {
  const rows = db.getRecentAudit(200);
  const pages = Math.max(1, Math.ceil(rows.length / LOG_PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const slice = rows.slice((current - 1) * LOG_PAGE_SIZE, current * LOG_PAGE_SIZE);
  const lines = slice.length
    ? slice.map((row) => `• ${row.created_at} — ${row.action} — ${String(row.details || '').slice(0, 60)}`)
    : ['لا يوجد سجل تدقيق بعد.'];
  const nav = [];
  if (current > 1) nav.push(Markup.button.callback('السابق', `p:audit:${current - 1}`));
  nav.push(Markup.button.callback(`${current}/${pages}`, 'p:noop'));
  if (current < pages) nav.push(Markup.button.callback('التالي', `p:audit:${current + 1}`));
  const keyboard = Markup.inlineKeyboard([
    ...(nav.length ? [nav] : []),
    navRow('audit'),
  ]);
  return { text: `📝 سجل التدقيق — ${rows.length} إجراء\n\n${lines.join('\n')}`.slice(0, 4000), keyboard };
}

function viewReviews() {
  const reviews = db.getMemoryReviews(null, 30).filter((review) => review.status === 'pending');
  if (!reviews.length) {
    return { text: '🧠 لا توجد اقتراحات ذاكرة بانتظار المراجعة.', keyboard: Markup.inlineKeyboard([navRow('reviews')]) };
  }
  const rows = reviews.slice(0, 6).map((review) => [
    Markup.button.callback(`✅ #${review.memory_id}`, `p:review:approve:${review.memory_id}`),
    Markup.button.callback('❌', `p:review:reject:${review.memory_id}`),
  ]);
  rows.push(navRow('reviews'));
  return {
    text: `🧠 اقتراحات بانتظار المراجعة (${reviews.length})\n\n${reviews.slice(0, 6).map((review) => `#${review.memory_id} — مستخدم ${review.user_id}: ${String(review.content).slice(0, 50)}`).join('\n')}`,
    keyboard: Markup.inlineKeyboard(rows),
  };
}

function viewBackups() {
  let files = [];
  try { files = fs.readdirSync(config.backupsDir).filter((file) => file.endsWith('.db')); } catch (e) { files = []; }
  const text = files.length
    ? `💾 النسخ الاحتياطية (${files.length}):\n${files.slice(-10).map((file) => `• ${file}`).join('\n')}`
    : '💾 لا توجد نسخ احتياطية بعد.';
  return { text, keyboard: Markup.inlineKeyboard([[Markup.button.callback('💾 إنشاء نسخة الآن', 'p:backup')], navRow('backups')]) };
}

/** Confirmation view for destructive operations. */
function viewConfirm(adminId, action, arg) {
  const labels = {
    memdel: `حذف عنصر الذاكرة #${arg}`,
    memclear: `حذف كل الذاكرة للمستخدم ${arg}`,
    memdisable: 'تعطيل تخزين الذاكرة (إعادة الضبط)',
    udel: `حذف حساب المستخدم ${arg} نهائياً`,
    aidel: `حذف المفتاح #${arg}`,
    miana: `إعادة ضبط الميانة للمستخدم ${arg}`,
    settingreset: `إعادة ضبط الإعداد ${arg}`,
    qcancel: `إلغاء العملية الجارية للمستخدم ${arg}`,
    intake: 'تغيير حالة استقبال الطلبات',
  };
  const label = labels[action] || `${action} ${arg}`;
  confirms.set(adminId, { action, arg, expiresAt: Date.now() + 120000 });
  return {
    text: `⚠️ تأكيد العملية\n\n${label}\n\nهذه العملية حساسة — هل تريد المتابعة؟`,
    keyboard: Markup.inlineKeyboard([
      [Markup.button.callback('✅ تأكيد التنفيذ', `p:cgo`), Markup.button.callback('❌ إلغاء', 'p:ccancel')],
    ]),
  };
}

// ---------------------------------------------------------------------------
// View resolution
// ---------------------------------------------------------------------------
function resolveView(key, adminId) {
  const parts = key.split(':');
  switch (parts[0]) {
    case 'home': return viewHome();
    case 'users': return viewUsers(Number(parts[1]) || 1);
    case 'usearch': {
      setSession(adminId, { kind: 'usearch', prompt: 'أرسل كلمة البحث (معرف Telegram أو username أو اسم العرض):' });
      return { text: `🔍 بحث المستخدمين\n\nأرسل كلمة البحث في رسالة قادمة.\n(الجلسة تنتهي تلقائياً بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`, keyboard: Markup.inlineKeyboard([[Markup.button.callback('❌ إلغاء', 'p:cancelinput')]]) };
    }
    case 'u': {
      const telegramId = parts[1];
      if (parts[2] === 'basic') return viewUserBasic(telegramId);
      if (parts[2] === 'mem') return viewUserMemory(telegramId, Number(parts[3]) || 1);
      if (parts[2] === 'miana') return viewUserMiana(telegramId);
      if (parts[2] === 'edit') return viewUserEdit(telegramId);
      if (parts[2] === 'privacy') return viewUserPrivacy(telegramId);
      return viewUser(telegramId);
    }
    case 'pending': return viewPending();
    case 'reviews': return viewReviews();
    case 'personality': return viewPersonality();
    case 'pers': {
      const fields = { 'dialect': 'اللهجة', 'identity': 'الهوية', 'style.writing': 'الأسلوب الكتابي', 'style.humor': 'المزاح', 'style.abbreviation': 'الاختصار', 'rule-add': 'قاعدة جديدة', 'restore': 'نسخة للاستعادة' };
      const field = parts.slice(1).join('.');
      if (field === 'restore') {
        const versions = db.getPromptVersions('personality').slice(0, 5);
        return {
          text: `↩️ استعادة نسخة — الحديثة أولاً:\n${versions.map((version) => `• ${version.version} (${version.created_at || ''})`).join('\n') || 'لا توجد نسخ.'}`,
          keyboard: Markup.inlineKeyboard([
            ...versions.map((version) => [Markup.button.callback(version.version, `p:persrestore:${version.version}`)]),
            [Markup.button.callback('🔙 رجوع', 'p:personality')],
          ]),
        };
      }
      setSession(adminId, { kind: 'pers', key: field, prompt: `أرسل القيمة الجديدة لـ ${fields[field] || field}:` });
      return { text: `✏️ تعديل الشخصية — ${fields[field] || field}\n\nأرسل القيمة الجديدة في رسالة قادمة.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`, keyboard: Markup.inlineKeyboard([[Markup.button.callback('❌ إلغاء', 'p:cancelinput')]]) };
    }
    case 'conversations': return viewConversations();
    case 'settings': return viewSettings(parts[1] || null);
    case 'setting': return viewSetting(parts[1]);
    case 'secrets': return viewSecrets();
    case 'ai': return viewAi();
    case 'aikeys': return viewAiKeys();
    case 'aiadd': {
      const provider = parts[1] === 'openai_compatible' ? 'openai_compatible' : 'gemini';
      setSession(adminId, { kind: 'aikey', key: provider, prompt: `أرسل مفتاح ${provider} الآن — سيُحفظ مشفراً ولن يُعرض أو يُسجل:` });
      return { text: `➕ إضافة مفتاح ${provider}\n\nأرسل المفتاح في رسالة قادمة (محادثة خاصة فقط).\nسيتم حذف رسالتك إن أمكن ولن يظهر المفتاح مجدداً.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`, keyboard: Markup.inlineKeyboard([[Markup.button.callback('❌ إلغاء', 'p:cancelinput')]]) };
    }
    case 'aimodels': return viewAiModels();
    case 'tools': return viewTools();
    case 'stats': return viewStats();
    case 'logs': return viewLogs(parts[1] || 'all', Number(parts[2]) || 1);
    case 'security': return viewSecurity();
    case 'audit': return viewAudit(Number(parts[1]) || 1);
    case 'backups': return viewBackups();
    case 'intake': return viewSecurity();
    case 'confirm': return viewConfirm(adminId, parts[1], parts.slice(2).join(':'));
    default: return viewHome();
  }
}

// ---------------------------------------------------------------------------
// Panel message delivery (in-place editing) + navigation history
// ---------------------------------------------------------------------------
const navHistory = new Map(); // chatId -> array of previous view keys
const currentView = new Map(); // chatId -> current view key

function stacks(chatId) {
  if (!navHistory.has(chatId)) navHistory.set(chatId, []);
  return navHistory.get(chatId);
}

function currentKey(chatId) {
  return currentView.get(chatId) || 'home';
}

async function renderPanel(ctx, key) {
  const chatId = ctx.chat && ctx.chat.id;
  const adminId = ctx.from.id;
  const view = resolveView(key, adminId);
  currentView.set(chatId, key);
  const previous = panelMessages.get(chatId);
  try {
    if (previous) {
      await ctx.telegram.editMessageText(chatId, previous, undefined, view.text, { reply_markup: view.keyboard.reply_markup });
    } else {
      const sent = await ctx.telegram.sendMessage(chatId, view.text, view.keyboard);
      panelMessages.set(chatId, sent.message_id);
    }
  } catch (e) {
    const message = String(e && e.message || '');
    if (message.includes('message is not modified')) {
      try { await ctx.answerCbQuery('لا تغيير في الحالة'); } catch (e2) { /* ignore */ }
      return;
    }
    // Old/inaccessible message: send a fresh panel message instead.
    try {
      const sent = await ctx.telegram.sendMessage(chatId, view.text, view.keyboard);
      panelMessages.set(chatId, sent.message_id);
    } catch (sendError) {
      logger.warn('panel', `تعذر عرض اللوحة: ${sendError.message}`);
    }
  }
}

/** Navigate to a new view, remembering the current one for «رجوع». */
async function navigatePanel(ctx, key) {
  const chatId = ctx.chat && ctx.chat.id;
  const current = currentKey(chatId);
  if (current !== key) {
    const history = stacks(chatId);
    history.push(current);
    if (history.length > 15) history.shift();
  }
  return renderPanel(ctx, key);
}

/** Open the panel fresh (used by /start and refresh). */
async function openPanel(ctx) {
  const chatId = ctx.chat && ctx.chat.id;
  navHistory.delete(chatId);
  panelMessages.delete(chatId);
  const view = viewHome();
  const sent = await ctx.reply(view.text, view.keyboard);
  panelMessages.set(chatId, sent.message_id);
  currentView.set(chatId, 'home');
  return sent;
}

// ---------------------------------------------------------------------------
// Callback dispatch
// ---------------------------------------------------------------------------
async function handleCallback(ctx, data) {
  const adminId = ctx.from.id;
  const chatId = ctx.chat && ctx.chat.id;
  // The message carrying this panel button becomes the live panel surface —
  // applies to legacy replies that include panel buttons too.
  const clickedMessageId = ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.message_id;
  if (chatId != null && clickedMessageId) panelMessages.set(chatId, clickedMessageId);
  // Debounce identical rapid clicks (double-tap protection).
  const last = lastCallback.get(adminId);
  if (last && last.data === data && Date.now() - last.at < 700) {
    return ctx.answerCbQuery('تمت المعالجة بالفعل');
  }
  lastCallback.set(adminId, { data, at: Date.now() });

  if (!data.startsWith('p:')) return false; // not a panel callback
  const key = data.slice(2);
  await ctx.answerCbQuery();

  // Confirmation execution
  if (key === 'cgo') {
    const pending = confirms.get(adminId);
    if (!pending || pending.expiresAt < Date.now()) {
      confirms.delete(adminId);
      await ctx.telegram.sendMessage(chatId, 'انتهت صلاحية التأكيد — أعد العملية من البداية.');
      return renderPanel(ctx, 'home');
    }
    const { action, arg } = pending;
    confirms.delete(adminId);
    const result = await executeConfirmed(ctx, action, arg);
    await ctx.telegram.sendMessage(chatId, result);
    const backKey = backKeyFor(action, arg);
    return renderPanel(ctx, backKey);
  }
  // (الرجوع إلى الشاشة الصحيحة بعد التنفيذ يحفظ التسلسل)
  if (key === 'ccancel') { confirms.delete(adminId); await ctx.answerCbQuery('تم الإلغاء'); return renderPanel(ctx, 'home'); }

  // Immediate (non-destructive) actions
  if (key === 'back') {
    const history = stacks(chatId);
    const previous = history.pop();
    return renderPanel(ctx, previous || 'home');
  }
  if (key === 'refresh' || key === 'noop') {
    if (key === 'noop') return renderPanel(ctx, 'home');
    return renderPanel(ctx, currentKey(chatId));
  }
  if (key === 'cancelinput') {
    clearSession(adminId);
    await ctx.telegram.sendMessage(chatId, 'تم إلغاء جلسة الإدخال.');
    return renderPanel(ctx, 'home');
  }
  if (key.startsWith('approve:')) {
    const telegramId = Number(key.split(':')[1]);
    await applyUserStatus(ctx, telegramId, 'APPROVED');
    return renderPanel(ctx, 'pending');
  }
  if (key.startsWith('reject:')) {
    const telegramId = Number(key.split(':')[1]);
    await applyUserStatus(ctx, telegramId, 'REJECTED');
    return renderPanel(ctx, 'pending');
  }
  if (key.startsWith('review:')) {
    const [, decision, memoryId] = key.split(':');
    db.reviewMemory(Number(memoryId), decision === 'approve' ? 'approved' : 'rejected', adminId, 'مراجعة اللوحة التفاعلية');
    await ctx.telegram.sendMessage(chatId, decision === 'approve' ? 'تم اعتماد الاقتراح.' : 'تم رفض الاقتراح.');
    return renderPanel(ctx, 'reviews');
  }
  if (key.startsWith('tool:')) {
    const name = key.split(':')[1];
    const tool = tools.getTool(name);
    if (!tool) return ctx.telegram.sendMessage(chatId, 'الأداة غير موجودة.');
    tools.setToolEnabled(name, !tool.enabled, { roles: ['admin'], adminId });
    return renderPanel(ctx, 'tools');
  }
  if (key.startsWith('aitoggle:')) {
    const id = Number(key.split(':')[1]);
    const record = db.listApiKeyMetadata().find((row) => row.id === id);
    if (!record) return ctx.telegram.sendMessage(chatId, 'المفتاح غير موجود.');
    db.setApiKeyEnabled(id, !record.enabled);
    db.audit(adminId, 'apikey.toggle', `id=${id}; enabled=${!record.enabled}`);
    return renderPanel(ctx, 'aikeys');
  }
  if (key.startsWith('aidel:')) {
    return renderPanel(ctx, `confirm:aidel:${key.split(':')[1]}`);
  }
  if (key.startsWith('memdel:')) {
    const [, memoryId, telegramId] = key.split(':');
    return renderPanel(ctx, `confirm:memdel:${memoryId}:${telegramId}`);
  }
  if (key.startsWith('memedit:')) {
    const [, memoryId, telegramId] = key.split(':');
    const record = db.getMemoryById(Number(memoryId));
    if (!record) return ctx.telegram.sendMessage(chatId, 'عنصر الذاكرة غير موجود.');
    setSession(adminId, { kind: 'memedit', key: memoryId, meta: { telegramId: Number(telegramId) }, prompt: 'أرسل النص الجديد لعنصر الذاكرة:' });
    await ctx.telegram.sendMessage(chatId, `✏️ تعديل ذاكرة #${memoryId}\nالنص الحالي: ${String(record.content).slice(0, 120)}\n\nأرسل النص الجديد في رسالة قادمة.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, `u:${telegramId}:mem`);
  }
  if (key.startsWith('memclear:')) return renderPanel(ctx, `confirm:memclear:${key.split(':')[1]}`);
  if (key.startsWith('memdisable:')) return renderPanel(ctx, `confirm:memdisable:${key.split(':')[1]}`);
  if (key.startsWith('udel:')) return renderPanel(ctx, `confirm:udel:${key.split(':')[1]}`);
  if (key.startsWith('miana:reset:')) return renderPanel(ctx, `confirm:miana:${key.split(':')[2]}`);
  if (key.startsWith('settingreset:')) return renderPanel(ctx, `confirm:settingreset:${key.split(':')[1]}`);
  if (key.startsWith('qcancel:')) return renderPanel(ctx, `confirm:qcancel:${key.split(':')[1]}`);
  if (key.startsWith('intake:')) {
    const mode = key.split(':')[1];
    return renderPanel(ctx, `confirm:intake:${mode}`);
  }
  if (key.startsWith('settingset:')) {
    const [, settingKey, rawValue] = key.split(':');
    try {
      const result = settings.set(settingKey, rawValue === 'true' ? true : (rawValue === 'false' ? false : rawValue), adminId);
      await ctx.telegram.sendMessage(chatId, `تم تحديث الإعداد بنجاح ✅\n${settingKey} = ${result.value}`);
    } catch (e) {
      await ctx.telegram.sendMessage(chatId, `ما قدرت أعدل القيمة.\n${e.message}`);
    }
    return renderPanel(ctx, `setting:${settingKey}`);
  }
  if (key.startsWith('settinginput:')) {
    const settingKey = key.split(':')[1];
    const entry = settings.list().find((item) => item.key === settingKey);
    if (!entry) return ctx.telegram.sendMessage(chatId, 'الإعداد غير موجود.');
    setSession(adminId, { kind: 'setting', key: settingKey, prompt: `أرسل قيمة رقمية/نصية لـ ${entry.label} (النطاق: ${entry.min ?? '—'} إلى ${entry.max ?? '—'}):` });
    await ctx.telegram.sendMessage(chatId, `✏️ تعديل ${entry.label}\n\n${entry.description}\nأرسل القيمة الجديدة في رسالة قادمة.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, `setting:${settingKey}`);
  }
  if (key.startsWith('settingenv:')) {
    const settingKey = key.split(':')[1];
    setSession(adminId, { kind: 'env_setting', key: settingKey, prompt: 'أرسل القيمة الجديدة لحفظها في ملف البيئة (تتطلب إعادة تشغيل):' });
    await ctx.telegram.sendMessage(chatId, `💾 تحديث ملف البيئة لـ ${settingKey}\n\nأرسل القيمة الجديدة في رسالة قادمة.\nسيتم إنشاء نسخة احتياطية من .env تلقائياً.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, `setting:${settingKey}`);
  }
  if (key.startsWith('miana:humor:')) {
    const telegramId = Number(key.split(':')[2]);
    const user = db.getUserByTelegramId(telegramId);
    if (!user) return ctx.telegram.sendMessage(chatId, 'المستخدم غير موجود.');
    const state = db.getLrsState(user.id);
    const prefs = (state && state.style_preferences) || {};
    const next = prefs.humor === false ? true : false;
    lrsSetPreferences(user.id, { humor: next });
    db.audit(adminId, 'miana.humor', `user=${telegramId}; humor=${next}`);
    await ctx.telegram.sendMessage(chatId, `تم تحديث تفضيل المزاح إلى: ${next ? 'مسموح حسب السياق' : 'معطل'}`);
    return renderPanel(ctx, `u:${telegramId}:miana`);
  }
  if (key.startsWith('miana:set:')) {
    const [, , telegramId, field] = key.split(':');
    if (field === 'brevity') {
      const user = db.getUserByTelegramId(Number(telegramId));
      if (!user) return ctx.telegram.sendMessage(chatId, 'المستخدم غير موجود.');
      await ctx.telegram.sendMessage(chatId, '📏 تفضيل طول الردود — اختر النمط:', Markup.inlineKeyboard([
        [Markup.button.callback('مختصر', `p:mianapref:${telegramId}:brevity:short`)],
        [Markup.button.callback('متوازن', `p:mianapref:${telegramId}:brevity:balanced`)],
        [Markup.button.callback('مفصل عند الحاجة', `p:mianapref:${telegramId}:brevity:detailed`)],
        [Markup.button.callback('إعادة الافتراضي', `p:mianapref:${telegramId}:brevity:reset`)],
        [Markup.button.callback('🔙 رجوع', `p:u:${telegramId}:miana`)],
      ]));
      return renderPanel(ctx, `u:${telegramId}:miana`);
    }
    const prompts = { level: 'أرسل مستوى الميانة الجديد (رقم من 1 إلى 8):', style: 'أرسل وصف أسلوب التواصل لهذا الشخص:' };
    setSession(adminId, { kind: 'miana', key: field, meta: { telegramId: Number(telegramId) }, prompt: prompts[field] || 'أرسل القيمة:' });
    await ctx.telegram.sendMessage(chatId, `✏️ ${prompts[field] || 'أرسل القيمة:'}\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, `u:${telegramId}:miana`);
  }
  if (key.startsWith('mianapref:')) {
    const [, telegramId, prefKey, prefValue] = key.split(':');
    const user = db.getUserByTelegramId(Number(telegramId));
    if (!user) return ctx.telegram.sendMessage(chatId, 'المستخدم غير موجود.');
    if (prefValue === 'reset') {
      const state = db.getLrsState(user.id);
      const prefs = { ...((state && state.style_preferences) || {}) };
      delete prefs[prefKey];
      lrsSetPreferences(user.id, prefs);
    } else {
      lrsSetPreferences(user.id, { [prefKey]: prefValue });
    }
    db.audit(adminId, 'miana.pref', `user=${telegramId}; ${prefKey}=${prefValue}`);
    await ctx.telegram.sendMessage(chatId, 'تم تحديث تفضيل الأسلوب ✅');
    return renderPanel(ctx, `u:${telegramId}:miana`);
  }
  if (key.startsWith('uedit:')) {
    const [, telegramId, field] = key.split(':');
    const labels = { preferred_name: 'الاسم الإداري', admin_notes: 'الملاحظات الداخلية' };
    setSession(adminId, { kind: 'uedit', key: field, meta: { telegramId: Number(telegramId) }, prompt: `أرسل القيمة الجديدة لـ ${labels[field] || field}:` });
    await ctx.telegram.sendMessage(chatId, `✏️ تعديل ${labels[field] || field}\nأرسل القيمة الجديدة في رسالة قادمة.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, `u:${telegramId}:edit`);
  }
  if (key.startsWith('ustatus:')) {
    const telegramId = Number(key.split(':')[1]);
    const user = db.getUserByTelegramId(telegramId);
    if (!user) return ctx.telegram.sendMessage(chatId, 'المستخدم غير موجود.');
    const order = { PENDING: 'APPROVED', APPROVED: 'PAUSED', PAUSED: 'APPROVED', REJECTED: 'APPROVED', BLOCKED: 'APPROVED' };
    const next = order[user.status] || 'APPROVED';
    await applyUserStatus(ctx, telegramId, next);
    return renderPanel(ctx, `u:${telegramId}:edit`);
  }
  if (key.startsWith('uexport:')) {
    const telegramId = Number(key.split(':')[1]);
    try {
      const file = security.writeUserExport(telegramId, adminId);
      if (!file) return ctx.telegram.sendMessage(chatId, 'المستخدم غير موجود.');
      await ctx.replyWithDocument({ source: file }, { caption: `تصدير بيانات المستخدم ${telegramId} — بدون أسرار` });
    } catch (e) { await ctx.telegram.sendMessage(chatId, `تعذر التصدير: ${e.message}`); }
    return renderPanel(ctx, `u:${telegramId}:privacy`);
  }
  if (key.startsWith('aiadd:')) return renderPanel(ctx, key);
  if (key.startsWith('persrestore:')) {
    const version = key.split(':')[1];
    try {
      personality.restorePersonalityVersion(version, adminId);
      await ctx.telegram.sendMessage(chatId, 'تمت استعادة النسخة ✅');
    } catch (e) { await ctx.telegram.sendMessage(chatId, `تعذر الاستعادة: ${e.message}`); }
    return renderPanel(ctx, 'personality');
  }
  if (key === 'aimodel:set') {
    setSession(adminId, { kind: 'aimodel', prompt: 'أرسل معرف النموذج (مثال: gemini-2.0-flash):' });
    await ctx.telegram.sendMessage(chatId, `✏️ تغيير النموذج\nأرسل معرف النموذج في رسالة قادمة.\n(الجلسة تنتهي بعد ${sessionDeadlineMinutes()} دقيقة أو بأمر /cancel)`);
    return renderPanel(ctx, 'aimodels');
  }
  if (key === 'aimodel:reset') {
    config.geminiModel = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    db.setSetting('gemini.model', config.geminiModel);
    db.audit(adminId, 'gemini.model.reset', `model=${config.geminiModel}`);
    await ctx.telegram.sendMessage(chatId, `تمت إعادة النموذج إلى ${config.geminiModel}`);
    return renderPanel(ctx, 'aimodels');
  }
  if (key === 'aitest') {
    await ctx.telegram.sendMessage(chatId, 'جاري اختبار الاتصال...');
    const result = await gemini.testProviderConnection(null);
    await ctx.telegram.sendMessage(chatId, result.ok
      ? `✅ اتصال ${result.provider} ناجح (${result.durationMs}ms)`
      : `❌ اتصال ${result.provider} فشل: ${result.errorCode} (${result.durationMs}ms)`);
    return renderPanel(ctx, 'ai');
  }
  if (key === 'backup') {
    try {
      const file = db.createBackup();
      await ctx.replyWithDocument({ source: file }, { caption: 'نسخة احتياطية مشفرة جديدة' });
    } catch (e) { await ctx.telegram.sendMessage(chatId, `تعذر إنشاء النسخة: ${e.message}`); }
    return renderPanel(ctx, 'backups');
  }

  // Navigation and confirmation-entry views
  if (key.startsWith('confirm:')) return renderPanel(ctx, key);
  return navigatePanel(ctx, key);
}

function backKeyFor(action, arg) {
  if (action === 'memdel') {
    const telegramId = String(arg).split(':')[1];
    return telegramId ? `u:${telegramId}:mem` : 'home';
  }
  if (action === 'memclear' || action === 'memdisable') return `u:${arg}:mem`;
  if (action === 'udel') return 'users';
  if (action === 'aidel') return 'aikeys';
  if (action === 'miana') return `u:${arg}:miana`;
  if (action === 'settingreset') return `setting:${arg}`;
  if (action === 'qcancel') return 'conversations';
  if (action === 'intake') return 'security';
  return 'home';
}

/** Execute a confirmed destructive operation. All are audited. */
async function executeConfirmed(ctx, action, arg) {
  const adminId = ctx.from.id;
  switch (action) {
    case 'memdel': {
      const memoryId = Number(String(arg).split(':')[0]);
      const deleted = db.deleteMemory(memoryId);
      db.audit(adminId, 'memory.delete', `memory_id=${memoryId}; via=panel`, true, { newValue: String(deleted) });
      return deleted ? `تم حذف عنصر الذاكرة #${memoryId}.` : 'عنصر الذاكرة غير موجود.';
    }
    case 'memclear': {
      const user = db.getUserByTelegramId(Number(arg));
      if (!user) return 'المستخدم غير موجود.';
      db.clearUserMemories(user.id);
      db.audit(adminId, 'memory.clear', `user=${arg}; via=panel`, true);
      return `تم حذف كل عناصر الذاكرة للمستخدم ${arg}.`;
    }
    case 'memdisable': {
      const user = db.getUserByTelegramId(Number(arg));
      if (!user) return 'المستخدم غير موجود.';
      const lrs = require('../relationships/lrsEngine');
      lrs.setStyleOverride(user.id, { memory_enabled: false });
      db.audit(adminId, 'memory.disable', `user=${arg}; via=panel`, true);
      return `تم تعطيل تخزين الذاكرة للمستخدم ${arg} (تحتاج إعادة تفعيل من نفس المكان).`;
    }
    case 'udel': {
      const deleted = db.deleteUser(Number(arg));
      db.audit(adminId, 'user.delete', `telegram_id=${arg}; via=panel`, true, { newValue: String(deleted) });
      return deleted ? `تم حذف حساب المستخدم ${arg} وفق الطلب المؤكد.` : 'المستخدم غير موجود.';
    }
    case 'aidel': {
      const id = Number(arg);
      const ok = db.deleteApiKeyMetadata(id);
      db.audit(adminId, 'apikey.delete', `id=${id}; via=panel`, true, { newValue: String(ok) });
      return ok ? `تم حذف المفتاح #${id}.` : 'المفتاح غير موجود.';
    }
    case 'miana': {
      const user = db.getUserByTelegramId(Number(arg));
      if (!user) return 'المستخدم غير موجود.';
      const lrs = require('../relationships/lrsEngine');
      lrs.reset(user.id);
      db.audit(adminId, 'miana.reset', `user=${arg}; via=panel`, true);
      return `تمت إعادة ضبط الميانة للمستخدم ${arg} إلى المستوى 1.`;
    }
    case 'settingreset': {
      try {
        const result = settings.reset(String(arg), adminId);
        return `تمت إعادة الإعداد ${arg} إلى الافتراضي (${result.value}).`;
      } catch (e) { return `ما قدرت أعد الإعداد: ${e.message}`; }
    }
    case 'qcancel': {
      const user = db.getUserByTelegramId(Number(arg));
      if (!user) return 'المستخدم غير موجود.';
      const cancelled = chatQueue.cancelCurrent(null, user.telegram_id, 'ADMIN_CANCEL');
      db.audit(adminId, 'queue.cancel', `user=${arg}; via=panel`, true, { newValue: String(cancelled) });
      return cancelled
        ? `تم إرسال إلغاء للعملية الجارية للمستخدم ${arg}. لن تُرسل بقية أجزاء الرد الجاري.`
        : `لا توجد عملية جارية الآن للمستخدم ${arg}.`;
    }
    case 'intake': {
      const paused = arg === 'pause';
      db.setIntakePaused(paused, adminId);
      return paused
        ? '⏸ تم إيقاف استقبال الطلبات مؤقتاً — ستُحفظ الرسائل دون رد حتى الاستئناف.'
        : '▶ تم استئناف استقبال الطلبات.';
    }
    default: return 'عملية غير معروفة.';
  }
}

function lrsSetPreferences(userId, preferences) {
  const lrs = require('../relationships/lrsEngine');
  const state = db.getLrsState(userId);
  const merged = { ...((state && state.style_preferences) || {}), ...preferences };
  return db.updateLrsState(userId, { style_preferences: merged });
}

async function applyUserStatus(ctx, telegramId, status) {
  const user = db.getUserByTelegramId(telegramId);
  if (!user) return ctx.telegram.sendMessage(ctx.chat.id, 'المستخدم غير موجود.');
  const previous = user.status;
  db.setUserStatus(telegramId, status);
  db.audit(ctx.from.id, `user.${status.toLowerCase()}`, `telegram_id=${telegramId}; via=panel`, true, { previousValue: previous, newValue: status });
  if (status === 'APPROVED') {
    try { await layan.sendMessage(telegramId, 'تم قبولك في PROJECT L أرسل رسالتك مرة أخرى لنبدأ المحادثة'); }
    catch (e) { logger.warn('panel', `تعذر إشعار المستخدم ${telegramId}: ${e.message}`); }
  }
  return ctx.telegram.sendMessage(ctx.chat.id, `تم تغيير حالة ${telegramId} من ${previous} إلى ${status}.`);
}

// ---------------------------------------------------------------------------
// Input session handling (text messages while a session is active)
// ---------------------------------------------------------------------------
async function handleTextInput(ctx) {
  const adminId = ctx.from.id;
  const session = getSession(adminId);
  if (!session) return false;
  const value = String(ctx.message && ctx.message.text || '').trim();
  if (!value) return true;
  if (session.kind === 'aikey') {
    clearSession(adminId);
    if (value.length < 8 || /\s/.test(value)) {
      await ctx.reply('القيمة لا تبدو مفتاحاً صالحاً — أعد العملية. لا تحفظت شيء.');
      try { await ctx.deleteMessage(); } catch (e) { /* best effort */ }
      return true;
    }
    if (!config.dataEncryptionKey) {
      await ctx.reply('لا يمكن حفظ المفتاح: DATA_ENCRYPTION_KEY غير مضبوط — التشفير مطلوب قبل تخزين أي مفتاح.');
      try { await ctx.deleteMessage(); } catch (e) { /* best effort */ }
      return true;
    }
    try { await ctx.deleteMessage(); } catch (e) { /* حذف رسالة الإدخال إن أمكن */ }
    try {
      const id = db.addApiKeyMetadata(session.key, `${session.key}-panel`, value);
      db.audit(adminId, 'apikey.add', `id=${id}; provider=${session.key}; via=panel`, true, { newValue: '[hidden]' });
      await ctx.reply(`تم حفظ المفتاح المشفر بالمعرف #${id}. لن يظهر المفتاح في السجلات أو مجدداً في المحادثة.`);
    } catch (e) {
      await ctx.reply(`تعذر حفظ المفتاح: ${e.message}`);
    }
    return true;
  }
  if (session.kind === 'setting' || session.kind === 'env_setting') {
    clearSession(adminId);
    try {
      let result;
      if (session.kind === 'env_setting') {
        result = settings.updateEnvFile(session.key, value, adminId);
        await ctx.reply(`تم تحديث ${result.key} في ملف البيئة ✅\n⚠️ يتطلب إعادة تشغيل الخدمة ليطبق.`);
      } else {
        result = settings.set(session.key, value, adminId);
        await ctx.reply(`تم تحديث الإعداد بنجاح ✅\n${session.key} = ${result.value}${result.restartRequired ? '\n⚠️ يتطلب إعادة تشغيل' : ''}`);
      }
    } catch (e) {
      await ctx.reply(`ما قدرت أعدل القيمة.\n${e.message}\nتأكد من الصيغة وحاول مرة ثانية.`);
    }
    try { if (session.kind === 'env_setting') await ctx.deleteMessage(); } catch (e) { /* best effort */ }
    await renderPanel(ctx, `setting:${session.key}`);
    return true;
  }
  if (session.kind === 'miana') {
    clearSession(adminId);
    const telegramId = session.meta.telegramId;
    const user = db.getUserByTelegramId(telegramId);
    if (!user) { await ctx.reply('المستخدم غير موجود.'); return true; }
    try {
      if (session.key === 'level') {
        const level = Number(value);
        if (!Number.isInteger(level) || level < 1 || level > 8) throw new Error('المستوى يجب أن يكون رقماً من 1 إلى 8');
        db.updateLrsState(user.id, { relationship_level: level });
        db.audit(adminId, 'miana.level', `user=${telegramId}; level=${level}`);
        await ctx.reply(`تم تحديث مستوى الميانة إلى ${level}.`);
      } else if (session.key === 'style') {
        db.updateRelationship(user.id, { communication_style: value.slice(0, 200) }, adminId);
        await ctx.reply('تم تحديث أسلوب التواصل المسجل.');
      }
    } catch (e) {
      await ctx.reply(`ما قدرت أعدل القيمة.\n${e.message}`);
    }
    await renderPanel(ctx, `u:${telegramId}:miana`);
    return true;
  }
  if (session.kind === 'memedit') {
    clearSession(adminId);
    const memoryId = Number(session.key);
    const telegramId = session.meta.telegramId;
    const content = value.slice(0, 500);
    if (!content) { await ctx.reply('النص فارغ — لم يُعدل شيء.'); return true; }
    if (memory.isSensitive(content)) {
      await ctx.reply('النص يحتوي بيانات حساسة (كلمات مرور/مفاتيح) — الذاكرة لا تحفظ هذه البيانات.');
      return true;
    }
    const updated = db.updateMemory(memoryId, { content }, adminId);
    db.audit(adminId, 'memory.edit', `memory_id=${memoryId}; via=panel`, true);
    await ctx.reply(updated ? `تم تعديل الذاكرة #${memoryId} ✅` : 'عنصر الذاكرة غير موجود.');
    await renderPanel(ctx, `u:${telegramId}:mem`);
    return true;
  }
  if (session.kind === 'uedit') {
    clearSession(adminId);
    const telegramId = session.meta.telegramId;
    const allowed = { preferred_name: 100, admin_notes: 500 };
    if (!allowed[session.key]) { await ctx.reply('حقل غير مسموح.'); return true; }
    const trimmed = value.slice(0, allowed[session.key]);
    db.updateUserField(telegramId, session.key, trimmed || null);
    db.audit(adminId, 'user.edit', `telegram_id=${telegramId}; field=${session.key}; via=panel`, true);
    await ctx.reply('تم تحديث البيانات ✅');
    await renderPanel(ctx, `u:${telegramId}:edit`);
    return true;
  }
  if (session.kind === 'pers') {
    clearSession(adminId);
    const field = session.key;
    try {
      if (field === 'rule-add') {
        const p = personality.getPersonality();
        personality.updatePersonality({ rules: [...(p.rules || []), value.slice(0, 300)] }, adminId);
        await ctx.reply('تمت إضافة القاعدة وحفظ نسخة جديدة ✅');
      } else if (['dialect', 'identity', 'style.writing', 'style.humor', 'style.abbreviation'].includes(field)) {
        personality.updatePersonality({ [field]: value.slice(0, 2000) }, adminId);
        await ctx.reply('تم تحديث الشخصية وحفظ نسخة جديدة ✅');
      } else {
        await ctx.reply('حقل غير مسموح.');
      }
    } catch (e) {
      await ctx.reply(`تعذر التحديث: ${e.message}`);
    }
    await renderPanel(ctx, 'personality');
    return true;
  }
  if (session.kind === 'usearch') {
    clearSession(adminId);
    const found = db.searchUsers(value, 10);
    if (!found.length) {
      await ctx.reply('ما لقيت مستخدمين مطابقين.');
      await renderPanel(ctx, 'users');
      return true;
    }
    const keyboard = Markup.inlineKeyboard([
      ...found.map((user) => [Markup.button.callback(`${fmtUser(user)} — ${user.telegram_id}`, `p:u:${user.telegram_id}`)]),
      [Markup.button.callback('🔙 رجوع', 'p:users')],
    ]);
    await ctx.reply(`🔍 نتائج البحث (${found.length}):`, keyboard);
    return true;
  }
  if (session.kind === 'aimodel') {
    clearSession(adminId);
    if (!/^[A-Za-z0-9._/-]{1,120}$/.test(value)) {
      await ctx.reply('معرف النموذج غير صالح — حروف وأرقام ونقاط وشرطات فقط.');
      return true;
    }
    config.geminiModel = value;
    db.setSetting('gemini.model', value);
    db.audit(adminId, 'gemini.model', `model=${value}`);
    await ctx.reply(`تم تغيير النموذج إلى ${value} ✅`);
    await renderPanel(ctx, 'aimodels');
    return true;
  }
  return true;
}

/** Full panel state reset (used on graceful shutdown/restart). */
function resetPanel() {
  sessions.clear();
  confirms.clear();
  panelMessages.clear();
  navHistory.clear();
  currentView.clear();
  lastCallback.clear();
}

module.exports = {
  handleCallback,
  handleTextInput,
  openPanel,
  getSession,
  clearSession,
  resetPanel,
  sessionTimeoutMs,
  viewHome,
};
