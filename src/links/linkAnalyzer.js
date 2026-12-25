'use strict';
/**
 * LAYAN 2.0 — Social Media and Link Analysis (SMAE).
 *
 * Genuine analysis of accessible public content only. Never bypasses
 * authentication or privacy restrictions. Metadata-only results are never
 * presented as media analysis. Every result is a unified structured object
 * with an honest status: success | partial | unavailable | unsupported | failed.
 */
const configLoader = require('../configLoader');
const urlGuard = require('./urlGuard');
const diagnostics = require('../diagnostics');
const logger = require('../logger');

const PLATFORM_DETECTORS = [
  { platform: 'youtube', hosts: ['youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com'], oembed: (u) => `https://www.youtube.com/oembed?url=${encodeURIComponent(u)}` },
  { platform: 'tiktok', hosts: ['tiktok.com', 'm.tiktok.com', 'vm.tiktok.com'], oembed: (u) => `https://www.tiktok.com/oembed?url=${encodeURIComponent(u)}` },
  { platform: 'instagram', hosts: ['instagram.com', 'instagr.am'], oembed: (u) => `https://www.instagram.com/api/oembed?url=${encodeURIComponent(u)}` },
  { platform: 'facebook', hosts: ['facebook.com', 'fb.com', 'fb.watch'] },
  { platform: 'x', hosts: ['x.com', 'twitter.com'] },
  { platform: 'telegram', hosts: ['t.me', 'telegram.me'] },
];

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
}

function detectPlatform(url) {
  let parsed;
  try { parsed = new URL(url); } catch (e) { return 'unknown'; }
  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname || '';
  const isDirectImage = /\.(jpe?g|png|gif|webp|avif)(\?|$)/i.test(path);
  const isDirectVideo = /\.(mp4|webm|mov|mkv)(\?|$)/i.test(path);
  if (isDirectImage) return 'direct_image';
  if (isDirectVideo) return 'direct_video';
  for (const detector of PLATFORM_DETECTORS) {
    if (detector.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return detector.platform;
  }
  return 'website';
}

function platformEnabled(platform) {
  const cfg = (configLoader.get('social-platforms') || {}).platforms || {};
  if (platform === 'direct_image') return cfg.directImage ? cfg.directImage.enabled !== false : true;
  if (platform === 'direct_video') return cfg.directVideo ? cfg.directVideo.enabled !== false : true;
  if (platform === 'website') return cfg.website ? cfg.website.enabled !== false : true;
  const entry = cfg[platform];
  return entry ? entry.enabled === true : false;
}

function result(status, fields = {}) {
  return {
    status,
    sourceType: fields.sourceType || 'link',
    platform: fields.platform || 'unknown',
    accessLevel: fields.accessLevel || 'public',
    contentRetrieved: fields.contentRetrieved === true,
    mediaAnalyzed: fields.mediaAnalyzed === true,
    availableFields: fields.availableFields || [],
    unavailableFields: fields.unavailableFields || [],
    analysis: fields.analysis || '',
    limitations: fields.limitations || [],
    errorCode: fields.errorCode || null,
  };
}

/** Minimal HTML -> text normalization (no external content is executed). */
function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 8000);
}

function extractTitle(html) {
  const match = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, ' ').trim().slice(0, 300) : null;
}

async function fetchOembed(detector, url, options) {
  const response = await urlGuard.safeFetch(detector.oembed(url), options);
  const data = JSON.parse(response.body.toString('utf8'));
  return {
    title: typeof data.title === 'string' ? data.title.slice(0, 500) : null,
    author: typeof data.author_name === 'string' ? data.author_name.slice(0, 200) : null,
    provider: typeof data.provider_name === 'string' ? data.provider_name.slice(0, 200) : null,
  };
}

/**
 * Analyze a URL. Options: { fetcher, signal, userId } (fetcher injectable for tests).
 * Never throws; always returns a unified result object.
 */
async function analyzeUrl(rawUrl, options = {}) {
  const trace = options.trace || diagnostics.track('link-analyzer');
  trace.stage('RECEIVED');
  const validation = await urlGuard.validateUrl(rawUrl, options);
  if (!validation.ok) {
    trace.fail('VALIDATED', validation.errorCode);
    return result('failed', { platform: 'unknown', errorCode: validation.errorCode, limitations: [validation.reason] });
  }
  trace.stage('VALIDATED');
  const platform = detectPlatform(validation.url);
  if (!platformEnabled(platform)) {
    trace.stage('ROUTED', 'skipped', 'UNSUPPORTED_PLATFORM');
    return result('unsupported', { platform, errorCode: 'UNSUPPORTED_PLATFORM', limitations: ['المنصة غير مفعلة أو غير مدعومة حالياً'] });
  }
  const detector = PLATFORM_DETECTORS.find((d) => d.platform === platform);
  try {
    if (detector && detector.oembed) {
      const meta = await fetchOembed(detector, validation.url, options);
      trace.stage('MODEL_COMPLETED'); // metadata retrieved
      return result('partial', {
        sourceType: 'video', platform,
        contentRetrieved: true, mediaAnalyzed: false,
        availableFields: ['title', 'author', 'provider'],
        unavailableFields: ['visualContent', 'audio', 'transcript'],
        analysis: `بيانات تعريفية عامة فقط — العنوان: ${meta.title || 'غير متوفر'}، المؤلف: ${meta.author || 'غير متوفر'}`,
        limitations: ['تم جلب البيانات التعريفية (oEmbed) فقط؛ لم يُحمَّل الفيديو أو تُحلل المشاهد أو الصوت'],
      });
    }
    // website / direct media: fetch public HTML (or metadata headers) only.
    const page = await urlGuard.safeFetch(validation.url, options);
    const contentType = page.contentType || '';
    if (contentType.includes('image/')) {
      return result('success', {
        sourceType: 'image', platform: 'direct_image',
        contentRetrieved: true, mediaAnalyzed: false,
        availableFields: ['imageBytes'],
        unavailableFields: ['analysis'],
        analysis: '',
        limitations: ['تم التحقق من أن الرابط صورة؛ التحليل الصوري يتم عند إرسالها مباشرة للمحادثة'],
      });
    }
    if (contentType.includes('video/')) {
      return result('partial', {
        sourceType: 'video', platform: 'direct_video',
        contentRetrieved: true, mediaAnalyzed: false,
        availableFields: ['videoUrl'],
        unavailableFields: ['visualContent', 'audio', 'transcript'],
        limitations: ['رابط فيديو مباشر؛ تحليل الفيديو يحتاج إرسال الملف أو رابط منصة مدعومة'],
      });
    }
    const text = htmlToText(page.body.toString('utf8'));
    const title = extractTitle(page.body.toString('utf8'));
    trace.stage('MODEL_COMPLETED');
    if (!text) {
      return result('unavailable', { platform, contentRetrieved: false, availableFields: [], unavailableFields: ['mainText'], limitations: ['الصفحة فارغة أو غير قابلة للقراءة'] });
    }
    return result('success', {
      sourceType: 'website', platform,
      contentRetrieved: true, mediaAnalyzed: false,
      availableFields: ['title', 'mainText'],
      unavailableFields: [],
      analysis: `${title ? `العنوان: ${title}\n` : ''}${text.slice(0, 1500)}`,
      limitations: ['محتوى نصي عام من الصفحة؛ دون وسائط أو بيانات خاصة'],
    });
  } catch (e) {
    const code = (e && e.code) || 'LINK_UNAVAILABLE';
    trace.fail('MODEL_COMPLETED', code);
    logger.warn('links', `فشل تحليل ${validation.hostname}: ${code}`);
    return result(code === 'UNSUPPORTED_PLATFORM' ? 'unsupported' : (code === 'TIMEOUT' ? 'unavailable' : 'failed'), {
      platform, contentRetrieved: false, errorCode: code,
      limitations: [diagnostics.userMessageFor(code)],
    });
  }
}

module.exports = { analyzeUrl, detectPlatform, platformEnabled, htmlToText, result, PLATFORM_DETECTORS };
