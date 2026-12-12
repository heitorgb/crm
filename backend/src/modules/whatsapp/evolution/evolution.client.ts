import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../../../common/errors/app.exception.js';
import type { Env } from '../../../config/env.validation.js';
import { PlatformSettingsService } from '../../platform-settings/platform-settings.service.js';

export class EvolutionUnavailableError extends AppException {
  constructor(message = 'Evolution API is not configured') {
    super('EVOLUTION_UNAVAILABLE', message, 503);
  }
}

export class EvolutionRequestError extends AppException {
  /** Reason given by the provider (sanitized), for logs only; never sent to clients. */
  readonly providerMessage: string | null;

  constructor(
    message = 'Evolution API request failed',
    readonly httpStatus?: number,
    options?: { cause?: unknown; providerMessage?: string | null },
  ) {
    super('EVOLUTION_REQUEST_FAILED', message, 502);
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
    this.providerMessage = options?.providerMessage ?? null;
  }
}

export type EvolutionConnectionStateKind = 'confirmed' | 'unknown' | 'invalid' | 'not_found';

export interface EvolutionConnectionState {
  instance: string;
  state: string;
  kind: EvolutionConnectionStateKind;
}

export interface EvolutionInstanceSummary {
  id?: string;
  name: string;
  state: string | null;
  ownerJid: string | null;
}

export interface EvolutionWebhookConfig {
  enabled: boolean;
  url: string;
  events: string[];
  base64: boolean;
  byEvents: boolean;
}

export interface EvolutionHistoryMessagesQuery {
  from: Date;
  to: Date;
  page: number;
  limit: number;
}

export interface EvolutionHistoryMessagesPage {
  total: number;
  pages: number;
  records: Record<string, unknown>[];
}

export interface EvolutionSendResult {
  externalMessageId?: string;
  raw: unknown;
}

export type EvolutionMediaType = 'image' | 'video' | 'document' | 'audio';

export interface EvolutionSendMediaInput {
  number: string;
  mediatype: EvolutionMediaType;
  media: string;
  fileName?: string;
  caption?: string;
  mimetype?: string;
  quoted?: EvolutionQuotedMessage;
}

export interface EvolutionQuotedMessage {
  key: { id: string; remoteJid: string; fromMe: boolean; participant?: string };
  message: Record<string, unknown>;
}

export interface EvolutionMediaMessageKey {
  id: string;
  remoteJid: string;
  fromMe?: boolean;
}

export interface EvolutionUpdateMessageInput {
  number: string;
  key: { id: string; remoteJid: string; fromMe: boolean };
  text: string;
}

export interface EvolutionMediaContent {
  base64: string;
  mimeType: string | null;
  fileName: string | null;
  caption: string | null;
  size: number | null;
}

export interface EvolutionGroupInfo {
  groupJid: string;
  subject: string | null;
  pictureUrl: string | null;
  size: number | null;
}

export interface EvolutionContact {
  jid: string;
  name: string | null;
  avatarUrl: string | null;
}

const KNOWN_CONNECTION_STATES = new Set([
  'open',
  'connected',
  'connecting',
  'close',
  'disconnected',
  'refused',
  'error',
]);

@Injectable()
export class EvolutionClient {
  private readonly logger = new Logger(EvolutionClient.name);
  private readonly baseUrl?: string;
  private readonly apiKey?: string;
  private readonly requestTimeoutMs: number;

  constructor(
    config: ConfigService<Env, true>,
    private readonly platformSettings: PlatformSettingsService,
  ) {
    this.baseUrl = trimTrailingSlash(config.get('EVOLUTION_API_BASE_URL') ?? '');
    this.apiKey = config.get('EVOLUTION_API_KEY');
    this.requestTimeoutMs = config.get('EVOLUTION_REQUEST_TIMEOUT_MS') ?? 20_000;
  }

  get configured(): boolean {
    return Boolean(this.baseUrl && this.apiKey);
  }

  /**
   * Reads the current session state. The parser deliberately distinguishes a
   * valid state, an unknown/unrecognized state, an invalid body and a missing
   * instance: only `confirmed` is evidence, the others are inconclusive.
   */
  async getConnectionState(instanceName: string): Promise<EvolutionConnectionState> {
    let response: unknown;
    try {
      response = await this.request(
        'GET',
        `/instance/connectionState/${encodeURIComponent(instanceName)}`,
      );
    } catch (error) {
      if (error instanceof EvolutionRequestError && error.httpStatus === 404) {
        return { instance: instanceName, state: 'unknown', kind: 'not_found' };
      }
      throw error;
    }

    if (!isRecord(response)) {
      return { instance: instanceName, state: 'unknown', kind: 'invalid' };
    }

    const instance = isRecord(response.instance) ? response.instance : null;
    const rawState = readString(instance?.state) ?? readString(response.state);
    const resolvedName =
      readString(instance?.instanceName) ?? readString(response.instanceName) ?? instanceName;

    if (!rawState) {
      return { instance: resolvedName, state: 'unknown', kind: 'invalid' };
    }

    const state = rawState.toLowerCase();
    if (KNOWN_CONNECTION_STATES.has(state)) {
      return { instance: resolvedName, state, kind: 'confirmed' };
    }

    return { instance: resolvedName, state, kind: 'unknown' };
  }

  async createInstance(instanceName: string, webhook?: EvolutionWebhookConfig): Promise<unknown> {
    return this.request('POST', '/instance/create', {
      instanceName,
      qrcode: true,
      integration: 'WHATSAPP-BAILEYS',
      ...(webhook ? { webhook } : {}),
    });
  }

  async connect(instanceName: string): Promise<unknown> {
    return this.request('GET', `/instance/connect/${encodeURIComponent(instanceName)}`);
  }

  async disconnect(instanceName: string): Promise<unknown> {
    return this.request('DELETE', `/instance/logout/${encodeURIComponent(instanceName)}`);
  }

  async deleteInstance(instanceName: string): Promise<unknown> {
    return this.request('DELETE', `/instance/delete/${encodeURIComponent(instanceName)}`);
  }

  async findMessages(
    instanceName: string,
    query: EvolutionHistoryMessagesQuery,
  ): Promise<EvolutionHistoryMessagesPage> {
    const raw = await this.request(
      'POST',
      `/chat/findMessages/${encodeURIComponent(instanceName)}`,
      {
        where: {
          messageTimestamp: {
            gte: query.from.toISOString(),
            lte: query.to.toISOString(),
          },
        },
        page: query.page,
        offset: query.limit,
      },
    );

    const data = isRecord(raw) && isRecord(raw.messages) ? raw.messages : null;
    const records = data && Array.isArray(data.records) ? data.records.filter(isRecord) : [];

    return {
      total: data && typeof data.total === 'number' ? data.total : records.length,
      pages: data && typeof data.pages === 'number' ? data.pages : 1,
      records,
    };
  }

  async instanceExists(instanceName: string): Promise<boolean> {
    const raw = await this.request('GET', '/instance/fetchInstances');
    const list = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.data)
        ? raw.data
        : [];

    return list.some(
      (entry) =>
        isRecord(entry) &&
        (entry.name === instanceName || entry.instanceName === instanceName),
    );
  }

  /**
   * Instances known by the provider with their session owner. Evolution v2
   * returns flat records (`name`, `connectionStatus`, `ownerJid`); v1 wrapped
   * them in `instance` (`instanceName`, `status`, `owner`).
   */
  async fetchInstances(instanceName?: string): Promise<EvolutionInstanceSummary[]> {
    const query = instanceName ? `?${new URLSearchParams({ instanceName })}` : '';
    const raw = await this.request('GET', `/instance/fetchInstances${query}`);
    const list = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.data)
        ? raw.data
        : [];

    return list.filter(isRecord).flatMap((entry) => {
      const record = isRecord(entry.instance) ? { ...entry, ...entry.instance } : entry;
      const name = readString(record.name) ?? readString(record.instanceName);
      const id = readString(record.instanceId) ?? readString(record.id);
      if (!name) {
        return [];
      }
      return [
        {
          ...(id ? { id } : {}),
          name,
          state: readString(record.connectionStatus) ?? readString(record.status),
          ownerJid: readString(record.ownerJid) ?? readString(record.owner),
        },
      ];
    });
  }

  async setWebhook(instanceName: string, url: string, events: string[]): Promise<unknown> {
    return this.request('POST', `/webhook/set/${encodeURIComponent(instanceName)}`, {
      webhook: { enabled: true, url, events, base64: false, byEvents: false },
    });
  }

  async sendText(
    instanceName: string,
    number: string,
    text: string,
    quoted?: EvolutionQuotedMessage,
    options?: { linkPreview?: boolean },
  ): Promise<EvolutionSendResult> {
    const linkPreviewsEnabled = await this.platformSettings.isLinkPreviewsEnabled();
    const linkPreview = linkPreviewsEnabled ? options?.linkPreview : false;

    const raw = await this.request(
      'POST',
      `/message/sendText/${encodeURIComponent(instanceName)}`,
      {
        number,
        text,
        ...(quoted ? { quoted } : {}),
        ...(linkPreview !== undefined ? { linkPreview } : {}),
      },
    );

    return { externalMessageId: extractMessageId(raw), raw };
  }

  async sendWhatsAppAudio(
    instanceName: string,
    input: { number: string; audio: string },
  ): Promise<EvolutionSendResult> {
    const raw = await this.request(
      'POST',
      `/message/sendWhatsAppAudio/${encodeURIComponent(instanceName)}`,
      { number: input.number, audio: input.audio },
    );

    return { externalMessageId: extractMessageId(raw), raw };
  }

  /**
   * Edits an already sent message through Evolution's `chat/updateMessage`
   * endpoint (Evolution v2.x). The provider resolves the original message by the
   * supplied key, so the whole key and the destination number are mandatory. The
   * provider only supports text bodies and image/video captions.
   */
  async updateMessage(
    instanceName: string,
    input: EvolutionUpdateMessageInput,
  ): Promise<unknown> {
    return this.request('POST', `/chat/updateMessage/${encodeURIComponent(instanceName)}`, {
      number: input.number,
      key: {
        id: input.key.id,
        remoteJid: input.key.remoteJid,
        fromMe: input.key.fromMe,
      },
      text: input.text,
    });
  }

  async deleteMessageForEveryone(
    instanceName: string,
    key: { id: string; remoteJid: string; fromMe: boolean },
  ): Promise<void> {
    await this.request(
      'DELETE',
      `/chat/deleteMessageForEveryone/${encodeURIComponent(instanceName)}`,
      key,
    );
  }

  async markMessagesAsRead(
    instanceName: string,
    keys: { id: string; remoteJid: string }[],
  ): Promise<void> {
    await this.request('POST', `/chat/markMessageAsRead/${encodeURIComponent(instanceName)}`, {
      readMessages: keys.map((key) => ({ ...key, fromMe: false })),
    });
  }

  async sendMedia(
    instanceName: string,
    input: EvolutionSendMediaInput,
  ): Promise<EvolutionSendResult> {
    const raw = await this.request('POST', `/message/sendMedia/${encodeURIComponent(instanceName)}`, {
      number: input.number,
      mediatype: input.mediatype,
      media: input.media,
      ...(input.fileName ? { fileName: input.fileName } : {}),
      ...(input.caption ? { caption: input.caption } : {}),
      ...(input.mimetype ? { mimetype: input.mimetype } : {}),
      ...(input.quoted ? { quoted: input.quoted } : {}),
    });

    return { externalMessageId: extractMessageId(raw), raw };
  }

  async getBase64FromMediaMessage(
    instanceName: string,
    key: EvolutionMediaMessageKey,
  ): Promise<EvolutionMediaContent> {
    const raw = await this.request(
      'POST',
      `/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`,
      {
        message: {
          key: { id: key.id, remoteJid: key.remoteJid, fromMe: key.fromMe ?? false },
        },
      },
    );

    const record = isRecord(raw) ? raw : {};
    const base64 = readString(record.base64);
    if (!base64) {
      throw new EvolutionRequestError('Media content not available for this message');
    }

    const size = isRecord(record) && typeof record.size === 'number' ? record.size : null;

    return {
      base64,
      mimeType: readString(record.mimetype) ?? readString(record.mimeType),
      fileName: readString(record.fileName),
      caption: readString(record.caption),
      size,
    };
  }

  async findGroupInfos(instanceName: string, groupJid: string): Promise<EvolutionGroupInfo | null> {
    const raw = await this.request(
      'GET',
      `/group/findGroupInfos/${encodeURIComponent(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`,
    );

    if (!isRecord(raw)) {
      return null;
    }

    const subject = readString(raw.subject) ?? readString(raw.name);
    const pictureUrl =
      readString(raw.pictureUrl) ?? readString(raw.profilePictureUrl) ?? readString(raw.avatar);
    const size = typeof raw.size === 'number' ? raw.size : null;

    return {
      groupJid: readString(raw.id) ?? readString(raw.groupJid) ?? groupJid,
      subject,
      pictureUrl,
      size,
    };
  }

  /**
   * Lists the groups available to an instance. Evolution v2 exposes
   * `GET /group/fetchAllGroups/:instanceName`; older/newer builds may wrap the
   * array in `groups` or `data`, so both shapes are accepted.
   */
  async findGroups(instanceName: string): Promise<EvolutionGroupInfo[]> {
    const raw = await this.request(
      'GET',
      `/group/fetchAllGroups/${encodeURIComponent(instanceName)}?getParticipants=false`,
    );

    const list = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.groups)
        ? raw.groups
        : isRecord(raw) && Array.isArray(raw.data)
          ? raw.data
          : [];

    return list.filter(isRecord).flatMap((entry) => {
      const groupJid = readString(entry.id) ?? readString(entry.groupJid) ?? readString(entry.jid);
      if (!groupJid || !groupJid.endsWith('@g.us')) {
        return [];
      }
      const subject = readString(entry.subject) ?? readString(entry.name);
      const pictureUrl =
        readString(entry.pictureUrl) ??
        readString(entry.profilePictureUrl) ??
        readString(entry.avatar);
      const size = typeof entry.size === 'number' ? entry.size : null;

      return [{ groupJid, subject, pictureUrl, size }];
    });
  }

  /**
   * Current participants of a group. Evolution v2 returns `{ participants }`;
   * the records are intentionally kept loose because the provider includes
   * Baileys-specific fields (`admin`, `phoneNumber`, `imgUrl`, ...).
   */
  async findGroupParticipants(instanceName: string, groupJid: string): Promise<unknown[]> {
    const raw = await this.request(
      'GET',
      `/group/participants/${encodeURIComponent(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`,
    );

    if (!isRecord(raw)) {
      return [];
    }
    if (Array.isArray(raw.participants)) {
      return raw.participants;
    }
    return Array.isArray(raw.data) ? raw.data : [];
  }

  /** Address book of the connected number, used to import contacts into the CRM. */
  async findContacts(
    instanceName: string,
    options?: { verifyInstance: boolean },
  ): Promise<EvolutionContact[]> {
    let instanceId: string | undefined;
    if (options?.verifyInstance) {
      const instances = await this.fetchInstances(instanceName);
      const instance = instances.find((item) => item.name === instanceName);
      const state = instance?.state?.toLowerCase();
      if (!instance?.id || (state !== 'open' && state !== 'connected')) {
        throw new EvolutionRequestError('Could not verify the connected instance');
      }
      instanceId = instance.id;
    }

    const raw = await this.request(
      'POST',
      `/chat/findContacts/${encodeURIComponent(instanceName)}`,
      {},
    );

    const list = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.contacts)
        ? raw.contacts
        : [];

    return list.filter(isRecord).flatMap((entry) => {
      if (instanceId && (entry.instanceId !== instanceId || entry.type === 'group_member' || entry.isSaved === false)) {
        return [];
      }
      const jid = readString(entry.remoteJid) ?? readString(entry.id);
      if (!jid) {
        return [];
      }
      return [
        {
          jid,
          name:
            readString(entry.pushName) ??
            readString(entry.name) ??
            readString(entry.verifiedName) ??
            readString(entry.notify),
          avatarUrl: readString(entry.profilePicUrl) ?? readString(entry.profilePictureUrl),
        },
      ];
    });
  }

  async fetchProfilePictureUrl(instanceName: string, jid: string): Promise<string | null> {
    const raw = await this.request(
      'POST',
      `/chat/fetchProfilePictureUrl/${encodeURIComponent(instanceName)}`,
      { number: jid },
    );

    if (!isRecord(raw)) {
      return null;
    }

    return readString(raw.profilePictureUrl) ?? readString(raw.pictureUrl) ?? readString(raw.url);
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    if (!this.baseUrl || !this.apiKey) {
      throw new EvolutionUnavailableError();
    }

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          apikey: this.apiKey,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      if (!response.ok) {
        throw new EvolutionRequestError(
          `Evolution API responded with status ${response.status}`,
          response.status,
          { providerMessage: await readProviderErrorMessage(response) },
        );
      }

      if (response.status === 204) {
        return null;
      }

      return (await response.json()) as unknown;
    } catch (error) {
      if (error instanceof AppException) {
        throw error;
      }
      this.logger.warn(`Evolution request failed: ${error instanceof Error ? error.message : 'unknown'}`);
      throw new EvolutionRequestError('Evolution API request failed', undefined, { cause: error });
    }
  }
}

/**
 * Evolution answers errors as `{ status, error, response: { message } }`, where
 * `message` is a string or a list. The text explains failures such as
 * "Connection Closed" that the HTTP status alone hides. Phone numbers are masked.
 */
async function readProviderErrorMessage(response: Response): Promise<string | null> {
  let text: string;
  try {
    text = (await response.text()).slice(0, 4_000);
  } catch {
    return null;
  }

  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = null;
  }

  const record = isRecord(body) ? body : null;
  const nested = record && isRecord(record.response) ? record.response.message : undefined;
  const raw = nested ?? record?.message ?? record?.error ?? (record ? null : text);
  const message = Array.isArray(raw)
    ? raw.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('; ')
    : typeof raw === 'string'
      ? raw
      : raw !== null && raw !== undefined
        ? JSON.stringify(raw)
        : null;

  if (!message || message.trim().length === 0) {
    return null;
  }
  return message.replace(/\d{8,}/g, '<number>').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function extractMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const record = raw as { key?: { id?: unknown }; id?: unknown };
  if (typeof record.key?.id === 'string') {
    return record.key.id;
  }
  if (typeof record.id === 'string') {
    return record.id;
  }
  return undefined;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}
