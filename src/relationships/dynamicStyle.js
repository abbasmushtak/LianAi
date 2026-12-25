'use strict';
/**
 * LAYAN 3.0 — Dynamic style engine (الميانة الديناميكية).
 *
 * Computes per-message style directives from REAL signals instead of turning
 * a numeric familiarity level into a fixed template:
 *   - relationship state (LRS level + stored style preferences)
 *   - declared user preferences (brevity / humor / dialect) from memory
 *     and the admin-managed relationship record
 *   - owner-wide defaults from the settings layer
 *   - the current message itself: seriousness, formality, explicit style
 *     requests, and very short contextual follow-ups
 *
 * Output is a bounded, honest directive list for the prompt plus machine
 * flags. It never invents knowledge and never overrides safety rules.
 */
const lrsEngine = require('./lrsEngine');
const settings = require('../settings');
const configLoader = require('../configLoader');
// LAYAN 3.1: correction + short-signal detection (pure module, no DB).
const correction = require('../core/correction');

// Topics where jokes are inappropriate — a real signal, not a keyword→reply map.
const SERIOUS_MARKERS = [
  /مشكلة/, /متعبن?/, /تعبت/, /متضايق/, /زعلان/, /حزين/, /مكتئب/, /خايف/, /خائف/, /قلقان/,
  /مرض/, /مريض/, /توف[ىي]/, /متوف[ىي]/, /وفاة/, /دخلوا? المستشفى/, /المستشفى/, /عملية/,
  /حوادث?/, /ضاعت?/, /انسرقت?/, /فقدت/, /انفصلت/, /طلقت/, /بطالت?/, /طردوني/, /فصلوني/,
  /امتحان/, /بعد بكره امتحان/, /ضغط/, /مكمل?ش/, /ما أگدر/, /ما اكدر/, /محتاج مساعدة/,
  /اكتئاب/, /انتحار/, /إيذاء/,
];

// Formal Arabic request markers — stay appropriately formal.
const FORMAL_MARKERS = [
  /يرجى/, /أرجو/, /أود/, /أرغب/, /من فضلك/, /حضرتك/, /تكرم(?:ت|ين)?/, /بكل احترام/,
  /kindly/i, /please/i, /would you/i, /could you/i,
];

// Explicit in-conversation style requests — highest-priority user signal.
const STYLE_REQUESTS = [
  { pattern: /لا ت?مزح|بدون مزح|خليها جدية|جدية بس|سِر جدي|seriously/i, flag: 'no_humor' },
  { pattern: /امزح ?(شوي|معاي|وي)|خفف المزاج|مزح ?(شوي|حلو)/, flag: 'want_humor' },
  { pattern: /اختصر|باختصار|ردود قصيرة|لا تطول|قصّر|قصর/, flag: 'brevity_short' },
  { pattern: /فصّل|فصل ?لي|اشرح ?(أكتير|اكتر|منيح)|ردود مفصلة|شرح مفصل/, flag: 'brevity_detailed' },
  { pattern: /بالفصحى|عربي ?(واضح|فصيح)|فصحى/, flag: 'formal' },
  { pattern: /لا تستخدمين? إيموجي|بدون إيموجي|أوقف الإيموجي/, flag: 'no_emoji' },
];

// Very short follow-ups that only make sense against the current conversation.
// LAYAN 3.1: extended with Iraqi short signals (ها، وينج، شبيج، شنو، شكو، شصار).
const SHORT_FOLLOWUPS = /^(?:اي|إي|ايع?|لا|لأ|زين|اوك|أوك|ok|كمل|كمّل|شوف|هو?يه|هيج|تمام|طيب|صح|اكيد|أكيد|مو هيج|قصدت الثاني|الثاني|الاول|الأول|ماكو|ماكو شي|يني|ها|هاا+|وينج|وينك|شبيج|شبيك|شنو|شكو|شصار|ههههه*|موجودة|موجود)\s*[؟?!.\s]*$/u;

function clampLevel(level) {
  return Math.max(1, Math.min(8, Number(level) || 1));
}

function firstStoredPreference(userId) {
  try {
    const db = require('../db');
    const user = db.getUserById(userId);
    return {
      length: user && user.message_length_preference ? String(user.message_length_preference) : null,
      humor: user && user.humor_preference != null ? Boolean(user.humor_preference) : null,
      language: user && user.preferred_language ? String(user.preferred_language) : null,
      dialect: user && user.preferred_dialect ? String(user.preferred_dialect) : null,
    };
  } catch (e) {
    return { length: null, humor: null, language: null, dialect: null };
  }
}

/**
 * Compute style directives.
 * @param {number|null} userId
 * @param {{ messageText?: string, context?: object }} input
 * @returns {{ lines: string[], flags: object }}
 */
function directives(userId, { messageText = '', context = {} } = {}) {
  const flags = {
    serious: false,
    formal: false,
    shortFollowup: false,
    brevity: null,
    humorAllowed: true,
    emojiAllowed: true,
    dialect: null,
    // LAYAN 3.1 signals.
    correction: false,
    correctionKind: null,
    emojiOnly: false,
    shortSignal: false,
  };
  const lines = [];

  // 1) Owner-wide defaults from the settings layer.
  flags.humorAllowed = settings.get('humorAllowed') !== false;
  // LAYAN 3.1: emoji is effectively on only when BOTH the legacy
  // emojiAllowed and the 3.1 emojiEnabled allow it (either can disable).
  flags.emojiAllowed = settings.isEmojiEnabled ? settings.isEmojiEnabled() : settings.get('emojiAllowed') !== false;
  flags.brevity = settings.get('defaultBrevity') || 'balanced';
  // LAYAN 3.1: shortReplyPreference (auto|short|balanced|detailed) is an
  // owner-wide override applied before per-user signals below; explicit
  // in-message style requests still win.
  try {
    const shortPref = settings.get('shortReplyPreference');
    if (shortPref === 'short' || shortPref === 'balanced' || shortPref === 'detailed') {
      flags.brevity = shortPref;
    }
  } catch (e) { /* older settings shape — ignore */ }
  flags.dialect = settings.get('dialectPreference') || 'iraqi_basra';

  // 2) Declared user preferences (explicit, stored — the most trusted source).
  const stored = firstStoredPreference(userId);
  if (stored.length === 'قصيرة') flags.brevity = 'short';
  else if (stored.length === 'مفصلة') flags.brevity = 'detailed';
  if (stored.humor != null) flags.humorAllowed = stored.humor && flags.humorAllowed;
  if (stored.dialect) flags.dialect = stored.dialect;

  // 3) Relationship-level stored preferences (admin/user managed).
  const state = userId != null ? lrsEngine.getState(userId) : null;
  const prefs = (state && state.style_preferences) || {};
  if (prefs.brevity === 'short' || prefs.brevity === 'detailed') flags.brevity = prefs.brevity;
  if (prefs.humor === false) flags.humorAllowed = false;
  if (prefs.emoji === false) flags.emojiAllowed = false;

  // 4) The current message itself.
  const text = String(messageText || '').trim();
  if (text) {
    for (const marker of SERIOUS_MARKERS) {
      if (marker.test(text)) { flags.serious = true; break; }
    }
    for (const marker of FORMAL_MARKERS) {
      if (marker.test(text)) { flags.formal = true; break; }
    }
    for (const request of STYLE_REQUESTS) {
      if (request.pattern.test(text)) {
        if (request.flag === 'no_humor') flags.humorAllowed = false;
        if (request.flag === 'no_emoji') flags.emojiAllowed = false;
        if (request.flag === 'brevity_short') flags.brevity = 'short';
        if (request.flag === 'brevity_detailed') flags.brevity = 'detailed';
        if (request.flag === 'formal') flags.formal = true;
      }
    }
    flags.shortFollowup = SHORT_FOLLOWUPS.test(text);
    // LAYAN 3.1: correction of a previous reply (addressing/name/general),
    // emoji-only messages, and broader short signals that need context.
    const detected = correction.detectCorrection(text);
    if (detected.isCorrection) {
      flags.correction = true;
      flags.correctionKind = detected.kind;
    }
    flags.emojiOnly = correction.isEmojiOnlyMessage(text);
    flags.shortSignal = flags.shortFollowup || flags.emojiOnly || correction.isShortSignal(text);
  }

  // 5) Convert signals into bounded, natural directives.
  if (flags.brevity === 'short') lines.push('يفضل هذا الشخص الردود القصيرة — اجعلي الجواب مباشراً ومدعماً بالسياق دون إطالة.');
  else if (flags.brevity === 'detailed') lines.push('يفضل هذا الشخص التفاصيل — نظمي الشرح واجعليه واضحاً ومفيداً.');
  if (flags.serious) lines.push('الموضوع الحالي جدي أو شخصي حساس: أوقفي المزاح تماماً، تعاملي بتعاطف هادئ ومحترم، ولا تقللي من المشكلة.');
  if (flags.formal) lines.push('أسلوب الرسالة الحالية رسمي — خففي العفوية وردّي بوضوح محترم مع الحفاظ على شخصيتك.');
  if (flags.shortFollowup) lines.push('الرسالة الحالية إشارة متابعة قصيرة مرتبطة بالمحادثة الجارية — اربطي ردك بآخر موضوع متاح في السياق ولا تفتحي موضوعاً جديداً.');
  // LAYAN 3.1: a correction gets a SHORT natural acknowledgement — no formal
  // apology essay, no re-greeting, no re-explaining. The reply itself is
  // generated from context; these lines only steer its shape.
  if (flags.correction) {
    lines.push('الرسالة الحالية تصحيح لصياغة أو معلومة في ردك السابق: اعتمدي التصحيح ولا تعودي للصياغة الخاطئة، وردّي باختصار طبيعي (اعتراف قصير أو تعليق خفيف على الخطأ إن ناسب الموقف) دون اعتذار رسمي مطول ودون إعادة ترحيب أو شرح الخطأ أو فتح موضوع جديد.');
  }
  if (flags.emojiOnly) {
    lines.push('الرسالة الحالية إيموجي فقط أو إشارة رمزية: افهمي النبرة والمعنى من السياق والرسائل السابقة وردّي بنفس القصر تقريباً على المعنى لا على شكل الإيموجي، دون نسخها حرفياً ودون فرض سؤال.');
  } else if (flags.shortSignal && !flags.shortFollowup) {
    lines.push('الرسالة الحالية قصيرة جداً وقد لا تكفي وحدها: أكملي معناها من آخر تبادل والموضوع الحالي والتصحيحات السابقة، ولا تولّدي رداً عشوائياً ولا موضوعاً جديداً.');
  }
  if (!flags.humorAllowed) lines.push('المزاح غير مطلوب الآن.');
  if (!flags.emojiAllowed) lines.push('تجنبي الإيموجي في هذا الرد.');
  if (flags.dialect === 'clear_arabic') lines.push('استخدمي العربية الواضحة بدل اللهجة ما لم يطلب الشخص خلاف ذلك.');
  else if (flags.dialect === 'iraqi_light') lines.push('خففي كثافة اللهجة العراقية إلى تعبيرات مفهومة للجميع.');
  return { lines: lines.slice(0, 8), flags };
}

module.exports = { directives, SHORT_FOLLOWUPS, SERIOUS_MARKERS, STYLE_REQUESTS };
