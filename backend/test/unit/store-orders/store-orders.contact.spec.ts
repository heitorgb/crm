import { StoreOrderStatus } from '@prisma/client';
import type { TenantContextService } from '../../../src/common/tenant-context/tenant-context.service.js';
import type { PrismaService } from '../../../src/infrastructure/prisma/prisma.service.js';
import type { RealtimeService } from '../../../src/infrastructure/realtime/realtime.service.js';
import type { ModulesService } from '../../../src/modules/modules/modules.service.js';
import type { StoreAccessService } from '../../../src/modules/store-access/store-access.service.js';
import { StoreOrdersService } from '../../../src/modules/store-orders/store-orders.service.js';

type NoticeRow = {
  id: string;
  tenantId: string;
  orderId: string;
  statusChangeId: string;
  orderStatus: StoreOrderStatus;
  contactId: string;
  whatsappInstanceId: string;
  status: string;
  errorCode: string | null;
};
type NoticeWhere = Record<string, unknown>;

function matchesNotice(notice: NoticeRow, where: NoticeWhere): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = notice[key as keyof NoticeRow];
    if (condition && typeof condition === 'object') {
      if ('in' in condition) return (condition.in as unknown[]).includes(value);
      if ('not' in condition) return value !== condition.not;
    }
    return value === condition;
  });
}

function harness(status: StoreOrderStatus = StoreOrderStatus.SEPARADO) {
  const order = {
    id: 'order-1', tenantId: 'tenant-1', status, contactId: null as string | null, uberDelivery: false,
    store: { whatsappInstanceId: 'instance-1' as string | null, deliveryConfirmationMode: 'AUTOMATIC' },
  };
  const contacts: Record<string, { id: string; name: string; phone: string | null }> = {
    'contact-1': { id: 'contact-1', name: 'Ana', phone: '5511912345678' },
    'contact-2': { id: 'contact-2', name: 'Bruno', phone: '5521912345678' },
  };
  const notices: NoticeRow[] = [];
  let changes = 0;
  const tx = {
    storeOrder: {
      findFirst: vi.fn().mockImplementation(async () => ({ ...order })),
      updateMany: vi.fn().mockImplementation(async ({ data }: { data: { status?: StoreOrderStatus; contactId?: string; uberDelivery?: boolean } }) => {
        if (data.contactId) order.contactId = data.contactId;
        if (data.status) order.status = data.status;
        if (data.uberDelivery !== undefined) order.uberDelivery = data.uberDelivery;
        return { count: 1 };
      }),
      findFirstOrThrow: vi.fn().mockImplementation(async () => ({
        ...order, store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null },
        contact: order.contactId ? { id: order.contactId, name: contacts[order.contactId]?.name, address: null } : null,
      })),
    },
    contact: {
      findFirst: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => contacts[where.id] ?? null),
    },
    storeOrderStatusChange: {
      create: vi.fn().mockImplementation(async () => ({ id: `change-${++changes}` })),
      findFirst: vi.fn().mockImplementation(async () => ({ id: `change-${changes || 1}` })),
    },
    whatsAppInstance: { findFirst: vi.fn().mockResolvedValue({ active: true, status: 'CONNECTED' }) },
    storeOrderCustomerNotice: {
      createMany: vi.fn().mockImplementation(async ({ data }: { data: Array<Omit<NoticeRow, 'id' | 'status' | 'errorCode'>> }) => {
        let count = 0;
        for (const row of data) {
          if (notices.some((notice) => notice.statusChangeId === row.statusChangeId && notice.contactId === row.contactId)) continue;
          notices.push({ ...row, id: `notice-${notices.length + 1}`, status: 'PENDING', errorCode: null });
          count += 1;
        }
        return { count };
      }),
      updateMany: vi.fn().mockImplementation(async ({ where, data }: { where: NoticeWhere; data: { status: string; errorCode?: string | null } }) => {
        const matched = notices.filter((notice) => matchesNotice(notice, where));
        for (const notice of matched) Object.assign(notice, { status: data.status, errorCode: data.errorCode ?? null });
        return { count: matched.length };
      }),
    },
  };
  const prisma = { $transaction: vi.fn().mockImplementation((fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) };
  const tenantContext = {
    requireContext: () => ({ tenantId: 'tenant-1', membershipId: 'member-1', userId: 'user-1', role: 'OWNER' }),
  };
  const realtime = { emitToTenant: vi.fn() };
  const modules = { isEnabled: vi.fn().mockResolvedValue(true) };
  const storeAccess = {
    current: vi.fn().mockResolvedValue({ restricted: true, storeIds: ['store-1'], instanceIds: ['instance-1'] }),
    storeOrderFilter: vi.fn().mockReturnValue({ storeId: { in: ['store-1'] } }),
    contactFilter: vi.fn().mockReturnValue({ stores: { some: { storeId: { in: ['store-1'] } } } }),
  };
  const service = new StoreOrdersService(
    prisma as unknown as PrismaService,
    tenantContext as unknown as TenantContextService,
    realtime as unknown as RealtimeService,
    modules as unknown as ModulesService,
    {} as never, {} as never, {} as never,
    storeAccess as unknown as StoreAccessService,
    {} as never,
  );
  return { service, order, contacts, notices, tx, modules, realtime };
}

describe('StoreOrdersService.updateContact', () => {
  it.each([StoreOrderStatus.SEPARADO, StoreOrderStatus.EM_ROTA])(
    'queues only the current %s notice for the store WhatsApp in the same transaction', async (status) => {
      const { service, tx, notices, realtime } = harness(status);
      const result = await service.updateContact('order-1', 'contact-1');

      expect(result.contactNotification).toEqual({
        status: 'QUEUED', message: 'Contato vinculado. Aviso na fila de envio pelo WhatsApp da loja.',
      });
      expect(tx.storeOrderStatusChange.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: 'tenant-1', orderId: 'order-1', status },
      }));
      expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledExactlyOnceWith({
        data: [{ tenantId: 'tenant-1', orderId: 'order-1', statusChangeId: 'change-1', orderStatus: status,
          contactId: 'contact-1', whatsappInstanceId: 'instance-1', queuedAt: expect.any(Date), nextAttemptAt: expect.any(Date) }],
        skipDuplicates: true,
      });
      expect(notices).toEqual([expect.objectContaining({ status: 'PENDING', orderStatus: status })]);
      expect(tx.storeOrder.updateMany.mock.invocationCallOrder[0])
        .toBeLessThan(tx.storeOrderCustomerNotice.createMany.mock.invocationCallOrder[0]);
      expect(realtime.emitToTenant).toHaveBeenCalledWith('tenant-1', 'store-order.updated', {});
    },
  );

  it.each([StoreOrderStatus.PENDENTE_SEPARACAO, StoreOrderStatus.SEPARANDO, StoreOrderStatus.OBSERVACAO, StoreOrderStatus.ENTREGUE])(
    'saves the contact without queuing a notice in %s', async (status) => {
      const { service, tx } = harness(status);
      const result = await service.updateContact('order-1', 'contact-1');
      expect(result.contactId).toBe('contact-1');
      expect(result.contactNotification.status).toBe('SKIPPED');
      expect(tx.storeOrder.updateMany).toHaveBeenCalledOnce();
      expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
    },
  );

  it('does not queue again when the same contact link is repeated', async () => {
    const { service, tx } = harness();
    await service.updateContact('order-1', 'contact-1');
    const repeated = await service.updateContact('order-1', 'contact-1');
    expect(repeated.contactNotification).toEqual({
      status: 'SKIPPED', message: 'Este contato já estava vinculado. Nenhum aviso foi reenviado.',
    });
    expect(tx.storeOrder.updateMany).toHaveBeenCalledOnce();
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledOnce();
  });

  it('discards the pending notice of a replaced contact and queues it again when the contact returns', async () => {
    const { service, notices } = harness();
    await service.updateContact('order-1', 'contact-1');
    expect((await service.updateContact('order-1', 'contact-2')).contactNotification.status).toBe('QUEUED');
    expect(notices).toEqual([
      expect.objectContaining({ contactId: 'contact-1', status: 'DISCARDED', errorCode: 'ORDER_CONTACT_CHANGED' }),
      expect.objectContaining({ contactId: 'contact-2', status: 'PENDING' }),
    ]);

    expect((await service.updateContact('order-1', 'contact-1')).contactNotification.status).toBe('QUEUED');
    expect(notices).toEqual([
      expect.objectContaining({ contactId: 'contact-1', status: 'PENDING', errorCode: null }),
      expect.objectContaining({ contactId: 'contact-2', status: 'DISCARDED', errorCode: 'ORDER_CONTACT_CHANGED' }),
    ]);
  });

  it('does not repeat a notice already sent to a contact that returns to the order', async () => {
    const { service, notices } = harness();
    await service.updateContact('order-1', 'contact-1');
    notices[0]!.status = 'SENT';
    await service.updateContact('order-1', 'contact-2');
    const returned = await service.updateContact('order-1', 'contact-1');
    expect(returned.contactNotification).toEqual({
      status: 'SKIPPED', message: 'Contato vinculado. O aviso do status atual já foi registrado para este contato.',
    });
    expect(notices[0]).toMatchObject({ contactId: 'contact-1', status: 'SENT' });
  });

  it('saves the Uber flag with the contact and preserves it when a retry omits the flag', async () => {
    const { service, tx } = harness();
    const linked = await service.updateContact('order-1', 'contact-1', true);
    expect(linked.uberDelivery).toBe(true);
    expect((await service.updateContact('order-1', 'contact-1')).uberDelivery).toBe(true);
    expect((await service.updateContact('order-1', 'contact-1', false)).uberDelivery).toBe(false);
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledOnce();
  });

  it('rejects a concurrent contact or status change before queuing', async () => {
    const { service, tx } = harness();
    tx.storeOrder.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.updateContact('order-1', 'contact-1')).rejects.toMatchObject({ code: 'ORDER_CONTACT_CONFLICT' });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('scopes the order and contact by tenant and authorized stores', async () => {
    const { service, tx } = harness();
    await service.updateContact('order-1', 'contact-1');
    expect(tx.storeOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'order-1', tenantId: 'tenant-1', AND: [{ storeId: { in: ['store-1'] } }] },
    }));
    expect(tx.contact.findFirst).toHaveBeenCalledWith({
      where: { id: 'contact-1', tenantId: 'tenant-1', AND: [{ stores: { some: { storeId: { in: ['store-1'] } } } }] },
      select: { id: true, name: true, phone: true },
    });
    expect(tx.storeOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', tenantId: 'tenant-1', contactId: null, status: 'SEPARADO', uberDelivery: false },
      data: { contactId: 'contact-1', customerName: 'Ana' },
    });
  });

  it.each(['order', 'contact'])('does not save or queue for an inaccessible %s', async (entity) => {
    const { service, tx } = harness();
    if (entity === 'order') tx.storeOrder.findFirst.mockResolvedValue(null);
    else tx.contact.findFirst.mockResolvedValue(null);
    await expect(service.updateContact('order-1', 'contact-1')).rejects.toMatchObject({
      code: entity === 'order' ? 'ORDER_NOT_FOUND' : 'CONTACT_NOT_FOUND',
    });
    expect(tx.storeOrder.updateMany).not.toHaveBeenCalled();
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('preserves the saved link and reports a missing store WhatsApp without queuing', async () => {
    const { service, order, tx } = harness();
    order.store.whatsappInstanceId = null;
    const result = await service.updateContact('order-1', 'contact-1');
    expect(result.contactId).toBe('contact-1');
    expect(result.contactNotification).toMatchObject({ status: 'FAILED', message: expect.stringContaining('Configurações > Lojas') });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('does not queue when attendance is disabled for the organization', async () => {
    const { service, modules, tx } = harness();
    modules.isEnabled.mockResolvedValue(false);
    const result = await service.updateContact('order-1', 'contact-1');
    expect(modules.isEnabled).toHaveBeenCalledWith('tenant-1', 'attendance');
    expect(result.contactId).toBe('contact-1');
    expect(result.contactNotification).toMatchObject({ status: 'FAILED', message: expect.stringContaining('indisponíveis') });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('reports a contact without phone without queuing', async () => {
    const { service, contacts, tx } = harness();
    contacts['contact-1']!.phone = null;
    const result = await service.updateContact('order-1', 'contact-1');
    expect(result.contactNotification).toMatchObject({ status: 'FAILED', message: expect.stringContaining('telefone cadastrado') });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('queues and explains that a disconnected store WhatsApp sends after reconnecting', async () => {
    const { service, tx } = harness();
    tx.whatsAppInstance.findFirst.mockResolvedValue({ active: true, status: 'DISCONNECTED' });
    const result = await service.updateContact('order-1', 'contact-1');
    expect(result.contactNotification).toEqual({
      status: 'QUEUED',
      message: 'Contato vinculado. Aviso na fila. O WhatsApp da loja está desconectado; o envio acontece quando ele reconectar.',
    });
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledOnce();
  });
});

describe('StoreOrdersService.updateStatus notifications', () => {
  it.each([
    [StoreOrderStatus.SEPARANDO, StoreOrderStatus.SEPARADO],
    [StoreOrderStatus.SEPARADO, StoreOrderStatus.EM_ROTA],
  ])('queues the %s to %s notice after recording the change', async (previous, status) => {
    const { service, order, tx } = harness(previous);
    order.contactId = 'contact-1';
    const result = await service.updateStatus('order-1', status);
    expect(result).toMatchObject({
      status, contact: { id: 'contact-1' },
      statusNotification: { status: 'QUEUED', message: 'Status atualizado. Aviso na fila de envio pelo WhatsApp da loja.' },
    });
    expect(tx.storeOrderStatusChange.create).toHaveBeenCalledWith({
      data: { tenantId: 'tenant-1', orderId: 'order-1', previousStatus: previous, status, actorMembershipId: 'member-1', origin: 'CRM_USER' },
      select: { id: true },
    });
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ tenantId: 'tenant-1', orderId: 'order-1', statusChangeId: 'change-1', orderStatus: status,
        contactId: 'contact-1', whatsappInstanceId: 'instance-1', queuedAt: expect.any(Date), nextAttemptAt: expect.any(Date) }],
      skipDuplicates: true,
    });
    expect(tx.storeOrderStatusChange.create.mock.invocationCallOrder[0])
      .toBeLessThan(tx.storeOrderCustomerNotice.createMany.mock.invocationCallOrder[0]);
    await expect(service.updateStatus('order-1', status)).rejects.toMatchObject({ code: 'ORDER_STATUS_INVALID' });
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledOnce();
  });

  it('discards a pending separation notice when the order leaves for delivery', async () => {
    const { service, order, notices } = harness(StoreOrderStatus.SEPARANDO);
    order.contactId = 'contact-1';
    await service.updateStatus('order-1', StoreOrderStatus.SEPARADO);
    await service.updateStatus('order-1', StoreOrderStatus.EM_ROTA);
    expect(notices).toEqual([
      expect.objectContaining({ orderStatus: 'SEPARADO', statusChangeId: 'change-1', status: 'DISCARDED', errorCode: 'ORDER_STATUS_CHANGED' }),
      expect.objectContaining({ orderStatus: 'EM_ROTA', statusChangeId: 'change-2', status: 'PENDING' }),
    ]);
  });

  it('discards pending notices when the order moves to a status without notice', async () => {
    const { service, order, notices, tx, modules } = harness(StoreOrderStatus.SEPARANDO);
    order.contactId = 'contact-1';
    await service.updateStatus('order-1', StoreOrderStatus.SEPARADO);
    modules.isEnabled.mockClear();
    const result = await service.updateStatus('order-1', StoreOrderStatus.OBSERVACAO);
    expect(result.statusNotification.status).toBe('SKIPPED');
    expect(modules.isEnabled).not.toHaveBeenCalled();
    expect(notices).toEqual([expect.objectContaining({ status: 'DISCARDED', errorCode: 'ORDER_STATUS_CHANGED' })]);
    expect(tx.storeOrderCustomerNotice.createMany).toHaveBeenCalledOnce();
  });

  it('reports a missing store WhatsApp and preserves the new order status', async () => {
    const { service, order, tx } = harness(StoreOrderStatus.SEPARANDO);
    order.contactId = 'contact-1';
    order.store.whatsappInstanceId = null;
    const result = await service.updateStatus('order-1', StoreOrderStatus.SEPARADO);
    expect(result).toMatchObject({ status: 'SEPARADO', statusNotification: { status: 'FAILED', message: expect.stringContaining('Configurações > Lojas') } });
    expect(tx.storeOrderStatusChange.create).toHaveBeenCalledOnce();
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('reports a missing contact instead of silently skipping the notice', async () => {
    const { service, tx } = harness(StoreOrderStatus.SEPARANDO);
    const result = await service.updateStatus('order-1', StoreOrderStatus.SEPARADO);
    expect(result).toMatchObject({ status: 'SEPARADO', statusNotification: { status: 'FAILED', message: expect.stringContaining('vincule um contato') } });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('reports a contact without phone and preserves the new order status', async () => {
    const { service, order, contacts, tx } = harness(StoreOrderStatus.SEPARANDO);
    order.contactId = 'contact-1';
    contacts['contact-1']!.phone = null;
    const result = await service.updateStatus('order-1', StoreOrderStatus.SEPARADO);
    expect(result).toMatchObject({ status: 'SEPARADO', statusNotification: { status: 'FAILED', message: expect.stringContaining('telefone cadastrado') } });
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('does not queue for the separating status', async () => {
    const { service, order, tx, modules } = harness(StoreOrderStatus.PENDENTE_SEPARACAO);
    order.contactId = 'contact-1';
    const result = await service.updateStatus('order-1', StoreOrderStatus.SEPARANDO);
    expect(result.statusNotification.status).toBe('SKIPPED');
    expect(modules.isEnabled).not.toHaveBeenCalled();
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });

  it('does not queue when the order is inaccessible or a concurrent status change wins', async () => {
    const { service, order, tx } = harness(StoreOrderStatus.SEPARANDO);
    order.contactId = 'contact-1';
    tx.storeOrder.findFirst.mockResolvedValueOnce(null);
    await expect(service.updateStatus('order-1', StoreOrderStatus.SEPARADO)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
    tx.storeOrder.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.updateStatus('order-1', StoreOrderStatus.SEPARADO)).rejects.toMatchObject({ code: 'ORDER_STATUS_CONFLICT' });
    expect(tx.storeOrderStatusChange.create).not.toHaveBeenCalled();
    expect(tx.storeOrderCustomerNotice.createMany).not.toHaveBeenCalled();
  });
});
