'use strict';
/**
 * LAYAN 3.1 — Correction detector (pure, no DB, no I/O).
 *
 * Detects short user messages that CORRECT a previous assistant reply:
 * addressing/gender ("بس اني ولد", "سويتيني بنية"), a name correction
 * ("اسمي مو فلان"), or a general "no, I meant ..." correction.
 * Detection is lexical + structural only; it never infers identity facts
 * about the user — the corrected value lives only in transient
 * conversation state (src/core/conversationState.js), never in memory.
 *
 * @returns {{ isCorrection: boolean, kind: 'addressing'|'name'|'general'|null,
 *             correctedValue: string|null }}
 */

// NOTE: no \b anchors — JavaScript \b is ASCII-only and silently fails
// around Arabic letters. Word edges use start/space/punctuation lookarounds.
const END = String.raw`(?=\s|$|[؟?!.،,;:»"'])`;
const ADDRESSING_PATTERNS = [
  { pattern: new RegExp(String.raw`(?:^|\s)(?:بس\s+)?(?:اني|أني|انا|أنا)\s+(ولد|بنية|بنت)${END}`, 'u'), group: 1 },
  { pattern: new RegExp(String.raw`(?:^|\s)(?:لا|مو|مش)\s+(?:اني|أني|انا|أنا)\s+(?:بنية|بنت|ولد)[^.]*?(?:^|\s)(?:اني|أني|انا|أنا)\s+(ولد|بنية|بنت)${END}`, 'u'), group: 1 },
  { pattern: new RegExp(String.raw`سويت(?:يني|توني|تني)\s+(بنية|بنت|ولد)${END}`, 'u'), group: 1 },
  { pattern: new RegExp(String.raw`(?:عبالي|تحسبيني|تخاطبيني|تناديني)\s+[^.]*?(ولد|بنية|بنت)${END}`, 'u'), group: 1 },
  { pattern: new RegExp(String.raw`(?:^|\s)(?:مو|مش)\s+(بنية|بنت|ولد)${END}`, 'u'), group: 1 },
  { pattern: new RegExp(String.raw`(?:اني|أني)\s+(بنية|بنت)\s*(?:لا|،|,)\s*(ولد)${END}`, 'u'), group: 2 },
];

const NAME_PATTERNS = [
  /اسمي\s+(?:مو|مش|هو مو|هو مش)\s+\S+(?:\s+اسمي\s+(\S+))?/,
  /(?:لا|مو)\s+اسمي\s+(\S+)/,
  /اسمي\s+(\S+)\s+(?:مو|مش)\s+(\S+)/,
];

const GENERAL_PATTERNS = [
  /(?:^|\s)قصدي(?=\s|$|[؟?!.،,])/u,
  /^(?:لا|مو|مش)\s+هيج(?=\s|$|[؟?!.،,])/u,
  /(?:^|\s)(?:لا|مو|مش)\s+هيج(?=\s|$|[؟?!.،,])/u,
  /(?:^|\s)تصحيح(?=\s|$|[؟?!.،,])/u,
  /(?:^|\s)(?:اصحح|أصحح|غلط|خطأ)(?:\s|$)/u,
  /(?:^|\s)(?:لا|مو|مش)\s+.+؟?\s*قصدي(?:\s|$)/u,
  /^بس\s+(?:اني|أني|انا|أنا)\s+\S+/u,
];

function normalizeCorrectedValue(word) {
  if (!word) return null;
  const value = String(word).trim();
  if (/^(ولد|ذكر)$/.test(value)) return 'male';
  if (/^(بنية|بنت|انثى|أنثى)$/.test(value)) return 'female';
  return value.slice(0, 40);
}

function detectCorrection(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 220) return { isCorrection: false, kind: null, correctedValue: null };

  for (const { pattern, group } of ADDRESSING_PATTERNS) {
    const match = value.match(pattern);
    if (match) {
      return {
        isCorrection: true,
        kind: 'addressing',
        correctedValue: normalizeCorrectedValue(match[group] || match[1]),
      };
    }
  }

  for (const pattern of NAME_PATTERNS) {
    const match = value.match(pattern);
    if (match) {
      const corrected = (match[1] || match[2] || '').trim() || null;
      return {
        isCorrection: true,
        kind: 'name',
        correctedValue: corrected ? corrected.slice(0, 40) : null,
      };
    }
  }

  for (const pattern of GENERAL_PATTERNS) {
    if (pattern.test(value)) {
      return { isCorrection: true, kind: 'general', correctedValue: null };
    }
  }

  return { isCorrection: false, kind: null, correctedValue: null };
}

/** True for emoji-only / punctuation-only short signals (no letters). */
function isEmojiOnlyMessage(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/\p{L}/u.test(value)) return false;
  return /\p{Extended_Pictographic}/u.test(value);
}

/** Very short casual signals that only make sense against recent context. */
const SHORT_SIGNAL_PATTERNS = [
  /^(?:ها|هاا+|وينج|وينك|شبيج|شبيك|شنو|شكو|شصار|اي|إي|لا|لأ|زين|هههههه*|هه|😭|💔)+[؟?!.\s😭💔😂🫠🙃😼😛🙂🤍]*$/u,
];

function isShortSignal(text, { maxWords = 2, maxChars = 24 } = {}) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (isEmojiOnlyMessage(value)) return true;
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords && value.length <= maxChars) return true;
  return SHORT_SIGNAL_PATTERNS.some((pattern) => pattern.test(value));
}

module.exports = {
  detectCorrection,
  isEmojiOnlyMessage,
  isShortSignal,
  normalizeCorrectedValue,
};
