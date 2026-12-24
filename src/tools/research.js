'use strict';
/**
 * PROJECT L — أداتا البحث الخارجي والترندات (§4.6).
 *
 * مهايئ HTTP عام واحد: يرسل استعلاماً إلى RESEARCH_API_URL المضبوط
 * من المالك ويعيد نتائج منظمة مع مصادرها. يفشل بصراحة عند غياب
 * الإعداد أو عند مضيف غير مدرج في RESEARCH_ALLOWED_HOSTS، ولا يدّعي
 * بيانات مباشرة من أي منصة. معطلتان افتراضياً
 * (TOOL_RESEARCH_ENABLED / TOOL_TRENDS_ENABLED).
 *
 * عقد المصدر المتوقع: GET {RESEARCH_API_URL}?q=<query>&limit=<n>
 * مع قبول Authorization: Bearer <RESEARCH_API_KEY> عند ضبطه.
 * الاستجابة المقبولة: مصفوفة، أو {results:[...]}، أو {items:[...]}
 * بعناصر فيها title/name وurl/link وsnippet/description/title نصي.
 */
const { config } = require('../config');

const MAX_QUERY_LENGTH = 500;
const LIMITATIONS = ['نتائج من المصدر الخارجي المضبوط فقط؛ تحقق من المصدر قبل الاعتماد'];

const INPUT_SCHEMA = {
  type: 'object',
  required: ['query'],
  properties: {
    query: { type: 'string' },
    maxResults: { type: 'number' },
  },
};
const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['query', 'results', 'limitations'],
  properties: {
    query: { type: 'string' },
    sourceHost: { type: ['string', 'null'] },
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          url: { type: 'string' },
          snippet: { type: ['string', 'null'] },
        },
      },
    },
    limitations: { type: 'array', items: { type: 'string' } },
  },
};
const TRENDS_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    platform: { type: 'string' },
    maxResults: { type: 'number' },
  },
};

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.publicMessage = message;
  return error;
}

function stripSecret(text, secret) {
  if (!secret) return text;
  return String(text).split(secret).join('[redacted]');
}

function hostAllowed(hostname, allowedHosts) {
  const host = String(hostname || '').toLowerCase();
  return (allowedHosts || []).some((entry) => {
    const allowed = String(entry || '').toLowerCase();
    return allowed && (host === allowed || host.endsWith(`.${allowed}`));
  });
}

function resolveEndpoint() {
  const rawUrl = String(config.researchApiUrl || '').trim();
  if (!rawUrl) {
    throw makeError('RESEARCH_NOT_CONFIGURED', 'أداة البحث غير مضبوطة: RESEARCH_API_URL فارغ.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (e) {
    throw makeError('RESEARCH_NOT_CONFIGURED', 'RESEARCH_API_URL ليس رابطاً صالحاً.');
  }
  if (parsed.protocol !== 'https:') {
    throw makeError('RESEARCH_NOT_CONFIGURED', 'RESEARCH_API_URL يجب أن يكون https.');
  }
  if (!config.researchAllowedHosts.length) {
    throw makeError('RESEARCH_HOSTS_NOT_CONFIGURED', 'RESEARCH_ALLOWED_HOSTS فارغ: حدد المضيفين المسموحين صراحة قبل التفعيل.');
  }
  if (!hostAllowed(parsed.hostname, config.researchAllowedHosts)) {
    throw makeError('RESEARCH_HOST_NOT_ALLOWED', `مضيف المصدر ${parsed.hostname} غير مدرج في RESEARCH_ALLOWED_HOSTS.`);
  }
  return parsed;
}

function normalizeMaxResults(value, fallback = 5) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(10, Math.floor(number)));
}

function normalizeQuery(input = {}) {
  const query = String(input.query || '').replace(/\s+/g, ' ').trim();
  if (!query) throw makeError('INVALID_INPUT', 'استعلام البحث فارغ.');
  if (query.length > MAX_QUERY_LENGTH) throw makeError('INVALID_INPUT', 'استعلام البحث طويل جداً.');
  return query;
}

function normalizeResults(payload, maxResults) {
  const list = Array.isArray(payload)
    ? payload
    : (payload && Array.isArray(payload.results) ? payload.results
      : (payload && Array.isArray(payload.items) ? payload.items : null));
  if (!list) {
    throw makeError('INVALID_PROVIDER_RESPONSE', 'استجابة مصدر البحث لا تحتوي قائمة نتائج معروفة.');
  }
  const secret = config.researchApiKey || '';
  return list.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const title = String(item.title || item.name || '').trim();
    const url = String(item.url || item.link || '').trim();
    if (!title || !url) return [];
    const snippet = item.snippet || item.description || item.text || null;
    return [{
      title: stripSecret(title, secret).slice(0, 300),
      url: stripSecret(url, secret).slice(0, 1000),
      snippet: snippet ? stripSecret(String(snippet), secret).slice(0, 1000) : null,
    }];
  }).slice(0, maxResults);
}

function createResearchTool(options = {}) {
  async function search(query, maxResults, signal) {
    const endpoint = resolveEndpoint();
    const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    if (typeof fetchImpl !== 'function') {
      throw makeError('RESEARCH_NOT_CONFIGURED', 'fetch غير متاح في بيئة التشغيل.');
    }
    endpoint.searchParams.set('q', query);
    endpoint.searchParams.set('limit', String(maxResults));
    const headers = { Accept: 'application/json' };
    if (config.researchApiKey) headers.Authorization = `Bearer ${config.researchApiKey}`;
    let response;
    try {
      response = await fetchImpl(endpoint.toString(), {
        method: 'GET',
        headers,
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (e && (e.name === 'AbortError' || (signal && signal.aborted))) throw e;
      throw makeError('RESEARCH_FAILED', `تعذر الاتصال بمصدر البحث: ${stripSecret(e && e.message ? e.message : e, config.researchApiKey)}`);
    }
    if (!response || !response.ok) {
      const status = response && response.status ? Number(response.status) : 0;
      throw makeError('RESEARCH_FAILED', `مصدر البحث رد بـ HTTP ${status}.`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (e) {
      throw makeError('INVALID_PROVIDER_RESPONSE', 'استجابة مصدر البحث ليست JSON صالحة.');
    }
    return {
      query,
      sourceHost: endpoint.hostname,
      results: normalizeResults(payload, maxResults),
      limitations: [...LIMITATIONS],
    };
  }

  async function run(input = {}, context = {}) {
    const query = normalizeQuery(input);
    const result = await search(query, normalizeMaxResults(input.maxResults), context.signal);
    if (!validateResult(result)) {
      throw makeError('INVALID_MODEL_RESULT', 'نتيجة البحث غير صالحة.');
    }
    return result;
  }

  async function runTrends(input = {}, context = {}) {
    const topic = String(input.query || '').replace(/\s+/g, ' ').trim();
    const platform = String(input.platform || '').replace(/\s+/g, ' ').trim();
    const query = `trending ${platform} ${topic}`.replace(/\s+/g, ' ').trim();
    const result = await search(query || 'trending topics today', normalizeMaxResults(input.maxResults), context.signal);
    const trends = {
      platform: platform || null,
      query: result.query,
      sourceHost: result.sourceHost,
      results: result.results,
      limitations: [...result.limitations, 'ليست بيانات مباشرة من المنصات نفسها؛ تعتمد على مصدر البحث المضبوط'],
    };
    if (!validateResult(trends)) {
      throw makeError('INVALID_MODEL_RESULT', 'نتيجة الترندات غير صالحة.');
    }
    return trends;
  }

  return { run, runTrends, search, resolveEndpoint };
}

const defaultTool = createResearchTool();

function validateInput(input = {}) {
  normalizeQuery(input);
  return { query: String(input.query).trim(), maxResults: normalizeMaxResults(input.maxResults) };
}

function validateTrendsInput(input = {}) {
  return {
    query: String((input && input.query) || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH),
    platform: String((input && input.platform) || '').replace(/\s+/g, ' ').trim().slice(0, 100),
    maxResults: normalizeMaxResults(input && input.maxResults),
  };
}

function validateResult(result) {
  return Boolean(
    result &&
    typeof result.query === 'string' &&
    Array.isArray(result.results) &&
    Array.isArray(result.limitations)
  );
}

function formatResearchResult(result) {
  if (!validateResult(result) || !result.results.length) {
    return 'لم تُعد أداة البحث نتائج. لا أستطيع ادعاء معلومات حديثة دون مصدر.';
  }
  const lines = result.results.map((item, index) => (
    `${index + 1}. ${item.title}\n${item.url}${item.snippet ? `\n${item.snippet}` : ''}`
  ));
  return `نتائج البحث عن «${result.query}»:\n${lines.join('\n')}`;
}

function formatTrendsResult(result) {
  if (!validateResult(result) || !result.results.length) {
    return 'لا تتوفر بيانات ترندات من المصدر المضبوط حالياً.';
  }
  const heading = result.platform ? `ترندات ${result.platform}:` : 'ترندات حديثة:';
  return `${heading}\n${formatResearchResult(result).split('\n').slice(1).join('\n')}`;
}

module.exports = {
  INPUT_SCHEMA,
  OUTPUT_SCHEMA,
  TRENDS_INPUT_SCHEMA,
  validateInput,
  validateTrendsInput,
  validateResult,
  createResearchTool,
  run: defaultTool.run,
  runTrends: defaultTool.runTrends,
  formatResearchResult,
  formatTrendsResult,
};
