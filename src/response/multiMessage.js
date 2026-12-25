'use strict';
/**
 * LAYAN 3.0 — Multi-message reply parsing.
 *
 * The model is asked (OUTPUT FORMAT layer) for a strict JSON object:
 *   {"messages":[{"text":"...","type":"reaction|answer|info|question"}],"continuation":false}
 *
 * This module is the ONLY place that turns that output into message parts:
 *  - schema-validated parsing with safe fallback to a single plain message
 *  - hard cap on part count (settings: maxResponseMessages)
 *  - oversized parts are trimmed, never dropped silently
 *  - continuation flag is honored only when allowed by settings
 * No random text separators are ever shown to the user.
 */
const MAX_PART_CHARS = 3800;
const ALLOWED_TYPES = ['reaction', 'answer', 'info', 'question'];

function stripCodeFence(raw) {
  const text = String(raw || '').trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : text;
}

function extractJsonObject(raw) {
  const text = stripCodeFence(raw);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

/**
 * Slice without splitting a UTF-16 surrogate pair (emoji/ZWJ sequences
 * outside the BMP). LAYAN 3.1: a naive slice() could cut an emoji in half
 * at the cap boundary and corrupt the character sent to Telegram.
 */
function safeSlice(text, maxChars) {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1; // lone high surrogate at cut
  return text.slice(0, end);
}

function cleanPartText(value) {
  let text = String(value == null ? '' : value).trim();
  if (!text) return '';
  // A model may still leak separators between parts; strip only decorative
  // full-line separators, never intra-message content.
  text = text.replace(/^\s*-{3,}\s*$/gm, '').trim();
  if (text.length > MAX_PART_CHARS) text = `${safeSlice(text, MAX_PART_CHARS - 1)}…`;
  return text;
}

/**
 * Parse a model reply into message parts.
 * @param {string} raw - raw model output
 * @param {{ allowMulti?: boolean, maxMessages?: number, allowContinuation?: boolean }} options
 * @returns {{ messages: Array<{text: string, type: string}>, continuation: boolean, parseFailed: boolean, raw: string }}
 */
function parseModelReply(raw, options = {}) {
  const allowMulti = options.allowMulti !== false;
  const maxMessages = Math.max(1, Math.min(10, Number(options.maxMessages) || 3));
  const allowContinuation = options.allowContinuation !== false;
  const text = String(raw == null ? '' : raw);
  const result = { messages: [], continuation: false, parseFailed: false, raw: text };

  const jsonCandidate = extractJsonObject(text);
  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate);
      const parts = Array.isArray(parsed && parsed.messages) ? parsed.messages : null;
      if (parts && parts.length) {
        const messages = [];
        for (const part of parts.slice(0, maxMessages)) {
          const cleaned = cleanPartText(part && part.text);
          if (!cleaned) continue;
          // LAYAN 3.1: never send the same part twice in one reply.
          if (messages.length && messages[messages.length - 1].text === cleaned) continue;
          const type = ALLOWED_TYPES.includes(part && part.type) ? part.type : 'answer';
          messages.push({ text: cleaned, type });
        }
        if (messages.length) {
          if (!allowMulti) {
            // LAYAN 3.1 bugfix: allowMulti=false was previously ignored, so
            // "single message" callers still received many parts. Flatten
            // into ONE message (content preserved, never dropped).
            const joined = messages.map((part) => part.text).join('\n');
            result.messages = [{ text: cleanPartText(joined), type: messages[0].type }];
            result.continuation = false;
            return result;
          }
          result.messages = messages;
          result.continuation = allowContinuation && parsed.continuation === true;
          return result;
        }
      }
    } catch (e) {
      // fall through to plain-text handling
    }
  }

  // Fallback: the whole output is one plain message (also covers plain text
  // replies produced when the model ignored the JSON contract).
  result.parseFailed = Boolean(jsonCandidate); // looked like JSON but invalid
  const single = cleanPartText(text);
  if (single) result.messages = [{ text: single, type: 'answer' }];
  return result;
}

/**
 * Defensive split for legacy plain-text replies that must be sent as ONE
 * message (code blocks / lists / steps are never split here).
 */
function singleMessage(raw) {
  const parsed = parseModelReply(raw, { allowMulti: false });
  return parsed.messages.length ? parsed.messages : [{ text: cleanPartText(raw) || '…', type: 'answer' }];
}

module.exports = { parseModelReply, singleMessage, cleanPartText, safeSlice, stripCodeFence, extractJsonObject, ALLOWED_TYPES, MAX_PART_CHARS };
