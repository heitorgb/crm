import { MessageStatus } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { TenantContextService } from '../../../src/common/tenant-context/tenant-context.service.js';
import type { PrismaService } from '../../../src/infrastructure/prisma/prisma.service.js';
import type { JobQueue } from '../../../src/infrastructure/queue/job-queue.types.js';
import type { RealtimeService } from '../../../src/infrastructure/realtime/realtime.service.js';
import type { ConversationProcessingService } from '../../../src/modules/conversations/conversation-processing.service.js';
import { ContactPhoneRequiredError, WhatsAppInstanceNotConnectedError } from '../../../src/modules/conversations/conversations.errors.js';
import type { ConversationsService } from '../../../src/modules/conversations/conversations.service.js';
import type { ModulesService } from '../../../src/modules/modules/modules.service.js';
import { StoreOrderCustomerNoticeDispatcherService } from '../../../src/modules/store-orders/store-order-customer-notice-dispatcher.service.js';
import { customerNoticeReason } from '../../../src/modules/store-orders/store-order-customer-notice.js';

const NOW = new Date('2026-12-06T12:00:00.000Z');
const CLAIMED_UNTIL = new Date(NOW.getTime() + 20_000 + 60_000);
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const FINISH_WHERE = { id: 'notice-1', tenantId: 'tenant-1', status: 'PROCESSING', claimedUntil: CLAIMED_UNTIL };
const SLOT_WHERE = { whatsappInstanceId: 'instance-1', busyUntil: CLAIMED_UNTIL };

function harness(nodeEnv = 'test') {
  const candidate = {
    id: 'notice-1', tenantId: 'tenant-1', orderId: 'order-1', orderStatus: 'EM_ROTA', contactId: 'contact-1',
    order: { status: 'EM_ROTA', contactId: 'contact-1' as string | null, store: { whatsappInstanceId: 'instance-1' as string | null } },
  };
  const claimed = {
    id: 'notice-1', tenantId: 'tenant-1', orderId: 'order-1', orderStatus: 'EM_ROTA', contactId: 'contact-1',
    whatsappInstanceId: 'instance-1', attempts: 1,
  };
  const tx = {
    storeOrderNoticeSlot: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    storeOrderCustomerNotice: {
      findMany: vi.fn().mockResolvedValue([candidate]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateManyAndReturn: vi.fn().mockResolvedValue([claimed]),
    },
  };
  const prisma = {
    $transaction: vi.fn().mockImplementation((input: unknown) =>
      typeof input === 'function' ? (input as (client: typeof tx) => Promise<unknown>)(tx) : Promise.all(input as Promise<unknown>[])),
    storeOrderCustomerNotice: {
      findMany: vi.fn().mockResolvedValue([]),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
      groupBy: vi.fn().mockResolvedValue([{ tenantId: 'tenant-1', whatsappInstanceId: 'instance-1' }]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    storeOrderNoticeSlot: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    whatsAppInstance: { findFirst: vi.fn().mockResolvedValue({ storeOrderNoticeIntervalSeconds: 10 }) },
    message: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  const tenantContext = { run: vi.fn().mockImplementation((_store: unknown, fn: () => Promise<unknown>) => fn()) };
  const modules = { isEnabled: vi.fn().mockResolvedValue(true) };
  const realtime = { emitToTenant: vi.fn() };
  const config = { get: vi.fn((key: string) => (key === 'NODE_ENV' ? nodeEnv : 20_000)) };
  const queue = { registerProcessor: vi.fn(), scheduleRepeatable: vi.fn().mockResolvedValue(undefined) };
  const conversations = { startFromContact: vi.fn().mockResolvedValue({ id: 'conversation-1' }) };
  const processing = {
    sendStoredTextToConversation: vi.fn().mockResolvedValue({
      messageId: 'message-1', conversationId: 'conversation-1', externalMessageId: 'external-1', status: MessageStatus.SENT,
    }),
  };
  const service = new StoreOrderCustomerNoticeDispatcherService(
    prisma as unknown as PrismaService,
    tenantContext as unknown as TenantContextService,
    modules as unknown as ModulesService,
    realtime as unknown as RealtimeService,
    config as unknown as ConfigService<never, true>,
    queue as unknown as JobQueue,
    conversations as unknown as ConversationsService,
    processing as unknown as ConversationProcessingService,
  );
  return { service, candidate, claimed, tx, prisma, tenantContext, modules, realtime, queue, conversations, processing };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('StoreOrderCustomerNoticeDispatcherService', () => {
  it('registers the dispatch job and schedules it every two seconds outside tests', () => {
    const scheduled = harness('production');
    scheduled.service.onModuleInit();
    expect(scheduled.queue.registerProcessor).toHaveBeenCalledWith('store-order.customer-notice.dispatch', expect.any(Function));
    expect(scheduled.queue.scheduleRepeatable).toHaveBeenCalledExactlyOnceWith('store-order.customer-notice.dispatch', 2_000, {});

    const testing = harness();
    testing.service.onModuleInit();
    expect(testing.queue.registerProcessor).toHaveBeenCalledOnce();
    expect(testing.queue.scheduleRepeatable).not.toHaveBeenCalled();
  });

  it('reserves the WhatsApp, sends one revalidated notice and books the next send after the interval', async () => {
    const { service, tx, prisma, tenantContext, conversations, processing, realtime } = harness();
    await service.dispatchDue(NOW);

    expect(tenantContext.run).toHaveBeenCalledWith({ tenant: expect.objectContaining({ tenantId: 'tenant-1', role: 'SYSTEM' }) }, expect.any(Function));
    expect(tx.storeOrderNoticeSlot.updateMany).toHaveBeenCalledWith({
      where: {
        whatsappInstanceId: 'instance-1', tenantId: 'tenant-1', nextSendAt: { lte: NOW },
        OR: [{ busyUntil: null }, { busyUntil: { lte: NOW } }],
      },
      data: { busyUntil: CLAIMED_UNTIL },
    });
    expect(tx.storeOrderCustomerNotice.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'notice-1', tenantId: 'tenant-1', status: 'PENDING',
        order: { status: 'EM_ROTA', contactId: 'contact-1', store: { whatsappInstanceId: 'instance-1' } },
      }),
      data: { status: 'PROCESSING', attempts: { increment: 1 }, claimedUntil: CLAIMED_UNTIL },
    }));
    expect(conversations.startFromContact).toHaveBeenCalledExactlyOnceWith({ contactId: 'contact-1', whatsappInstanceId: 'instance-1' });
    expect(processing.sendStoredTextToConversation).toHaveBeenCalledExactlyOnceWith({
      tenantId: 'tenant-1', conversationId: 'conversation-1', text: 'Seu pedido saiu para entrega! 🛵',
      metadata: { storeOrderId: 'order-1', storeOrderStatus: 'EM_ROTA', storeOrderNoticeId: 'notice-1' },
    });
    expect(prisma.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: FINISH_WHERE,
      data: { status: 'SENT', messageId: 'message-1', sentAt: NOW, errorCode: null, claimedUntil: null },
    });
    expect(prisma.storeOrderNoticeSlot.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: SLOT_WHERE, data: { busyUntil: null, nextSendAt: at(10_000) },
    });
    expect(realtime.emitToTenant).toHaveBeenCalledExactlyOnceWith('tenant-1', 'store-order.updated', {});
  });

  it.each([
    ['EVOLUTION_HTTP_429', 1, 'PENDING', 60_000, 60_000],
    ['EVOLUTION_HTTP_429', 2, 'PENDING', 120_000, 120_000],
    ['EVOLUTION_HTTP_429', 3, 'FAILED', null, 120_000],
    ['EVOLUTION_HTTP_401', 1, 'PENDING', 900_000, 900_000],
    ['EVOLUTION_HTTP_403', 3, 'FAILED', null, 900_000],
    ['EVOLUTION_HTTP_503', 1, 'PENDING', 60_000, 10_000],
    ['EVOLUTION_HTTP_500', 2, 'PENDING', 120_000, 10_000],
    ['EVOLUTION_HTTP_502', 3, 'FAILED', null, 10_000],
    ['EVOLUTION_HTTP_400', 1, 'FAILED', null, 10_000],
    ['EVOLUTION_NETWORK_UNCERTAIN', 1, 'FAILED', null, 10_000],
    ['EVOLUTION_UNAVAILABLE', 1, 'FAILED', null, 10_000],
  ] as const)('handles %s on attempt %i', async (code, attempts, status, retryAfterMs, nextSendMs) => {
    const { service, claimed, tx, prisma, processing } = harness();
    tx.storeOrderCustomerNotice.updateManyAndReturn.mockResolvedValue([{ ...claimed, attempts }]);
    processing.sendStoredTextToConversation.mockResolvedValue({
      messageId: 'message-1', conversationId: 'conversation-1', externalMessageId: null, status: MessageStatus.FAILED, errorCode: code,
    });
    await service.dispatchDue(NOW);

    expect(prisma.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: FINISH_WHERE,
      data: {
        status, errorCode: code, messageId: 'message-1', claimedUntil: null,
        ...(retryAfterMs === null ? {} : { nextAttemptAt: at(retryAfterMs) }),
      },
    });
    expect(prisma.storeOrderNoticeSlot.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: SLOT_WHERE, data: { busyUntil: null, nextSendAt: at(nextSendMs) },
    });
  });

  it('keeps the notice pending without spending an attempt when the WhatsApp disconnects during the send', async () => {
    const { service, prisma, processing } = harness();
    processing.sendStoredTextToConversation.mockRejectedValue(new WhatsAppInstanceNotConnectedError());
    await service.dispatchDue(NOW);
    expect(prisma.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: FINISH_WHERE, data: { status: 'PENDING', attempts: { decrement: 1 }, claimedUntil: null },
    });
    expect(prisma.storeOrderNoticeSlot.updateMany).toHaveBeenCalledExactlyOnceWith({ where: SLOT_WHERE, data: { busyUntil: null } });
  });

  it('fails a contact without phone without consuming the WhatsApp interval', async () => {
    const { service, prisma, conversations, processing } = harness();
    conversations.startFromContact.mockRejectedValue(new ContactPhoneRequiredError());
    await service.dispatchDue(NOW);
    expect(processing.sendStoredTextToConversation).not.toHaveBeenCalled();
    expect(prisma.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: FINISH_WHERE, data: { status: 'FAILED', errorCode: 'CONTACT_PHONE_REQUIRED', messageId: null, claimedUntil: null },
    });
    expect(prisma.storeOrderNoticeSlot.updateMany).toHaveBeenCalledExactlyOnceWith({ where: SLOT_WHERE, data: { busyUntil: null } });
  });

  it.each([
    ['ORDER_STATUS_CHANGED', { status: 'ENTREGUE' }],
    ['ORDER_CONTACT_CHANGED', { contactId: 'contact-2' }],
    ['STORE_WHATSAPP_CHANGED', { store: { whatsappInstanceId: 'instance-2' } }],
  ])('discards a notice that no longer matches the order (%s) and releases the WhatsApp', async (code, change) => {
    const { service, candidate, tx, processing, realtime } = harness();
    Object.assign(candidate.order, change);
    await service.dispatchDue(NOW);
    expect(tx.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'notice-1', tenantId: 'tenant-1', status: 'PENDING' },
      data: { status: 'DISCARDED', errorCode: code },
    });
    expect(tx.storeOrderCustomerNotice.updateManyAndReturn).not.toHaveBeenCalled();
    expect(tx.storeOrderNoticeSlot.updateMany).toHaveBeenLastCalledWith({ where: SLOT_WHERE, data: { busyUntil: null } });
    expect(processing.sendStoredTextToConversation).not.toHaveBeenCalled();
    expect(realtime.emitToTenant).toHaveBeenCalledExactlyOnceWith('tenant-1', 'store-order.updated', {});
  });

  it('sends nothing while another dispatch holds the WhatsApp or its interval has not passed', async () => {
    const { service, tx, processing, realtime } = harness();
    tx.storeOrderNoticeSlot.updateMany.mockResolvedValue({ count: 0 });
    await service.dispatchDue(NOW);
    expect(tx.storeOrderCustomerNotice.findMany).not.toHaveBeenCalled();
    expect(processing.sendStoredTextToConversation).not.toHaveBeenCalled();
    expect(realtime.emitToTenant).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'deliveries'])('waits without claiming while the %s requirement is unavailable', async (requirement) => {
    const { service, prisma, modules, processing } = harness();
    if (requirement === 'whatsapp') prisma.whatsAppInstance.findFirst.mockResolvedValue(null);
    else modules.isEnabled.mockImplementation(async (_tenantId: string, key: string) => key !== 'deliveries');
    await service.dispatchDue(NOW);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.storeOrderCustomerNotice.updateMany).not.toHaveBeenCalled();
    expect(processing.sendStoredTextToConversation).not.toHaveBeenCalled();
  });

  it('fails the pending notices of the WhatsApp when Attendance is disabled', async () => {
    const { service, prisma, modules, processing, realtime } = harness();
    modules.isEnabled.mockImplementation(async (_tenantId: string, key: string) => key !== 'attendance');
    prisma.storeOrderCustomerNotice.updateManyAndReturn
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'notice-1', tenantId: 'tenant-1', orderId: 'order-1', orderStatus: 'EM_ROTA' }]);
    await service.dispatchDue(NOW);
    expect(prisma.storeOrderCustomerNotice.updateManyAndReturn).toHaveBeenLastCalledWith({
      where: { tenantId: 'tenant-1', whatsappInstanceId: 'instance-1', status: 'PENDING' },
      data: { status: 'FAILED', errorCode: 'ATTENDANCE_UNAVAILABLE' },
      select: { id: true, tenantId: true, orderId: true, orderStatus: true },
    });
    expect(processing.sendStoredTextToConversation).not.toHaveBeenCalled();
    expect(realtime.emitToTenant).toHaveBeenCalledExactlyOnceWith('tenant-1', 'store-order.updated', {});
  });

  it('expires notices queued for more than six hours', async () => {
    const { service, prisma, realtime } = harness();
    prisma.storeOrderCustomerNotice.groupBy.mockResolvedValue([]);
    prisma.storeOrderCustomerNotice.updateManyAndReturn.mockResolvedValueOnce([
      { id: 'notice-9', tenantId: 'tenant-2', orderId: 'order-9', orderStatus: 'SEPARADO' },
    ]);
    await service.dispatchDue(NOW);
    expect(prisma.storeOrderCustomerNotice.updateManyAndReturn).toHaveBeenCalledExactlyOnceWith({
      where: { status: 'PENDING', queuedAt: { lte: at(-6 * 60 * 60 * 1000) } },
      data: { status: 'DISCARDED', errorCode: 'NOTICE_EXPIRED' },
      select: { id: true, tenantId: true, orderId: true, orderStatus: true },
    });
    expect(realtime.emitToTenant).toHaveBeenCalledExactlyOnceWith('tenant-2', 'store-order.updated', {});
  });

  it.each([
    ['an accepted message as sent', { id: 'message-1', externalMessageId: 'external-1', createdAt: at(-90_000) }, 1,
      { status: 'SENT', messageId: 'message-1', sentAt: at(-90_000), errorCode: null }],
    ['a message without provider confirmation as uncertain', { id: 'message-1', externalMessageId: null, createdAt: at(-90_000) }, 1,
      { status: 'FAILED', messageId: 'message-1', errorCode: 'NOTICE_OUTCOME_UNCERTAIN' }],
    ['a claim without message back to the queue', null, 1, { status: 'PENDING', nextAttemptAt: NOW }],
    ['a claim without message after the last attempt as failed', null, 3, { status: 'FAILED', errorCode: 'NOTICE_SEND_FAILED' }],
  ])('recovers an expired claim with %s', async (_label, message, attempts, data) => {
    const { service, prisma, realtime } = harness();
    const claimedUntil = at(-1_000);
    const updatedAt = at(-100_000);
    prisma.storeOrderCustomerNotice.groupBy.mockResolvedValue([]);
    prisma.storeOrderCustomerNotice.findMany.mockResolvedValue([
      { id: 'notice-1', tenantId: 'tenant-1', orderId: 'order-1', orderStatus: 'EM_ROTA', attempts, claimedUntil, updatedAt },
    ]);
    prisma.message.findFirst.mockResolvedValue(message);
    await service.dispatchDue(NOW);
    expect(prisma.storeOrderCustomerNotice.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'PROCESSING', claimedUntil: { lte: NOW } },
    }));
    expect(prisma.message.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        tenantId: 'tenant-1', direction: 'OUTBOUND', createdAt: { gte: at(-105_000) },
        metadata: { path: ['storeOrderNoticeId'], equals: 'notice-1' },
      },
    }));
    expect(prisma.storeOrderCustomerNotice.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'notice-1', tenantId: 'tenant-1', status: 'PROCESSING', claimedUntil },
      data: { ...data, claimedUntil: null },
    });
    expect(realtime.emitToTenant).toHaveBeenCalledExactlyOnceWith('tenant-1', 'store-order.updated', {});
  });
});

describe('customerNoticeReason', () => {
  it.each([
    ['EVOLUTION_HTTP_429', 'O WhatsApp limitou os envios desta conta.'],
    ['EVOLUTION_HTTP_403', 'O WhatsApp da loja recusou o envio. Verifique a conexão em Configurações > WhatsApp.'],
    ['EVOLUTION_HTTP_503', 'O WhatsApp não respondeu após 3 tentativas.'],
    ['EVOLUTION_HTTP_400', 'O WhatsApp recusou o envio. Confira o número do contato.'],
    ['EVOLUTION_NETWORK_UNCERTAIN', 'Não foi possível confirmar o envio. Confira a conversa no Atendimento antes de reenviar.'],
    ['ORDER_STATUS_CHANGED', 'O pedido mudou de status antes do envio.'],
    ['NOTICE_EXPIRED', 'O aviso ficou mais de 6 horas na fila sem envio.'],
    ['SOMETHING_ELSE', 'O aviso não foi enviado.'],
  ])('explains %s', (code, reason) => {
    expect(customerNoticeReason(code)).toBe(reason);
  });

  it('has no reason without an error code', () => {
    expect(customerNoticeReason(null)).toBeNull();
  });
});
