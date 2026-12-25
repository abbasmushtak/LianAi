'use strict';
/**
 * LAYAN 2.0 — Telegram typing manager.
 *
 * Two adapters:
 *  - GramJS user account (Layan): Api.messages.SetTyping with actionTyping.
 *  - Bot API (admin bot): sendChatAction('typing').
 * Refreshes typing status during long operations and always cleans up.
 */
const configLoader = require('../configLoader');
const settings = require('../settings');
const logger = require('../logger');

function typingEnabled() {
  const b = configLoader.get('response-behavior') || {};
  if (configLoader.isFeatureEnabled('typingIndicator') === false) return false;
  if (b.typingEnabled === false) return false;
  // LAYAN 3.0: owner toggle from the admin panel.
  return settings.get('typingEnabled') !== false;
}

/**
 * Start a typing session for a chat. `sendTyping(chatId)` must be supplied
 * by the caller (GramJS SetTyping or Bot API sendChatAction). Returns a
 * handle with stop(); refreshes automatically until stopped.
 */
function startTyping(sendTyping, chatId) {
  if (!typingEnabled() || typeof sendTyping !== 'function') {
    return { stop: () => {}, active: false };
  }
  let active = true;
  let timer = null;
  const refreshMs = Number(settings.get('typingRefreshMs'))
    || Number((configLoader.get('response-behavior') || {}).typingRefreshMs)
    || 4000;

  const tick = async () => {
    if (!active) return;
    try { await sendTyping(chatId); } catch (e) {
      // Typing is cosmetic; never let it break processing.
      logger.debug('typing', `تعذر إرسال حالة الكتابة: ${e && e.message ? e.message : e}`);
    }
  };

  tick();
  timer = setInterval(tick, refreshMs);
  if (timer.unref) timer.unref();

  return {
    active: true,
    stop() {
      active = false;
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}

/** GramJS adapter factory for the Layan user account. */
function gramJsTypingAdapter(client, Api) {
  return async (chatId) => {
    if (!client) return;
    await client.invoke(new Api.messages.SetTyping({
      peer: chatId,
      action: new Api.SendMessageTypingAction(),
    }));
  };
}

/** Bot API adapter factory (telegraf ctx.telegram). */
function botApiTypingAdapter(telegram, chatId) {
  return async (targetChatId) => {
    if (!telegram) return;
    await telegram.sendChatAction(targetChatId ?? chatId, 'typing');
  };
}

module.exports = { typingEnabled, startTyping, gramJsTypingAdapter, botApiTypingAdapter };
