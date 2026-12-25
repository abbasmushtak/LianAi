'use strict';
/**
 * LAYAN 2.0 — Message Router.
 *
 * Classifies every incoming message before model execution into:
 * TEXT, PHOTO, VIDEO, DOCUMENT, URL, SOCIAL_LINK, MIXED_MEDIA, UNKNOWN.
 * URLs are extracted without discarding surrounding context; identity
 * questions are separated from ordinary conversation downstream.
 */
const URL_PATTERN = /https?:\/\/[^\s<>"'{}|\\^`[\]]+/gi;

const SOCIAL_HOSTS = [
  'youtube.com', 'youtu.be', 'm.youtube.com',
  'tiktok.com', 'vm.tiktok.com', 'm.tiktok.com',
  'instagram.com', 'instagr.am',
  'facebook.com', 'fb.watch', 'fb.com',
  'x.com', 'twitter.com',
  't.me', 'telegram.me',
];

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
}

function extractUrls(text) {
  const value = String(text || '');
  const matches = value.match(URL_PATTERN) || [];
  return matches.map((raw) => raw.replace(/[)\]},.!?؟،؛]+$/g, '')).filter(Boolean);
}

function isSocialUrl(url) {
  try {
    const host = normalizeHost(new URL(url).hostname);
    return SOCIAL_HOSTS.some((known) => host === known || host.endsWith(`.${known}`));
  } catch (e) {
    return false;
  }
}

/**
 * route({ text, messageType, media, hasMedia })
 * Returns { category, urls, socialUrls, hasText, mediaKind }.
 */
function route({ text = '', messageType = 'text', media = null } = {}) {
  const cleanText = String(text || '');
  const urls = extractUrls(cleanText);
  const socialUrls = urls.filter(isSocialUrl);
  const mediaKind = media ? media.kind : null;

  let category = 'TEXT';
  if (mediaKind === 'image') category = 'PHOTO';
  else if (mediaKind === 'video') category = 'VIDEO';
  else if (mediaKind === 'audio') category = 'DOCUMENT'; // audio handled as media document upstream
  else if (media) category = 'DOCUMENT';

  if (urls.length) {
    if (socialUrls.length && socialUrls.length === urls.length) category = 'SOCIAL_LINK';
    else category = 'URL';
  }
  if (mediaKind && urls.length) category = 'MIXED_MEDIA';
  if (!cleanText.trim() && !media && !urls.length) category = 'UNKNOWN';

  return {
    category,
    urls,
    socialUrls,
    hasText: Boolean(cleanText.trim()),
    mediaKind,
  };
}

module.exports = { route, extractUrls, isSocialUrl, SOCIAL_HOSTS };
