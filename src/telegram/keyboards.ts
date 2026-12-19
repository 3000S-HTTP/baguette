import type { InlineKeyboard, TelegramButton } from './api.js';
import { t, type Lang } from './i18n.js';

/** Inline keyboard builders. Every callback_data stays well under Telegram's 64-byte limit. */

function btn(text: string, data: string): TelegramButton {
  return { text, callback_data: data };
}

/** Main menu attached to /start, /help and the quick-action bar. */
export function quickKeyboard(lang: Lang): InlineKeyboard {
  return {
    inline_keyboard: [
      [btn(t(lang, 'btn.new_chat'), 'qa:new'), btn(t(lang, 'btn.model'), 'qa:model')],
      [btn(t(lang, 'btn.providers'), 'qa:providers'), btn(t(lang, 'btn.agent'), 'qa:agent')],
      [btn(t(lang, 'btn.skills'), 'qa:skills'), btn(t(lang, 'btn.tools'), 'qa:tools')],
      [btn(t(lang, 'btn.projects'), 'qa:projects'), btn(t(lang, 'btn.sessions'), 'qa:sessions')],
      [btn(t(lang, 'btn.memory'), 'qa:memory'), btn(t(lang, 'btn.status'), 'qa:status')],
      [btn(t(lang, 'btn.settings'), 'qa:settings'), btn(t(lang, 'btn.help'), 'qa:help')],
    ],
  };
}

/** Keyboard for a text-input prompt: optional Skip + Cancel. */
export function promptKeyboard(lang: Lang, withSkip: boolean): InlineKeyboard {
  const row: TelegramButton[] = [];
  if (withSkip) row.push(btn(t(lang, 'btn.skip'), 'fl:skip'));
  row.push(btn(t(lang, 'btn.cancel'), 'fl:abort'));
  return { inline_keyboard: [row] };
}

export function closeKeyboard(lang: Lang): InlineKeyboard {
  return { inline_keyboard: [[btn(t(lang, 'btn.close'), 'qa:close')]] };
}

/** Two-option confirm keyboard: confirm callback + "no" callback. */
export function confirmKeyboard(lang: Lang, confirmText: string, confirmData: string, cancelData = 'nop'): InlineKeyboard {
  return {
    inline_keyboard: [[btn(confirmText, confirmData), btn(t(lang, 'btn.cancel'), cancelData)]],
  };
}

export function cancelOnlyKeyboard(lang: Lang, cancelData = 'nop'): InlineKeyboard {
  return { inline_keyboard: [[btn(t(lang, 'btn.cancel'), cancelData)]] };
}

export { btn };
