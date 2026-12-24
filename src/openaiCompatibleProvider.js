'use strict';
/**
 * PROJECT L — مهايئ مزود بديل متوافق مع واجهة OpenAI (chat completions).
 *
 * قُدّم بقرار المالك 2026-12-24 (D-09: تنفيذ Fallback أولاً). المهايئ عام:
 * يعمل مع أي نقطة نهاية متوافقة مع OpenAI يضبطها المالك في البيئة
 * (AI_FALLBACK_BASE_URL / AI_FALLBACK_MODEL / AI_FALLBACK_API_KEYS).
 * لم يُختر مزود إنتاج بعينه في الكود، ولا تُستخدم أي مفاتيح افتراضية.
 *
 * النطاق: توليد نصي فقط. المحتوى متعدد الوسائط (صور/فيديو) يُرفض بخطأ
 * صريح UNSUPPORTED_MEDIA بدل ادعاء تحليل لم يحدث، فينتقل منطق التوجيه
 * في gemini.js لغيره أو يعيد الخطأ بوضوح.
 *
 * الأمان: المفتاح يُرسل في ترويسة Authorization فقط، ولا يُطبع أبداً
 * في الأخطاء أو السجلات؛ رسائل الأخطاء الخارجية تُقصّ وتُنظّف منه.
 */
const { config } = require('./config');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

function providerError(message, { code, status } = {}) {
  const error = new Error(message);
  if (code) error.code = code;
  if (status) error.status = status;
  return error;
}

function stripSecret(text, secret) {
  if (!secret) return text;
  return String(text).split(secret).join('[redacted]');
}

function messageContentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/**
 * يحوّل صيغة contents الخاصة بمسار Gemini
 * ([{role:'user'|'model', parts:[{text}|{inlineData}]}])
 * إلى رسائل chat completions. أي جزء غير نصي يرفع UNSUPPORTED_MEDIA.
 */
function toChatMessages(systemPrompt, contents) {
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: String(systemPrompt) });
  for (const turn of contents || []) {
    const parts = (turn && turn.parts) || [];
    const texts = [];
    for (const part of parts) {
      if (part && typeof part.text === 'string') {
        texts.push(part.text);
      } else {
        throw providerError(
          'المزود البديل يدعم النص فقط؛ وسائط الصور والفيديو تحتاج المزود الأساسي',
          { code: 'UNSUPPORTED_MEDIA', status: 400 },
        );
      }
    }
    messages.push({
      role: turn && turn.role === 'model' ? 'assistant' : 'user',
      content: texts.join(''),
    });
  }
  return messages;
}

/**
 * يبني دالة مهايئ بالعقد نفسه المستعمل في providerRouter:
 *   adapter({apiKey, model, contents, config:{systemInstruction, temperature, abortSignal}})
 *   -> Promise<{text}>
 * الخيارات للاختبار/التخصيص؛ الافتراضي يقرأ الإعدادات الحالية وقت التنفيذ.
 */
function createAdapter(options = {}) {
  return async function openAICompatibleAdapter(params = {}) {
    const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    const baseUrl = String(options.baseUrl || config.aiFallbackBaseUrl || DEFAULT_BASE_URL)
      .replace(/\/+$/, '');
    const model = options.model || config.aiFallbackModel || '';
    const apiKey = params.apiKey || '';

    if (!apiKey) {
      throw providerError('لا يوجد مفتاح API للمزود البديل', { code: 'NO_API_KEYS' });
    }
    if (!model) {
      throw providerError(
        'AI_FALLBACK_MODEL غير مضبوط — حدد نموذج المزود البديل في البيئة قبل تفعيله',
        { code: 'PROVIDER_NOT_CONFIGURED' },
      );
    }
    if (typeof fetchImpl !== 'function') {
      throw providerError('fetch غير متاح في بيئة التشغيل', { code: 'PROVIDER_NOT_CONFIGURED' });
    }

    const requestConfig = params.config || {};
    const messages = toChatMessages(requestConfig.systemInstruction, params.contents || []);
    const body = {
      model,
      messages,
      temperature: requestConfig.temperature == null ? 0.7 : requestConfig.temperature,
    };

    let response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        ...(requestConfig.abortSignal ? { signal: requestConfig.abortSignal } : {}),
      });
    } catch (error) {
      if (error && (error.name === 'AbortError' || requestConfig.abortSignal?.aborted)) throw error;
      throw providerError(`تعذر الاتصال بالمزود البديل: ${stripSecret(error && error.message ? error.message : error, apiKey)}`, { code: 'TRANSIENT' });
    }

    if (!response || !response.ok) {
      const status = response && response.status ? Number(response.status) : 0;
      let detail = '';
      try {
        detail = stripSecret(await response.text(), apiKey).slice(0, 300);
      } catch (e) { /* جسم الخطأ اختياري */ }
      throw providerError(
        `المزود البديل رد بـ HTTP ${status}${detail ? `: ${detail}` : ''}`,
        { status: status || undefined },
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch (e) {
      throw providerError('رد غير صالح من المزود البديل (ليس JSON)', { code: 'INVALID_PROVIDER_RESPONSE' });
    }
    const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
    const text = messageContentToText(choice && choice.message ? choice.message.content : '');
    if (!text.trim()) {
      throw providerError('رد فارغ من المزود البديل', { code: 'INVALID_PROVIDER_RESPONSE' });
    }
    return { text, usage: payload.usage || null };
  };
}

module.exports = {
  createAdapter,
  createDefaultAdapter: () => createAdapter(),
  toChatMessages,
  DEFAULT_BASE_URL,
};
