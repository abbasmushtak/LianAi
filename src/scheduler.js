'use strict';
/** PROJECT L — consent-aware initiative and time scheduling. */
const db = require('./db');
const logger = require('./logger');
const { config } = require('./config');

let timer = null;

function getZonedParts(date = new Date(), timeZone = config.timezone) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) throw new Error('تاريخ غير صالح');
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const parts = Object.fromEntries(formatter.formatToParts(value).map((part) => [part.type, part.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, weekday, dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

function minutesFromTime(value, fallback) {
  const match = String(value || fallback).match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isQuietHour(user = {}, now = new Date()) {
  // Owner decision 2026-12-24 (D-13/D-14): no quiet hours by default.
  // An empty window (start === end, the schema default 00:00–00:00) means
  // initiative may be sent at any hour, still gated by explicit user
  // consent and the daily limit. A user may set their own window.
  // Invalid time/zone data still fails closed (treated as quiet).
  try {
    const zone = user.timezone || config.timezone;
    const parts = getZonedParts(now, zone);
    const current = parts.hour * 60 + parts.minute;
    const start = minutesFromTime(user.quiet_hours_start, '00:00');
    const end = minutesFromTime(user.quiet_hours_end, '00:00');
    if (start == null || end == null) return true;
    if (start <= end) return current >= start && current < end;
    return current >= start || current < end;
  } catch (e) {
    return true; // fail closed when time/zone data is invalid
  }
}

function isAllowedDay(preferences, now = new Date()) {
  try {
    const parts = getZonedParts(now, preferences.timezone || config.timezone);
    const days = Array.isArray(preferences.allowed_days) ? preferences.allowed_days : [0, 1, 2, 3, 4, 5, 6];
    return days.includes(parts.weekday);
  } catch (e) {
    return false;
  }
}

function proactiveCount(userId, preferences, now = new Date()) {
  const parts = getZonedParts(now, preferences.timezone || config.timezone);
  return db.getInteractionEvents(userId, 1000).filter((event) => {
    if (event.type !== 'proactive') return false;
    try { return getZonedParts(event.created_at, preferences.timezone || config.timezone).dateKey === parts.dateKey; }
    catch (e) { return false; }
  }).length;
}

function lastProactive(userId) {
  return db.getInteractionEvents(userId, 1000).find((event) => event.type === 'proactive') || null;
}

function cooldownHours() {
  try {
    const settings = require('./settings');
    const value = Number(settings.get('proactiveCooldownHours'));
    return Number.isFinite(value) && value >= 0 ? value : 24;
  } catch (e) { return 24; }
}

function proactiveContinuationEnabled() {
  try {
    const settings = require('./settings');
    return settings.isProactiveContinuationEnabled
      ? settings.isProactiveContinuationEnabled()
      : settings.get('continuationEnabled') !== false;
  } catch (e) { return true; }
}

function canInitiate(userOrId, now = new Date()) {
  const user = typeof userOrId === 'object' ? userOrId : db.getUserById(userOrId);
  if (!user || user.status !== 'APPROVED') return { ok: false, reason: 'USER_NOT_APPROVED' };
  // LAYAN 3.1: owner switch for proactive follow-ups (continuationEnabled).
  if (!proactiveContinuationEnabled()) return { ok: false, reason: 'CONTINUATION_DISABLED' };
  const preferences = db.getInitiativePreferences(user.id);
  if (!preferences) return { ok: false, reason: 'NO_PREFERENCES' };
  if (!preferences.enabled || !preferences.proactive_consent) return { ok: false, reason: 'CONSENT_REQUIRED' };
  if (!isAllowedDay(preferences, now)) return { ok: false, reason: 'DAY_NOT_ALLOWED' };
  if (isQuietHour(preferences, now)) return { ok: false, reason: 'QUIET_HOURS' };
  if (proactiveCount(user.id, preferences, now) >= preferences.max_per_day) return { ok: false, reason: 'DAILY_LIMIT' };
  if (db.getUnansweredMessages(user.id, 1).length) return { ok: false, reason: 'UNANSWERED_MESSAGE' };
  // LAYAN 3.1: minimum gap between proactive messages for the same person.
  // Absence is never turned into repeated "وينك / وين رحت" nudges: at most
  // one topic-based proposal per cooldown window (default 24h).
  const hours = cooldownHours();
  if (hours > 0) {
    const last = lastProactive(user.id);
    if (last) {
      const lastTime = Date.parse(last.created_at);
      if (Number.isFinite(lastTime) && now.getTime() - lastTime < hours * 60 * 60 * 1000) {
        return { ok: false, reason: 'COOLDOWN' };
      }
    }
  }
  return { ok: true, user, preferences };
}

function topicForUser(userId, preferences) {
  const topics = db.getOpenTopics(userId, 20);
  const preferred = new Set((preferences.preferred_topics || []).map(String));
  const suitable = preferred.size ? topics.filter((topic) => preferred.has(topic.title) || preferred.has(topic.topic_key)) : topics;
  if (suitable.length) return suitable[0];
  // A declared interest is a safe fallback; never invent a new personal topic.
  const memories = db.getActiveMemories(userId, 100).filter((memory) => ['interest', 'project'].includes(memory.category));
  if (memories.length) return { topic_key: memories[0].category, title: memories[0].content };
  return null;
}

function proposalText(topic, parts) {
  if (!topic) return null;
  if (parts.hour >= 5 && parts.hour < 12 && /صباح|تحية/i.test(topic.title || '')) return `صباح الخير هل نبدأ يومك؟`;
  // LAYAN 3.1: natural Iraqi phrasing, topic-based only — never "وينك؟" /
  // "وين رحت؟" nudges, and never when there is no suitable open topic
  // (buildProposal already returns NO_SUITABLE_TOPIC in that case).
  return `نكمل موضوع ${topic.title}؟`;
}

function buildProposal(userOrId, now = new Date()) {
  const eligibility = canInitiate(userOrId, now);
  if (!eligibility.ok) return eligibility;
  const { user, preferences } = eligibility;
  const topic = topicForUser(user.id, preferences);
  if (!topic) return { ok: false, reason: 'NO_SUITABLE_TOPIC' };
  const parts = getZonedParts(now, preferences.timezone || config.timezone);
  const text = proposalText(topic, parts);
  if (!text) return { ok: false, reason: 'NO_SUITABLE_TOPIC' };
  const previous = lastProactive(user.id);
  if (previous && previous.metadata && previous.metadata.proposalText === text) {
    try {
      const previousTime = new Date(previous.created_at).getTime();
      if (Number.isFinite(previousTime) && now.getTime() - previousTime < 24 * 60 * 60 * 1000) {
        return { ok: false, reason: 'REPETITION_PREVENTED' };
      }
    } catch (e) { /* invalid historical timestamp is not a reason to repeat */ }
  }
  return { ok: true, user, preferences, topic, text, time: parts };
}

async function sendProposal(proposal, send, now = new Date()) {
  if (!send) throw new Error('Sender is required');
  const text = require('./personality').normalizeReplyPunctuation(proposal.text);
  await send(proposal.user.telegram_id, text);
  db.recordProactiveMessage(proposal.user.id, proposal.taskId || null, now.toISOString(), {
    proposalText: text, topicKey: proposal.topic && (proposal.topic.topic_key || proposal.topic.topicKey),
  });
  db.updateUserField(proposal.user.telegram_id, 'last_topic', proposal.topic.title);
}

async function processDueTasks(now = new Date(), send) {
  const tasks = db.getScheduledTasks(null, 1000).filter((task) => task.status === 'pending' && Date.parse(task.scheduled_for) <= now.getTime());
  const results = [];
  for (const task of tasks) {
    try {
      const payload = task.payload_json ? JSON.parse(task.payload_json) : {};
      const proposal = buildProposal(task.user_id, now);
      if (!proposal.ok) {
        db.updateScheduledTask(task.id, { status: 'skipped' });
        results.push({ taskId: task.id, ok: false, reason: proposal.reason });
        continue;
      }
      const text = payload.text || proposal.text;
      await sendProposal({ ...proposal, text, taskId: task.id }, send, now);
      db.updateScheduledTask(task.id, { status: 'completed' });
      results.push({ taskId: task.id, ok: true });
    } catch (e) {
      logger.error('scheduler', `فشل تنفيذ المهمة ${task.id}: ${e.message}`);
      db.updateScheduledTask(task.id, { status: 'error' });
      results.push({ taskId: task.id, ok: false, reason: 'SEND_FAILED' });
    }
  }
  return results;
}

async function tick(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const send = options.send || ((telegramId, text) => require('./layan').sendMessage(telegramId, text));
  const results = [];
  try {
    const users = db.listUsers(1000).filter((user) => user.status === 'APPROVED');
    for (const user of users) {
      const proposal = buildProposal(user, now);
      if (!proposal.ok) continue;
      try {
        await sendProposal(proposal, send, now);
        results.push({ userId: user.id, ok: true });
      } catch (e) {
        logger.error('scheduler', `تعذر إرسال المبادرة للمستخدم ${user.id}: ${e.message}`);
        results.push({ userId: user.id, ok: false, reason: 'SEND_FAILED' });
      }
    }
    results.push(...await processDueTasks(now, send));
  } catch (e) {
    logger.error('scheduler', `خطأ في المجدول: ${e.message}`);
  }
  return results;
}

function startScheduler() {
  if (timer) return;
  tick().catch((e) => logger.error('scheduler', e.message));
  timer = setInterval(() => { tick().catch((e) => logger.error('scheduler', e.message)); }, 60 * 60 * 1000);
  logger.info('scheduler', 'المجدول يعمل مع موافقة وساعات هدوء');
}

function stopScheduler() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  startScheduler, stopScheduler, tick, isQuietHour, getZonedParts, isAllowedDay,
  canInitiate, buildProposal, processDueTasks, proactiveCount,
};
