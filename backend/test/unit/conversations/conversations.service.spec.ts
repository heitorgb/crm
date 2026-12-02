import type { TenantContext } from '../../../src/common/tenant-context/tenant-context.types.js';
import type { TenantContextService } from '../../../src/common/tenant-context/tenant-context.service.js';
import type { PrismaService } from '../../../src/infrastructure/prisma/prisma.service.js';
import { ConversationNotFoundError } from '../../../src/modules/conversations/conversations.errors.js';
import { ContactNotFoundError } from '../../../src/modules/contacts/contacts.errors.js';
import {
  ContactPhoneRequiredError,
  WhatsAppInstanceNotFoundError,
} from '../../../src/modules/conversations/conversations.errors.js';
import { ConversationsService } from '../../../src/modules/conversations/conversations.service.js';
import type { ConversationView } from '../../../src/modules/conversations/conversations.service.js';
import type { ListConversationsQueryDto } from '../../../src/modules/conversations/dto/conversation.dto.js';

const context: TenantContext = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  membershipId: 'member-1',
  role: 'OWNER',
};

interface PrismaMock {
  contact: { findFirst: ReturnType<typeof vi.fn> };
  message: { findFirst: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  messageHiddenForUser: { upsert: ReturnType<typeof vi.fn> };
  user: { findUnique: ReturnType<typeof vi.fn> };
  whatsAppInstance: { findFirst: ReturnType<typeof vi.fn> };
  $queryRaw: ReturnType<typeof vi.fn>;
  $transaction: ReturnType<typeof vi.fn>;
  conversation: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
}

interface RealtimeMock {
  emitToTenant: ReturnType<typeof vi.fn>;
  emitToConversation: ReturnType<typeof vi.fn>;
  emitConversationEvent: ReturnType<typeof vi.fn>;
  emitToConversationAudience: ReturnType<typeof vi.fn>;
}

interface ProcessingMock {
  deliverText: ReturnType<typeof vi.fn>;
  queueReadReceipts: ReturnType<typeof vi.fn>;
}

interface LinkPreviewsMock {
  resolveMany: ReturnType<typeof vi.fn>;
}

function createService(): {
  service: ConversationsService;
  prisma: PrismaMock;
  realtime: RealtimeMock;
  processing: ProcessingMock;
  linkPreviews: LinkPreviewsMock;
  directory: { resolveGroupInfo: ReturnType<typeof vi.fn> };
  evolution: { findGroupParticipants: ReturnType<typeof vi.fn> };
  conversationSync: { syncGroupParticipantsSnapshot: ReturnType<typeof vi.fn> };
} {
  const prisma: PrismaMock = {
    contact: { findFirst: vi.fn() },
    message: { findFirst: vi.fn(), findMany: vi.fn() },
    messageHiddenForUser: { upsert: vi.fn() },
    user: { findUnique: vi.fn() },
    whatsAppInstance: { findFirst: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    conversation: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  };

  const realtime: RealtimeMock = {
    emitToTenant: vi.fn(),
    emitToConversation: vi.fn(),
    emitConversationEvent: vi.fn(),
    emitToConversationAudience: vi.fn().mockResolvedValue(undefined),
  };

  const tenantContext = {
    requireContext: vi.fn(() => context),
  } as unknown as TenantContextService;

  const processing: ProcessingMock = {
    deliverText: vi.fn().mockResolvedValue(undefined),
    queueReadReceipts: vi.fn().mockResolvedValue(undefined),
  };
  const linkPreviews: LinkPreviewsMock = { resolveMany: vi.fn().mockResolvedValue([]) };
  const directory = {
    resolveGroupInfo: vi
      .fn()
      .mockResolvedValue({ name: 'Grupo', avatarUrl: 'https://cdn/group.jpg' }),
  };
  const evolution = { findGroupParticipants: vi.fn().mockResolvedValue([]) };
  const conversationSync = {
    syncGroupParticipantsSnapshot: vi.fn().mockResolvedValue(false),
  };

  const service = new ConversationsService(
    prisma as unknown as PrismaService,
    tenantContext,
    processing as never,
    { findOne: vi.fn() } as never,
    directory as never,
    evolution as never,
    conversationSync as never,
    realtime as never,
    linkPreviews as never,
    {} as never,
    {
      current: vi.fn().mockResolvedValue({ restricted: false }),
      conversationFilter: () => ({}),
      contactFilter: () => ({}),
      canAccessInstance: () => true,
      assertConversations: vi.fn().mockResolvedValue(undefined),
    } as never,
  );

  return {
    service,
    prisma,
    realtime,
    processing,
    linkPreviews,
    directory,
    evolution,
    conversationSync,
  };
}

const conversationView = { id: 'conv-1' } as unknown as ConversationView;

describe('ConversationsService.startFromContact', () => {
  it('creates a conversation with the contact phone as JID', async () => {
    const { service, prisma } = createService();
    prisma.contact.findFirst.mockResolvedValue({ id: 'contact-1', phone: '5511999999999' });
    prisma.whatsAppInstance.findFirst.mockResolvedValue({ id: 'instance-1' });
    prisma.conversation.findFirst.mockResolvedValue(null);
    prisma.conversation.create.mockResolvedValue({ id: 'conv-1' });
    const findOne = vi.spyOn(service, 'findOne').mockResolvedValue(conversationView);

    const result = await service.startFromContact({
      contactId: 'contact-1',
      whatsappInstanceId: 'instance-1',
    });

    expect(prisma.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          whatsappInstanceId: 'instance-1',
          externalContactId: '5511999999999@s.whatsapp.net',
          contactId: 'contact-1',
          status: 'OPEN',
        }),
      }),
    );
    expect(findOne).toHaveBeenCalledWith('conv-1');
    expect(result).toBe(conversationView);
  });

  it('reuses an existing conversation, reopening it and linking the contact', async () => {
    const { service, prisma } = createService();
    prisma.contact.findFirst.mockResolvedValue({ id: 'contact-1', phone: '5511999999999' });
    prisma.whatsAppInstance.findFirst.mockResolvedValue({ id: 'instance-1' });
    prisma.conversation.findFirst.mockResolvedValue({
      id: 'conv-9',
      status: 'CLOSED',
      contactId: null,
    });
    prisma.conversation.update.mockResolvedValue({});
    vi.spyOn(service, 'findOne').mockResolvedValue({ id: 'conv-9' } as ConversationView);

    await service.startFromContact({ contactId: 'contact-1', whatsappInstanceId: 'instance-1' });

    expect(prisma.conversation.create).not.toHaveBeenCalled();
    expect(prisma.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conv-9' },
      data: { status: 'OPEN', closedAt: null, contactId: 'contact-1' },
    });
  });

  it('rejects a contact without a phone', async () => {
    const { service, prisma } = createService();
    prisma.contact.findFirst.mockResolvedValue({ id: 'contact-1', phone: null });

    await expect(
      service.startFromContact({ contactId: 'contact-1', whatsappInstanceId: 'instance-1' }),
    ).rejects.toBeInstanceOf(ContactPhoneRequiredError);
  });

  it('rejects an unknown contact (tenant-scoped)', async () => {
    const { service, prisma } = createService();
    prisma.contact.findFirst.mockResolvedValue(null);

    await expect(
      service.startFromContact({ contactId: 'contact-1', whatsappInstanceId: 'instance-1' }),
    ).rejects.toBeInstanceOf(ContactNotFoundError);
  });

  it('rejects an unknown instance (tenant-scoped)', async () => {
    const { service, prisma } = createService();
    prisma.contact.findFirst.mockResolvedValue({ id: 'contact-1', phone: '5511999999999' });
    prisma.whatsAppInstance.findFirst.mockResolvedValue(null);

    await expect(
      service.startFromContact({ contactId: 'contact-1', whatsappInstanceId: 'instance-1' }),
    ).rejects.toBeInstanceOf(WhatsAppInstanceNotFoundError);
  });
});

describe('ConversationsService message actions', () => {
  it('refuses forwarding when any destination is outside the current tenant', async () => {
    const { service, prisma, processing } = createService();
    prisma.message.findFirst.mockResolvedValue({
      id: 'message-1', type: 'TEXT', content: 'Olá', metadata: {}, attachments: [],
    });
    prisma.conversation.count.mockResolvedValue(0);

    await expect(service.forwardMessage('conv-1', 'message-1', ['other-tenant-conv']))
      .rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(prisma.conversation.count).toHaveBeenCalledWith({
      where: { id: { in: ['other-tenant-conv'] }, tenantId: 'tenant-1', deletedAt: null },
    });
    expect(processing.deliverText).not.toHaveBeenCalled();
  });

  it('hides a message only for the active user', async () => {
    const { service, prisma } = createService();
    prisma.message.findFirst.mockResolvedValue({ id: 'message-1' });

    await service.deleteMessageForMe('conv-1', 'message-1');

    expect(prisma.messageHiddenForUser.upsert).toHaveBeenCalledWith({
      where: { userId_messageId: { userId: 'user-1', messageId: 'message-1' } },
      create: { tenantId: 'tenant-1', userId: 'user-1', messageId: 'message-1' },
      update: {},
    });
  });
});

describe('ConversationsService.markAsRead', () => {
  const view = { id: 'conv-1', unreadCount: 0 } as unknown as ConversationView;

  it('advances the read marker to the latest inbound message and publishes the update', async () => {
    const { service, prisma, realtime, processing } = createService();
    const latest = new Date('2026-01-01T10:00:00.000Z');
    prisma.conversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      lastReadAt: new Date('2026-01-01T09:00:00.000Z'),
    });
    prisma.message.findMany.mockResolvedValue([
      { id: 'message-1', occurredAt: latest, externalMessageId: 'whatsapp-1' },
    ]);
    prisma.conversation.updateMany.mockResolvedValue({ count: 1 });
    vi.spyOn(service, 'findOne').mockResolvedValue(view);

    const result = await service.markAsRead('conv-1');

    expect(prisma.conversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'conv-1', tenantId: 'tenant-1', deletedAt: null } }),
    );
    expect(processing.queueReadReceipts).toHaveBeenCalledWith('tenant-1', 'conv-1', ['message-1']);
    expect(prisma.conversation.updateMany).toHaveBeenCalledWith({
      where: { id: 'conv-1', tenantId: 'tenant-1', deletedAt: null, OR: [{ lastReadAt: null }, { lastReadAt: { lt: latest } }] },
      data: { lastReadAt: latest },
    });
    expect(realtime.emitToConversationAudience).toHaveBeenCalledWith(
      'tenant-1',
      'conv-1',
      'conversation.updated',
      { conversationId: 'conv-1' },
    );
    expect(realtime.emitToTenant).not.toHaveBeenCalled();
    expect(result).toBe(view);
  });

  it('is idempotent and does not update or emit when already read', async () => {
    const { service, prisma, realtime, processing } = createService();
    const readAt = new Date('2026-01-01T10:00:00.000Z');
    prisma.conversation.findFirst.mockResolvedValue({ id: 'conv-1', lastReadAt: readAt });
    prisma.message.findMany.mockResolvedValue([]);
    vi.spyOn(service, 'findOne').mockResolvedValue(view);

    await service.markAsRead('conv-1');

    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(processing.queueReadReceipts).not.toHaveBeenCalled();
    expect(realtime.emitToTenant).not.toHaveBeenCalled();
    expect(realtime.emitToConversationAudience).not.toHaveBeenCalled();
  });

  it('leaves the read marker unchanged when the receipt cannot be queued', async () => {
    const { service, prisma, realtime, processing } = createService();
    prisma.conversation.findFirst.mockResolvedValue({ id: 'conv-1', lastReadAt: null });
    prisma.message.findMany.mockResolvedValue([
      { id: 'message-1', occurredAt: new Date(), externalMessageId: 'whatsapp-1' },
    ]);
    processing.queueReadReceipts.mockRejectedValue(new Error('queue unavailable'));

    await expect(service.markAsRead('conv-1')).rejects.toThrow('queue unavailable');

    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(realtime.emitToConversationAudience).not.toHaveBeenCalled();
  });

  it('rejects a conversation from another tenant', async () => {
    const { service, prisma, processing } = createService();
    prisma.conversation.findFirst.mockResolvedValue(null);

    await expect(service.markAsRead('conv-1')).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(processing.queueReadReceipts).not.toHaveBeenCalled();
  });
});

describe('ConversationsService.unreadTotal', () => {
  it('returns the aggregated unread total for the tenant', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([{ total: 7n }]);

    await expect(service.unreadTotal()).resolves.toEqual({ total: 7 });
  });

  it('returns zero when there are no unread messages', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([]);

    await expect(service.unreadTotal()).resolves.toEqual({ total: 0 });
  });
});

describe('ConversationsService.softDelete', () => {
  it('logically deletes the conversation and publishes the removal', async () => {
    const { service, prisma, realtime } = createService();
    prisma.conversation.findFirst.mockResolvedValue({ id: 'conv-1' });
    prisma.conversation.update.mockResolvedValue({});

    await service.softDelete('conv-1');

    expect(prisma.conversation.findFirst).toHaveBeenCalledWith({
      where: { id: 'conv-1', tenantId: 'tenant-1', deletedAt: null },
      select: { id: true },
    });
    expect(prisma.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(realtime.emitToConversationAudience).toHaveBeenCalledWith(
      'tenant-1',
      'conv-1',
      'conversation.deleted',
      { conversationId: 'conv-1' },
    );
    expect(realtime.emitToTenant).not.toHaveBeenCalled();
  });

  it('rejects a conversation from another tenant without deleting or emitting', async () => {
    const { service, prisma, realtime } = createService();
    prisma.conversation.findFirst.mockResolvedValue(null);

    await expect(service.softDelete('conv-1')).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(prisma.conversation.update).not.toHaveBeenCalled();
    expect(realtime.emitToTenant).not.toHaveBeenCalled();
    expect(realtime.emitToConversationAudience).not.toHaveBeenCalled();
  });
});

describe('ConversationsService.list', () => {
  it('scopes the listing to the tenant and excludes logically deleted conversations', async () => {
    const { service, prisma } = createService();
    prisma.$transaction.mockResolvedValue([0, []]);

    await service.list({ page: 1, perPage: 20 } as ListConversationsQueryDto);

    const expectedWhere = expect.objectContaining({ tenantId: 'tenant-1', deletedAt: null });
    expect(prisma.conversation.count).toHaveBeenCalledWith({ where: expectedWhere });
    expect(prisma.conversation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expectedWhere }),
    );
  });
});

describe('ConversationsService.sendHumanMessage', () => {
  const preview = {
    url: 'https://exemplo.com/artigo',
    title: 'Título',
    description: 'Descrição',
    imageUrl: null,
    siteName: null,
    domain: 'exemplo.com',
  };

  function seedConversation(prisma: PrismaMock): void {
    prisma.conversation.findFirst.mockResolvedValue({ id: 'conv-1', status: 'OPEN' });
    prisma.user.findUnique.mockResolvedValue({ name: 'Atendente' });
  }

  it('resolves the preview in the backend before sending', async () => {
    const { service, prisma, processing, linkPreviews } = createService();
    seedConversation(prisma);
    linkPreviews.resolveMany.mockResolvedValue([preview]);

    await service.sendHumanMessage(
      'conv-1',
      'Veja https://exemplo.com/artigo',
      false,
      null,
      true,
    );

    expect(linkPreviews.resolveMany).toHaveBeenCalledWith('tenant-1', [
      'https://exemplo.com/artigo',
    ]);
    expect(processing.deliverText).toHaveBeenCalledWith(
      'tenant-1',
      'conv-1',
      'Veja https://exemplo.com/artigo',
      expect.objectContaining({ senderName: 'Atendente', showAgentName: false }),
      null,
      { linkPreview: true, preview },
    );
  });

  it('does not fetch metadata and suppresses the preview when the operator removed it', async () => {
    const { service, prisma, processing, linkPreviews } = createService();
    seedConversation(prisma);

    await service.sendHumanMessage(
      'conv-1',
      'Veja https://exemplo.com/artigo',
      false,
      null,
      false,
    );

    expect(linkPreviews.resolveMany).not.toHaveBeenCalled();
    expect(processing.deliverText).toHaveBeenCalledWith(
      'tenant-1',
      'conv-1',
      'Veja https://exemplo.com/artigo',
      expect.objectContaining({ senderName: 'Atendente', showAgentName: false }),
      null,
      { linkPreview: false, preview: null },
    );
  });

  it('does not touch link previews for messages without a URL', async () => {
    const { service, prisma, processing, linkPreviews } = createService();
    seedConversation(prisma);

    await service.sendHumanMessage('conv-1', 'Olá', false);

    expect(linkPreviews.resolveMany).not.toHaveBeenCalled();
    expect(processing.deliverText).toHaveBeenCalledWith(
      'tenant-1',
      'conv-1',
      'Olá',
      expect.objectContaining({ senderName: 'Atendente' }),
      null,
      { linkPreview: undefined, preview: null },
    );
  });
});


describe('ConversationsService.refreshGroupMetadata', () => {
  it('refreshes name/avatar and participant snapshot', async () => {
    const { service, prisma, evolution, conversationSync } = createService();
    prisma.conversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      externalContactId: '120363000000000000@g.us',
      whatsappInstanceId: 'instance-1',
      instance: { instanceName: 'inst-1' },
    });
    evolution.findGroupParticipants.mockResolvedValue([
      { id: '5511888888888@s.whatsapp.net', name: 'Maria', admin: 'admin' },
    ]);
    const findOne = vi.spyOn(service, 'findOne').mockResolvedValue(conversationView);

    const result = await service.refreshGroupMetadata('conv-1');

    expect(prisma.conversation.update).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      data: { isGroup: true, groupName: 'Grupo', avatarUrl: 'https://cdn/group.jpg' },
    });
    expect(conversationSync.syncGroupParticipantsSnapshot).toHaveBeenCalledWith(
      { id: 'instance-1', tenantId: 'tenant-1', instanceName: 'inst-1' },
      '120363000000000000@g.us',
      [expect.objectContaining({ id: '5511888888888@s.whatsapp.net' })],
    );
    expect(result).toBe(conversationView);
    expect(findOne).toHaveBeenCalledWith('conv-1');
  });

  it('keeps the metadata refresh working when the participant lookup fails', async () => {
    const { service, prisma, evolution, conversationSync } = createService();
    prisma.conversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      externalContactId: '120363000000000000@g.us',
      whatsappInstanceId: 'instance-1',
      instance: { instanceName: 'inst-1' },
    });
    evolution.findGroupParticipants.mockRejectedValue(new Error('evolution down'));
    vi.spyOn(service, 'findOne').mockResolvedValue(conversationView);

    await expect(service.refreshGroupMetadata('conv-1')).resolves.toBe(conversationView);

    expect(prisma.conversation.update).toHaveBeenCalled();
    expect(conversationSync.syncGroupParticipantsSnapshot).not.toHaveBeenCalled();
  });
});
