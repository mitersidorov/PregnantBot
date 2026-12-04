import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { HttpService } from '../../common/http/http.service';

export interface TelegramDocument {
  bytes: Buffer;
  fileName: string;
  contentType: string;
}

export class TelegramAttachmentTooLargeError extends Error {}

@Injectable()
export class TelegramNotificationService {
  constructor(private readonly http: HttpService) {}

  async sendMessage(chatId: string, text: string): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) throw new ServiceUnavailableException('Telegram notifications are not configured.');
    const baseUrl = (process.env.TELEGRAM_API_BASE_URL?.trim() || 'https://api.telegram.org').replace(/\/+$/, '');
    try {
      const response = await this.http.post<{ ok?: boolean }>(`${baseUrl}/bot${token}/sendMessage`, {
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      });
      if (isTelegramChatUnavailable(response.data)) throw chatUnavailable();
      if (!response.data?.ok) throw new ServiceUnavailableException('Telegram rejected the notification.');
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (isTelegramChatUnavailable(error)) throw chatUnavailable();
      throw new ServiceUnavailableException('Telegram message delivery failed.');
    }
  }

  async sendDocument(chatId: string, document: TelegramDocument): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) throw new ServiceUnavailableException('Telegram notifications are not configured.');
    const baseUrl = (process.env.TELEGRAM_API_BASE_URL?.trim() || 'https://api.telegram.org').replace(/\/+$/, '');
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append(
      'document',
      new Blob([new Uint8Array(document.bytes)], { type: document.contentType }),
      document.fileName,
    );

    try {
      const response = await this.http.postMultipart<{
        ok?: boolean;
        error_code?: number;
        description?: string;
      }>(`${baseUrl}/bot${token}/sendDocument`, form);
      if (isTelegramAttachmentTooLarge(response.data)) throw new TelegramAttachmentTooLargeError();
      if (isTelegramChatUnavailable(response.data)) {
        throw new ConflictException({
          message: 'The Telegram bot cannot send a private message to this chat. Open the bot chat and press Start.',
          errorCode: 'TELEGRAM_CHAT_UNAVAILABLE',
        });
      }
      if (!response.data?.ok) throw new ServiceUnavailableException('Telegram rejected the document.');
    } catch (error) {
      if (error instanceof TelegramAttachmentTooLargeError || error instanceof ConflictException) throw error;
      if (isTelegramAttachmentTooLarge(error)) throw new TelegramAttachmentTooLargeError();
      throw new ServiceUnavailableException('Telegram document delivery failed.');
    }
  }

  async setWebhook(url: string, secretToken: string): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) throw new ServiceUnavailableException('Telegram webhook registration is not configured.');
    const baseUrl = (process.env.TELEGRAM_API_BASE_URL?.trim() || 'https://api.telegram.org').replace(/\/+$/, '');
    const response = await this.http.post<{ ok?: boolean }>(`${baseUrl}/bot${token}/setWebhook`, {
      url,
      secret_token: secretToken,
      allowed_updates: ['message'],
      drop_pending_updates: false,
    });
    if (!response.data?.ok) throw new ServiceUnavailableException('Telegram rejected webhook registration.');
  }
}

function isTelegramAttachmentTooLarge(value: unknown): boolean {
  const data = value as { status?: unknown; data?: unknown; description?: unknown };
  const payload = (data?.data ?? value) as { error_code?: unknown; description?: unknown };
  const description = typeof payload?.description === 'string' ? payload.description.toLowerCase() : '';
  return (
    payload?.error_code === 413 ||
    (typeof data?.status === 'number' && data.status === 413) ||
    description.includes('file is too big') ||
    description.includes('file is too large')
  );
}

function isTelegramChatUnavailable(value: unknown): boolean {
  const error = value as { data?: unknown };
  const payload = (error?.data ?? value) as { description?: unknown };
  const description = typeof payload?.description === 'string' ? payload.description.toLowerCase() : '';
  return (
    description.includes('chat not found') ||
    description.includes('bot was blocked') ||
    description.includes('user is deactivated') ||
    description.includes('have no rights to send a message')
  );
}

function chatUnavailable(): ConflictException {
  return new ConflictException({
    message: 'The Telegram bot cannot send a private message to this chat. Open the bot chat and press Start.',
    errorCode: 'TELEGRAM_CHAT_UNAVAILABLE',
  });
}
