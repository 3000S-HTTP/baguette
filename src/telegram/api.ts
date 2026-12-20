import type { Budget } from '../core/budget.js';
import { logEvent, safeErrorText } from '../core/redact.js';

/** Minimal Telegram Bot API client. Every call charges one subrequest to the invocation Budget. */

export type TelegramButton = { text: string; callback_data?: string; url?: string };
export type InlineKeyboard = { inline_keyboard: TelegramButton[][] };

export type TelegramMessage = {
  message_id: number;
  chat: { id: number | string };
  text?: string;
  from?: { id: number };
};

export type TelegramPhotoSize = {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
};

export type TelegramFileRef = {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  width?: number;
  height?: number;
  duration?: number;
  title?: string;
  performer?: string;
};

export type TelegramIncomingMessage = {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number | string; type: string };
  date: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramFileRef;
  video?: TelegramFileRef;
  audio?: TelegramFileRef;
  voice?: TelegramFileRef;
  video_note?: TelegramFileRef;
  animation?: TelegramFileRef;
  sticker?: TelegramFileRef;
  media_group_id?: string;
  reply_to_message?: { message_id: number; from?: TelegramUser };
  is_topic_message?: boolean;
};

export type TelegramCallbackQuery = {
  id: string;
  from: { id: number; first_name?: string; language_code?: string };
  message?: { message_id: number; chat: { id: number | string }; text?: string };
  data?: string;
};

export type TelegramUser = { id: number; is_bot?: boolean; first_name?: string; language_code?: string };

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramIncomingMessage;
  callback_query?: TelegramCallbackQuery;
  edited_message?: unknown;
};

export class TelegramError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    public readonly retryable = false,
    public readonly description = '',
    public readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

export type SendOptions = {
  replyMarkup?: InlineKeyboard;
  replyToMessageId?: number;
  disablePreview?: boolean;
  forceReply?: boolean;
};

export class TelegramApi {
  constructor(
    private readonly config: { botToken: string; apiBase: string },
    private readonly budget: Budget | null = null,
  ) {}

  private secrets(): Array<string | null | undefined> {
    return [this.config.botToken];
  }

  private async call<T>(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    this.budget?.spend(1, `telegram.${method}`);
    const url = `${this.config.apiBase}/bot${this.config.botToken}/${method}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new TelegramError(`Telegram ${method} network error: ${safeErrorText(error, this.secrets(), 200)}`, null, true);
    }
    let data: any = null;
    try {
      data = await response.json();
    } catch {
      throw new TelegramError(`Telegram ${method} returned non-JSON (HTTP ${response.status}).`, response.status, response.status >= 500);
    }
    if (!data || data.ok !== true) {
      const code = typeof data?.error_code === 'number' ? data.error_code : response.status;
      const description = String(data?.description ?? `HTTP ${response.status}`);
      const retryAfter = typeof data?.parameters?.retry_after === 'number' ? data.parameters.retry_after : undefined;
      throw new TelegramError(
        `Telegram ${method} failed (${code}): ${safeErrorText(description, this.secrets(), 300)}`,
        code,
        code === 429 || code >= 500,
        description,
        retryAfter,
      );
    }
    void logEvent; // logging of Telegram calls is intentionally silent (no chat ids / text)
    return data.result as T;
  }

  async sendMessage(chatId: number | string, html: string, opts: SendOptions = {}): Promise<TelegramMessage> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: opts.disablePreview ?? true },
    };
    if (opts.replyMarkup) params.reply_markup = opts.replyMarkup;
    if (opts.replyToMessageId) params.reply_to_message_id = opts.replyToMessageId;
    if (opts.forceReply) params.reply_markup = { force_reply: true, selective: true };
    return this.call<TelegramMessage>('sendMessage', params);
  }

  /** Sends plain text without parse_mode (fallback and a few flows). */
  async sendPlain(chatId: number | string, text: string, opts: SendOptions = {}): Promise<TelegramMessage> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: opts.disablePreview ?? true },
    };
    if (opts.replyMarkup) params.reply_markup = opts.replyMarkup;
    if (opts.replyToMessageId) params.reply_to_message_id = opts.replyToMessageId;
    if (opts.forceReply) params.reply_markup = { force_reply: true, selective: true };
    return this.call<TelegramMessage>('sendMessage', params);
  }

  /** Edits a message's HTML text. Returns false when Telegram reports "message is not modified". */
  async editMessageText(chatId: number | string, messageId: number, html: string, opts: SendOptions = {}): Promise<boolean> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: opts.disablePreview ?? true },
    };
    if (opts.replyMarkup) params.reply_markup = opts.replyMarkup;
    try {
      await this.call('editMessageText', params);
      return true;
    } catch (error) {
      if (error instanceof TelegramError && /message is not modified/i.test(error.description)) return true;
      throw error;
    }
  }

  /** Edits a message with plain text (no parse_mode); used as fallback when HTML parsing fails. */
  async editPlain(chatId: number | string, messageId: number, text: string, opts: SendOptions = {}): Promise<boolean> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      link_preview_options: { is_disabled: opts.disablePreview ?? true },
    };
    if (opts.replyMarkup) params.reply_markup = opts.replyMarkup;
    try {
      await this.call('editMessageText', params);
      return true;
    } catch (error) {
      if (error instanceof TelegramError && /message is not modified/i.test(error.description)) return true;
      throw error;
    }
  }

  async deleteMessage(chatId: number | string, messageId: number): Promise<boolean> {
    try {
      await this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
      return true;
    } catch {
      return false;
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false): Promise<boolean> {
    try {
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 190) } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendChatAction(chatId: number | string, action = 'typing'): Promise<boolean> {
    try {
      await this.call('sendChatAction', { chat_id: chatId, action });
      return true;
    } catch {
      return false;
    }
  }

  /** Resolves a Telegram file_id to a downloadable file_path via getFile. */
  async getFile(fileId: string): Promise<{ file_id: string; file_size?: number; file_path?: string }> {
    return this.call<{ file_id: string; file_size?: number; file_path?: string }>('getFile', { file_id: fileId }, 15_000);
  }

  /** Downloads a file from Telegram's file endpoint (one subrequest). Never includes the bot token in errors. */
  async downloadFile(filePath: string, timeoutMs = 30_000): Promise<Uint8Array> {
    this.budget?.spend(1, 'telegram.downloadFile');
    const cleanPath = String(filePath ?? '').replace(/^\/+/, '');
    if (!cleanPath || cleanPath.includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(cleanPath)) {
      throw new TelegramError('Telegram returned an invalid file path.', null, false);
    }
    const url = `${this.config.apiBase}/file/bot${this.config.botToken}/${cleanPath}`;
    let response: Response;
    try {
      response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new TelegramError(`Telegram file download network error: ${safeErrorText(error, this.secrets(), 200)}`, null, true);
    }
    if (!response.ok) {
      throw new TelegramError(
        `Telegram file download failed (HTTP ${response.status}).`,
        response.status,
        response.status === 429 || response.status >= 500,
      );
    }
    try {
      const buf = await response.arrayBuffer();
      return new Uint8Array(buf);
    } catch {
      throw new TelegramError('Telegram closed the connection while downloading the file.', null, true);
    }
  }

  private async parseMultipartResult(method: string, response: Response): Promise<TelegramMessage> {
    let data: any = null;
    try {
      data = await response.json();
    } catch {
      throw new TelegramError(`Telegram ${method} returned non-JSON (HTTP ${response.status}).`, response.status, response.status >= 500);
    }
    if (!data || data.ok !== true) {
      const code = typeof data?.error_code === 'number' ? data.error_code : response.status;
      const description = String(data?.description ?? `HTTP ${response.status}`);
      throw new TelegramError(
        `Telegram ${method} failed (${code}): ${safeErrorText(description, this.secrets(), 300)}`,
        code,
        code === 429 || code >= 500,
        description,
      );
    }
    return data.result as TelegramMessage;
  }

  /** Sends text as a UTF-8 Telegram document (multipart/form-data). */
  async sendDocument(
    chatId: number | string,
    filename: string,
    content: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<TelegramMessage> {
    this.budget?.spend(1, 'telegram.sendDocument');
    const url = `${this.config.apiBase}/bot${this.config.botToken}/sendDocument`;
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (replyToMessageId) form.append('reply_to_message_id', String(replyToMessageId));
    if (caption) {
      form.append('caption', caption.slice(0, 900));
      form.append('parse_mode', 'HTML');
    }
    const safeName = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'file.txt';
    form.append('document', new Blob([content], { type: 'text/plain; charset=utf-8' }), safeName);
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new TelegramError(`Telegram sendDocument network error: ${safeErrorText(error, this.secrets(), 200)}`, null, true);
    }
    return this.parseMultipartResult('sendDocument', response);
  }

  /** Sends stored binary media using the appropriate Telegram send method (photo/video/audio/voice/document/...). */
  async sendMedia(
    chatId: number | string,
    kind: string,
    filename: string,
    bytes: Uint8Array,
    mime = 'application/octet-stream',
    caption?: string,
    replyToMessageId?: number,
  ): Promise<TelegramMessage> {
    const map: Record<string, { method: string; field: string }> = {
      photo: { method: 'sendPhoto', field: 'photo' },
      video: { method: 'sendVideo', field: 'video' },
      audio: { method: 'sendAudio', field: 'audio' },
      voice: { method: 'sendVoice', field: 'voice' },
      animation: { method: 'sendAnimation', field: 'animation' },
      video_note: { method: 'sendVideoNote', field: 'video_note' },
      sticker: { method: 'sendSticker', field: 'sticker' },
      document: { method: 'sendDocument', field: 'document' },
    };
    const selected = map[kind] ?? map.document!;
    this.budget?.spend(1, `telegram.${selected.method}`);
    const url = `${this.config.apiBase}/bot${this.config.botToken}/${selected.method}`;
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (replyToMessageId) form.append('reply_to_message_id', String(replyToMessageId));
    const canCaption = kind !== 'sticker' && kind !== 'video_note';
    if (caption && canCaption) {
      form.append('caption', caption.slice(0, 900));
      form.append('parse_mode', 'HTML');
    }
    const safeName = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'file.bin';
    const safeMime = String(mime || 'application/octet-stream').slice(0, 100);
    form.append(selected.field, new Blob([bytes as unknown as BlobPart], { type: safeMime }), safeName);
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new TelegramError(`Telegram ${selected.method} network error: ${safeErrorText(error, this.secrets(), 200)}`, null, true);
    }
    return this.parseMultipartResult(selected.method, response);
  }
}
