'use strict';
/**
 * PROJECT L — الإعدادات المركزية
 * تقرأ من ملف .env عبر dotenv، مع قيم افتراضية آمنة.
 * لا تحتوي على أسرار في الكود — كل الأسرار من البيئة فقط.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const rootDir = path.join(__dirname, '..');

function parseIds(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

function parseKeys(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

const configuredDatabasePath = process.env.DATABASE_PATH || path.join(rootDir, 'data', 'project-l.db');

const config = {
  adminBotToken: process.env.ADMIN_BOT_TOKEN || '',
  adminIds: parseIds(process.env.ADMIN_IDS),
  telegramApiId: parsePositiveInt(process.env.TELEGRAM_API_ID, 0),
  telegramApiHash: process.env.TELEGRAM_API_HASH || '',
  telegramPhone: process.env.TELEGRAM_PHONE || '',
  telegramSession: process.env.TELEGRAM_SESSION || '',
  aiProvider: process.env.AI_PROVIDER || 'gemini',
  aiFallbackProvider: process.env.AI_FALLBACK_PROVIDER || '',
  // D-09 fallback (OpenAI-compatible). No endpoint/model/key is assumed:
  // the owner configures all three; without a model the adapter fails
  // closed with PROVIDER_NOT_CONFIGURED instead of guessing.
  aiFallbackApiKeys: parseKeys(process.env.AI_FALLBACK_API_KEYS),
  aiFallbackBaseUrl: String(process.env.AI_FALLBACK_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  aiFallbackModel: process.env.AI_FALLBACK_MODEL || '',
  geminiApiKeys: parseKeys(process.env.GEMINI_API_KEYS),
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
  geminiMaxPerMinute: parsePositiveInt(process.env.GEMINI_MAX_REQUESTS_PER_MINUTE, 20),
  geminiMaxPerDay: parsePositiveInt(process.env.GEMINI_MAX_REQUESTS_PER_DAY, 500),
  // Per-user/month limits. Zero means not configured; D-07 approved
  // 100/user/day on 2026-12-24 (value lives in .env), monthly unset for now.
  geminiMaxPerUserDay: parsePositiveInt(process.env.GEMINI_MAX_REQUESTS_PER_USER_DAY, 0),
  geminiMaxPerMonth: parsePositiveInt(process.env.GEMINI_MAX_REQUESTS_PER_MONTH, 0),
  // Optional daily token budget (spec 3.16). Zero = not configured.
  geminiMaxTokensPerDay: parsePositiveInt(process.env.GEMINI_MAX_TOKENS_PER_DAY, 0),
  // Phase 2 image tool is opt-in. A zero byte limit means not configured;
  // D-12 approved initial limits 2026-12-24 (values live in .env).
  toolImageEnabled: String(process.env.TOOL_IMAGE_ENABLED || 'false').toLowerCase() === 'true',
  toolVideoEnabled: String(process.env.TOOL_VIDEO_ENABLED || 'false').toLowerCase() === 'true',
  toolImageMaxBytes: parsePositiveInt(process.env.TOOL_IMAGE_MAX_BYTES, 0),
  // A zero limit disables uploaded-video analysis while leaving link metadata available.
  // D-12 approved an initial 25MB limit 2026-12-24 (value lives in .env).
  toolVideoMaxBytes: parsePositiveInt(process.env.TOOL_VIDEO_MAX_BYTES, 0),
  // D-10 superseded by owner 2026-12-24: audio runs through Gemini
  // multimodal (no external STT provider). Disabled by default; a zero byte
  // limit means not configured and the tool refuses to run.
  toolAudioEnabled: String(process.env.TOOL_AUDIO_ENABLED || 'false').toLowerCase() === 'true',
  toolAudioMaxBytes: parsePositiveInt(process.env.TOOL_AUDIO_MAX_BYTES, 0),
  toolProfileEnabled: String(process.env.TOOL_PROFILE_ENABLED || 'false').toLowerCase() === 'true',
  toolProfileMaxBytes: parsePositiveInt(process.env.TOOL_PROFILE_MAX_BYTES, 100000),
  toolConversationAnalysisEnabled: String(process.env.TOOL_CONVERSATION_ANALYSIS_ENABLED || 'false').toLowerCase() === 'true',
  toolConversationAnalysisMaxBytes: parsePositiveInt(process.env.TOOL_CONVERSATION_ANALYSIS_MAX_BYTES, 10485760),
  toolResearchEnabled: String(process.env.TOOL_RESEARCH_ENABLED || 'false').toLowerCase() === 'true',
  toolTrendsEnabled: String(process.env.TOOL_TRENDS_ENABLED || 'false').toLowerCase() === 'true',
  researchAdapter: process.env.RESEARCH_ADAPTER || '',
  researchApiUrl: process.env.RESEARCH_API_URL || '',
  researchApiKey: process.env.RESEARCH_API_KEY || '',
  researchAllowedHosts: String(process.env.RESEARCH_ALLOWED_HOSTS || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean),
  toolTimeoutMs: parsePositiveInt(process.env.TOOL_TIMEOUT_MS, 30000),
  databasePath: path.isAbsolute(configuredDatabasePath)
    ? configuredDatabasePath
    : path.resolve(rootDir, configuredDatabasePath),
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  logToFile: String(process.env.LOG_TO_FILE || 'true').toLowerCase() !== 'false',
  requireApproval: String(process.env.REQUIRE_APPROVAL || 'true').toLowerCase() !== 'false',
  timezone: process.env.TIMEZONE || 'Asia/Baghdad',
  // Core privacy settings. Zero means no automatic retention deletion;
  // D-05/D-15 approved 180d/30d on 2026-12-24 (values live in .env).
  messageRetentionDays: parsePositiveInt(process.env.MESSAGE_RETENTION_DAYS, 0),
  mediaRetentionDays: parsePositiveInt(process.env.MEDIA_RETENTION_DAYS, 0),
  // D-04 approved 'review' on 2026-12-24; auto/manual remain configurable explicitly.
  memoryConsentPolicy: process.env.MEMORY_CONSENT_POLICY || 'review',
  // Optional AES-256-GCM field encryption. No key means existing plaintext compatibility mode.
  dataEncryptionKey: process.env.DATA_ENCRYPTION_KEY || '',
  maxReplyLength: parsePositiveInt(process.env.MAX_REPLY_LENGTH, 4000),
  rootDir,
  dataDir: path.join(rootDir, 'data'),
  logsDir: path.join(rootDir, 'logs'),
  backupsDir: path.join(rootDir, 'backups'),
  importsDir: path.join(rootDir, 'imports'),
  personalityPath: path.join(rootDir, 'personality_data', 'personality.json'),
};

// ============================================================
// LAYAN 3.0 — سلوك المحادثة (رسائل متعددة، استكمال، توقيت، إدارة تفاعلية)
// كلها قيم افتراضية آمنة ويمكن تعديلها لاحقاً من لوحة الإدارة
// عبر طبقة الإعدادات الديناميكية (src/settings.js) دون لمس الملفات.
// ============================================================
const behaviorSection = {
  // رسائل Telegram منفصلة حقيقية بدل رسالة واحدة طويلة.
  enableMultiMessage: String(process.env.ENABLE_MULTI_MESSAGE || 'true').toLowerCase() === 'true',
  maxResponseMessages: parsePositiveInt(process.env.MAX_RESPONSE_MESSAGES, 3),
  // استكمال الرد المرتبط بنفس الطلب دون انتظار «كمل».
  enableResponseContinuation: String(process.env.ENABLE_RESPONSE_CONTINUATION || 'true').toLowerCase() === 'true',
  maxContinuationSteps: parsePositiveInt(process.env.MAX_CONTINUATION_STEPS, 2),
  // مؤشر الكتابة والتوقيت الديناميكي.
  enableTypingIndicator: String(process.env.ENABLE_TYPING_INDICATOR || 'true').toLowerCase() === 'true',
  enableDynamicTiming: String(process.env.ENABLE_DYNAMIC_TIMING || 'true').toLowerCase() === 'true',
  // أسلوب ديناميكي يتكيف مع الشخص والسياق (الميانة الديناميكية).
  enableDynamicStyle: String(process.env.ENABLE_DYNAMIC_STYLE || 'true').toLowerCase() === 'true',
  // لوحة الإدارة التفاعلية داخل Telegram.
  enableInteractiveAdmin: String(process.env.ENABLE_INTERACTIVE_ADMIN || 'true').toLowerCase() === 'true',
  // الإدارة من محادثة خاصة فقط (لا مجموعات) — توصية أمان.
  adminPrivateOnly: String(process.env.ADMIN_PRIVATE_ONLY || 'true').toLowerCase() === 'true',
  // مهلة جلسة الإدخال الإداري بالثواني.
  adminSessionTimeoutSeconds: parsePositiveInt(process.env.ADMIN_SESSION_TIMEOUT_SECONDS, 300),
  // طبقة الإعدادات الديناميكية القابلة للتعديل من اللوحة.
  enableDynamicSettings: String(process.env.ENABLE_DYNAMIC_SETTINGS || 'true').toLowerCase() === 'true',
  // فهم الصور والفيديو والملفات ضمن الغرض الفعلي للرسالة.
  enableMediaAnalysis: String(process.env.ENABLE_MEDIA_ANALYSIS || 'true').toLowerCase() === 'true',
  // ============================================================
  // LAYAN 3.1 — محادثة طبيعية (إيموجي، بلا تشكيل، توقيت ديناميكي،
  // حالة محادثة، طابور محمي). كلها افتراضيات آمنة قابلة للتعديل
  // من لوحة الإدارة عبر طبقة الإعدادات الديناميكية (src/settings.js).
  // ============================================================
  naturalConversationEnabled: String(process.env.NATURAL_CONVERSATION_ENABLED || 'true').toLowerCase() === 'true',
  emojiEnabled: String(process.env.EMOJI_ENABLED || 'true').toLowerCase() === 'true',
  // التشكيل معطل افتراضياً: تُزال الحركات من الردود الصادرة (انظر personality.stripDiacritics).
  diacriticsEnabled: String(process.env.DIACRITICS_ENABLED || 'false').toLowerCase() === 'true',
  responseTimingEnabled: String(process.env.RESPONSE_TIMING_ENABLED || 'true').toLowerCase() === 'true',
  // مضاعف توقيت الردود كنسبة مئوية (100 = كما هو من response-behavior.json).
  responseTimingMultiplier: parsePositiveInt(process.env.RESPONSE_TIMING_MULTIPLIER, 100),
  // 0 = غير مضبوط من البيئة؛ يُستخدم maxResponseMessages الفعلي بدلاً منه.
  maxMessagesPerResponse: parsePositiveInt(process.env.MAX_MESSAGES_PER_RESPONSE, 0),
  // عمق نافذة المحادثة الأخيرة المرسلة للنموذج.
  contextDepth: parsePositiveInt(process.env.CONTEXT_DEPTH, 12),
  // never_unprompted | direct_only | allowed
  technicalDisclosureMode: String(process.env.TECHNICAL_DISCLOSURE_MODE || 'direct_only').toLowerCase(),
  // auto | short | balanced | detailed
  shortReplyPreference: String(process.env.SHORT_REPLY_PREFERENCE || 'auto').toLowerCase(),
  // مبادرات المتابعة الاستباقية (المجدول) — منفصلة عن استكمال نفس الطلب.
  continuationEnabled: String(process.env.CONTINUATION_ENABLED || 'true').toLowerCase() === 'true',
  proactiveCooldownHours: parsePositiveInt(process.env.PROACTIVE_COOLDOWN_HOURS, 24),
  // حماية الطابور: حد تراكم لكل محادثة ومهلة مهمة واحدة.
  queueMaxPendingPerChat: parsePositiveInt(process.env.QUEUE_MAX_PENDING_PER_CHAT, 10),
  queueTaskTimeoutMs: parsePositiveInt(process.env.QUEUE_TASK_TIMEOUT_MS, 120000),
};

for (const [key, value] of Object.entries(behaviorSection)) config[key] = value;

function validate() {
  const warnings = [];
  if (!config.adminBotToken) warnings.push('ADMIN_BOT_TOKEN غير مضبوط — بوت الإدارة لن يعمل');
  if (config.adminIds.length === 0) warnings.push('ADMIN_IDS غير مضبوط — لا أحد يستطيع استخدام بوت الإدارة');
  if (!config.telegramApiId || !config.telegramApiHash) warnings.push('TELEGRAM_API_ID/HASH غير مضبوطة — حساب ليان لن يعمل');
  if (config.geminiApiKeys.length === 0) warnings.push('GEMINI_API_KEYS غير مضبوطة — الردود الذكية لن تعمل');
  if (config.toolImageEnabled && config.geminiApiKeys.length === 0) warnings.push('أداة الصور مفعلة لكن GEMINI_API_KEYS غير مضبوطة');
  if (config.toolImageEnabled && !config.toolImageMaxBytes) warnings.push('أداة الصور مفعلة لكن TOOL_IMAGE_MAX_BYTES غير مضبوط');
  if (config.toolAudioEnabled && !config.toolAudioMaxBytes) warnings.push('أداة الصوت مفعلة لكن TOOL_AUDIO_MAX_BYTES غير مضبوط');
  if (config.toolVideoEnabled && !config.toolVideoMaxBytes) warnings.push('أداة الفيديو مفعلة: روابط oEmbed فقط لأن TOOL_VIDEO_MAX_BYTES غير مضبوط');
  if (config.toolVideoEnabled && !config.geminiApiKeys.length) warnings.push('تحليل الفيديو المرفوع يحتاج GEMINI_API_KEYS ونموذج multimodal');
  if ((config.toolResearchEnabled || config.toolTrendsEnabled) && !config.researchAdapter && !config.researchApiUrl) warnings.push('أدوات Research مفعلة لكن RESEARCH_ADAPTER أو RESEARCH_API_URL غير مضبوط');
  if (config.researchApiUrl && config.researchAllowedHosts.length === 0) warnings.push('RESEARCH_API_URL يحتاج RESEARCH_ALLOWED_HOSTS صريحاً');
  if (config.aiFallbackProvider && !config.aiFallbackModel) warnings.push('AI_FALLBACK_PROVIDER مضبوط لكن AI_FALLBACK_MODEL غير مضبوط — المزود البديل لن يعمل حتى يحدد المالك نموذجه');
  if (!config.dataEncryptionKey) warnings.push('DATA_ENCRYPTION_KEY غير مضبوط — الحقول والنسخ الاحتياطي غير مشفرة');
  if (config.maxResponseMessages > 10) warnings.push('MAX_RESPONSE_MESSAGES أكبر من 10 — قد يعمل كإزعاج؛ الحد الأقصى المطبق 10');
  if (config.maxContinuationSteps > 5) warnings.push('MAX_CONTINUATION_STEPS أكبر من 5 — الحد الأقصى المطبق 5');
  if (!['never_unprompted', 'direct_only', 'allowed'].includes(config.technicalDisclosureMode)) warnings.push('TECHNICAL_DISCLOSURE_MODE غير صالح — سيتم استخدام direct_only');
  if (!['auto', 'short', 'balanced', 'detailed'].includes(config.shortReplyPreference)) warnings.push('SHORT_REPLY_PREFERENCE غير صالح — سيتم استخدام auto');
  if (config.responseTimingMultiplier < 25 || config.responseTimingMultiplier > 300) warnings.push('RESPONSE_TIMING_MULTIPLIER خارج النطاق 25-300 — سيتم تقييده عند الاستخدام');
  if (!['review', 'auto', 'manual'].includes(config.memoryConsentPolicy)) warnings.push('MEMORY_CONSENT_POLICY غير صالح — سيتم استخدام review');
  return warnings;
}

module.exports = { config, validate };
