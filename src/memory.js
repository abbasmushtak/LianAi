'use strict';
/**
 * PROJECT L — memory extraction, consent, review and retrieval.
 *
 * A proposal is not active memory while its consent/review state is pending.
 * The low-level db API remains available for imports and administrator-edited
 * records; this module is the safe path used by ordinary conversations.
 */
const db = require('./db');
const logger = require('./logger');
const { config } = require('./config');
const security = require('./security');

const SENSITIVE_PATTERNS = [
  /كلمة\s*السر/i, /كلمة\s*المرور/i, /password/i, /باسورد/i,
  /api[_-]?key/i, /مفتاح.*api/i, /توكن/i, /token/i,
  /رقم\s*البطاقة/i, /بطاقة\s*ائتمان/i, /private\s*key/i,
  /session\s*string/i, /رمز\s*التحقق/i, /verification\s*code/i,
];

function isSensitive(text) {
  const value = String(text || '');
  return SENSITIVE_PATTERNS.some((re) => re.test(value)) || security.isSensitive(value);
}

function cleanCandidateText(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function candidate(layer, category, content, confidence = 0.85, extra = {}) {
  const value = cleanCandidateText(content);
  if (!value || isSensitive(value)) return null;
  return {
    layer, category, content: value, confidence, isExplicit: true,
    eventDate: extra.eventDate || null,
    metadata: extra.metadata || {},
  };
}

function extractCandidates(userText) {
  const text = String(userText || '').trim();
  if (!text || isSensitive(text)) return [];
  const candidates = [];
  const add = (item) => { if (item && !candidates.some((existing) => existing.category === item.category && existing.content === item.content)) candidates.push(item); };
  let match;

  // Preferred name. Capture a short name, not an entire sentence.
  match = text.match(/(?:اسمي|اسمي هو|أنادي|أنادى|نادي(?:ني)?|ناديني)\s*(?:هو\s*)?([^\s.,!?؟،;؛]{1,40})/i);
  if (match) add(candidate('semantic', 'preferred_name', `الاسم المفضل: ${match[1]}`, 0.95));

  match = text.match(/(?:مشروعي|المشروع الذي أعمل عليه|أعمل على)\s*(?:هو\s*)?(.+)/i);
  if (match) add(candidate('semantic', 'project', `مشروع: ${match[1]}`, 0.88));

  match = text.match(/(?:أحب|احب|أفضل|افضل|أهتم بـ|اهتم بـ)\s*(.+)/i);
  if (match) add(candidate('semantic', 'interest', `اهتمام معلن: ${match[1]}`, 0.82));

  match = text.match(/(?:ساكن|أسكن|اسكن|أعيش|اعيش)\s*(?:بـ|في|في مدينة)?\s*([^\s.,!?؟،;؛]{1,60})/i);
  if (match) add(candidate('semantic', 'location', `مكان معلن: ${match[1]}`, 0.86));

  match = text.match(/(?:أريد|أفضل|افضل|أحب|احب)\s*(?:ردود|رسائل|إجابات|اجابات)\s*(قصيرة|مفصلة|واضحة)?/i);
  if (match) add(candidate('relationship', 'message_length_preference', `تفضيل طول الرد: ${match[1] || 'محدد في الرسالة'}`, 0.8));

  match = text.match(/(?:لا تذكر|لا تُذكر|لا ترس لي|لا ترسل لي|لا تزعجني|لا تطرح علي أسئلة|لا تسألني عن)/i);
  if (match) add(candidate('relationship', 'boundary', `حد طلبـه المستخدم: ${match[0]}`, 0.9, {
    metadata: { boundary: match[0] },
  }));

  match = text.match(/(?:أرسل لي|أرسل إلي|ذكرني|تذكرني)\s*(?:في|عند|صباح|مساء|بعد|يوم)?\s*(.+)?/i);
  if (match && !/لا/.test(match[0])) {
    add(candidate('relationship', 'initiative_preference', `تفضيل تواصل: ${cleanCandidateText(match[0] + (match[1] ? ` ${match[1]}` : ''))}`, 0.75));
  }

  // Additional explicit self-statements: job, study, goal, dislike, plan.
  // All go through candidate(), which rejects sensitive content; nothing is
  // inferred about identity, age, or gender.
  match = text.match(/(?:أشتغل|اشتغل)\s+(?:في|كـ|بـ|بصفتي)?\s*(.{2,80})/i) || text.match(/(?:وظيفتي|عملي هو)\s*(?:هو\s*)?(.{2,80})/i);
  if (match) add(candidate('semantic', 'job', `عمل معلن: ${match[1]}`, 0.85));

  match = text.match(/(?:أدرس|ادرس)\s+(?:في|بـ)?\s*(.{2,80})/i) || text.match(/(?:طالب(?:ة)?)\s+(?:في|بكلية|بجامعة)\s*(.{2,80})/i);
  if (match) add(candidate('semantic', 'study', `دراسة معلنة: ${match[1]}`, 0.85));

  match = text.match(/(?:هدفي|أطمح أن|أريد أن أصبح|ناوي أصير)\s*(?:أن\s*)?(.{2,100})/i);
  if (match) add(candidate('semantic', 'goal', `هدف معلن: ${match[1]}`, 0.82));

  match = text.match(/(?:ما أحب|لا أحب|أكره|ما يعجبني|ما أطيق)\s+(.{2,100})/i);
  if (match) add(candidate('semantic', 'dislike', `عدم إعجاب معلن: ${match[1]}`, 0.82));

  match = text.match(/(?:أخطط|أنخطط|رح أسوي|راح أسوي|ناوي أسوي|ناوي أعمل)\s+(?:لـ|أن\s*)?(.{2,100})/i);
  if (match) add(candidate('semantic', 'plan', `خطة معلنة: ${match[1]}`, 0.8));

  // Explicitly reported events only. We do not infer events from ordinary chat.
  match = text.match(/(?:بدأت|بدأ|اشتريت|سافرت|انتهيت من|أنهيت من)\s*(.+)/i);
  if (match) add(candidate('episodic', 'event', `حدث ذكره المستخدم: ${match[0]} ${match[1]}`, 0.72, {
    eventDate: new Date().toISOString(),
    metadata: { inference: false },
  }));

  return candidates;
}

function detectExplicitConsent(text) {
  return /(?:تذكر|تذك ر|احفظ|سجل|لا تنس|لا تنسى|أريدك أن تتذكر|أريد أن تتذكر)/i.test(String(text || ''));
}

function detectForgetRequest(text) {
  return /(?:امسح|احذف|انسَ|انسى|لا تحفظ|لا تذكر|نسيتك|لا تتذكر)/i.test(String(text || ''));
}

function messageReference(messageId) {
  return messageId == null ? null : `message:${messageId}`;
}

function saveProposal(userId, item, options = {}) {
  const explicitConsent = Boolean(options.userConsent);
  const policy = options.policy || config.memoryConsentPolicy;
  const needsReview = policy !== 'auto' || item.confidence < 0.75 || !explicitConsent;
  const reviewStatus = needsReview ? 'pending' : 'not_required';
  const consentStatus = explicitConsent ? 'approved' : 'pending';
  const memoryId = db.saveMemory(userId, {
    layer: item.layer,
    category: item.category,
    content: item.content,
    source: options.source || 'conversation_proposal',
    confidence: item.confidence,
    isExplicit: item.isExplicit !== false,
    needsReview,
    verified: false,
    userConsent: explicitConsent,
    consentStatus,
    reviewStatus,
    eventDate: item.eventDate || null,
    metadata: { ...(item.metadata || {}), ...(options.metadata || {}) },
    sourceRef: options.sourceRef || null,
    importBatchId: options.importBatchId || null,
  });
  if (needsReview) db.createMemoryReview(memoryId, userId, 'اقتراح ذاكرة بانتظار المراجعة');
  return memoryId;
}

function updateMemoryFromConversation(userId, userText, assistantText, options = {}) {
  if (isSensitive(userText)) {
    logger.warn('memory', 'تم تجاهل رسالة حساسة — لا تُحفظ');
    return { saved: 0, proposals: 0, skippedSensitive: true, memories: [] };
  }
  const candidates = options.candidates || extractCandidates(userText);
  const existing = db.getMemories(userId, 1000);
  const explicitConsent = options.userConsent == null ? detectExplicitConsent(userText) : Boolean(options.userConsent);
  const policy = options.policy || config.memoryConsentPolicy;
  const sourceRef = options.sourceRef || messageReference(options.messageId);
  const memories = [];
  let saved = 0;
  let proposals = 0;

  for (const item of candidates) {
    if (isSensitive(item.content)) continue;
    const duplicate = existing.find((entry) => entry.category === item.category && entry.content === item.content);
    if (duplicate) continue;

    // A new explicit preferred name supersedes the old one only when the user
    // explicitly asked to remember it. Other conflicts remain reviewable.
    let superseded = null;
    if (item.category === 'preferred_name' && explicitConsent) {
      superseded = existing.find((entry) => entry.category === 'preferred_name' && entry.review_status !== 'superseded');
      if (superseded) {
        db.updateMemory(superseded.id, { review_status: 'superseded', needs_review: 0 });
      }
    }

    const needsReview = policy !== 'auto' || !explicitConsent || item.confidence < 0.75;
    const memoryId = saveProposal(userId, item, {
      ...options,
      userConsent: explicitConsent,
      policy,
      sourceRef,
      metadata: {
        ...(item.metadata || {}),
        ...(superseded ? { supersedes: superseded.id } : {}),
        conflict: existing.some((entry) => entry.category === item.category && entry.content !== item.content) ? true : undefined,
      },
    });
    const savedMemory = db.getMemoryById(memoryId);
    memories.push(savedMemory);
    saved++;
    if (needsReview) proposals++;
    logger.info('memory', `اقتراح ذاكرة للمستخدم ${userId}: ${item.category} (${needsReview ? 'مراجعة' : 'نشط'})`);
  }
  return { saved, proposals, skippedSensitive: false, memories, explicitConsent };
}

function normalizeArabicText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي');
}

function memoryTokens(value) {
  return new Set(normalizeArabicText(value).split(/[^\p{L}\p{N}_]+/u).filter((word) => word.length > 1));
}

function getRelevantMemories(userId, currentText = '', limit = 30) {
  const memories = db.getActiveMemories(userId, 1000);
  const queryTokens = memoryTokens(currentText);
  if (!queryTokens.size) return memories.slice(0, limit);
  const scored = memories.map((memory) => {
    const contentTokens = memoryTokens(`${memory.content || ''} ${memory.category || ''}`);
    const categoryTokens = memoryTokens(memory.category || '');
    let score = 0;
    for (const token of queryTokens) {
      if (categoryTokens.has(token)) score += 3;
      else if (contentTokens.has(token)) score += 2;
      else if (token.length >= 3 && [...contentTokens].some((entry) => entry.length >= 3 && (entry.includes(token) || token.includes(entry)))) score += 1;
    }
    if (memory.verified) score += 0.5;
    if (memory.is_explicit) score += 0.25;
    return { memory, score };
  }).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || String(b.memory.updated_at).localeCompare(String(a.memory.updated_at)));
  if (!scored.length) {
    // No lexical overlap: fall back to the most recently updated few
    // memories only, instead of injecting the whole memory store.
    return [...memories]
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .slice(0, Math.min(limit, 5));
  }
  return scored.slice(0, limit).map((entry) => entry.memory);
}

function getContextForUser(userId, currentText = '') {
  const memories = db.getActiveMemories(userId, 100);
  const relevantMemories = getRelevantMemories(userId, currentText, 20);
  // LAYAN 3.1: bounded recent window from settings (contextDepth, default 12).
  let depth = 12;
  try {
    const settings = require('./settings');
    depth = settings.effectiveContextDepth ? settings.effectiveContextDepth() : 12;
  } catch (e) { depth = 12; }
  const recent = db.getRecentMessages(userId, depth);
  return { memories, relevantMemories, recent };
}

function reviewMemory(memoryId, status, reviewerId, reason = null) {
  return db.reviewMemory(memoryId, status, reviewerId, reason);
}

function setMemoryConsent(memoryId, consent, actorId = null) {
  return db.setMemoryConsent(memoryId, consent, actorId);
}

function deleteMemory(memoryId) {
  return db.deleteMemory(memoryId);
}

function forgetMemories(userId, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return { deleted: 0, memories: [] };
  const matches = db.searchMemories(userId, needle, 100);
  for (const memory of matches) db.deleteMemory(memory.id);
  return { deleted: matches.length, memories: matches };
}

function addAdminMemory(userId, fields, adminId) {
  const memoryId = db.saveMemory(userId, {
    layer: fields.layer || 'semantic',
    category: fields.category || 'fact',
    content: fields.content,
    source: 'admin',
    confidence: fields.confidence == null ? 1 : fields.confidence,
    isExplicit: true,
    verified: true,
    userConsent: true,
    consentStatus: 'admin_approved',
    reviewStatus: 'approved',
    needsReview: false,
    eventDate: fields.eventDate || null,
    metadata: fields.metadata || { addedBy: adminId },
    sourceRef: fields.sourceRef || `admin:${adminId}`,
  });
  db.audit(adminId, 'memory.add', `memory_id=${memoryId}; user_id=${userId}`);
  return db.getMemoryById(memoryId);
}

function updateAdminMemory(memoryId, fields, adminId) {
  const allowed = ['layer', 'category', 'content', 'confidence', 'event_date', 'metadata_json'];
  const update = {};
  for (const field of allowed) if (fields[field] !== undefined) update[field] = fields[field];
  update.verified = 1;
  update.review_status = 'approved';
  update.needs_review = 0;
  const updated = db.updateMemory(memoryId, update, adminId);
  return updated ? db.getMemoryById(memoryId) : null;
}

function reanalyzeUserMessages(userId, options = {}) {
  const rows = db.getUserMessages(userId, options.limit || 200);
  let scanned = 0;
  let saved = 0;
  let proposals = 0;
  for (const row of rows) {
    const text = String(row.text || '');
    if (!text || isSensitive(text)) continue;
    scanned++;
    const update = updateMemoryFromConversation(userId, text, '', {
      userConsent: false,
      sourceRef: `message:${row.id}`,
      messageId: row.telegram_message_id || null,
    });
    saved += update.saved || 0;
    proposals += update.proposals || 0;
  }
  if (options.actorId != null && (saved > 0 || options.auditAlways)) {
    db.audit(options.actorId, 'memory.reanalyze', `user_id=${userId}; scanned=${scanned}; saved=${saved}; proposals=${proposals}`, true,
      { previousValue: null, newValue: `saved=${saved}` });
  }
  return { scanned, saved, proposals };
}

module.exports = {
  isSensitive,
  extractCandidates,
  detectExplicitConsent,
  detectForgetRequest,
  updateMemoryFromConversation,
  getRelevantMemories,
  normalizeArabicText,
  getContextForUser,
  reviewMemory,
  setMemoryConsent,
  deleteMemory,
  forgetMemories,
  reanalyzeUserMessages,
  addAdminMemory,
  updateAdminMemory,
};
