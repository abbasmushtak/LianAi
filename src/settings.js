'use strict';
/**
 * LAYAN 3.0 — Central dynamic settings layer.
 *
 * ONE source of truth for owner-editable settings, reachable from the
 * interactive admin panel without editing files:
 *   1. Built-in safe defaults (below).
 *   2. Environment values (src/config.js / configLoader).
 *   3. Owner-approved dynamic overrides stored in the existing `settings`
 *      DB table (validated against an explicit allowlist).
 *
 * Rules enforced here:
 *  - Only allowlisted keys can be read/written dynamically (never arbitrary
 *    env variable names — that would be remote code/config injection).
 *  - Values are type/range-validated before persistence.
 *  - Secrets are NEVER returned in full and NEVER logged; they live only in
 *    the encrypted api_key_metadata store (or stay env-only).
 *  - Restart-required keys are clearly flagged; runtime keys apply live.
 *  - .env updates are limited to allowlisted keys, create a backup first and
 *    preserve every unrelated line.
 */
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const logger = require('./logger');

const db = () => require('./db');

/**
 * Allowlist registry. Each entry:
 *  key — stable identifier (also the settings-table key)
 *  label/description — Arabic, shown in the admin panel
 *  category — behavior | timing | style | media | ai | general
 *  type — bool | int | enum | string
 *  min/max or values — validation range
 *  restartRequired — true → requires process restart after change
 *  envKey — optional .env mapping for restart-required keys
 *  secret — true → value never displayed (masked only)
 */
const REGISTRY = [
  // ---- سلوكية ----
  { key: 'requireApproval', category: 'general', type: 'bool', label: 'طلب موافقة المالك للمستخدمين الجدد', description: 'true = أول تواصل ينتظر موافقة الإدارة قبل أي رد', envKey: 'REQUIRE_APPROVAL', restartRequired: false },
  { key: 'maxReplyLength', category: 'general', type: 'int', min: 500, max: 4096, label: 'الحد الأقصى لطول الرد', description: 'عدد الحروف المسموح لكل رسالة رد', envKey: 'MAX_REPLY_LENGTH', restartRequired: false },

  // ---- توقيت ومؤشر الكتابة ----
  { key: 'typingEnabled', category: 'timing', type: 'bool', label: 'مؤشر الكتابة', description: 'إظهار حالة «يكتب...» أثناء المعالجة', restartRequired: false },
  { key: 'typingRefreshMs', category: 'timing', type: 'int', min: 1500, max: 10000, label: 'تحديث مؤشر الكتابة (ms)', description: 'الفترة بين كل تحديث لمؤشر الكتابة', restartRequired: false },
  { key: 'dynamicTimingEnabled', category: 'timing', type: 'bool', label: 'التوقيت الديناميكي', description: 'تأخير طبيعي حسب نوع الطلب ومدة المعالجة الحقيقية', restartRequired: false },
  { key: 'timingMinMs', category: 'timing', type: 'int', min: 0, max: 10000, label: 'الحد الأدنى للتوقيت (ms)', description: 'أدنى زمن إجمالي مستهدف قبل إرسال الرد', restartRequired: false },
  { key: 'timingMaxMs', category: 'timing', type: 'int', min: 1000, max: 30000, label: 'الحد الأعلى للتوقيت (ms)', description: 'أقصى تأخير إضافي قبل الإرسال', restartRequired: false },

  // ---- رسائل متعددة واستكمال ----
  { key: 'multiMessageEnabled', category: 'behavior', type: 'bool', label: 'الرسائل المتعددة', description: 'تقسيم الرد إلى رسائل Telegram منفصلة عندما يخدم المحادثة', restartRequired: false },
  { key: 'maxResponseMessages', category: 'behavior', type: 'int', min: 1, max: 10, label: 'أقصى عدد رسائل للرد الواحد', description: 'سقف حماية من تقسيم مفرط', restartRequired: false },
  { key: 'responseContinuationEnabled', category: 'behavior', type: 'bool', label: 'الاستكمال التلقائي', description: 'إكمال الرد المرتبط بنفس الطلب دون انتظار رسالة جديدة', restartRequired: false },
  { key: 'maxContinuationSteps', category: 'behavior', type: 'int', min: 1, max: 5, label: 'أقصى خطوات استكمال', description: 'سقف حماية من حلقات توليد مفتوحة', restartRequired: false },

  // ---- أسلوب وميانة ----
  { key: 'defaultBrevity', category: 'style', type: 'enum', values: ['short', 'balanced', 'detailed'], label: 'طول الردود الافتراضي', description: 'النمط الافتراضي عند عدم وجود تفضيل شخصي', restartRequired: false },
  { key: 'humorAllowed', category: 'style', type: 'bool', label: 'المزاح المناسب مسموح', description: 'المزاح يبقى اختيارياً حسب السياق ولا يُفرض', restartRequired: false },
  { key: 'emojiAllowed', category: 'style', type: 'bool', label: 'الإيموجي مسموح', description: 'إيموجي إضافي حسب الحاجة وليس بديلاً عن الكلام', restartRequired: false },
  { key: 'dialectPreference', category: 'style', type: 'enum', values: ['iraqi_basra', 'iraqi_light', 'clear_arabic'], label: 'تفضيل اللهجة', description: 'اللهجة العامة الافتراضية؛ طلب المستخدم يتقدم عليها', restartRequired: false },

  // ---- LAYAN 3.1: محادثة طبيعية ----
  { key: 'naturalConversationEnabled', category: 'style', type: 'bool', label: 'المحادثة الطبيعية (3.1)', description: 'طبقة الأسلوب الطبيعي: تصحيح، رسائل قصيرة، إيموجي سياقي، عدم إقحام تقني', restartRequired: false },
  { key: 'emojiEnabled', category: 'style', type: 'bool', label: 'الإيموجي مفعّل', description: 'اسم 3.1 للإيموجي؛ الفعّال = emojiEnabled و emojiAllowed معاً', restartRequired: false },
  { key: 'diacriticsEnabled', category: 'style', type: 'bool', label: 'التشكيل مفعّل في الردود', description: 'الافتراضي معطّل: تُزال الحركات من ردود ليان الصادرة', restartRequired: false },
  { key: 'technicalDisclosureMode', category: 'style', type: 'enum', values: ['never_unprompted', 'direct_only', 'allowed'], label: 'الإفصاح التقني', description: 'direct_only = لا ذكر تقني بلا سؤال مباشر؛ never_unprompted أشد؛ allowed بلا قيد', restartRequired: false },
  { key: 'shortReplyPreference', category: 'style', type: 'enum', values: ['auto', 'short', 'balanced', 'detailed'], label: 'تفضيل طول الرد (3.1)', description: 'auto = حسب السياق وتفضيل الشخص؛ القيم الأخرى تفرض نمطاً عاماً', restartRequired: false },
  { key: 'contextDepth', category: 'general', type: 'int', min: 4, max: 30, label: 'عمق سياق المحادثة', description: 'عدد الرسائل الأخيرة المرسلة للنموذج كسياق', restartRequired: false },

  // ---- LAYAN 3.1: توقيت وطابور ومبادرات ----
  { key: 'responseTimingEnabled', category: 'timing', type: 'bool', label: 'توقيت الردود (3.1)', description: 'اسم 3.1 للتوقيت الديناميكي؛ الفعّال = responseTimingEnabled و dynamicTimingEnabled معاً', restartRequired: false },
  { key: 'responseTimingMultiplier', category: 'timing', type: 'int', min: 25, max: 300, label: 'مضاعف توقيت الردود (%)', description: '100 = أهداف response-behavior.json كما هي؛ 50 = نصف التأخير الاصطناعي تقريباً', restartRequired: false },
  { key: 'maxMessagesPerResponse', category: 'behavior', type: 'int', min: 1, max: 10, label: 'أقصى رسائل للرد (3.1)', description: 'اسم 3.1 لحد الرسائل؛ عند ضبطه يتقدم على maxResponseMessages', restartRequired: false },
  { key: 'continuationEnabled', category: 'behavior', type: 'bool', label: 'المتابعة التلقائية (مبادرات واستكمال)', description: 'رسائل متابعة المجدول عند غياب المستخدم واستكمال الرد المرتبط بنفس الطلب؛ يُبقى responseContinuationEnabled مفتاحاً إضافياً لمرحلة الاستكمال', restartRequired: false },
  { key: 'proactiveCooldownHours', category: 'behavior', type: 'int', min: 0, max: 168, label: 'تبريد المبادرات (ساعات)', description: 'أدنى فاصل بين مبادرة استباقية وأخرى لنفس الشخص؛ 0 = بلا تبريد إضافي', restartRequired: false },
  { key: 'queueMaxPendingPerChat', category: 'behavior', type: 'int', min: 2, max: 50, label: 'حد تراكم الطابور لكل محادثة', description: 'حماية من تراكم غير محدود؛ الرسائل الزائدة تُرفض بتسجيل واضح', restartRequired: false },
  { key: 'queueTaskTimeoutMs', category: 'behavior', type: 'int', min: 30000, max: 600000, label: 'مهلة مهمة الطابور (ms)', description: 'أقصى زمن لمهمة محادثة واحدة قبل إلغائها التعاوني', restartRequired: false },

  // ---- وسائط ----
  { key: 'mediaAnalysisEnabled', category: 'media', type: 'bool', label: 'تحليل الوسائط', description: 'تفعيل عام لأدوات الصور والفيديو والصوت ضمن الغرض الفعلي للرسالة', restartRequired: false },
  { key: 'mediaTimeoutMs', category: 'media', type: 'int', min: 5000, max: 120000, label: 'مهلة معالجة الوسائط (ms)', description: 'أقصى زمن لتحليل الملف الواحد', restartRequired: false },

  // ---- الذكاء الاصطناعي ----
  { key: 'geminiMaxPerMinute', category: 'ai', type: 'int', min: 1, max: 2000, label: 'حد الطلبات/دقيقة', description: 'الحد العام لطلبات المزود في الدقيقة', restartRequired: false },
  { key: 'geminiMaxPerDay', category: 'ai', type: 'int', min: 1, max: 100000, label: 'حد الطلبات/يوم', description: 'الحد العام اليومي لطلبات المزود', restartRequired: false },
  { key: 'geminiMaxPerUserDay', category: 'ai', type: 'int', min: 0, max: 10000, label: 'حد الطلبات/يوم لكل مستخدم', description: '0 = بدون حد مستخدم منفصل', restartRequired: false },

  // ---- ثابتة تتطلب إعادة تشغيل ----
  { key: 'timezone', category: 'general', type: 'string', maxLen: 64, label: 'المنطقة الزمنية', description: 'مثال: Asia/Baghdad — يتطلب إعادة تشغيل', envKey: 'TIMEZONE', restartRequired: true },
  { key: 'messageRetentionDays', category: 'general', type: 'int', min: 0, max: 3650, label: 'احتفاظ الرسائل (أيام)', description: '0 = بلا حذف تلقائي — يتطلب إعادة تشغيل', envKey: 'MESSAGE_RETENTION_DAYS', restartRequired: true },
  { key: 'mediaRetentionDays', category: 'general', type: 'int', min: 0, max: 3650, label: 'احتفاظ الوسائط (أيام)', description: '0 = بلا حذف تلقائي — يتطلب إعادة تشغيل', envKey: 'MEDIA_RETENTION_DAYS', restartRequired: true },
];

const REGISTRY_BY_KEY = new Map(REGISTRY.map((entry) => [entry.key, entry]));

// Runtime overrides read by other modules (timing, typing, behavior).
const runtime = {
  typingEnabled: null,
  typingRefreshMs: null,
  dynamicTimingEnabled: null,
  timingMinMs: null,
  timingMaxMs: null,
  multiMessageEnabled: null,
  maxResponseMessages: null,
  responseContinuationEnabled: null,
  maxContinuationSteps: null,
  defaultBrevity: null,
  humorAllowed: null,
  emojiAllowed: null,
  dialectPreference: null,
  // LAYAN 3.1 runtime slots (null = use defaultValue).
  naturalConversationEnabled: null,
  emojiEnabled: null,
  diacriticsEnabled: null,
  technicalDisclosureMode: null,
  shortReplyPreference: null,
  contextDepth: null,
  responseTimingEnabled: null,
  responseTimingMultiplier: null,
  maxMessagesPerResponse: null,
  continuationEnabled: null,
  proactiveCooldownHours: null,
  queueMaxPendingPerChat: null,
  queueTaskTimeoutMs: null,
  mediaAnalysisEnabled: null,
  mediaTimeoutMs: null,
};

let loaded = false;

function readSetting(key) {
  try { return db().getSetting(`dyn:${key}`, null); } catch (e) { return null; }
}

/** Load persisted dynamic settings and apply them to the runtime view. */
function applyRuntime() {
  if (!config.enableDynamicSettings) { loaded = true; return runtime; }
  for (const entry of REGISTRY) {
    const raw = readSetting(entry.key);
    if (raw == null) continue;
    const validated = validateValue(entry, raw);
    if (!validated.ok) {
      logger.warn('settings', `قيمة محفوظة غير صالحة للإعداد ${entry.key} — تجاهل القيمة`);
      continue;
    }
    runtime[entry.key] = validated.value;
  }
  // Cross-field sanity: max delay must stay >= min delay.
  if (runtime.timingMinMs != null && runtime.timingMaxMs != null
      && runtime.timingMaxMs < runtime.timingMinMs) {
    runtime.timingMaxMs = runtime.timingMinMs;
  }
  loaded = true;
  return runtime;
}

function ensureLoaded() {
  if (!loaded) applyRuntime();
}

/** Effective value: dynamic override → default (env or built-in). */
function get(key) {
  const entry = REGISTRY_BY_KEY.get(key);
  if (!entry) throw new Error(`إعداد غير مسموح: ${key}`);
  ensureLoaded();
  if (runtime[key] != null) return runtime[key];
  return defaultValue(key);
}

function defaultValue(key) {
  switch (key) {
    case 'typingEnabled': return config.enableTypingIndicator;
    case 'typingRefreshMs': return 4000;
    case 'dynamicTimingEnabled': return config.enableDynamicTiming;
    case 'timingMinMs': return 0;
    case 'timingMaxMs': return 12000;
    case 'multiMessageEnabled': return config.enableMultiMessage;
    case 'maxResponseMessages': return config.maxResponseMessages;
    case 'responseContinuationEnabled': return config.enableResponseContinuation;
    case 'maxContinuationSteps': return config.maxContinuationSteps;
    case 'defaultBrevity': return 'balanced';
    case 'humorAllowed': return true;
    case 'emojiAllowed': return true;
    case 'dialectPreference': return 'iraqi_basra';
    // LAYAN 3.1 defaults: natural on, emoji on, diacritics off, timing on.
    case 'naturalConversationEnabled': return config.naturalConversationEnabled !== false;
    case 'emojiEnabled': return config.emojiEnabled !== false;
    case 'diacriticsEnabled': return config.diacriticsEnabled === true;
    case 'technicalDisclosureMode': {
      const mode = config.technicalDisclosureMode;
      return ['never_unprompted', 'direct_only', 'allowed'].includes(mode) ? mode : 'direct_only';
    }
    case 'shortReplyPreference': {
      const pref = config.shortReplyPreference;
      return ['auto', 'short', 'balanced', 'detailed'].includes(pref) ? pref : 'auto';
    }
    case 'contextDepth': return config.contextDepth || 12;
    case 'responseTimingEnabled': return config.responseTimingEnabled !== false;
    case 'responseTimingMultiplier': {
      const mult = Number(config.responseTimingMultiplier);
      return Number.isFinite(mult) ? Math.max(25, Math.min(300, mult)) : 100;
    }
    case 'maxMessagesPerResponse': return config.maxMessagesPerResponse > 0 ? config.maxMessagesPerResponse : config.maxResponseMessages;
    case 'continuationEnabled': return config.continuationEnabled !== false;
    case 'proactiveCooldownHours': return config.proactiveCooldownHours ?? 24;
    case 'queueMaxPendingPerChat': return config.queueMaxPendingPerChat || 10;
    case 'queueTaskTimeoutMs': return config.queueTaskTimeoutMs || 120000;
    case 'mediaAnalysisEnabled': return config.enableMediaAnalysis;
    case 'mediaTimeoutMs': return config.toolTimeoutMs;
    case 'geminiMaxPerMinute': return config.geminiMaxPerMinute;
    case 'geminiMaxPerDay': return config.geminiMaxPerDay;
    case 'geminiMaxPerUserDay': return config.geminiMaxPerUserDay;
    case 'requireApproval': return config.requireApproval;
    case 'maxReplyLength': return config.maxReplyLength;
    case 'timezone': return config.timezone;
    case 'messageRetentionDays': return config.messageRetentionDays;
    case 'mediaRetentionDays': return config.mediaRetentionDays;
    default: return null;
  }
}

function validateValue(entry, raw) {
  if (entry.type === 'bool') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const value = String(raw).toLowerCase();
    if (['true', '1', 'yes', 'on', 'مفعّل', 'مفعل'].includes(value)) return { ok: true, value: true };
    if (['false', '0', 'no', 'off', 'معطل', 'متوقف'].includes(value)) return { ok: true, value: false };
    return { ok: false };
  }
  if (entry.type === 'int') {
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value)) return { ok: false };
    if (entry.min != null && value < entry.min) return { ok: false };
    if (entry.max != null && value > entry.max) return { ok: false };
    return { ok: true, value };
  }
  if (entry.type === 'enum') {
    const value = String(raw).trim().toLowerCase();
    if ((entry.values || []).includes(value)) return { ok: true, value };
    return { ok: false };
  }
  // string
  const value = String(raw).trim();
  if (!value) return { ok: false };
  if (entry.maxLen && value.length > entry.maxLen) return { ok: false };
  return { ok: true, value };
}

/**
 * Validate + persist + apply a dynamic setting.
 * actorId is written to the audit log (never the value of secrets).
 */
function set(key, rawValue, actorId = null) {
  const entry = REGISTRY_BY_KEY.get(key);
  if (!entry) {
    const error = new Error('الإعداد غير موجود أو غير مسموح تعديله');
    error.code = 'SETTING_NOT_ALLOWED';
    throw error;
  }
  const validated = validateValue(entry, rawValue);
  if (!validated.ok) {
    const error = new Error(`قيمة غير صالحة للإعداد ${entry.label}`);
    error.code = 'SETTING_INVALID_VALUE';
    throw error;
  }
  const previous = get(key);
  db().setSetting(`dyn:${key}`, String(validated.value));
  runtime[key] = validated.value;
  if (key === 'timingMinMs' && runtime.timingMaxMs != null && validated.value > runtime.timingMaxMs) {
    runtime.timingMaxMs = validated.value;
    db().setSetting('dyn:timingMaxMs', String(validated.value));
  }
  if (key === 'timingMaxMs' && runtime.timingMinMs != null && validated.value < runtime.timingMinMs) {
    runtime.timingMinMs = validated.value;
    db().setSetting('dyn:timingMinMs', String(validated.value));
  }
  db().audit(actorId, 'settings.update', `key=${key}; category=${entry.category}`, true,
    { previousValue: String(previous), newValue: String(validated.value) });
  // Apply live to the running config where a direct mapping exists.
  applyLive(key, validated.value);
  return { key, value: validated.value, previous, restartRequired: Boolean(entry.restartRequired && entry.envKey) };
}

/** Push safe runtime keys straight into the live config object. */
function applyLive(key, value) {
  switch (key) {
    case 'geminiMaxPerMinute': config.geminiMaxPerMinute = value; break;
    case 'geminiMaxPerDay': config.geminiMaxPerDay = value; break;
    case 'geminiMaxPerUserDay': config.geminiMaxPerUserDay = value; break;
    case 'maxReplyLength': config.maxReplyLength = value; break;
    case 'mediaTimeoutMs': config.toolTimeoutMs = value; break;
    case 'requireApproval': config.requireApproval = Boolean(value); break;
    default: break;
  }
}

/** Reset one key (remove dynamic override → default takes effect again). */
function reset(key, actorId = null) {
  const entry = REGISTRY_BY_KEY.get(key);
  if (!entry) throw new Error('الإعداد غير موجود أو غير مسموح تعديله');
  try { db().db.prepare('DELETE FROM settings WHERE key = ?').run(`dyn:${key}`); } catch (e) {
    logger.warn('settings', `تعذر حذف الإعداد ${key}: ${e.message}`);
  }
  delete runtime[key];
  db().audit(actorId, 'settings.reset', `key=${key}`, true, { newValue: 'default' });
  applyLive(key, defaultValue(key));
  return { key, value: defaultValue(key) };
}

function list(category = null) {
  ensureLoaded();
  return REGISTRY
    .filter((entry) => !category || entry.category === category)
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      description: entry.description,
      category: entry.category,
      type: entry.type,
      values: entry.values || null,
      min: entry.min ?? null,
      max: entry.max ?? null,
      restartRequired: Boolean(entry.restartRequired),
      value: get(entry.key),
      defaultValue: defaultValue(entry.key),
      overridden: runtime[entry.key] != null,
    }));
}

function categories() {
  return [...new Set(REGISTRY.map((entry) => entry.category))];
}

// ---------------------------------------------------------------------------
// Secrets: status-only views + encrypted storage via the existing api keys
// tables. A secret value is NEVER returned here and never logged.
// ---------------------------------------------------------------------------
function maskSecret(value) {
  const text = String(value || '');
  if (!text) return 'غير مضبوط';
  if (text.length <= 8) return '••••';
  return `••••${text.slice(-4)}`;
}

function secretsStatus() {
  return {
    geminiEnvKeys: {
      label: 'مفاتيح Gemini من البيئة',
      count: (config.geminiApiKeys || []).length,
      preview: (config.geminiApiKeys || []).map(maskSecret),
    },
    fallbackEnvKeys: {
      label: 'مفاتيح المزود البديل من البيئة',
      count: (config.aiFallbackApiKeys || []).length,
      preview: (config.aiFallbackApiKeys || []).map(maskSecret),
    },
    dataEncryptionKey: {
      label: 'مفتاح تشفير الحقول',
      set: Boolean(config.dataEncryptionKey),
      note: 'يُقرأ من البيئة فقط ولا يُعدّل ديناميكياً لأن تغييره يبطل التشفير القائم',
    },
  };
}

/**
 * Update the .env file for a restart-required allowlisted key.
 * Only REGISTRY entries with envKey are eligible. A timestamped backup is
 * created first and unrelated lines are preserved. The value is never logged
 * and never echoed back by callers.
 */
function updateEnvFile(key, rawValue, actorId = null) {
  const entry = REGISTRY_BY_KEY.get(key);
  if (!entry || !entry.envKey) {
    const error = new Error('هذا الإعداد لا يدعم التعديل في ملف البيئة');
    error.code = 'SETTING_ENV_NOT_ALLOWED';
    throw error;
  }
  const validated = validateValue(entry, rawValue);
  if (!validated.ok) {
    const error = new Error(`قيمة غير صالحة للإعداد ${entry.label}`);
    error.code = 'SETTING_INVALID_VALUE';
    throw error;
  }
  const envPath = path.join(config.rootDir, '.env');
  const lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  const pattern = new RegExp(`^\\s*#?\\s*${entry.envKey}\\s*=`);
  let replaced = false;
  const nextLines = lines.map((line) => {
    if (pattern.test(line)) { replaced = true; return `${entry.envKey}=${validated.value}`; }
    return line;
  });
  if (!replaced) nextLines.push(`${entry.envKey}=${validated.value}`);
  if (fs.existsSync(envPath)) {
    const backupPath = `${envPath}.backup-${Date.now()}`;
    fs.copyFileSync(envPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch (e) { /* best effort */ }
  }
  fs.writeFileSync(envPath, nextLines.join('\n'), { mode: 0o600 });
  try { fs.chmodSync(envPath, 0o600); } catch (e) { /* best effort */ }
  db().audit(actorId, 'settings.env.update', `key=${entry.envKey}; restart_required=${entry.restartRequired ? 1 : 0}`, true,
    { newValue: '[hidden]' });
  return { key: entry.envKey, value: validated.value, restartRequired: Boolean(entry.restartRequired) };
}

// ---------------------------------------------------------------------------
// LAYAN 3.1 — effective values across legacy + 3.1 alias keys.
// Legacy keys keep working unchanged; the 3.1 name, when explicitly set
// (dynamic override or env), takes precedence for that one concern.
// ---------------------------------------------------------------------------
function isEmojiEnabled() {
  try { return get('emojiEnabled') !== false && get('emojiAllowed') !== false; }
  catch (e) { return true; }
}

function isResponseTimingEnabled() {
  try { return get('responseTimingEnabled') !== false && get('dynamicTimingEnabled') !== false; }
  catch (e) { return true; }
}

function isNaturalConversationEnabled() {
  try { return get('naturalConversationEnabled') !== false; }
  catch (e) { return true; }
}

function isProactiveContinuationEnabled() {
  try { return get('continuationEnabled') !== false; }
  catch (e) { return true; }
}

function effectiveMaxMessages() {
  ensureLoaded();
  if (runtime.maxMessagesPerResponse != null) return runtime.maxMessagesPerResponse;
  if (config.maxMessagesPerResponse > 0) return config.maxMessagesPerResponse;
  return get('maxResponseMessages');
}

function effectiveContextDepth() {
  try {
    const depth = Number(get('contextDepth'));
    if (Number.isFinite(depth) && depth >= 4) return Math.min(30, Math.floor(depth));
  } catch (e) { /* fall through */ }
  return 12;
}

module.exports = {
  REGISTRY,
  applyRuntime,
  get,
  isEmojiEnabled,
  isResponseTimingEnabled,
  isNaturalConversationEnabled,
  isProactiveContinuationEnabled,
  effectiveMaxMessages,
  effectiveContextDepth,
  set,
  reset,
  list,
  categories,
  secretsStatus,
  maskSecret,
  updateEnvFile,
  validateValue,
};
