import { Injectable, Logger } from '@nestjs/common';
import { Prisma, WebhookExecutionStatus, WhatsAppInstanceStatus } from '@prisma/client';
import { AppException } from '../../../common/errors/app.exception.js';
import { buildPage, skipOf, type PageResult } from '../../../common/http/pagination.js';
import { RateLimitedError } from '../../../common/http/rate-limit/rate-limit.guard.js';
import { RateLimitService } from '../../../common/http/rate-limit/rate-limit.service.js';
import { TenantContextService } from '../../../common/tenant-context/tenant-context.service.js';
import { isGroupJid } from '../../../common/whatsapp/jid.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import { ConversationProcessingService } from '../../conversations/conversation-processing.service.js';
import { MODULE_KEYS } from '../../modules/modules.constants.js';
import { ModuleDisabledError } from '../../modules/modules.errors.js';
import { ModulesService } from '../../modules/modules.service.js';
import {
  EvolutionClient,
  EvolutionRequestError,
  EvolutionUnavailableError,
} from '../../whatsapp/evolution/evolution.client.js';
import type { ListWebhookExecutionsQueryDto } from './dto/webhook.dto.js';
import { WEBHOOK_GROUP_JID_PATTERN, WEBHOOK_MAX_CAPTION_LENGTH } from './dto/webhook.dto.js';
import {
  WEBHOOK_GROUPS_INCLUDE,
  webhookDestinations,
  type WebhookDestination,
} from './webhook-integrations.service.js';
import { WebhookImageService } from './webhook-image.service.js';
import {
  WebhookExecutionFailedError,
  WebhookExecutionInProgressError,
  WebhookGroupInvalidError,
  WebhookIdempotencyKeyInvalidError,
  WebhookInstanceUnavailableError,
  WebhookIntegrationInactiveError,
  WebhookIntegrationNotFoundError,
  WebhookProviderError,
  WebhookProviderUnavailableError,
  WebhookRecordingFailedError,
  WebhookUnauthorizedError,
} from './webhooks.errors.js';
import { webhookSecretMatches } from './webhook-secret.js';

const EXECUTIONS_PER_WEBHOOK_PER_MINUTE = 60;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const WEBHOOK_IMAGE_SHORT_CAPTION = 'Atualização da contribuição';

export interface ExecuteWebhookInput {
  webhookId: string;
  secret: string | null;
  message: string;
  imageUrl?: string | null;
  idempotencyKey?: string | null;
  ip: string;
}

type SentWebhookMessage = {
  externalMessageId: string | null;
  messageId: string | null;
  conversationId: string | null;
};

type WebhookDelivery = WebhookDestination &
  (
    | ({ status: 'SUCCESS' } & SentWebhookMessage)
    | { status: 'FAILED'; errorCode: string; errorMessage: string }
  );

interface WebhookSender {
  id: string;
  tenantId: string;
  instance: { id: string; instanceName: string };
}

export interface WebhookExecutionResult extends SentWebhookMessage {
  ok: true;
  executionId: string;
  status: WebhookExecutionStatus;
  deliveries?: Prisma.JsonArray;
}

export interface WebhookExecutionView {
  id: string;
  status: WebhookExecutionStatus;
  externalMessageId: string | null;
  messageId: string | null;
  conversationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  deliveries?: Prisma.JsonArray;
  createdAt: Date;
}

@Injectable()
export class WebhookExecutionService {
  private readonly logger = new Logger(WebhookExecutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly modules: ModulesService,
    private readonly limiter: RateLimitService,
    private readonly evolution: EvolutionClient,
    private readonly conversations: ConversationProcessingService,
    private readonly images: WebhookImageService,
  ) {}

  async execute(input: ExecuteWebhookInput): Promise<WebhookExecutionResult> {
    const integration = await this.prisma.webhookIntegration.findFirst({
      where: { id: input.webhookId, deletedAt: null },
      include: {
        additionalGroups: WEBHOOK_GROUPS_INCLUDE,
        instance: {
          select: {
            id: true,
            instanceName: true,
            status: true,
            active: true,
          },
        },
      },
    });

    if (!integration) {
      throw new WebhookIntegrationNotFoundError();
    }
    if (!input.secret || !webhookSecretMatches(input.secret, integration.secretHash)) {
      throw new WebhookUnauthorizedError();
    }

    const moduleEnabled = await this.modules.isEnabled(integration.tenantId, MODULE_KEYS.WEBHOOKS);
    if (!moduleEnabled) {
      throw new ModuleDisabledError(MODULE_KEYS.WEBHOOKS);
    }

    if (!integration.active) {
      throw new WebhookIntegrationInactiveError();
    }
    if (!integration.instance.active) {
      throw new WebhookInstanceUnavailableError();
    }
    if (integration.instance.status !== WhatsAppInstanceStatus.CONNECTED) {
      throw new WebhookInstanceUnavailableError(
        'A instância do WhatsApp está desconectada. Reconecte o número para enviar mensagens.',
      );
    }
    const groups = webhookDestinations(integration);
    if (
      groups.some(
        ({ groupJid }) => !isGroupJid(groupJid) || !WEBHOOK_GROUP_JID_PATTERN.test(groupJid),
      )
    ) {
      throw new WebhookGroupInvalidError('A integração possui um destino de WhatsApp inválido.');
    }

    const rateKey = `webhook-integration:${integration.id}:${input.ip || 'unknown'}`;
    if (!this.limiter.hit(rateKey, EXECUTIONS_PER_WEBHOOK_PER_MINUTE, 60_000)) {
      throw new RateLimitedError();
    }

    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
    if (idempotencyKey) {
      const replay = await this.findIdempotentExecution(integration.id, idempotencyKey);
      if (replay) {
        return this.replay(replay);
      }
    }

    const executionId = await this.reserveExecution(
      integration.tenantId,
      integration.id,
      idempotencyKey,
    );

    const image = input.imageUrl ? await this.fetchImage(executionId, input.imageUrl) : null;
    const deliveries: WebhookDelivery[] = [];
    let firstSent: SentWebhookMessage | undefined;

    for (const group of groups) {
      try {
        const sent = image
          ? await this.sendImage(integration, group, executionId, input.message, image)
          : await this.sendText(integration, group, executionId, input.message);
        firstSent ??= sent;
        deliveries.push({ ...group, status: 'SUCCESS', ...sent });
      } catch (error) {
        const failure = sanitizeSendError(error);
        if (groups.length === 1) {
          await this.markFailed(executionId, failure.code, failure.message);
          throw sendException(executionId, error);
        }
        deliveries.push({
          ...group,
          status: 'FAILED',
          errorCode: failure.code,
          errorMessage: failure.message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
        });
      }
    }

    if (!firstSent || deliveries.some((delivery) => delivery.status === 'FAILED')) {
      const code = firstSent ? 'WEBHOOK_PARTIAL_FAILURE' : 'WEBHOOK_DELIVERY_FAILED';
      const message = firstSent
        ? 'Falha no envio para parte dos grupos de WhatsApp.'
        : 'Falha no envio para os grupos de WhatsApp.';
      await this.markFailed(executionId, code, message, deliveries);
      throw new AppException(code, message, 502, { executionId, deliveries });
    }

    const updated = await this.markSucceeded(
      executionId,
      firstSent,
      groups.length > 1 ? deliveries : undefined,
    );
    return successfulResult(updated);
  }

  private async fetchImage(executionId: string, url: string) {
    try {
      return { ...(await this.images.fetch(url)), url };
    } catch (error) {
      const sanitized = sanitizeImageError(error);
      await this.markFailed(executionId, sanitized.code, sanitized.message);
      throw error;
    }
  }

  private async sendText(
    sender: WebhookSender,
    group: WebhookDestination,
    executionId: string,
    message: string,
    image?: { url: string; externalMessageId: string | null },
  ): Promise<SentWebhookMessage> {
    const sent = image
      ? await this.evolution.sendText(
          sender.instance.instanceName,
          group.groupJid,
          message,
          undefined,
          { linkPreview: false },
        )
      : await this.evolution.sendText(sender.instance.instanceName, group.groupJid, message);

    let recorded: Awaited<ReturnType<ConversationProcessingService['recordOutboundMessage']>>;
    try {
      recorded = await this.conversations.recordOutboundMessage({
        tenantId: sender.tenantId,
        whatsappInstanceId: sender.instance.id,
        externalContactId: group.groupJid,
        contactId: null,
        text: message,
        externalMessageId: sent.externalMessageId ?? null,
        isGroup: true,
        groupName: group.groupName,
        metadata: {
          source: 'webhook_integration',
          webhookIntegrationId: sender.id,
          ...(image
            ? { imageSourceUrl: image.url, imageExternalMessageId: image.externalMessageId }
            : sent.externalMessageId
              ? { externalMessageId: sent.externalMessageId }
              : {}),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to record webhook integration message ${executionId}: ${
          error instanceof Error ? error.name : 'unknown'
        }`,
      );
      throw new WebhookRecordingFailedError(executionId);
    }

    if (image && !recorded) throw new WebhookRecordingFailedError(executionId);

    return {
      externalMessageId: sent.externalMessageId ?? null,
      messageId: recorded?.messageId ?? null,
      conversationId: recorded?.conversationId ?? null,
    };
  }

  private async sendImage(
    sender: WebhookSender,
    group: WebhookDestination,
    executionId: string,
    message: string,
    image: Awaited<ReturnType<WebhookImageService['fetch']>> & { url: string },
  ): Promise<SentWebhookMessage> {
    const shortCaption = message.length > WEBHOOK_MAX_CAPTION_LENGTH;
    const sent = await this.conversations.sendExternalImage({
      tenantId: sender.tenantId,
      whatsappInstanceId: sender.instance.id,
      externalContactId: group.groupJid,
      contactId: null,
      caption: shortCaption ? WEBHOOK_IMAGE_SHORT_CAPTION : message,
      buffer: image.buffer,
      fileName: image.fileName,
      isGroup: true,
      groupName: group.groupName,
      metadata: {
        source: 'webhook_integration',
        webhookIntegrationId: sender.id,
        imageSourceUrl: image.url,
        imageCaptionMode: shortCaption ? 'short' : 'full',
      },
    });

    if (shortCaption) {
      return this.sendText(sender, group, executionId, message, {
        url: image.url,
        externalMessageId: sent.externalMessageId,
      });
    }
    return sent;
  }

  async listExecutions(
    webhookId: string,
    query: ListWebhookExecutionsQueryDto,
  ): Promise<PageResult<WebhookExecutionView>> {
    const { tenantId } = this.tenantContext.requireContext();
    const integration = await this.prisma.webhookIntegration.findFirst({
      where: { id: webhookId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!integration) {
      throw new WebhookIntegrationNotFoundError();
    }

    const where: Prisma.WebhookExecutionWhereInput = {
      tenantId,
      webhookId: integration.id,
    };
    if (query.search) {
      where.OR = [
        { externalMessageId: { contains: query.search, mode: 'insensitive' } },
        { errorCode: { contains: query.search, mode: 'insensitive' } },
        { errorMessage: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [total, executions] = await this.prisma.$transaction([
      this.prisma.webhookExecution.count({ where }),
      this.prisma.webhookExecution.findMany({
        where,
        orderBy: { createdAt: query.order },
        skip: skipOf(query.page, query.perPage),
        take: query.perPage,
      }),
    ]);

    return buildPage(executions.map(toExecutionView), total, query.page, query.perPage);
  }

  private async reserveExecution(
    tenantId: string,
    webhookId: string,
    idempotencyKey: string | null,
  ): Promise<string> {
    if (!idempotencyKey) {
      const execution = await this.prisma.webhookExecution.create({
        data: {
          tenantId,
          webhookId,
          status: WebhookExecutionStatus.PROCESSING,
        },
        select: { id: true },
      });
      return execution.id;
    }

    try {
      const execution = await this.prisma.webhookExecution.create({
        data: {
          tenantId,
          webhookId,
          idempotencyKey,
          status: WebhookExecutionStatus.PROCESSING,
        },
        select: { id: true },
      });
      return execution.id;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.findIdempotentExecution(webhookId, idempotencyKey);
        if (existing) {
          throw new WebhookExecutionInProgressError(existing.id);
        }
      }
      throw error;
    }
  }

  private async findIdempotentExecution(webhookId: string, idempotencyKey: string) {
    return this.prisma.webhookExecution.findUnique({
      where: { webhookId_idempotencyKey: { webhookId, idempotencyKey } },
      select: EXECUTION_RESULT_SELECT,
    });
  }

  private replay(execution: WebhookExecutionRecord): WebhookExecutionResult {
    if (execution.status === WebhookExecutionStatus.SUCCESS) {
      return successfulResult(execution);
    }
    if (execution.status === WebhookExecutionStatus.PROCESSING) {
      throw new WebhookExecutionInProgressError(execution.id);
    }
    throw new WebhookExecutionFailedError(execution.id, deliveryResults(execution.deliveries));
  }

  private async markSucceeded(
    executionId: string,
    data: SentWebhookMessage,
    deliveries?: WebhookDelivery[],
  ) {
    return this.prisma.webhookExecution.update({
      where: { id: executionId },
      data: {
        ...data,
        status: WebhookExecutionStatus.SUCCESS,
        deliveries,
        errorCode: null,
        errorMessage: null,
      },
      select: EXECUTION_RESULT_SELECT,
    });
  }

  private async markFailed(
    executionId: string,
    errorCode: string,
    errorMessage: string,
    deliveries?: WebhookDelivery[],
  ): Promise<void> {
    try {
      await this.prisma.webhookExecution.update({
        where: { id: executionId },
        data: {
          status: WebhookExecutionStatus.FAILED,
          errorCode,
          errorMessage: errorMessage.slice(0, MAX_ERROR_MESSAGE_LENGTH),
          deliveries,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to persist webhook execution failure ${executionId}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
    }
  }
}

const EXECUTION_RESULT_SELECT = {
  id: true,
  status: true,
  externalMessageId: true,
  messageId: true,
  conversationId: true,
  deliveries: true,
} satisfies Prisma.WebhookExecutionSelect;

type WebhookExecutionRecord = Prisma.WebhookExecutionGetPayload<{
  select: typeof EXECUTION_RESULT_SELECT;
}>;

function deliveryResults(value: Prisma.JsonValue): Prisma.JsonArray | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

function successfulResult(execution: WebhookExecutionRecord): WebhookExecutionResult {
  const deliveries = deliveryResults(execution.deliveries);
  return {
    ok: true,
    executionId: execution.id,
    status: execution.status,
    externalMessageId: execution.externalMessageId,
    messageId: execution.messageId,
    conversationId: execution.conversationId,
    ...(deliveries ? { deliveries } : {}),
  };
}

function sendException(executionId: string, error: unknown): AppException {
  if (error instanceof EvolutionUnavailableError)
    return new WebhookProviderUnavailableError(executionId);
  if (error instanceof EvolutionRequestError)
    return new WebhookProviderError(executionId, error.httpStatus);
  if (error instanceof AppException) return error;
  return new WebhookProviderError(executionId);
}

function normalizeIdempotencyKey(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new WebhookIdempotencyKeyInvalidError();
  }
  return trimmed;
}

function sanitizeSendError(error: unknown): { code: string; message: string } {
  if (error instanceof EvolutionUnavailableError) {
    return { code: 'EVOLUTION_UNAVAILABLE', message: 'Evolution API indisponível.' };
  }
  if (error instanceof EvolutionRequestError) {
    return {
      code: error.httpStatus ? `EVOLUTION_HTTP_${error.httpStatus}` : 'EVOLUTION_NETWORK',
      message: error.httpStatus
        ? `A Evolution API respondeu com status ${error.httpStatus}.`
        : 'Não foi possível concluir a requisição à Evolution API.',
    };
  }
  if (error instanceof AppException) {
    return { code: error.code, message: error.message };
  }
  return { code: 'WEBHOOK_SEND_FAILED', message: 'Falha ao enviar a mensagem pelo WhatsApp.' };
}

function sanitizeImageError(error: unknown): { code: string; message: string } {
  if (error instanceof AppException) {
    return { code: error.code, message: error.message };
  }
  return { code: 'WEBHOOK_IMAGE_FETCH_FAILED', message: 'Não foi possível obter a imagem.' };
}

function toExecutionView(execution: {
  id: string;
  status: WebhookExecutionStatus;
  externalMessageId: string | null;
  messageId: string | null;
  conversationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  deliveries: Prisma.JsonValue;
}): WebhookExecutionView {
  return {
    id: execution.id,
    status: execution.status,
    externalMessageId: execution.externalMessageId,
    messageId: execution.messageId,
    conversationId: execution.conversationId,
    errorCode: execution.errorCode,
    errorMessage: execution.errorMessage,
    deliveries: deliveryResults(execution.deliveries),
    createdAt: execution.createdAt,
  };
}
