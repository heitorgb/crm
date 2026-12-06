import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationStatus, MessageDirection, MessageStatus, MessageType, Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception.js';
import { buildPage, skipOf, type PageResult } from '../../common/http/pagination.js';
import {
  extractPreviewUrlsFromText,
  type LinkPreviewMetadata,
} from '../../common/link-preview/link-preview.js';
import { TenantContextService } from '../../common/tenant-context/tenant-context.service.js';
import type { Env } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service.js';
import { LinkPreviewsService } from '../link-previews/link-previews.service.js';
import { StoreAccessService } from '../store-access/store-access.service.js';
import { EvolutionClient } from '../whatsapp/evolution/evolution.client.js';
import { WhatsAppConversationSyncService } from '../whatsapp/whatsapp-conversation-sync.service.js';
import { WhatsAppDirectoryService } from '../whatsapp/whatsapp-directory.service.js';
import {
  ConversationProcessingService,
  type DeliverMediaInput,
  type OutboundAuthor,
} from './conversation-processing.service.js';
import { MessagesService, type MessageView, type QuotedMessageInfo } from './messages.service.js';
import {
  ContactPhoneRequiredError,
  ConversationNotFoundError,
  MessageNotEditableError,
  MessageNotFoundError,
  WhatsAppInstanceNotFoundError,
} from './conversations.errors.js';
import { ContactNotFoundError } from '../contacts/contacts.errors.js';
import { activeConversationMuteFilter, CONVERSATION_MUTE_DURATIONS, type ConversationMuteDuration } from './conversation-mute.js';
import type {
  CreateConversationDto,
  ListConversationsQueryDto,
  StartConversationDto,
  UpdateConversationDto,
} from './dto/conversation.dto.js';

export interface ConversationLastMessageView {
  type: MessageType;
  content: string | null;
  direction: MessageDirection;
  status: MessageStatus;
  senderName: string | null;
  occurredAt: Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EDITABLE_MESSAGE_TYPES = new Set<MessageType>([
  MessageType.TEXT,
  MessageType.IMAGE,
  MessageType.VIDEO,
]);

export interface ConversationView {
  id: string;
  status: ConversationStatus;
  subject: string | null;
  isGroup: boolean;
  groupName: string | null;
  avatarUrl: string | null;
  isPinned: boolean;
  isArchived: boolean;
  unreadCount: number;
  whatsappInstanceId: string;
  instanceName: string;
  externalContactId: string | null;
  contactId: string | null;
  contactName: string | null;
  contactPhone: string | null;
  customerId: string | null;
  customerName: string | null;
  lastMessageAt: Date | null;
  lastMessage: ConversationLastMessageView | null;
  tags: { id: string; name: string; color: string | null }[];
  createdAt: Date;
  updatedAt: Date;
}

const CONVERSATION_INCLUDE = {
  instance: { select: { name: true } },
  contact: { select: { name: true, phone: true } },
  customer: { select: { name: true } },
  messages: {
    take: 1,
    orderBy: { occurredAt: 'desc' as const },
    select: { type: true, content: true, direction: true, status: true, senderName: true, occurredAt: true },
  },
  tags: { select: { tag: { select: { id: true, name: true, color: true } } } },
} satisfies Prisma.ConversationInclude;

type PrismaConversation = Prisma.ConversationGetPayload<{ include: typeof CONVERSATION_INCLUDE }>;

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly processing: ConversationProcessingService,
    private readonly messages: MessagesService,
    private readonly directory: WhatsAppDirectoryService,
    private readonly evolution: EvolutionClient,
    private readonly conversationSync: WhatsAppConversationSyncService,
    private readonly realtime: RealtimeService,
    private readonly linkPreviews: LinkPreviewsService,
    private readonly config: ConfigService<Env, true>,
    private readonly storeAccess: StoreAccessService,
  ) {}

  async list(query: ListConversationsQueryDto): Promise<PageResult<ConversationView>> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();
    const where: Prisma.ConversationWhereInput = {
      tenantId,
      deletedAt: null,
      AND: [this.storeAccess.conversationFilter(scope)],
    };

    if (query.status) where.status = query.status;
    if (query.whatsappInstanceId) where.whatsappInstanceId = query.whatsappInstanceId;
    if (query.storeId) {
      where.instance = {
        stores: {
          some: {
            id: query.storeId,
            tenantId,
            active: true,
            AND: [this.storeAccess.storeFilter(scope)],
          },
        },
      };
    }
    if (query.contactId) where.contactId = query.contactId;
    if (query.customerId) where.customerId = query.customerId;
    where.isArchived = query.archived ?? false;
    if (query.search) {
      where.OR = [
        { subject: { contains: query.search, mode: 'insensitive' } },
        { groupName: { contains: query.search, mode: 'insensitive' } },
        { contact: { name: { contains: query.search, mode: 'insensitive' } } },
        { contact: { phone: { contains: query.search, mode: 'insensitive' } } },
        { externalContactId: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [total, conversations] = await this.prisma.$transaction([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where,
        orderBy: [
          { isPinned: 'desc' },
          { lastMessageAt: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        skip: skipOf(query.page, query.perPage),
        take: query.perPage,
        include: {
          ...CONVERSATION_INCLUDE,
          messages: { ...CONVERSATION_INCLUDE.messages, where: { hiddenForUsers: { none: { userId } } } },
        },
      }),
    ]);

    const unread = await this.countUnreadByConversation(
      tenantId,
      conversations.map((conversation) => conversation.id),
      userId,
    );

    return buildPage(
      conversations.map((conversation) =>
        toConversationView(conversation, unread.get(conversation.id) ?? 0),
      ),
      total,
      query.page,
      query.perPage,
    );
  }

  async findOne(id: string): Promise<ConversationView> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        ...CONVERSATION_INCLUDE,
        messages: { ...CONVERSATION_INCLUDE.messages, where: { hiddenForUsers: { none: { userId } } } },
      },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    const unread = await this.countUnreadByConversation(tenantId, [conversation.id], userId);

    return toConversationView(conversation, unread.get(conversation.id) ?? 0);
  }

  async create(dto: CreateConversationDto): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    await this.requireInstance(tenantId, dto.whatsappInstanceId);

    const conversation = await this.prisma.conversation.create({
      data: {
        tenantId,
        whatsappInstanceId: dto.whatsappInstanceId,
        externalContactId: dto.externalContactId ?? null,
        contactId: dto.contactId ?? null,
        customerId: dto.customerId ?? null,
        subject: dto.subject ?? null,
      },
      include: CONVERSATION_INCLUDE,
    });

    return toConversationView(conversation, 0);
  }

  /**
   * Starts (or resumes) a conversation with a registered contact from the
   * operator side, without waiting for an inbound WhatsApp message.
   */
  async startFromContact(dto: StartConversationDto): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();

    const contact = await this.prisma.contact.findFirst({
      where: { id: dto.contactId, tenantId, AND: [this.storeAccess.contactFilter(scope)] },
      select: { id: true, phone: true },
    });
    if (!contact) {
      throw new ContactNotFoundError();
    }
    if (!contact.phone) {
      throw new ContactPhoneRequiredError();
    }

    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id: dto.whatsappInstanceId, tenantId },
      select: { id: true },
    });
    if (!instance || !this.storeAccess.canAccessInstance(scope, instance.id)) {
      throw new WhatsAppInstanceNotFoundError();
    }

    const jid = `${contact.phone}@s.whatsapp.net`;
    const variants = Array.from(new Set([contact.phone, jid, `${contact.phone}@c.us`]));

    const existing = await this.prisma.conversation.findFirst({
      where: {
        tenantId,
        whatsappInstanceId: instance.id,
        OR: [{ contactId: contact.id }, { externalContactId: { in: variants } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, contactId: true, deletedAt: true },
    });

    if (existing) {
      const data: Prisma.ConversationUncheckedUpdateInput = {};
      if (existing.status === ConversationStatus.CLOSED) {
        data.status = ConversationStatus.OPEN;
        data.closedAt = null;
      }
      if (!existing.contactId) {
        data.contactId = contact.id;
      }
      // An explicit new conversation with the contact restores a hidden conversation.
      if (existing.deletedAt) {
        data.deletedAt = null;
      }
      if (Object.keys(data).length > 0) {
        await this.prisma.conversation.update({ where: { id: existing.id }, data });
      }
      return this.findOne(existing.id);
    }

    try {
      const created = await this.prisma.conversation.create({
        data: {
          tenantId,
          whatsappInstanceId: instance.id,
          externalContactId: jid,
          contactId: contact.id,
          status: ConversationStatus.OPEN,
        },
        select: { id: true },
      });
      return this.findOne(created.id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await this.prisma.conversation.findFirst({
          where: { tenantId, whatsappInstanceId: instance.id, externalContactId: jid },
          select: { id: true },
        });
        if (raced) {
          return this.findOne(raced.id);
        }
      }
      throw error;
    }
  }

  async update(id: string, dto: UpdateConversationDto): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    await this.requireConversation(tenantId, id);

    const data: Prisma.ConversationUncheckedUpdateInput = {};
    if (dto.subject !== undefined) data.subject = dto.subject;
    if (dto.contactId !== undefined) data.contactId = dto.contactId;
    if (dto.customerId !== undefined) data.customerId = dto.customerId;
    if (dto.status !== undefined) {
      data.status = dto.status;
      data.closedAt = dto.status === ConversationStatus.CLOSED ? new Date() : null;
    }
    if (dto.tagIds !== undefined) {
      const tagIds = await this.validateTagIds(tenantId, dto.tagIds);
      data.tags = {
        deleteMany: { tenantId },
        create: tagIds.map((tagId) => ({ tenantId, tagId })),
      };
    }

    await this.prisma.conversation.update({ where: { id }, data });
    return this.findOne(id);
  }

  async takeover(id: string): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    await this.requireConversation(tenantId, id);

    await this.prisma.conversation.update({
      where: { id },
      data: { status: ConversationStatus.OPEN, closedAt: null },
    });

    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.updated', {
      conversationId: id,
      status: ConversationStatus.OPEN,
    });

    return this.findOne(id);
  }

  async close(id: string): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    await this.requireConversation(tenantId, id);

    await this.prisma.conversation.update({
      where: { id },
      data: { status: ConversationStatus.CLOSED, closedAt: new Date() },
    });

    return this.findOne(id);
  }

  /** Pins a conversation to the top of the inbox (tenant-scoped, idempotent). */
  async pin(id: string): Promise<ConversationView> {
    return this.setPinned(id, true);
  }

  /** Removes the pinned flag from a conversation (tenant-scoped, idempotent). */
  async unpin(id: string): Promise<ConversationView> {
    return this.setPinned(id, false);
  }

  private async setPinned(id: string, isPinned: boolean): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: { id: true, isPinned: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    if (conversation.isPinned !== isPinned) {
      await this.prisma.conversation.update({ where: { id }, data: { isPinned } });
    }

    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.updated', { conversationId: id });

    return this.findOne(id);
  }

  /** Archives a conversation, removing it from the default inbox (tenant-scoped, idempotent). */
  async archive(id: string): Promise<ConversationView> {
    return this.setArchived(id, true);
  }

  /** Restores an archived conversation to the default inbox (tenant-scoped, idempotent). */
  async unarchive(id: string): Promise<ConversationView> {
    return this.setArchived(id, false);
  }

  private async setArchived(id: string, isArchived: boolean): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: { id: true, isArchived: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    if (conversation.isArchived !== isArchived) {
      await this.prisma.conversation.update({ where: { id }, data: { isArchived } });
    }

    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.updated', { conversationId: id });

    return this.findOne(id);
  }

  /**
   * Removes a conversation from the CRM listings without discarding its history.
   * Logical deletion: the row and its messages/attachments live on, hidden from
   * every listing query. Tenant-scoped.
   */
  async softDelete(id: string): Promise<void> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    await this.prisma.conversation.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.deleted', { conversationId: id });
  }

  async listMutes() {
    const { tenantId, membershipId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();
    return this.prisma.conversationMute.findMany({
      where: {
        tenantId, tenantUserId: membershipId,
        conversation: { tenantId, deletedAt: null, ...this.storeAccess.conversationFilter(scope) },
        ...activeConversationMuteFilter(),
      },
      select: { conversationId: true, mutedUntil: true },
    });
  }

  async mute(conversationId: string, duration: ConversationMuteDuration) {
    const { tenantId, membershipId, userId } = this.tenantContext.requireContext();
    await this.requireConversation(tenantId, conversationId);
    const durationMs = CONVERSATION_MUTE_DURATIONS[duration];
    const mutedUntil = durationMs === null ? null : new Date(Date.now() + durationMs);
    const key = { tenantId, tenantUserId: membershipId, conversationId };
    const mute = await this.prisma.conversationMute.upsert({
      where: { tenantId_tenantUserId_conversationId: key },
      create: { ...key, mutedUntil },
      update: { mutedUntil },
      select: { conversationId: true, mutedUntil: true },
    });
    this.realtime.emitToUser(tenantId, userId, 'conversation.mute-updated', { tenantId, conversationId, mute });
    return mute;
  }

  async unmute(conversationId: string): Promise<void> {
    const { tenantId, membershipId, userId } = this.tenantContext.requireContext();
    await this.requireConversation(tenantId, conversationId);
    await this.prisma.conversationMute.deleteMany({ where: { tenantId, tenantUserId: membershipId, conversationId } });
    this.realtime.emitToUser(tenantId, userId, 'conversation.mute-updated', { tenantId, conversationId, mute: null });
  }

  async markAsRead(id: string): Promise<ConversationView> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { lastReadAt: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    const unreadInbound = await this.prisma.message.findMany({
      where: {
        tenantId,
        conversationId: id,
        direction: MessageDirection.INBOUND,
        ...(conversation.lastReadAt ? { occurredAt: { gt: conversation.lastReadAt } } : {}),
        hiddenForUsers: { none: { userId } },
      },
      orderBy: { occurredAt: 'asc' },
      select: { id: true, occurredAt: true, externalMessageId: true },
    });

    const marker = unreadInbound.at(-1)?.occurredAt;
    if (marker) {
      await this.processing.queueReadReceipts(
        tenantId,
        id,
        unreadInbound.flatMap((message) => message.externalMessageId ? [message.id] : []),
      );
      const updated = await this.prisma.conversation.updateMany({
        where: { id, tenantId, deletedAt: null, OR: [{ lastReadAt: null }, { lastReadAt: { lt: marker } }] },
        data: { lastReadAt: marker },
      });
      if (updated.count > 0) {
        await this.realtime.emitToConversationAudience(tenantId, id, 'conversation.updated', { conversationId: id });
      }
    }

    return this.findOne(id);
  }

  async listStores() {
    const { tenantId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();
    return this.prisma.store.findMany({
      where: { tenantId, active: true, instance: { tenantId }, ...this.storeAccess.storeFilter(scope) },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, whatsappInstanceId: true },
    });
  }

  /** Total inbound messages still unread across the tenant inbox (archived excluded). */
  async unreadTotal(): Promise<{ total: number }> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();
    const instanceFilter = scope.restricted
      ? Prisma.sql`AND c."whatsapp_instance_id" = ANY(${scope.instanceIds}::uuid[])`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(*)::bigint AS "total"
      FROM "messages" m
      JOIN "conversations" c ON c."id" = m."conversation_id"
      WHERE c."tenant_id" = ${tenantId}::uuid
        ${instanceFilter}
        AND c."is_archived" = false
        AND c."deleted_at" IS NULL
        AND m."direction" = 'INBOUND'
        AND NOT EXISTS (SELECT 1 FROM "message_hidden_for_users" h WHERE h."message_id" = m."id" AND h."user_id" = ${userId}::uuid)
        AND (c."last_read_at" IS NULL OR m."occurred_at" > c."last_read_at")
    `;

    return { total: Number(rows[0]?.total ?? 0) };
  }

  /**
   * Counts unread inbound messages per conversation in a single aggregate query,
   * honoring each conversation's own last-read marker.
   */
  private async countUnreadByConversation(
    tenantId: string,
    conversationIds: string[],
    userId: string,
  ): Promise<Map<string, number>> {
    if (conversationIds.length === 0) {
      return new Map();
    }

    const rows = await this.prisma.$queryRaw<Array<{ conversationId: string; unread: bigint }>>`
      SELECT m."conversation_id" AS "conversationId", COUNT(*)::bigint AS "unread"
      FROM "messages" m
      JOIN "conversations" c ON c."id" = m."conversation_id"
      WHERE c."tenant_id" = ${tenantId}::uuid
        AND c."deleted_at" IS NULL
        AND m."conversation_id" IN (${Prisma.join(conversationIds)})
        AND m."direction" = 'INBOUND'
        AND NOT EXISTS (SELECT 1 FROM "message_hidden_for_users" h WHERE h."message_id" = m."id" AND h."user_id" = ${userId}::uuid)
        AND (c."last_read_at" IS NULL OR m."occurred_at" > c."last_read_at")
      GROUP BY m."conversation_id"
    `;

    return new Map(rows.map((row) => [row.conversationId, Number(row.unread)]));
  }

  async sendHumanMessage(
    id: string,
    content: string,
    includeAgentName: boolean,
    quotedMessageId: string | null = null,
    linkPreview = true,
  ): Promise<void> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    if (conversation.status === ConversationStatus.CLOSED) {
      await this.prisma.conversation.update({
        where: { id },
        data: { status: ConversationStatus.OPEN, closedAt: null },
      });
    }

    const urls = extractPreviewUrlsFromText(content);
    const previewEnabled = urls.length > 0 && linkPreview;
    const preview = previewEnabled ? await this.resolvePreview(tenantId, urls) : null;

    const author = await this.resolveAuthor(includeAgentName);
    const quoted = await this.resolveQuoted(tenantId, id, quotedMessageId);
    await this.processing.deliverText(tenantId, id, content, author, quoted, {
      linkPreview: urls.length > 0 ? previewEnabled : undefined,
      preview,
    });
  }

  async sendHumanMedia(
    id: string,
    input: DeliverMediaInput,
    includeAgentName: boolean,
    quotedMessageId: string | null = null,
  ): Promise<void> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    if (input.buffer.length === 0) {
      throw new AppException('MEDIA_EMPTY', 'Arquivo vazio.', 400);
    }

    const maxBytes = this.config.get('MEDIA_MAX_BYTES');
    if (input.buffer.length > maxBytes) {
      throw new AppException('MEDIA_TOO_LARGE', 'Arquivo maior que o permitido.', 413);
    }

    if (conversation.status === ConversationStatus.CLOSED) {
      await this.prisma.conversation.update({
        where: { id },
        data: { status: ConversationStatus.OPEN, closedAt: null },
      });
    }

    const author = await this.resolveAuthor(includeAgentName);
    const quoted = await this.resolveQuoted(tenantId, id, quotedMessageId);
    await this.processing.deliverMedia(tenantId, id, input, author, quoted);
  }

  /**
   * Edits a message the CRM (or the linked phone) already sent. Only own,
   * outbound messages with a provider id and a supported type can be edited; the
   * provider call must succeed before the stored content is changed, so a failed
   * edit never leaves the CRM showing a change that WhatsApp rejected.
   */
  async editHumanMessage(id: string, messageId: string, content: string): Promise<MessageView> {
    const { tenantId } = this.tenantContext.requireContext();
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      throw new MessageNotEditableError('O conteúdo da mensagem não pode ficar vazio.');
    }

    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: { instance: true, contact: { select: { phone: true } } },
    });
    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    const message = await this.prisma.message.findFirst({
      where: { id: messageId, tenantId, conversationId: id },
      select: { id: true, direction: true, type: true, externalMessageId: true },
    });
    if (!message) {
      throw new MessageNotFoundError();
    }
    if (message.direction !== MessageDirection.OUTBOUND) {
      throw new MessageNotEditableError('Somente mensagens enviadas podem ser editadas.');
    }
    if (!message.externalMessageId) {
      throw new MessageNotEditableError('A mensagem ainda não foi confirmada pelo WhatsApp.');
    }
    if (!EDITABLE_MESSAGE_TYPES.has(message.type)) {
      throw new MessageNotEditableError('Este tipo de mensagem não pode ser editado.');
    }

    await this.processing.editText(
      tenantId,
      conversation,
      { id: message.id, externalMessageId: message.externalMessageId },
      trimmed,
    );

    return this.messages.findOne(message.id);
  }

  async forwardMessage(id: string, messageId: string, conversationIds: string[]): Promise<void> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const source = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId: id, tenantId, conversation: { deletedAt: null },
        hiddenForUsers: { none: { userId } } },
      include: { attachments: true },
    });
    if (!source) throw new MessageNotFoundError();
    const metadata = typeof source.metadata === 'object' && source.metadata !== null && !Array.isArray(source.metadata)
      ? source.metadata : {};
    if (source.type === MessageType.PIX || metadata.viewOnce === true || metadata.deletedForEveryone === true) {
      throw new AppException('MESSAGE_NOT_FORWARDABLE', 'Esta mensagem não pode ser encaminhada.', 400);
    }
    const targets = [...new Set(conversationIds)];
    const count = await this.prisma.conversation.count({ where: { id: { in: targets }, tenantId, deletedAt: null } });
    if (count !== targets.length) throw new ConversationNotFoundError();
    await this.storeAccess.assertConversations(targets);
    for (const target of targets) {
      if (source.type === MessageType.TEXT && source.content) {
        await this.sendHumanMessage(target, source.content, false);
      } else if (source.attachments[0]) {
        const attachment = source.attachments[0];
        const file = await this.messages.readAttachment({
          conversationId: id, messageId, attachmentId: attachment.id, variant: 'main',
        });
        await this.sendHumanMedia(target, {
          buffer: file.buffer, fileName: file.fileName, mimeType: file.mimeType,
          caption: source.content ?? undefined,
        }, false);
      } else {
        throw new AppException('MESSAGE_NOT_FORWARDABLE', 'A mídia desta mensagem não está disponível.', 400);
      }
    }
  }

  async deleteMessageForEveryone(id: string, messageId: string): Promise<void> {
    const { tenantId } = this.tenantContext.requireContext();
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId: id, tenantId, conversation: { deletedAt: null } },
      include: { conversation: { include: { instance: true } } },
    });
    if (!message) throw new MessageNotFoundError();
    if (message.direction !== MessageDirection.OUTBOUND || !message.externalMessageId || !message.conversation.externalContactId ||
      message.status === MessageStatus.FAILED || message.status === MessageStatus.PENDING) {
      throw new AppException('MESSAGE_NOT_DELETABLE', 'Somente mensagens enviadas e confirmadas podem ser apagadas para todos.', 400);
    }
    const metadata = typeof message.metadata === 'object' && message.metadata !== null && !Array.isArray(message.metadata)
      ? message.metadata : {};
    if (metadata.deletedForEveryone === true) return;
    await this.evolution.deleteMessageForEveryone(message.conversation.instance.instanceName, {
      id: message.externalMessageId, remoteJid: message.conversation.externalContactId, fromMe: true,
    });
    await this.prisma.message.update({
      where: { id: messageId },
      data: { content: null, metadata: { deletedForEveryone: true } as Prisma.InputJsonValue },
    });
    await this.messages.purgeMessageAttachments(tenantId, messageId);
    await this.prisma.messageTranscription.deleteMany({ where: { tenantId, messageId } });
    this.realtime.emitToConversation(tenantId, id, 'message.updated', { conversationId: id, messageId });
    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.updated', { conversationId: id });
  }

  async deleteMessageForMe(id: string, messageId: string): Promise<void> {
    const { tenantId, userId } = this.tenantContext.requireContext();
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId: id, tenantId, conversation: { deletedAt: null } },
      select: { id: true },
    });
    if (!message) throw new MessageNotFoundError();
    await this.prisma.messageHiddenForUser.upsert({
      where: { userId_messageId: { userId, messageId } },
      create: { tenantId, userId, messageId },
      update: {},
    });
  }

  /**
   * Preview metadata is a best-effort enhancement: a resolver/cache failure
   * must never block the message itself from being sent.
   */
  private async resolvePreview(
    tenantId: string,
    urls: string[],
  ): Promise<LinkPreviewMetadata | null> {
    try {
      return (await this.linkPreviews.resolveMany(tenantId, urls))[0] ?? null;
    } catch {
      return null;
    }
  }

  private async resolveAuthor(showAgentName: boolean): Promise<OutboundAuthor> {
    const { userId } = this.tenantContext.requireContext();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });

    return { senderId: userId, senderName: user?.name ?? null, showAgentName };
  }

  private async resolveQuoted(
    tenantId: string,
    conversationId: string,
    quotedMessageId: string | null,
  ): Promise<QuotedMessageInfo | null> {
    if (!quotedMessageId) {
      return null;
    }

    if (!UUID_PATTERN.test(quotedMessageId)) {
      return null;
    }

    const message = await this.prisma.message.findFirst({
      where: { id: quotedMessageId, tenantId, conversationId },
      select: {
        id: true,
        externalMessageId: true,
        senderName: true,
        senderId: true,
        direction: true,
        content: true,
        type: true,
        metadata: true,
      },
    });
    if (!message) {
      return null;
    }

    return {
      messageId: message.id,
      externalId: message.externalMessageId,
      remoteJid: null,
      authorName: message.senderName,
      authorJid: message.senderId,
      fromMe: message.direction === MessageDirection.OUTBOUND,
      content: message.content,
      type: message.type,
      audioDurationSeconds:
        message.type === MessageType.AUDIO
          ? readMetadataAudioDuration(message.metadata)
          : null,
    };
  }

  /** Resolves the WhatsApp avatar of a participant that belongs to this conversation. */
  async resolveParticipantAvatar(id: string, jid: string): Promise<{ url: string | null }> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        externalContactId: true,
        isGroup: true,
        contact: { select: { phone: true, avatarUrl: true } },
        whatsappInstanceId: true,
        instance: { select: { instanceName: true } },
      },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    const participantMessage = await this.prisma.message.findFirst({
      where: { tenantId, conversationId: id, senderId: jid },
      select: { id: true },
    });
    const isParticipant =
      conversation.externalContactId === jid || participantMessage !== null;

    if (!isParticipant) {
      throw new AppException('AVATAR_NOT_AVAILABLE', 'Participante não encontrado.', 404);
    }

    let url = await this.directory.resolveAvatar({
      tenantId,
      whatsappInstanceId: conversation.whatsappInstanceId,
      instanceName: conversation.instance.instanceName,
      jid,
    });

    const isDirectContact = !conversation.isGroup && conversation.externalContactId === jid;
    const phone = isDirectContact ? conversation.contact?.phone?.replace(/\D/g, '') : null;
    if (!url && jid.endsWith('@lid') && phone) {
      url = await this.directory.resolveAvatar({
        tenantId,
        whatsappInstanceId: conversation.whatsappInstanceId,
        instanceName: conversation.instance.instanceName,
        jid: `${phone}@s.whatsapp.net`,
      });
    }
    if (!url && isDirectContact) {
      url = conversation.contact?.avatarUrl ?? null;
    }

    return { url };
  }

  /** Re-resolves group name/avatar from Evolution for an existing conversation. */
  async refreshGroupMetadata(id: string): Promise<ConversationView> {
    const { tenantId } = this.tenantContext.requireContext();
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        externalContactId: true,
        whatsappInstanceId: true,
        instance: { select: { instanceName: true } },
      },
    });

    if (!conversation) {
      throw new ConversationNotFoundError();
    }

    const groupJid = conversation.externalContactId;
    if (!groupJid || !groupJid.endsWith('@g.us')) {
      throw new AppException('NOT_A_GROUP', 'A conversa não é um grupo.', 400);
    }

    const info = await this.directory.resolveGroupInfo(
      conversation.instance.instanceName,
      groupJid,
    );

    const data: Prisma.ConversationUpdateInput = { isGroup: true };
    if (info?.name) data.groupName = info.name;
    if (info?.avatarUrl) data.avatarUrl = info.avatarUrl;

    await this.prisma.conversation.update({ where: { id }, data });
    await this.realtime.emitToConversationAudience(tenantId, id,'conversation.updated', { conversationId: id });

    try {
      const participants = await this.evolution.findGroupParticipants(
        conversation.instance.instanceName,
        groupJid,
      );
      await this.conversationSync.syncGroupParticipantsSnapshot(
        {
          id: conversation.whatsappInstanceId,
          tenantId,
          instanceName: conversation.instance.instanceName,
        },
        groupJid,
        participants,
      );
    } catch (error) {
      this.logger.warn(
        `Could not refresh participants of ${groupJid}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
    }

    return this.findOne(id);
  }

  private async requireConversation(tenantId: string, id: string): Promise<void> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!conversation) {
      throw new ConversationNotFoundError();
    }
  }

  private async requireInstance(tenantId: string, instanceId: string): Promise<void> {
    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id: instanceId, tenantId },
      select: { id: true },
    });
    if (!instance || !this.storeAccess.canAccessInstance(await this.storeAccess.current(), instance.id)) {
      throw new ConversationNotFoundError();
    }
  }

  private async validateTagIds(tenantId: string, input: string[]): Promise<string[]> {
    const tagIds = [...new Set(input)];
    if (tagIds.length === 0) return tagIds;
    const count = await this.prisma.tag.count({ where: { tenantId, id: { in: tagIds } } });
    if (count !== tagIds.length) {
      throw new AppException('CONVERSATION_TAG_NOT_FOUND', 'Etiqueta nÃ£o encontrada', 404);
    }
    return tagIds;
  }
}

function toConversationView(
  conversation: PrismaConversation,
  unreadCount: number,
): ConversationView {
  const lastMessage = conversation.messages[0] ?? null;
  return {
    id: conversation.id,
    status: conversation.status,
    subject: conversation.subject,
    isGroup: conversation.isGroup,
    groupName: conversation.groupName,
    avatarUrl: conversation.avatarUrl,
    isPinned: conversation.isPinned,
    isArchived: conversation.isArchived,
    unreadCount,
    whatsappInstanceId: conversation.whatsappInstanceId,
    instanceName: conversation.instance.name,
    externalContactId: conversation.externalContactId,
    contactId: conversation.contactId,
    contactName: conversation.contact?.name ?? null,
    contactPhone: conversation.contact?.phone ?? null,
    customerId: conversation.customerId,
    customerName: conversation.customer?.name ?? null,
    lastMessageAt: conversation.lastMessageAt,
    lastMessage: lastMessage
      ? {
          type: lastMessage.type,
          content: lastMessage.content,
          direction: lastMessage.direction,
          status: lastMessage.status,
          senderName: lastMessage.senderName,
          occurredAt: lastMessage.occurredAt,
        }
      : null,
    tags: conversation.tags.map(({ tag }) => tag),
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

function readMetadataAudioDuration(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const raw = (metadata as Record<string, unknown>).audioDurationSeconds;
  const seconds =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.length > 0
        ? Number(raw)
        : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}
