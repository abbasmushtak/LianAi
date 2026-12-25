'use strict';
/**
 * LAYAN 2.0 — Privacy-preserving diagnostics.
 *
 * Every operation receives a requestId and is tracked through named stages.
 * Logs never contain API keys, tokens, private URLs, full private messages,
 * images or credentials — see security.redactSensitive.
 */
const crypto = require('crypto');
const logger = require('./logger');
const security = require('./security');

const STAGES = [
  'RECEIVED', 'VALIDATED', 'ROUTED', 'MEDIA_RETRIEVED', 'MEDIA_PREPARED',
  'MODEL_REQUESTED', 'MODEL_COMPLETED', 'RESPONSE_VALIDATED', 'SENT', 'CLEANED',
];

/** Consistent error dictionary: internal code -> short Iraqi user-facing text. */
const ERROR_DICTIONARY = {
  RATE_LIMIT: 'كثرت الطلبات شوية — انتظر ثواني وحاول مرة ثانية',
  QUOTA_EXCEEDED: 'خلص الحد المتاح هسة، حاول بعد شوية',
  QUOTA_CHECK_FAILED: 'ما گدرت أتحقق من حدود الاستخدام — وقفت الطلب مؤقتاً حتى ما يصير تجاوز',
  INVALID_API_KEY: 'مفتاح المزود غير صالح — صار إشعار للإدارة',
  PROVIDER_NOT_FOUND: 'مزود الذكاء الاصطناعي غير متوفر هسة',
  PROVIDER_NOT_CONFIGURED: 'مزود الذكاء الاصطناعي بعد ما انهيأ',
  NO_API_KEYS: 'ما اكو مفاتيح مهيأة — صار إشعار للإدارة',
  MODEL_UNAVAILABLE: 'النموذج غير متاح هسة',
  TRANSIENT: 'صار خطأ مؤقت عند المزود، حاول بعد شوية',
  TIMEOUT: 'المعالجة أخذت وقت أطول من الحد المسموح، حاول مرة ثانية',
  INVALID_URL: 'الرابط ما يبين صحيح',
  URL_BLOCKED: 'الرابط محظور لأسباب أمنية',
  SSRF_RISK: 'الوجهة غير مسموح بها — ارفضت الرابط',
  UNSUPPORTED_PLATFORM: 'المنصة هاي غير مدعومة هسة',
  LINK_UNAVAILABLE: 'الرابط ما رجع محتوى أگدر أفتحه',
  FILE_TOO_LARGE: 'حجم الملف أكبر من الحد المسموح',
  VIDEO_TOO_LONG: 'الفيديو أطول من الحد المسموح',
  UNSUPPORTED_FORMAT: 'صيغة الملف غير مدعومة',
  RETRIEVAL_FAILURE: 'ما قدرت أجيب البيانات المطلوبة',
  MEDIA_PROVIDER_ERROR: 'صار خطأ أثناء تحليل الوسائط لدى المزود',
  IMAGE_DOWNLOAD_FAILED: 'ما گدرت أقرأ بيانات الصورة',
  VIDEO_DOWNLOAD_FAILED: 'ما گدرت أقرأ بيانات الفيديو',
  INVALID_MODEL_RESULT: 'نتيجة التحليل ما كانت صالحة',
  SENSITIVE_INPUT: 'ما أعالج رسائل تحتوي بيانات حساسة',
  PERMISSION_DENIED: 'ما اكو عندك صلاحية لهاي العملية',
  TOOL_DISABLED: 'الأداة معطلة هسة',
  TOOL_FAILED: 'ما قدرت أكمل العملية — المحادثة النصية شغالة طبيعي',
  EMPTY_REPLY: 'تعذر صياغة رد',
  REPLY_TOO_LONG: 'الرد تجاوز الحد المسموح',
  SENSITIVE_REPLY: 'ما أگدر أرسل هاي المحتوى',
  LORE_CHANGE_DENIED: 'تعديل lore الشخصية للمالك فقط — ما يصير من المحادثة',
  UNKNOWN: 'صار خطأ غير متوقع، حاول مرة ثانية',
};

function newRequestId() {
  return `req-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function userMessageFor(code) {
  const entry = ERROR_DICTIONARY[String(code || 'UNKNOWN')] || ERROR_DICTIONARY.UNKNOWN;
  return security.redactSensitive(String(entry)).trim();
}

class RequestTrace {
  constructor(requestId, moduleName) {
    this.requestId = requestId || newRequestId();
    this.module = moduleName || 'app';
    this.startedAt = Date.now();
    this.events = [];
  }

  stage(stage, status = 'ok', errorCode = null, extra = {}) {
    if (!STAGES.includes(stage) && stage !== 'CUSTOM') {
      // Unknown stage names are recorded as custom to keep the pipeline explicit.
    }
    const event = {
      requestId: this.requestId,
      module: this.module,
      stage,
      status,
      errorCode: errorCode || null,
      durationMs: Date.now() - this.startedAt,
      ...extra,
    };
    this.events.push(event);
    const level = status === 'failed' ? 'error' : (status === 'skipped' ? 'debug' : 'debug');
    logger[level](this.module, `[${this.requestId}] ${stage} ${status}${errorCode ? ` ${errorCode}` : ''}`, {
      requestId: this.requestId, stage, status, errorCode, durationMs: event.durationMs,
    });
    return event;
  }

  fail(stage, errorCode, error) {
    return this.stage(stage, 'failed', errorCode, {
      errorMessage: error && error.message ? String(error.message).slice(0, 200) : null,
    });
  }

  summary() {
    return { requestId: this.requestId, module: this.module, events: this.events, totalDurationMs: Date.now() - this.startedAt };
  }
}

function track(moduleName) {
  return new RequestTrace(newRequestId(), moduleName);
}

module.exports = { STAGES, ERROR_DICTIONARY, newRequestId, userMessageFor, RequestTrace, track };
