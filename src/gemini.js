'use strict';
/**
 * Gemini provider with independent adapter routing, encrypted database keys,
 * bounded retries, quota monitoring and per-user/global usage checks.
 */
const { config } = require('./config');
const db = require('./db');
const logger = require('./logger');
const security = require('./security');
const providerRouter = require('./providerRouter');

let keyIndex = 0;
const providerKeyIndexes = new Map();
let minuteWindow = [];
const userMinuteWindow = new Map();
let dayCount = 0;
const userDayCount = new Map();
let dayStamp = new Date().toISOString().slice(0, 10);

function utcDay() { return new Date().toISOString().slice(0, 10); }
function utcMonth() { return utcDay().slice(0, 7); }

function pruneMinuteWindow(now = Date.now()) {
  minuteWindow = minuteWindow.filter((time) => now - time < 60000);
  for (const [userId, times] of userMinuteWindow.entries()) {
    const filtered = times.filter((time) => now - time < 60000);
    if (filtered.length) userMinuteWindow.set(userId, filtered);
    else userMinuteWindow.delete(userId);
  }
}

function refreshDay() {
  const today = utcDay();
  if (today !== dayStamp) {
    dayStamp = today;
    dayCount = 0;
    userDayCount.clear();
  }
}

function redact(text, extraSecrets = []) {
  let message = String(text || '');
  for (const key of [...(config.geminiApiKeys || []), ...extraSecrets]) if (key) message = message.split(key).join('[hidden]');
  return security.redactSensitive(message).slice(0, 500);
}

function safeErrorMessage(error, extraSecrets = []) {
  return redact(error && error.message ? error.message : error, extraSecrets);
}

function extractUsage(response) {
  const geminiUsage = response && response.usageMetadata;
  if (geminiUsage) {
    return {
      promptTokens: geminiUsage.promptTokenCount || 0,
      completionTokens: geminiUsage.candidatesTokenCount || 0,
      totalTokens: geminiUsage.totalTokenCount || 0,
    };
  }
  const usage = response && response.usage;
  if (usage) {
    return {
      promptTokens: usage.promptTokens ?? usage.prompt_tokens ?? 0,
      completionTokens: usage.completionTokens ?? usage.completion_tokens ?? 0,
      totalTokens: usage.totalTokens ?? usage.total_tokens ?? 0,
    };
  }
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function maybeWarnUsageThresholds() {
  try {
    if (config.geminiMaxPerDay > 0) {
      const daily = db.countApiUsageToday();
      if (daily >= Math.ceil(config.geminiMaxPerDay * 0.8)) {
        logger.warn('gemini', `تنبيه استهلاك: طلبات اليوم ${daily}/${config.geminiMaxPerDay} (بلغت 80% أو أكثر من الحد اليومي)`);
      }
    }
    if (config.geminiMaxTokensPerDay > 0) {
      const tokens = db.countApiUsageTokensToday();
      if (tokens >= Math.ceil(config.geminiMaxTokensPerDay * 0.8)) {
        logger.warn('gemini', `تنبيه استهلاك: توكنات اليوم ${tokens}/${config.geminiMaxTokensPerDay} (بلغت 80% أو أكثر من الميزانية اليومية)`);
      }
    }
  } catch (e) { /* التحذير لا يجب أن يكسر الطلب الناجح */ }
}

function recordUsage(model, keyIndexValue, success, error, context = {}, keyHash = null, usage = null) {
  try {
    db.logApiUsage({
      provider: context.provider || config.aiProvider,
      model,
      keyIndex: keyIndexValue,
      keyHash,
      userId: context.userId ?? null,
      success,
      error: error ? safeErrorMessage(error, context.secrets || []) : null,
      promptTokens: usage ? usage.promptTokens : 0,
      completionTokens: usage ? usage.completionTokens : 0,
      totalTokens: usage ? usage.totalTokens : 0,
    });
    if (success) maybeWarnUsageThresholds();
  } catch (e) {
    logger.error('gemini', `تعذر تسجيل استهلاك API: ${e.message}`);
  }
}

function databaseCount(kind, userId = null) {
  // A failed quota lookup must never be treated as zero usage. The caller
  // converts this error into a fail-closed QUOTA_CHECK_FAILED response.
  if (kind === 'minute') return db.countApiUsageLastMinute(userId);
  if (kind === 'month') return db.countApiUsageMonth(userId);
  if (kind === 'tokens') return db.countApiUsageTokensToday(userId);
  return db.countApiUsageToday(userId);
}

function checkLimits(userId = null) {
  const now = Date.now();
  pruneMinuteWindow(now);
  refreshDay();
  let globalDbMinute = 0;
  let globalDbDay = 0;
  let globalDbMonth = 0;
  let userDbMinute = 0;
  let userDbDay = 0;
  let userDbMonth = 0;
  let tokensToday = 0;
  try {
    globalDbMinute = databaseCount('minute');
    globalDbDay = databaseCount('day');
    globalDbMonth = databaseCount('month');
    if (config.geminiMaxTokensPerDay > 0) tokensToday = databaseCount('tokens');
    if (userId != null) {
      userDbMinute = databaseCount('minute', userId);
      userDbDay = databaseCount('day', userId);
      userDbMonth = databaseCount('month', userId);
    }
  } catch (error) {
    const quotaError = new Error('تعذر التحقق من حدود الاستهلاك؛ تم إيقاف الطلب');
    quotaError.code = 'QUOTA_CHECK_FAILED';
    quotaError.cause = error;
    throw quotaError;
  }

  // Global counters include requests from every user. Per-user counters are
  // kept separately so one user cannot consume another user's allowance.
  const minuteUsage = Math.max(minuteWindow.length, globalDbMinute);
  const daily = Math.max(dayCount, globalDbDay);
  const monthly = globalDbMonth;
  const userMinuteUsage = userId == null
    ? minuteUsage
    : Math.max((userMinuteWindow.get(userId) || []).length, userDbMinute);
  const userDaily = userId == null
    ? daily
    : Math.max(userDayCount.get(userId) || 0, userDbDay);
  const userMonthly = userId == null ? monthly : userDbMonth;
  const usage = { minuteUsage, daily, monthly, userMinuteUsage, userDaily, userMonthly, tokensToday };
  if (config.geminiMaxPerMinute > 0 && minuteUsage >= config.geminiMaxPerMinute) {
    return { ok: false, reason: 'تجاوز الحد العام للطلبات في الدقيقة', code: 'RATE_LIMIT', scope: 'global', ...usage };
  }
  if (config.geminiMaxPerDay > 0 && daily >= config.geminiMaxPerDay) {
    return { ok: false, reason: 'تجاوز الحد العام اليومي', code: 'QUOTA_EXCEEDED', scope: 'global', ...usage };
  }
  if (userId != null && config.geminiMaxPerUserDay > 0 && userDaily >= config.geminiMaxPerUserDay) {
    return { ok: false, reason: 'تجاوز حد المستخدم اليومي', code: 'QUOTA_EXCEEDED', scope: 'user', ...usage };
  }
  if (config.geminiMaxPerMonth > 0 && monthly >= config.geminiMaxPerMonth) {
    return { ok: false, reason: 'تجاوز الحد العام الشهري', code: 'QUOTA_EXCEEDED', scope: 'global', ...usage };
  }
  if (config.geminiMaxTokensPerDay > 0 && tokensToday >= config.geminiMaxTokensPerDay) {
    return { ok: false, reason: 'تجاوز ميزانية التوكنات اليومية', code: 'TOKEN_BUDGET_EXCEEDED', scope: 'global', ...usage };
  }
  return { ok: true, ...usage };
}

function textHistory(history) {
  return (Array.isArray(history) ? history : []).map((item) => ({
    role: item && item.role === 'user' ? 'user' : 'model',
    parts: [{ text: String(item && item.text ? item.text : '') }],
  }));
}

function makeAbortError() {
  const error = new Error('تم إلغاء طلب Gemini');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function isAbortError(error, signal) {
  return Boolean((signal && signal.aborted) || (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')));
}

function waitForRetry(ms, signal) {
  return new Promise((resolve) => {
    if (!signal || signal.aborted) {
      if (signal && signal.aborted) resolve();
      else setTimeout(resolve, ms);
      return;
    }
    let timer;
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function classifyError(error) {
  if (isAbortError(error)) return 'ABORT_ERR';
  const status = Number(error && (error.status || error.code || (error.error && error.error.code)));
  const message = String(error && error.message ? error.message : error).toLowerCase();
  if (status === 429 || /quota|rate.limit|resource_exhausted|too many requests/.test(message)) return 'QUOTA_EXCEEDED';
  if (status === 401 || /api key|api_key|invalid.*key|unauthenticated/.test(message)) return 'INVALID_API_KEY';
  if (status === 403 || /permission denied|forbidden/.test(message)) return 'PERMISSION_DENIED';
  if (status === 404 || /not found|model.*unavailable/.test(message)) return 'MODEL_UNAVAILABLE';
  if (status >= 500 || /unavailable|timeout|timed out|internal error|service unavailable/.test(message)) return 'TRANSIENT';
  return 'UNKNOWN';
}

function responseText(response) {
  const text = response && response.text ? String(response.text).trim() : '';
  if (!text) throw new Error('رد فارغ من Gemini');
  return text;
}

function providerCandidates(options) {
  const primary = options.provider || config.aiProvider || 'gemini';
  const candidates = [primary];
  const fallback = options.fallbackProvider || config.aiFallbackProvider;
  if (fallback && fallback !== primary && providerRouter.getProvider(fallback)) candidates.push(fallback);
  return candidates;
}

async function generateWithContents(systemPrompt, contents, options = {}) {
  if (options.abortSignal && options.abortSignal.aborted) throw makeAbortError();
  const candidates = providerCandidates(options);
  let lastError = null;
  let lastContext = { provider: candidates[0], userId: options.userId || null };

  for (const provider of candidates) {
    const adapterAvailable = providerRouter.getProvider(provider);
    if (!adapterAvailable) {
      lastError = Object.assign(new Error(`AI provider not registered: ${provider}`), { code: 'PROVIDER_NOT_FOUND' });
      continue;
    }
    const manager = new providerRouter.KeyManager(provider);
    let keys;
    try { keys = manager.keys(); } catch (e) { keys = []; }
    if (!keys.length) {
      lastError = Object.assign(new Error('لا توجد مفاتيح API مضبوطة'), { code: 'NO_API_KEYS' });
      lastContext = { ...lastContext, provider };
      continue;
    }
    const indexKey = `${provider}`;
    const startIndex = providerKeyIndexes.get(indexKey) || 0;
    for (let attempt = 0; attempt < keys.length; attempt++) {
      if (options.abortSignal && options.abortSignal.aborted) throw makeAbortError();
      const limit = checkLimits(options.userId || null);
      if (!limit.ok) {
        lastError = Object.assign(new Error(limit.reason), { code: limit.code || 'RATE_LIMIT', scope: limit.scope || null });
        lastContext = { provider, userId: options.userId || null };
        break;
      }
      const keyRef = keys[(startIndex + attempt) % keys.length];
      providerKeyIndexes.set(indexKey, (startIndex + attempt + 1) % keys.length);
      if (provider === 'gemini') keyIndex = providerKeyIndexes.get(indexKey);
      const context = { provider, userId: options.userId || null, secrets: [keyRef.key] };
      lastContext = context;
      const requestedAt = Date.now();
      minuteWindow.push(requestedAt);
      dayCount++;
      if (options.userId != null) {
        userMinuteWindow.set(options.userId, [...(userMinuteWindow.get(options.userId) || []), requestedAt]);
        userDayCount.set(options.userId, (userDayCount.get(options.userId) || 0) + 1);
      }
      try {
        const response = await providerRouter.generate(provider, {
          apiKey: keyRef.key,
          model: options.model || config.geminiModel,
          contents,
          config: {
            systemInstruction: systemPrompt,
            temperature: options.temperature == null ? 0.7 : options.temperature,
            ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
          },
        });
        const text = responseText(response);
        recordUsage(options.model || config.geminiModel, attempt, true, null, context, keyRef.hash, extractUsage(response));
        manager.markUsed(keyRef);
        if (attempt > 0) logger.info('gemini', `نجح بعد ${attempt} محاولة (مفتاح ${attempt})`);
        return text;
      } catch (error) {
        const aborted = isAbortError(error, options.abortSignal);
        const kind = aborted ? 'ABORT_ERR' : classifyError(error);
        const normalized = aborted ? makeAbortError() : error;
        lastError = normalized;
        lastError.code = lastError.code || kind;
        recordUsage(options.model || config.geminiModel, attempt, false, normalized, context, keyRef.hash);
        if (aborted || kind === 'ABORT_ERR') {
          logger.warn('gemini', `فشل المفتاح ${attempt}: تم إلغاء الطلب`);
          throw makeAbortError();
        }
        logger.warn('gemini', `فشل المفتاح ${attempt} [${kind}]: ${safeErrorMessage(error, [keyRef.key])}`);
        if (kind === 'QUOTA_EXCEEDED' || kind === 'PERMISSION_DENIED' || kind === 'MODEL_UNAVAILABLE') break;
        if (attempt + 1 < keys.length) await waitForRetry(800, options.abortSignal);
      }
    }
  }
  throw lastError || new Error('فشل مزود الذكاء الاصطناعي');
}

async function generate(systemPrompt, userText, history = [], options = {}) {
  const contents = [
    ...textHistory(history),
    { role: 'user', parts: [{ text: String(userText || '') }] },
  ];
  return generateWithContents(systemPrompt, contents, options);
}

async function generateMultimodal(systemPrompt, { text = '', image, history = [], signal, userId, ...options } = {}) {
  if (!image || !Buffer.isBuffer(image.data) || !image.mimeType) throw new Error('بيانات الصورة غير صالحة لإرسالها إلى Gemini');
  const parts = [];
  if (String(text || '').trim()) parts.push({ text: String(text) });
  parts.push({ inlineData: { data: image.data.toString('base64'), mimeType: image.mimeType } });
  const contents = [...textHistory(history), { role: 'user', parts }];
  return generateWithContents(systemPrompt, contents, { ...options, temperature: 0.2, abortSignal: signal, userId });
}

async function generateVideo(systemPrompt, { text = '', video, history = [], signal, userId, ...options } = {}) {
  if (!video || !Buffer.isBuffer(video.data) || !String(video.mimeType || '').startsWith('video/')) throw new Error('بيانات الفيديو غير صالحة لإرسالها إلى Gemini');
  const parts = [];
  if (String(text || '').trim()) parts.push({ text: String(text) });
  parts.push({ inlineData: { data: video.data.toString('base64'), mimeType: video.mimeType } });
  const contents = [...textHistory(history), { role: 'user', parts }];
  return generateWithContents(systemPrompt, contents, { ...options, temperature: 0.2, abortSignal: signal, userId });
}

async function testProviderConnection(providerName = null) {
  const provider = providerName || config.aiProvider || 'gemini';
  const adapter = providerRouter.getProvider(provider);
  if (!adapter) return { provider, ok: false, errorCode: 'PROVIDER_NOT_FOUND', durationMs: 0 };
  let keys = [];
  try { keys = new providerRouter.KeyManager(provider).keys(); } catch (e) { keys = []; }
  if (!keys.length) return { provider, ok: false, errorCode: 'NO_API_KEYS', durationMs: 0 };
  const startedAt = Date.now();
  try {
    const response = await providerRouter.generate(provider, {
      apiKey: keys[0].key,
      model: provider === 'gemini' ? config.geminiModel : (config.aiFallbackModel || config.geminiModel),
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
      config: { temperature: 0 },
    });
    responseText(response);
    return { provider, ok: true, durationMs: Date.now() - startedAt };
  } catch (e) {
    return {
      provider,
      ok: false,
      errorCode: (e && e.code) || classifyError(e),
      durationMs: Date.now() - startedAt,
    };
  }
}

async function generateAudio(systemPrompt, { text = '', audio, history = [], signal, userId, ...options } = {}) {
  if (!audio || !Buffer.isBuffer(audio.data) || !String(audio.mimeType || '').startsWith('audio/')) throw new Error('بيانات الصوت غير صالحة لإرسالها إلى Gemini');
  const parts = [];
  if (String(text || '').trim()) parts.push({ text: String(text) });
  parts.push({ inlineData: { data: audio.data.toString('base64'), mimeType: audio.mimeType } });
  const contents = [...textHistory(history), { role: 'user', parts }];
  return generateWithContents(systemPrompt, contents, { ...options, temperature: 0.2, abortSignal: signal, userId });
}

function loadSettings() {
  try {
    const model = db.getSetting('gemini.model', null);
    if (model) config.geminiModel = model;
    const provider = db.getSetting('ai.provider', null);
    if (provider && providerRouter.getProvider(provider)) config.aiProvider = provider;
    const perMinute = Number(db.getSetting('gemini.max_per_minute', null));
    if (Number.isFinite(perMinute) && perMinute > 0) config.geminiMaxPerMinute = perMinute;
    const perDay = Number(db.getSetting('gemini.max_per_day', null));
    if (Number.isFinite(perDay) && perDay > 0) config.geminiMaxPerDay = perDay;
    const perUserDay = Number(db.getSetting('gemini.max_per_user_day', null));
    if (Number.isFinite(perUserDay) && perUserDay > 0) config.geminiMaxPerUserDay = perUserDay;
    const perMonth = Number(db.getSetting('gemini.max_per_month', null));
    if (Number.isFinite(perMonth) && perMonth > 0) config.geminiMaxPerMonth = perMonth;
    const tokensPerDay = Number(db.getSetting('gemini.max_tokens_per_day', null));
    if (Number.isFinite(tokensPerDay) && tokensPerDay > 0) config.geminiMaxTokensPerDay = tokensPerDay;
  } catch (e) { logger.warn('gemini', `تعذر تحميل إعدادات المزود: ${e.message}`); }
}

function getStatus() {
  pruneMinuteWindow();
  refreshDay();
  const databaseMinuteUsage = databaseCount('minute');
  const todayDb = databaseCount('day');
  let keys = 0;
  try { keys = new providerRouter.KeyManager(config.aiProvider).keys().length; } catch (e) { keys = config.geminiApiKeys.length; }
  return {
    provider: config.aiProvider,
    fallbackProvider: config.aiFallbackProvider || null,
    model: config.geminiModel,
    keys,
    perMinute: `${Math.max(minuteWindow.length, databaseMinuteUsage)}/${config.geminiMaxPerMinute}`,
    perDay: `${Math.max(dayCount, todayDb)}/${config.geminiMaxPerDay}`,
    todayDb,
    providers: providerRouter.listProviders(),
  };
}

module.exports = {
  generate,
  generateMultimodal,
  generateVideo,
  generateAudio,
  getStatus,
  checkLimits,
  loadSettings,
  classifyError,
  testProviderConnection,
  extractUsage,
  registerProvider: providerRouter.registerProvider,
};
