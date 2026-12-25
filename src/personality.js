'use strict';
/** PROJECT L — editable Layan personality and prompt assembly. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { config } = require('./config');
const logger = require('./logger');
const security = require('./security');

let personality = null;
let personalityRevision = null;

function fallbackPersonality() {
  return {
    name: 'Layan', shortName: 'L', dialect: 'عراقية',
    identity: 'أنا ليان، شخصية رقمية.',
    style: {}, behavior: {}, rules: ['لا تختلق ذكريات'],
    responseFormatting: { punctuation: 'في ردود ليان لا تُستخدم الفاصلة العربية (،) أو النقطة (.)' },
  };
}

function loadPersonality() {
  try {
    const raw = fs.readFileSync(config.personalityPath, 'utf8');
    personality = JSON.parse(raw);
    personalityRevision = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    logger.info('personality', `تم تحميل شخصية ${personality.name || 'Layan'}`);
  } catch (e) {
    logger.error('personality', `تعذر تحميل الشخصية: ${e.message} — استخدام افتراضي`);
    personality = fallbackPersonality();
    personalityRevision = 'fallback';
  }
  return personality;
}

function getPersonality() {
  if (!personality) loadPersonality();
  return personality;
}

function reloadPersonality() {
  personality = null;
  personalityRevision = null;
  return loadPersonality();
}

function getPersonalityRevision() {
  if (!personality) loadPersonality();
  return personalityRevision;
}

/**
 * Apply the user-selected Layan punctuation rule to outbound replies only.
 * LAYAN 3.0: code-aware — code fences, inline code, URLs, file names and
 * decimal numbers are preserved untouched so technical content stays valid
 * (unified style: حافظي على المصطلحات التقنية والأكواد وأسماء الملفات والروابط).
 */
function normalizeReplyPunctuation(reply) {
  const source = String(reply == null ? '' : reply);
  if (!source) return '';
  // Segments that must survive unchanged: fenced code, inline code, URLs.
  const protectedTokens = [];
  const stash = (value) => {
    protectedTokens.push(value);
    return `\u0000P${protectedTokens.length - 1}\u0000`;
  };
  let text = source
    .replace(/```[\s\S]*?```/g, (match) => stash(match))
    .replace(/`[^`\n]*`/g, (match) => stash(match))
    .replace(/https?:\/\/\S+/g, (match) => stash(match))
    .replace(/\b[\w-]+\.(?:js|json|ts|py|env|md|txt|db|jpg|png|mp4|mp3|log|html|css)\b/gi, (match) => stash(match))
    .replace(/\b\d+\.\d+\b/g, (match) => stash(match));
  text = text
    .replace(/،/g, ' ')
    .replace(/\./g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
  return text.replace(/\u0000P(\d+)\u0000/g, (match, index) => protectedTokens[Number(index)]);
}

/**
 * LAYAN 3.1 — Arabic diacritics (tashkeel) stripper.
 * Removes harakat/tanwin/shadda/sukun and Qur'anic marks; tatweel (ـ,
 * letter elongation, not a vowel mark) and all other characters —
 * including emoji and ZWJ sequences — are preserved untouched.
 * Applied to outbound replies when diacriticsEnabled is false (default).
 */
const DIACRITIC_PATTERN = /[\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/g;

function stripDiacritics(text) {
  const value = String(text == null ? '' : text);
  if (!value) return value;
  DIACRITIC_PATTERN.lastIndex = 0;
  return value.replace(DIACRITIC_PATTERN, '');
}

function dataBlock(label, value) {
  return security.untrustedBlock(label, typeof value === 'string' ? value : JSON.stringify(value));
}

function daypartLabel(hour) {
  if (hour < 5) return 'ليل';
  if (hour < 12) return 'صباح';
  if (hour < 17) return 'ظهر/عصر';
  if (hour < 21) return 'مساء';
  return 'ليل';
}

function localTimeDescription(user, date = new Date()) {
  const timeZone = (user && user.timezone) || config.timezone;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long',
    });
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    const hour = Number(parts.hour) % 24;
    return `الوقت المحلي للمستخدم (${timeZone}): ${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${daypartLabel(hour)}).`;
  } catch (e) {
    return null;
  }
}

function buildSystemPrompt(user, memories, recentMessages, context = {}) {
  // LAYAN 3.0: ONE assembly path — delegate to the structured prompt builder.
  // Legacy callers/tests keep their signature; persona facts, time context and
  // isolation markers flow through the unified layers.
  const promptBuilder = require('./core/promptBuilder');
  const mappedRecent = (Array.isArray(recentMessages) ? recentMessages : [])
    .map((message) => ({ role: message.role === 'user' ? 'user' : 'assistant', text: message.text }));
  let prompt = promptBuilder.buildPrompt({
    userId: user && user.id != null ? user.id : null,
    intent: 'NORMAL_CONVERSATION',
    memories: Array.isArray(memories) ? memories : [],
    recentMessages: mappedRecent,
    currentMessage: '',
    context,
  });
  const referenceTime = new Date().toISOString();
  prompt += `\n\n--- SYSTEM TIME ---\nوقت النظام المرجعي UTC: ${referenceTime} | المنطقة الافتراضية: ${config.timezone}. استخدم هذا الوقت بدل تخمين النموذج.`;
  const localTime = localTimeDescription(user);
  if (localTime) prompt += `\n\n${security.untrustedBlock('TIME_CONTEXT', localTime)}`;
  return prompt;
}

function updatePersonality(patch = {}, adminId = null) {
  const personalityRevisionBeforeUpdate = getPersonalityRevision();
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('تعديل الشخصية غير صالح');
  const current = JSON.parse(JSON.stringify(getPersonality()));
  const updated = JSON.parse(JSON.stringify(current));
  const allowedTop = new Set(['dialect', 'identity']);
  for (const [key, value] of Object.entries(patch)) {
    if (allowedTop.has(key) && typeof value === 'string') updated[key] = value.slice(0, 2000);
    else if (key === 'rules' && Array.isArray(value)) updated.rules = value.map(String).slice(0, 100);
    else if (key === 'disabledRules' && Array.isArray(value)) updated.disabledRules = value.map(Number).filter((index) => Number.isInteger(index) && index >= 0);
    else if (key.startsWith('style.') && typeof value === 'string') {
      const field = key.slice(6);
      if (['writing', 'humor', 'abbreviation', 'emoji'].includes(field)) {
        updated.style = updated.style || {};
        updated.style[field] = value.slice(0, 2000);
      } else throw new Error(`حقل أسلوب غير مسموح: ${key}`);
    } else if (key.startsWith('behavior.') && typeof value === 'string') {
      const field = key.slice(9);
      if (['strangers', 'familiar', 'girls', 'boys', 'closeFriends', 'boundaries', 'noHumor'].includes(field)) {
        updated.behavior = updated.behavior || {};
        updated.behavior[field] = value.slice(0, 2000);
      } else throw new Error(`حقل سلوك غير مسموح: ${key}`);
    } else throw new Error(`حقل شخصية غير مسموح: ${key}`);
  }
  const db = require('./db');
  const version = `p-${Date.now()}-${crypto.createHash('sha256').update(JSON.stringify(updated)).digest('hex').slice(0, 8)}`;
  db.savePromptVersion('personality', version, updated, adminId);
  const savedVersion = db.getPromptVersions('personality').find((item) => item.version === version);
  if (savedVersion) db.setActivePromptVersion(savedVersion.id, true);
  const temporary = `${config.personalityPath}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(updated, null, 2), 'utf8');
  fs.renameSync(temporary, config.personalityPath);
  personality = updated;
  personalityRevision = crypto.createHash('sha256').update(JSON.stringify(updated)).digest('hex').slice(0, 16);
  if (adminId != null) db.audit(adminId, 'personality.update', `version=${version}; fields=${Object.keys(patch).join(',')}`, true,
    { previousValue: personalityRevisionBeforeUpdate, newValue: version });
  return updated;
}

function restorePersonalityVersion(version, adminId = null) {
  const previousRevision = getPersonalityRevision();
  const db = require('./db');
  const row = db.getPromptVersions('personality').find((item) => item.version === version);
  if (!row) throw new Error('نسخة الشخصية غير موجودة');
  const content = typeof row.content_json === 'string' ? JSON.parse(row.content_json) : row.content_json;
  const temporary = `${config.personalityPath}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(content, null, 2), 'utf8');
  fs.renameSync(temporary, config.personalityPath);
  personality = null;
  loadPersonality();
  const record = db.getPromptVersions('personality').find((item) => item.version === version);
  if (record) db.setActivePromptVersion(record.id, true);
  if (adminId != null) db.audit(adminId, 'personality.restore', `version=${version}`, true,
    { previousValue: previousRevision, newValue: getPersonalityRevision() });
  return getPersonality();
}

module.exports = {
  loadPersonality,
  getPersonality,
  reloadPersonality,
  getPersonalityRevision,
  updatePersonality,
  restorePersonalityVersion,
  normalizeReplyPunctuation,
  stripDiacritics,
  buildSystemPrompt,
  localTimeDescription,
  daypartLabel,
};
