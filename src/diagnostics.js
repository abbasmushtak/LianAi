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
  RATE_LIMIT: 'كثرت الطلبات — انتظر ثواني وحاول مرة أخرى',
  QUOTA_EXCEEDED: 'انتهى الحد المتاح حالياً، حاول لاحقاً',
  QUOTA_CHECK_FAILED: 'تعذر التحقق من حدود الاستخدام، تم إيقاف الطلب مؤقتاً',
  INVALID_API_KEY: 'مفتاح المزود غير صالح — تم إشعار الإدارة',
  PROVIDER_NOT_FOUND: 'مزود الذكاء الاصطناعي غير متوفر حالياً',
  PROVIDER_NOT_CONFIGURED: 'مزود الذكاء الاصطناعي غير مهيأ',
  NO_API_KEYS: 'لا توجد مفاتيح مهيأة — تم إشعار الإدارة',
  MODEL_UNAVAILABLE: 'النموذج غير متاح حالياً',
  TRANSIENT: 'مشكلة مؤقتة في المزود، حاول بعد قليل',
  TIMEOUT: 'انتهت مهلة المعالجة، حاول مرة أخرى',
  INVALID_URL: 'الرابط غير صالح',
  URL_BLOCKED: 'الرابط محظور لأسباب أمنية',
  SSRF_RISK: 'الوجهة غير مسموح بها — تم رفض الرابط',
  UNSUPPORTED_PLATFORM: 'المنصة غير مدعومة حالياً',
  LINK_UNAVAILABLE: 'تعذر الوصول إلى محتوى الرابط',
  FILE_TOO_LARGE: 'حجم الملف أكبر من الحد المسموح',
  VIDEO_TOO_LONG: 'الفيديو أطول من الحد المسموح',
  UNSUPPORTED_FORMAT: 'صيغة الملف غير مدعومة',
  RETRIEVAL_FAILURE: 'تعذر جلب البيانات',
  MEDIA_PROVIDER_ERROR: 'فشل تحليل الوسائط لدى المزود',
  IMAGE_DOWNLOAD_FAILED: 'تعذر قراءة بيانات الصورة',
  VIDEO_DOWNLOAD_FAILED: 'تعذر قراءة بيانات الفيديو',
  INVALID_MODEL_RESULT: 'نتيجة التحليل غير صالحة',
  SENSITIVE_INPUT: 'لا يمكن معالجة رسائل تحتوي على بيانات حساسة',
  PERMISSION_DENIED: 'ليس لديك صلاحية لهذا الإجراء',
  TOOL_DISABLED: 'الأداة معطلة حالياً',
  TOOL_FAILED: 'فشل تنفيذ الأداة، المحادثة النصية تعمل',
  EMPTY_REPLY: 'تعذر صياغة رد',
  REPLY_TOO_LONG: 'الرد تجاوز الحد المسموح',
  SENSITIVE_REPLY: 'لا يمكن إرسال هذا المحتوى',
  LORE_CHANGE_DENIED: 'لا يمكن تعديل lore الشخصية من المحادثة — هذا للمالك فقط',
  UNKNOWN: 'حدث خطأ غير متوقع، حاول مرة أخرى',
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
