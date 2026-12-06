import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { MockInstance } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service.js';
import { RealtimeService } from '../../src/infrastructure/realtime/realtime.service.js';
import { FcmClient } from '../../src/infrastructure/push/fcm.client.js';
import { StoreOrderCustomerNoticeDispatcherService } from '../../src/modules/store-orders/store-order-customer-notice-dispatcher.service.js';
import { StoreOrderDeliverySchedulerService } from '../../src/modules/store-orders/store-order-delivery-scheduler.service.js';
import { StoreOrderWhatsAppReminderService } from '../../src/modules/store-orders/store-order-whatsapp-reminder.service.js';
import { ConversationProcessingService } from '../../src/modules/conversations/conversation-processing.service.js';
import { EvolutionClient, EvolutionRequestError } from '../../src/modules/whatsapp/evolution/evolution.client.js';
import { authHeaders, cleanupTenants, createTestApp, seedMember, seedTenant, type SeededTenant, type TestApp } from './crm.helpers.js';

describe('Store order approval (integration)', () => {
  let context: TestApp;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let realtime: RealtimeService;
  let deliveryScheduler: StoreOrderDeliverySchedulerService;
  let dispatcher: StoreOrderCustomerNoticeDispatcherService;
  let ownerA: SeededTenant;
  let ownerB: SeededTenant;

  beforeAll(async () => {
    context = await createTestApp();
    app = context.app;
    prisma = context.prisma;
    realtime = app.get(RealtimeService);
    deliveryScheduler = app.get(StoreOrderDeliverySchedulerService);
    dispatcher = app.get(StoreOrderCustomerNoticeDispatcherService);
  });

  afterAll(async () => { await context.close(); });

  beforeEach(async () => {
    ownerA = await seedTenant(app, prisma, { name: 'Orders A' });
    ownerB = await seedTenant(app, prisma, { name: 'Orders B' });
  });

  afterEach(async () => { await cleanupTenants(prisma, [ownerA, ownerB]); });

  async function createStore(owner: SeededTenant) {
    const response = await app.inject({
      method: 'POST', url: '/api/store-orders/stores', headers: authHeaders(owner),
      payload: { name: 'Loja teste', externalCode: randomUUID() },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; secret: string };
  }

  function approve(storeId: string, secret: string, externalOrderId = '123', approvedAt = '2026-11-05T12:00:00.000Z') {
    return app.inject({
      method: 'POST', url: `/api/store-orders/stores/${storeId}/approved`,
      headers: { authorization: `Bearer ${secret}` },
      payload: { externalOrderId, approvedAt, customerName: 'Ana' },
    });
  }

  it('starts an approved order in SEPARANDO and records the initial status once', async () => {
    const emitted = vi.spyOn(realtime, 'emitToTenant');
    const store = await createStore(ownerA);
    const first = await approve(store.id, store.secret);
    const replay = await approve(store.id, store.secret);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ created: true, status: 'SEPARANDO' });
    expect(replay.json()).toMatchObject({ id: first.json().id, created: false, status: 'SEPARANDO' });
    expect(await prisma.storeOrder.count({ where: { tenantId: ownerA.tenantId } })).toBe(1);
    expect(await prisma.storeOrderStatusChange.findMany({ where: { tenantId: ownerA.tenantId } })).toEqual([
      expect.objectContaining({
        orderId: first.json().id,
        previousStatus: null,
        status: 'SEPARANDO',
        origin: 'STORE_APPROVAL',
      }),
    ]);
    expect(emitted).toHaveBeenCalledExactlyOnceWith(ownerA.tenantId, 'store-order.updated', {});
    emitted.mockRestore();
  });

  it('stores item and total snapshots, scopes detail access, and enriches an older approval', async () => {
    const store = await createStore(ownerA);
    const first = await approve(store.id, store.secret, 'items-123');
    const orderId = first.json().id as string;
    const items = [{ productCode: '42', description: 'Peça azul', quantity: '2.0000', unitPrice: '25.5000', lineTotal: '51.0000' }];
    const replay = await app.inject({ method: 'POST', url: `/api/store-orders/stores/${store.id}/approved`,
      headers: { authorization: `Bearer ${store.secret}` },
      payload: { externalOrderId: 'items-123', approvedAt: '2026-11-05T12:00:00.000Z', items, totalAmount: '51.0000' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ id: orderId, created: false, status: 'SEPARANDO' });
    const detail = await app.inject({ method: 'GET', url: `/api/store-orders/${orderId}`, headers: authHeaders(ownerA) });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ items, totalAmount: '51', storeId: store.id });
    expect((await app.inject({ method: 'GET', url: `/api/store-orders/${orderId}`, headers: authHeaders(ownerB) })).statusCode).toBe(404);
    const list = await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(ownerA) });
    expect(list.json().data[0]).not.toHaveProperty('items');
    expect(await prisma.storeOrderStatusChange.count({ where: { orderId } })).toBe(1);

    const next = await app.inject({ method: 'POST', url: `/api/store-orders/stores/${store.id}/approved`,
      headers: { authorization: `Bearer ${store.secret}` },
      payload: { externalOrderId: 'items-124', approvedAt: '2026-11-05T12:00:00.000Z', items, totalAmount: '51.0000' },
    });
    expect(next.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/store-orders/${next.json().id}`,
      headers: authHeaders(ownerA) })).json()).toMatchObject({ items, totalAmount: '51' });
  });

  it('synchronizes versioned quantity changes and a soft deletion across the store and CRM', async () => {
    const store = await createStore(ownerA);
    const foreign = await createStore(ownerB);
    const published = (revision: number, quantity: number, cancelled = false) => ({
      revision, cancelled, totalAmount: String(quantity * 10 + 12),
      items: [
        { productCode: '42', colorCode: '1', description: 'Peça azul', quantity: String(quantity), unitPrice: '10', lineTotal: String(quantity * 10) },
        { productCode: '42', colorCode: '2', description: 'Peça preta', quantity: '1', unitPrice: '12', lineTotal: '12' },
      ],
    });
    const push = (snapshot: ReturnType<typeof published>) => app.inject({
      method: 'POST', url: `/api/store-orders/stores/${store.id}/approved`,
      headers: { authorization: `Bearer ${store.secret}` },
      payload: { externalOrderId: '123', approvedAt: '2026-11-05T12:00:00.000Z', ...snapshot },
    });
    const legacy = await approve(store.id, store.secret);
    const { id } = legacy.json() as { id: string };
    const orderPath = `/api/store-orders/${id}`;
    const commandsPath = `/api/store-orders/stores/${store.id}/commands`;
    const actorHeaders = authHeaders(ownerA);
    const storeHeaders = { authorization: `Bearer ${store.secret}` };
    const detail = () => app.inject({ method: 'GET', url: orderPath, headers: actorHeaders });
    const queue = (revision: number) => app.inject({
      method: 'PATCH', url: `${orderPath}/items`, headers: actorHeaders,
      payload: { revision, items: [{ productCode: '42', colorCode: '1', quantity: 3 }] },
    });
    const complete = (commandId: string, snapshot: ReturnType<typeof published>) => app.inject({
      method: 'POST', url: `${commandsPath}/${commandId}/result`, headers: storeHeaders, payload: { snapshot },
    });

    expect((await queue(0)).statusCode).toBe(409);
    const refresh = await app.inject({ method: 'POST', url: `${orderPath}/refresh-items`, headers: actorHeaders });
    expect(refresh.statusCode).toBe(202);
    expect((await complete(refresh.json().id, published(0, 1))).statusCode).toBe(204);
    const edit = await queue(0);
    expect(edit.statusCode).toBe(202);
    expect((await queue(0)).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: orderPath, headers: authHeaders(ownerB) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: commandsPath, headers: { authorization: `Bearer ${foreign.secret}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: commandsPath, headers: storeHeaders })).json()).toEqual([
      { id: edit.json().id, externalOrderId: '123', kind: 'EDIT_QUANTITIES', expectedRevision: 0,
        items: [{ productCode: '42', colorCode: '1', quantity: 3 }] },
    ]);
    expect((await detail()).json()).toMatchObject({ storeRevision: 0, totalAmount: '22' });
    expect((await complete(edit.json().id, published(1, 3))).statusCode).toBe(204);
    expect((await detail()).json()).toMatchObject({ storeRevision: 1, totalAmount: '42', items: published(1, 3).items });
    expect((await push(published(2, 4))).statusCode).toBe(200);
    expect((await push(published(1, 3))).statusCode).toBe(200);
    expect((await detail()).json()).toMatchObject({ storeRevision: 2, totalAmount: '52' });

    const cancellation = await app.inject({ method: 'DELETE', url: orderPath, headers: actorHeaders });
    expect(cancellation.statusCode).toBe(202);
    expect((await detail()).json().status).toBe('SEPARANDO');
    for (const snapshot of [published(3, 4, true), published(3, 4, true)]) {
      expect((await complete(cancellation.json().id, snapshot)).statusCode).toBe(204);
    }
    expect((await detail()).json()).toMatchObject({ status: 'EXCLUIDO', storeRevision: 3 });
    const list = await app.inject({ method: 'GET', url: '/api/store-orders', headers: actorHeaders });
    expect(list.json().data).toEqual([]);
    expect(await prisma.storeOrderStatusChange.findMany({ where: { tenantId: ownerA.tenantId, orderId: id, status: 'EXCLUIDO' } }))
      .toEqual([expect.objectContaining({ actorMembershipId: ownerA.membershipId, previousStatus: 'SEPARANDO' })]);
  });

  it('rejects a foreign or invalid store credential', async () => {
    const a = await createStore(ownerA);
    const b = await createStore(ownerB);
    expect((await approve(a.id, b.secret)).statusCode).toBe(401);
    expect((await approve(a.id, 'wrong')).statusCode).toBe(401);
    expect(await prisma.storeOrder.count({ where: { tenantId: { in: [ownerA.tenantId, ownerB.tenantId] } } })).toBe(0);
  });

  it.each(['SEPARANDO', 'SEPARADO', 'EM_ROTA'] as const)(
    'links a contact in %s and notifies only the current eligible status once', async (status) => {
      const processing = app.get(ConversationProcessingService);
      const send = vi.spyOn(processing, 'sendStoredTextToConversation').mockImplementation(async () => ({
        conversationId: 'test-conversation', messageId: randomUUID(), externalMessageId: 'test-external', status: 'SENT',
      }));
      try {
        const store = await createStore(ownerA);
        const instance = await prisma.whatsAppInstance.create({
          data: { tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `order-${randomUUID()}`, status: 'CONNECTED' },
        });
        await prisma.store.update({ where: { id: store.id }, data: { whatsappInstanceId: instance.id } });
        const approved = await approve(store.id, store.secret);
        const id = approved.json().id as string;
        if (status !== 'SEPARANDO') {
          for (const next of ['SEPARADO', ...(status === 'EM_ROTA' ? ['EM_ROTA'] : [])]) {
            expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${id}/status`,
              headers: authHeaders(ownerA), payload: { status: next } })).statusCode).toBe(200);
          }
        }
        const contact = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Ana', phone: '5511912345678' } });
        const foreignContact = await prisma.contact.create({ data: { tenantId: ownerB.tenantId, name: 'Outra organização' } });
        const link = (owner: SeededTenant, contactId: string) => app.inject({
          method: 'PATCH', url: `/api/store-orders/${id}/contact`, headers: authHeaders(owner), payload: { contactId },
        });
        expect((await link(ownerB, foreignContact.id)).statusCode).toBe(404);
        expect((await link(ownerA, foreignContact.id)).statusCode).toBe(404);
        expect(send).not.toHaveBeenCalled();

        const response = await link(ownerA, contact.id);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ contactId: contact.id, status,
          contactNotification: { status: status === 'SEPARANDO' ? 'SKIPPED' : 'QUEUED' } });
        expect((await link(ownerA, contact.id)).json().contactNotification.status).toBe('SKIPPED');
        expect(send).not.toHaveBeenCalled();
        const now = new Date();
        await dispatcher.dispatchDue(now);
        await dispatcher.dispatchDue(new Date(now.getTime() + 60_000));
        if (status === 'SEPARANDO') expect(send).not.toHaveBeenCalled();
        else {
          expect(send).toHaveBeenCalledOnce();
          expect(send).toHaveBeenCalledWith(expect.objectContaining({
            tenantId: ownerA.tenantId,
            metadata: { storeOrderId: id, storeOrderStatus: status, storeOrderNoticeId: expect.any(String) },
            text: expect.stringContaining(status === 'SEPARADO' ? 'separado e pronto' : 'saiu para entrega'),
          }));
        }
        expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id } })).contactId).toBe(contact.id);
      } finally {
        send.mockRestore();
      }
    },
  );

  it('allows the same external order ID in separate stores', async () => {
    const a = await createStore(ownerA);
    const b = await createStore(ownerB);
    expect((await approve(a.id, a.secret)).json().created).toBe(true);
    expect((await approve(b.id, b.secret)).json().created).toBe(true);
    expect(await prisma.storeOrder.count({ where: { tenantId: { in: [ownerA.tenantId, ownerB.tenantId] } } })).toBe(2);
  });

  it.each([true, false])('reports notifications when moving a previously linked order (store WhatsApp configured: %s)', async (configured) => {
    const send = vi.spyOn(app.get(ConversationProcessingService), 'sendStoredTextToConversation').mockImplementation(async () => ({
      conversationId: 'test-conversation', messageId: randomUUID(), externalMessageId: 'test-external', status: 'SENT',
    }));
    try {
      const store = await createStore(ownerA);
      if (configured) {
        const instance = await prisma.whatsAppInstance.create({ data: {
          tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `status-${randomUUID()}`, status: 'CONNECTED',
        } });
        await prisma.store.update({ where: { id: store.id }, data: { whatsappInstanceId: instance.id } });
      }
      const contact = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Contato do pedido', phone: '5511912345678' } });
      const approved = await approve(store.id, store.secret);
      const id = approved.json().id as string;
      const linked = await app.inject({ method: 'PATCH', url: `/api/store-orders/${id}/contact`,
        headers: authHeaders(ownerA), payload: { contactId: contact.id } });
      expect(linked.json().contactNotification.status).toBe('SKIPPED');
      const move = (status: string) => app.inject({ method: 'PATCH', url: `/api/store-orders/${id}/status`,
        headers: authHeaders(ownerA), payload: { status } });
      for (const [index, status] of ['SEPARADO', 'EM_ROTA'].entries()) {
        const moved = await move(status);
        expect(moved.statusCode).toBe(200);
        expect(moved.json()).toMatchObject({ status, contact: { id: contact.id }, store: { id: store.id },
          statusNotification: { status: configured ? 'QUEUED' : 'FAILED' } });
        if (!configured) expect(moved.json().statusNotification.message).toContain('Configurações > Lojas');
        expect((await move(status)).statusCode).toBe(409);
        await dispatcher.dispatchDue(new Date(Date.now() + index * 15_000));
      }
      expect(send).toHaveBeenCalledTimes(configured ? 2 : 0);
      expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id } })).status).toBe('EM_ROTA');
    } finally {
      send.mockRestore();
    }
  });

  it('sends delivery notices for a member who can only use Deliveries', async () => {
    const member = await seedMember(app, prisma, ownerA.tenantId, { name: 'Separador' });
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const send = vi.spyOn(evolution, 'sendText').mockImplementation(async () => ({ externalMessageId: randomUUID(), raw: {} }));
    try {
      const store = await createStore(ownerA);
      const granted = await app.inject({ method: 'PATCH', url: `/api/members/${member.membershipId}`,
        headers: authHeaders(ownerA), payload: { storeIds: [store.id], moduleKeys: ['deliveries'] } });
      expect(granted.statusCode).toBe(200);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `delivery-only-${randomUUID()}`, status: 'CONNECTED',
      } });
      await prisma.store.update({ where: { id: store.id }, data: { whatsappInstanceId: instance.id } });
      const phone = '5511912345678';
      const contact = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Contato do pedido', phone } });
      const approved = await approve(store.id, store.secret);
      expect(approved.statusCode).toBe(200);
      const id = approved.json().id as string;
      const linked = await app.inject({ method: 'PATCH', url: `/api/store-orders/${id}/contact`,
        headers: authHeaders(ownerA), payload: { contactId: contact.id } });
      expect(linked.statusCode).toBe(200);

      const headers = authHeaders(member);
      const available = await app.inject({ method: 'GET', url: '/api/modules/enabled', headers });
      expect(available.statusCode).toBe(200);
      expect(available.json()).toEqual({ modules: ['deliveries'] });
      for (const [index, status] of ['SEPARADO', 'EM_ROTA'].entries()) {
        const moved = await app.inject({ method: 'PATCH', url: `/api/store-orders/${id}/status`, headers, payload: { status } });
        expect(moved.statusCode).toBe(200);
        expect(moved.json()).toMatchObject({ status, statusNotification: { status: 'QUEUED' } });
        await dispatcher.dispatchDue(new Date(Date.now() + index * 15_000));
      }
      expect(send.mock.calls.map(([instanceName, destination, text]) => [instanceName, destination, text])).toEqual([
        [instance.instanceName, expect.stringContaining(phone), expect.stringContaining('separado e pronto')],
        [instance.instanceName, expect.stringContaining(phone), expect.stringContaining('saiu para entrega')],
      ]);
      const conversation = await prisma.conversation.findFirstOrThrow({
        where: { tenantId: ownerA.tenantId, whatsappInstanceId: instance.id, contactId: contact.id },
      });
      expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId, conversationId: conversation.id, status: 'SENT' } })).toBe(2);
      const access = await app.inject({ method: 'GET', url: `/api/conversations/${conversation.id}`, headers });
      expect(access.statusCode).toBe(403);
      expect(access.json().code).toBe('MODULE_FORBIDDEN');
    } finally {
      configured.mockRestore();
      send.mockRestore();
      await prisma.user.delete({ where: { id: member.userId } });
    }
  });

  it('blocks delivery operations for a disabled organization without affecting another', async () => {
    const a = await createStore(ownerA);
    const b = await createStore(ownerB);
    const module = await prisma.module.findUniqueOrThrow({ where: { key: 'deliveries' } });
    await prisma.tenantModule.create({ data: { tenantId: ownerA.tenantId, moduleId: module.id, enabled: false } });

    const listA = await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(ownerA) });
    expect(listA.statusCode).toBe(403);
    expect(listA.json()).toMatchObject({ code: 'MODULE_DISABLED' });
    const approvedA = await approve(a.id, a.secret);
    expect(approvedA.statusCode).toBe(403);
    expect(await prisma.storeOrder.count({ where: { tenantId: ownerA.tenantId } })).toBe(0);

    expect((await approve(b.id, b.secret)).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(ownerB) })).statusCode).toBe(200);
  });

  it('creates a manual order for a contact of the current tenant and moves its status', async () => {
    const store = await createStore(ownerA);
    const contact = await prisma.contact.create({
      data: { tenantId: ownerA.tenantId, name: 'Contato teste', phone: `55${Date.now()}` },
    });
    const created = await app.inject({
      method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(ownerA),
      payload: { storeId: store.id, contactId: contact.id, orderText: 'Pedido recebido por telefone' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ status: 'SEPARANDO', contactId: contact.id, uberDelivery: false });
    expect(created.json().externalOrderId).toMatch(/^manual:/);

    const moved = await app.inject({
      method: 'PATCH', url: `/api/store-orders/${created.json().id}/status`,
      headers: authHeaders(ownerA), payload: { status: 'SEPARADO' },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().status).toBe('SEPARADO');
    expect(await prisma.storeOrderStatusChange.count({ where: { orderId: created.json().id } })).toBe(2);

    const foreign = await app.inject({
      method: 'PATCH', url: `/api/store-orders/${created.json().id}/status`,
      headers: authHeaders(ownerB), payload: { status: 'EM_ROTA' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('rejects a contact belonging to another tenant for a manual order', async () => {
    const store = await createStore(ownerA);
    const foreignContact = await prisma.contact.create({
      data: { tenantId: ownerB.tenantId, name: 'Outro contato' },
    });
    const response = await app.inject({
      method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(ownerA),
      payload: { storeId: store.id, contactId: foreignContact.id, orderText: 'Texto' },
    });
    expect(response.statusCode).toBe(404);
    expect(await prisma.storeOrder.count({ where: { tenantId: ownerA.tenantId } })).toBe(0);
  });

  it('reuses a manual order when saving with the same request ID is retried', async () => {
    const store = await createStore(ownerA);
    const contact = await prisma.contact.create({
      data: { tenantId: ownerA.tenantId, name: 'Contato teste' },
    });
    const payload = { requestId: randomUUID(), storeId: store.id, contactId: contact.id, orderText: 'Pedido manual', uberDelivery: true };
    const send = () => app.inject({ method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(ownerA), payload });
    const first = await send();
    const retry = await send();
    expect(first.statusCode).toBe(201);
    expect(first.json().uberDelivery).toBe(true);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    const conflict = await app.inject({ method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(ownerA),
      payload: { ...payload, uberDelivery: false } });
    expect(conflict.statusCode).toBe(409);
    expect(await prisma.storeOrder.count({ where: { tenantId: ownerA.tenantId } })).toBe(1);
    expect(await prisma.storeOrderStatusChange.count({ where: { tenantId: ownerA.tenantId } })).toBe(1);
  });

  it('keeps Uber deliveries out of the courier’s list, history, direct access and push without widening store access', async () => {
    const courier = await seedMember(app, prisma, ownerA.tenantId, { name: 'Motoboy' });
    const fcm = app.get(FcmClient);
    const configured = vi.spyOn(fcm, 'isConfigured').mockReturnValue(true);
    const send = vi.spyOn(fcm, 'send').mockResolvedValue('sent');
    try {
      const store = await createStore(ownerA);
      const anotherStore = await createStore(ownerA);
      const own = (await approve(store.id, store.secret, 'own')).json().id as string;
      const uber = (await approve(store.id, store.secret, 'uber')).json().id as string;
      const another = (await approve(anotherStore.id, anotherStore.secret, 'other')).json().id as string;
      const contact = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Cliente Uber' } });
      const detail = (actor: SeededTenant, id: string) => app.inject({
        method: 'GET', url: `/api/store-orders/${id}`, headers: authHeaders(actor),
      });
      const link = (actor: SeededTenant, id: string, uberDelivery: boolean) => app.inject({
        method: 'PATCH', url: `/api/store-orders/${id}/contact`, headers: authHeaders(actor),
        payload: { contactId: contact.id, uberDelivery },
      });
      const move = (actor: SeededTenant, id: string, status: string) => app.inject({
        method: 'PATCH', url: `/api/store-orders/${id}/status`, headers: authHeaders(actor), payload: { status },
      });
      const list = (actor: SeededTenant, query = '') => app.inject({
        method: 'GET', url: `/api/store-orders${query}`, headers: authHeaders(actor),
      });
      const updateCourier = (payload: { storeIds?: string[]; canViewUberDeliveries?: boolean }) => app.inject({
        method: 'PATCH', url: `/api/members/${courier.membershipId}`, headers: authHeaders(ownerA), payload,
      });

      expect((await detail(ownerA, uber)).json().uberDelivery).toBe(false);
      expect((await link(ownerA, uber, true)).json()).toMatchObject({ contactId: contact.id, uberDelivery: true });
      expect((await updateCourier({ storeIds: [store.id] })).json().canViewUberDeliveries).toBe(true);
      expect((await detail(courier, uber)).statusCode).toBe(200);
      expect((await updateCourier({ canViewUberDeliveries: false })).json()).toMatchObject({
        storeIds: [store.id], canViewUberDeliveries: false,
      });

      expect((await list(courier)).json()).toMatchObject({ data: [{ id: own }], counts: { SEPARANDO: 1 }, canViewUberDeliveries: false });
      expect((await list(courier, '?search=uber')).json().data).toEqual([]);
      for (const id of [uber, another]) expect((await detail(courier, id)).statusCode).toBe(404);
      expect((await detail(ownerB, uber)).statusCode).toBe(404);
      expect((await move(courier, uber, 'SEPARADO')).statusCode).toBe(404);
      expect((await link(courier, uber, false)).statusCode).toBe(404);
      expect((await link(courier, own, true)).statusCode).toBe(403);

      await prisma.store.update({ where: { id: store.id }, data: { separationReminderMinutes: 5 } });
      const device = await prisma.pushDevice.create({ data: {
        tenantId: ownerA.tenantId, tenantUserId: courier.membershipId, token: randomUUID(), platform: 'ANDROID',
      } });
      await deliveryScheduler.scan(new Date('2026-11-05T12:06:00.000Z'));
      expect(send).toHaveBeenCalledExactlyOnceWith(device.token, expect.objectContaining({ body: expect.stringContaining('Ana · Loja teste') }));

      for (const status of ['SEPARADO', 'EM_ROTA', 'ENTREGUE']) {
        expect((await move(ownerA, uber, status)).statusCode).toBe(200);
      }
      expect((await list(courier, '?status=ENTREGUE')).json()).toMatchObject({ data: [], counts: { SEPARANDO: 1 } });
      expect((await list(ownerA, '?status=ENTREGUE')).json()).toMatchObject({ data: [{ id: uber }], counts: { ENTREGUE: 1 } });
    } finally {
      configured.mockRestore();
      send.mockRestore();
      await prisma.user.delete({ where: { id: courier.userId } });
    }
  });

  it('manages only its own stores, changes delivery mode, and rotates the credential', async () => {
    const store = await createStore(ownerA);
    const foreign = await createStore(ownerB);
    const listed = await app.inject({ method: 'GET', url: '/api/store-orders/stores/manage', headers: authHeaders(ownerA) });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);
    expect(listed.json()[0]).not.toHaveProperty('secret');
    expect(listed.json()[0]).not.toHaveProperty('integrationSecretHash');

    const updated = await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`,
      headers: authHeaders(ownerA), payload: { name: 'Loja A', deliveryConfirmationMode: 'MANUAL' } });
    expect(updated.json()).toMatchObject({ name: 'Loja A', deliveryConfirmationMode: 'MANUAL' });
    const foreignUpdate = await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${foreign.id}`,
      headers: authHeaders(ownerA), payload: { active: false } });
    expect(foreignUpdate.statusCode).toBe(404);

    const rotated = await app.inject({ method: 'POST', url: `/api/store-orders/stores/${store.id}/rotate-secret`,
      headers: authHeaders(ownerA) });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().secret).toMatch(/^whk_/);
    expect((await approve(store.id, store.secret)).statusCode).toBe(401);
    expect((await approve(store.id, rotated.json().secret)).statusCode).toBe(200);
  });

  it('prevents ordinary members from managing stores', async () => {
    const member = await seedMember(app, prisma, ownerA.tenantId, { name: 'Orders member' });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/store-orders/stores',
        headers: authHeaders(member), payload: { name: 'Teste', externalCode: randomUUID() } });
      expect(response.statusCode).toBe(403);
      const list = await app.inject({ method: 'GET', url: '/api/store-orders/stores/manage', headers: authHeaders(member) });
      expect(list.statusCode).toBe(403);
    } finally {
      await prisma.tenantUser.delete({ where: { id: member.membershipId } });
      await prisma.user.delete({ where: { id: member.userId } });
    }
  });

  it('shares card visibility within one organization and restricts changes to administrators', async () => {
    const member = await seedMember(app, prisma, ownerA.tenantId, { name: 'Cards member' });
    try {
      const initial = await app.inject({ method: 'GET', url: '/api/store-orders/cards', headers: authHeaders(ownerA) });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().statuses).toHaveLength(6);

      const changed = await app.inject({ method: 'PATCH', url: '/api/store-orders/cards',
        headers: authHeaders(ownerA), payload: { statuses: ['PENDENTE_SEPARACAO', 'EM_ROTA'] } });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toEqual({ statuses: ['PENDENTE_SEPARACAO', 'EM_ROTA'] });
      const memberView = await app.inject({ method: 'GET', url: '/api/store-orders/cards', headers: authHeaders(member) });
      expect(memberView.json()).toEqual(changed.json());
      const otherTenant = await app.inject({ method: 'GET', url: '/api/store-orders/cards', headers: authHeaders(ownerB) });
      expect(otherTenant.json().statuses).toHaveLength(6);
      expect((await app.inject({ method: 'PATCH', url: '/api/store-orders/cards',
        headers: authHeaders(member), payload: { statuses: [] } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PATCH', url: '/api/store-orders/cards',
        headers: authHeaders(ownerA), payload: { statuses: ['EM_ROTA', 'EM_ROTA'] } })).statusCode).toBe(400);
    } finally {
      await prisma.tenantUser.delete({ where: { id: member.membershipId } });
      await prisma.user.delete({ where: { id: member.userId } });
    }
  });

  it('uploads and removes a store logo without exposing it to another tenant', async () => {
    const store = await createStore(ownerA);
    const boundary = `----orderup${randomUUID()}`;
    const image = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#2563eb' } }).png().toBuffer();
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
      image,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const url = `/api/store-orders/stores/${store.id}/logo`;
    const uploaded = await app.inject({ method: 'POST', url,
      headers: { ...authHeaders(ownerA), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
    expect(uploaded.statusCode).toBe(200);
    expect(uploaded.json().logoUpdatedAt).toBeTruthy();
    expect((await app.inject({ method: 'GET', url: '/api/store-orders/stores', headers: authHeaders(ownerA) })).json()[0].logoUpdatedAt).toBeTruthy();

    const owned = await app.inject({ method: 'GET', url, headers: authHeaders(ownerA) });
    expect(owned.statusCode).toBe(200);
    expect(owned.headers['content-type']).toContain('image/jpeg');
    expect((await app.inject({ method: 'GET', url, headers: authHeaders(ownerB) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url, headers: authHeaders(ownerA) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url, headers: authHeaders(ownerA) })).statusCode).toBe(404);
  });

  it('confirms only due automatic deliveries once and records their origin', async () => {
    const store = await createStore(ownerA);
    const approved = await approve(store.id, store.secret);
    const orderId = approved.json().id as string;
    for (const status of ['SEPARADO', 'EM_ROTA']) {
      const moved = await app.inject({ method: 'PATCH', url: `/api/store-orders/${orderId}/status`,
        headers: authHeaders(ownerA), payload: { status } });
      expect(moved.statusCode).toBe(200);
    }
    const inRoute = await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } });
    expect(inRoute.deliveryConfirmationMode).toBe('AUTOMATIC');
    expect(inRoute.deliveryDueAt?.getTime()).toBe(inRoute.enteredRouteAt!.getTime() + 2 * 60 * 60 * 1000);
    expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`,
      headers: authHeaders(ownerA), payload: { deliveryConfirmationMode: 'MANUAL' } })).statusCode).toBe(200);

    await deliveryScheduler.scan(new Date(inRoute.deliveryDueAt!.getTime() - 1));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('EM_ROTA');
    const due = new Date(inRoute.deliveryDueAt!.getTime() + 1);
    await deliveryScheduler.scan(due);
    await deliveryScheduler.scan(due);
    const delivered = await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } });
    expect(delivered).toMatchObject({ status: 'ENTREGUE', deliveryConfirmationSource: 'AUTOMATIC', deliveryDueAt: null });
    expect(delivered.deliveredAt).toEqual(due);
    const history = await prisma.storeOrderStatusChange.findMany({ where: { tenantId: ownerA.tenantId, orderId, origin: 'AUTO_DELIVERY' } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ previousStatus: 'EM_ROTA', status: 'ENTREGUE', actorMembershipId: null });

    const nextOrder = await approve(store.id, store.secret, '124');
    const list = await app.inject({ method: 'GET', url: `/api/store-orders?storeId=${store.id}&search=12`, headers: authHeaders(ownerA) });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.map((order: { id: string }) => order.id)).toEqual([nextOrder.json().id]);
    expect(list.json().counts).toEqual({ SEPARANDO: 1, ENTREGUE: 1 });
    const replay = await approve(store.id, store.secret);
    expect(replay.json()).toMatchObject({ id: orderId, status: 'ENTREGUE', created: false });
    const detail = await app.inject({ method: 'GET', url: `/api/store-orders/${orderId}`, headers: authHeaders(ownerA) });
    expect(detail.json()).toMatchObject({ status: 'ENTREGUE' });
  });

  it('applies the status priority before paginating active orders', async () => {
    const store = await createStore(ownerA);
    const base = { tenantId: ownerA.tenantId, storeId: store.id };
    const approvedAt = (seconds: number) => new Date(Date.UTC(2026, 10, 5, 12, 0, seconds));
    await prisma.storeOrder.createMany({ data: [
      ...Array.from({ length: 198 }, (_, index) => ({
        ...base, status: 'SEPARANDO' as const, externalOrderId: `separando-${index}`, approvedAt: approvedAt(index * 2),
      })),
      { ...base, status: 'PENDENTE_SEPARACAO', externalOrderId: 'pendente', approvedAt: approvedAt(393) },
      { ...base, status: 'OBSERVACAO', externalOrderId: 'observacao-antiga', approvedAt: approvedAt(400) },
      { ...base, status: 'OBSERVACAO', externalOrderId: 'observacao-recente', approvedAt: approvedAt(401) },
      { ...base, status: 'SEPARADO', externalOrderId: 'separado', approvedAt: approvedAt(402) },
      { ...base, status: 'EM_ROTA', externalOrderId: 'em-rota', approvedAt: approvedAt(403) },
    ] });

    const list = (page: number) => app.inject({
      method: 'GET', url: `/api/store-orders?page=${page}`, headers: authHeaders(ownerA),
    });
    const first = await list(1);
    expect(first.statusCode).toBe(200);
    expect(first.json().meta).toMatchObject({ total: 203, totalPages: 2 });
    expect(first.json().data.map((order: { externalOrderId: string }) => order.externalOrderId)).toEqual([
      'separando-197', 'pendente', ...Array.from({ length: 197 }, (_, index) => `separando-${196 - index}`), 'observacao-recente',
    ]);
    const second = await list(2);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.map((order: { externalOrderId: string }) => order.externalOrderId)).toEqual([
      'observacao-antiga', 'separado', 'em-rota',
    ]);
    expect((await list(3)).json().data).toEqual([]);
  });

  it('paginates delivered orders and counts only orders the user can access', async () => {
    const store = await createStore(ownerA);
    const otherStore = await createStore(ownerA);
    const foreignStore = await createStore(ownerB);
    const approvedAt = new Date('2026-11-05T12:00:00Z');
    const deliveredAt = new Date('2026-11-06T12:00:00Z');
    const delivery = { approvedAt, status: 'ENTREGUE' as const, deliveredAt };
    await prisma.storeOrder.createMany({
      data: [
        ...Array.from({ length: 201 }, (_, index) => ({
          ...delivery,
          tenantId: ownerA.tenantId,
          storeId: store.id,
          externalOrderId: `histórico-${index}`,
          deliveredAt: new Date(deliveredAt.getTime() + index * 1_000),
        })),
        { ...delivery, tenantId: ownerA.tenantId, storeId: otherStore.id, externalOrderId: 'outra loja' },
        { ...delivery, tenantId: ownerB.tenantId, storeId: foreignStore.id, externalOrderId: 'outro tenant' },
        { tenantId: ownerA.tenantId, storeId: store.id, approvedAt, externalOrderId: 'pendente' },
      ],
    });
    const member = await seedMember(app, prisma, ownerA.tenantId, { name: 'Delivery history member' });
    try {
      await prisma.tenantUserStore.create({
        data: { tenantId: ownerA.tenantId, tenantUserId: member.membershipId, storeId: store.id },
      });
      const list = (query: string) => app.inject({
        method: 'GET', url: `/api/store-orders?${query}`, headers: authHeaders(member),
      });
      const first = await list('status=ENTREGUE');
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({
        counts: { ENTREGUE: 201, PENDENTE_SEPARACAO: 1 },
        meta: { total: 201, totalPages: 2 },
      });
      expect(first.json().data).toHaveLength(200);
      expect(first.json().data[0]).toMatchObject({ externalOrderId: 'histórico-200' });

      const second = await list('status=ENTREGUE&page=2');
      expect(second.json().data).toEqual([expect.objectContaining({ externalOrderId: 'histórico-0' })]);
      const search = await list(`status=ENTREGUE&storeId=${store.id}&search=200`);
      expect(search.json().data).toEqual([expect.objectContaining({ externalOrderId: 'histórico-200' })]);
      expect(search.json().counts).toEqual({ ENTREGUE: 1 });
      expect((await list('status=INVALID')).statusCode).toBe(400);
      expect((await list('page=0')).statusCode).toBe(400);
    } finally {
      await prisma.tenantUser.delete({ where: { id: member.membershipId } });
      await prisma.user.delete({ where: { id: member.userId } });
    }
  });

  it('keeps manual and interrupted deliveries out of automatic confirmation', async () => {
    const store = await createStore(ownerA);
    const first = await approve(store.id, store.secret, 'manual-mode');
    const manualId = first.json().id as string;
    await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`,
      headers: authHeaders(ownerA), payload: { deliveryConfirmationMode: 'MANUAL' } });
    for (const status of ['SEPARADO', 'EM_ROTA']) {
      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${manualId}/status`,
        headers: authHeaders(ownerA), payload: { status } })).statusCode).toBe(200);
    }
    const manual = await prisma.storeOrder.findUniqueOrThrow({ where: { id: manualId } });
    expect(manual).toMatchObject({ deliveryConfirmationMode: 'MANUAL', deliveryDueAt: null });

    await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`,
      headers: authHeaders(ownerA), payload: { deliveryConfirmationMode: 'AUTOMATIC' } });
    const second = await approve(store.id, store.secret, 'interrupted');
    const interruptedId = second.json().id as string;
    for (const status of ['SEPARADO', 'EM_ROTA', 'OBSERVACAO']) {
      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${interruptedId}/status`,
        headers: authHeaders(ownerA), payload: { status } })).statusCode).toBe(200);
    }
    await deliveryScheduler.scan(new Date(Date.now() + 3 * 60 * 60 * 1000));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: manualId } })).status).toBe('EM_ROTA');
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: interruptedId } })).status).toBe('OBSERVACAO');
    expect(await prisma.storeOrderStatusChange.count({ where: { tenantId: ownerA.tenantId, origin: 'AUTO_DELIVERY' } })).toBe(0);
  });

  it('does not auto-confirm deliveries while the organization module is disabled', async () => {
    const store = await createStore(ownerA);
    const approved = await approve(store.id, store.secret);
    const orderId = approved.json().id as string;
    for (const status of ['SEPARADO', 'EM_ROTA']) {
      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${orderId}/status`,
        headers: authHeaders(ownerA), payload: { status } })).statusCode).toBe(200);
    }
    const dueAt = (await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } })).deliveryDueAt!;
    const module = await prisma.module.findUniqueOrThrow({ where: { key: 'deliveries' } });
    await prisma.tenantModule.create({ data: { tenantId: ownerA.tenantId, moduleId: module.id, enabled: false } });
    await deliveryScheduler.scan(new Date(dueAt.getTime() + 1));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('EM_ROTA');
    await prisma.tenantModule.update({ where: { tenantId_moduleId: { tenantId: ownerA.tenantId, moduleId: module.id } },
      data: { enabled: true } });
    await deliveryScheduler.scan(new Date(dueAt.getTime() + 1));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('ENTREGUE');
  });

  it('reminds once about orders left unseparated past the store limit, scoped by tenant', async () => {
    const store = await createStore(ownerA);
    expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`,
      headers: authHeaders(ownerA), payload: { separationReminderMinutes: 30 } })).statusCode).toBe(200);
    const separatingId = (await approve(store.id, store.secret, 'late-1')).json().id as string;
    const separatedId = (await approve(store.id, store.secret, 'late-2')).json().id as string;
    expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${separatedId}/status`,
      headers: authHeaders(ownerA), payload: { status: 'SEPARADO' } })).statusCode).toBe(200);
    const otherStore = await createStore(ownerB);
    const otherId = (await approve(otherStore.id, otherStore.secret, 'late-3')).json().id as string;
    const approvedAt = new Date('2026-11-05T12:00:00.000Z').getTime();

    await deliveryScheduler.scan(new Date(approvedAt + 29 * 60_000));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: separatingId } })).separationReminderSentAt).toBeNull();

    const emitted = vi.spyOn(realtime, 'emitToTenant');
    const late = new Date(approvedAt + 31 * 60_000);
    await deliveryScheduler.scan(late);
    await deliveryScheduler.scan(new Date(approvedAt + 60 * 60_000));
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: separatingId } })).separationReminderSentAt).toEqual(late);
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: separatedId } })).separationReminderSentAt).toBeNull();
    expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: otherId } })).separationReminderSentAt).toBeNull();
    expect(emitted).toHaveBeenCalledExactlyOnceWith(ownerA.tenantId, 'store-order.updated', {});
    emitted.mockRestore();
  });

  it('repeats WhatsApp reminders at the store interval while orders remain unseparated', async () => {
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const directory = vi.spyOn(evolution, 'findContacts').mockResolvedValue([
      { jid: '5511912345678:1@s.whatsapp.net', name: null, avatarUrl: 'https://example.com/ana.jpg' },
      { jid: '5511912345678@s.whatsapp.net', name: 'Ana', avatarUrl: null },
      { jid: '5521912345678@c.us', name: 'Bruno', avatarUrl: null },
      { jid: '5531912345678@g.us', name: 'Grupo', avatarUrl: null },
      { jid: '5541912345678@lid', name: 'Sem número', avatarUrl: null },
    ]);
    const send = vi.spyOn(evolution, 'sendText')
      .mockRejectedValueOnce(new Error('Provider unavailable for first number'))
      .mockResolvedValue({ externalMessageId: 'reminder', raw: {} });

    try {
      const store = await createStore(ownerA);
      const otherStore = await createStore(ownerB);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `reminder-${randomUUID()}`, status: 'CONNECTED',
      } });
      const patch = (owner: SeededTenant, storeId: string, payload: Record<string, unknown>) => app.inject({
        method: 'PATCH', url: `/api/store-orders/stores/${storeId}`, headers: authHeaders(owner), payload,
      });
      const recipients = ['5511912345678', '5521912345678'];
      expect((await patch(ownerB, store.id, { separationReminderWhatsAppRecipients: recipients })).statusCode).toBe(404);
      expect((await patch(ownerA, store.id, { separationReminderWhatsAppRecipients: ['5511912345678@s.whatsapp.net'] })).statusCode).toBe(400);
      expect((await patch(ownerB, otherStore.id, { whatsappInstanceId: instance.id })).statusCode).toBe(404);
      const updated = await patch(ownerA, store.id, {
        whatsappInstanceId: instance.id, separationReminderMinutes: 30,
        separationReminderWhatsAppRecipients: ['+55 (11) 91234-5678', ...recipients],
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().separationReminderWhatsAppRecipients).toEqual(recipients);
      const agenda = (owner: SeededTenant, storeId: string) => app.inject({
        method: 'GET', url: `/api/store-orders/stores/${storeId}/reminder-contacts`, headers: authHeaders(owner),
      });
      expect((await agenda(ownerB, store.id)).statusCode).toBe(404);
      expect((await agenda(ownerB, otherStore.id)).statusCode).toBe(409);
      expect((await agenda(ownerA, store.id)).json()).toEqual([
        { phone: recipients[0], name: 'Ana', avatarUrl: 'https://example.com/ana.jpg' },
        { phone: recipients[1], name: 'Bruno', avatarUrl: null },
      ]);
      expect(directory).toHaveBeenCalledTimes(2);
      expect(directory).toHaveBeenNthCalledWith(1, instance.instanceName, { verifyInstance: true });
      expect(directory).toHaveBeenNthCalledWith(2, instance.instanceName, { verifyInstance: true });
      expect((await patch(ownerA, store.id, { separationReminderWhatsAppRecipients: ['5531912345678'] })).json())
        .toMatchObject({ code: 'REMINDER_CONTACT_NOT_FOUND' });
      const managed = await app.inject({ method: 'GET', url: '/api/store-orders/stores/manage', headers: authHeaders(ownerA) });
      expect(managed.json()).toEqual([expect.objectContaining({ id: store.id, separationReminderWhatsAppRecipients: recipients })]);
      const listed = await app.inject({ method: 'GET', url: '/api/store-orders/stores', headers: authHeaders(ownerA) });
      expect(listed.json()[0]).not.toHaveProperty('separationReminderWhatsAppRecipients');

      expect((await patch(ownerB, otherStore.id, {
        separationReminderMinutes: 30,
      })).statusCode).toBe(200);
      expect((await patch(ownerA, store.id, { separationReminderWhatsAppRecipients: [] })).statusCode).toBe(200);
      expect((await approve(otherStore.id, otherStore.secret, 'foreign-1')).statusCode).toBe(200);
      const pending = await approve(store.id, store.secret, 'pending-1');
      expect(pending.statusCode).toBe(200);
      const separating = await approve(store.id, store.secret, 'pending-2', '2026-10-11T14:06:00.000Z');
      expect(separating.statusCode).toBe(200);
      const customer = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Mariana Costa' } });
      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${separating.json().id}/contact`,
        headers: authHeaders(ownerA), payload: { contactId: customer.id } })).statusCode).toBe(200);

      await deliveryScheduler.scan(new Date('2026-11-05T12:29:00.000Z'));
      expect(send).not.toHaveBeenCalled();
      const markedAt = new Date('2026-11-05T12:31:00.000Z');
      await deliveryScheduler.scan(markedAt);
      expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: pending.json().id } })).separationReminderSentAt).toEqual(markedAt);
      expect(send).not.toHaveBeenCalled();

      expect((await patch(ownerA, store.id, { separationReminderWhatsAppRecipients: recipients })).statusCode).toBe(200);
      await prisma.whatsAppInstance.update({ where: { id: instance.id }, data: { status: 'DISCONNECTED' } });
      await deliveryScheduler.scan(new Date('2026-11-05T12:32:00.000Z'));
      expect(send).not.toHaveBeenCalled();
      await prisma.whatsAppInstance.update({ where: { id: instance.id }, data: { status: 'CONNECTED' } });

      const firstSend = new Date('2026-11-05T12:33:00.000Z');
      await Promise.all([deliveryScheduler.scan(firstSend), deliveryScheduler.scan(firstSend)]);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [instanceName, phone, text, , options] of send.mock.calls) {
        expect(instanceName).toBe(instance.instanceName);
        expect(recipients).toContain(phone);
        expect(text).toBe([
          '📦 *PEDIDOS AGUARDANDO SEPARAÇÃO*',
          'Loja teste · 2 pedidos',
          '',
          '📋 Pedido #pending-2',
          'Mariana Costa',
          '⏱️ há 24 dias',
          '',
          '📋 Pedido #pending-1',
          '⏱️ há 33 minutos',
        ].join('\n'));
        expect(text).not.toContain('foreign-1');
        expect(text).not.toMatch(/https?:\/\/|Confira em Entregas/);
        expect(options).toEqual({ linkPreview: false });
      }
      expect(send.mock.calls.map(([, phone]) => phone).sort()).toEqual(recipients);
      const failedPhone = send.mock.calls[0][1];
      await deliveryScheduler.scan(new Date('2026-11-05T12:33:30.000Z'));
      expect(send).toHaveBeenCalledTimes(2);
      const retryAt = new Date('2026-11-05T12:34:00.000Z');
      await deliveryScheduler.scan(retryAt);
      expect(send).toHaveBeenCalledTimes(3);
      expect(send.mock.calls[2][1]).toBe(failedPhone);
      expect(await prisma.storeOrderWhatsAppReminder.count({ where: { tenantId: ownerA.tenantId, sentAt: { not: null } } })).toBe(4);
      expect(await prisma.storeOrderWhatsAppReminder.count({ where: { tenantId: ownerA.tenantId, recipient: failedPhone, attempts: 0, sentAt: retryAt } })).toBe(2);
      await deliveryScheduler.scan(new Date('2026-11-05T13:00:00.000Z'));
      expect(send).toHaveBeenCalledTimes(3);

      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${pending.json().id}/status`,
        headers: authHeaders(ownerA), payload: { status: 'SEPARADO' } })).statusCode).toBe(200);
      const nextReminderAt = new Date('2026-11-05T13:03:00.000Z');
      await Promise.all([deliveryScheduler.scan(nextReminderAt), deliveryScheduler.scan(nextReminderAt)]);
      expect(send).toHaveBeenCalledTimes(4);
      expect(send.mock.calls[3][1]).not.toBe(failedPhone);
      expect(send.mock.calls[3][2]).toContain('Loja teste · 1 pedido');
      expect(send.mock.calls[3][2]).toContain('📋 Pedido #pending-2\nMariana Costa');
      expect(send.mock.calls[3][2]).not.toContain('#pending-1');

      await deliveryScheduler.scan(new Date('2026-11-05T13:04:00.000Z'));
      expect(send).toHaveBeenCalledTimes(5);
      expect(send.mock.calls[4][1]).toBe(failedPhone);
      expect(send.mock.calls[4][2]).toContain('#pending-2');
      expect(send.mock.calls[4][2]).not.toContain('#pending-1');

      expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${separating.json().id}/status`,
        headers: authHeaders(ownerA), payload: { status: 'SEPARADO' } })).statusCode).toBe(200);
      await deliveryScheduler.scan(new Date('2026-11-05T14:00:00.000Z'));
      expect(send).toHaveBeenCalledTimes(5);
      await prisma.whatsAppInstance.update({ where: { id: instance.id }, data: { status: 'DISCONNECTED' } });
      expect((await agenda(ownerA, store.id)).statusCode).toBe(409);
      expect((await patch(ownerA, store.id, { separationReminderWhatsAppRecipients: [recipients[1]] })).json())
        .toMatchObject({ separationReminderWhatsAppRecipients: [recipients[1]], separationReminderMinutes: 30, whatsappInstanceId: instance.id });
      expect((await patch(ownerA, store.id, { whatsappInstanceId: null })).json())
        .toMatchObject({ separationReminderWhatsAppRecipients: [], separationReminderMinutes: 30, whatsappInstanceId: null });
    } finally {
      send.mockRestore();
      directory.mockRestore();
      configured.mockRestore();
    }
  });

  it('pauses and resumes WhatsApp reminders without discarding store settings or marking history', async () => {
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const send = vi.spyOn(evolution, 'sendText').mockResolvedValue({ externalMessageId: 'reminder', raw: {} });

    try {
      const store = await createStore(ownerA);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `pause-reminder-${randomUUID()}`, status: 'CONNECTED',
      } });
      const settings = {
        whatsappInstanceId: instance.id,
        separationReminderMinutes: 5,
        separationReminderWhatsAppRecipients: ['5511912345678'],
      };
      const enabledStore = await prisma.store.update({ where: { tenantId: ownerA.tenantId, id: store.id }, data: settings });
      expect(enabledStore.separationReminderWhatsAppEnabled).toBe(true);
      const order = await approve(store.id, store.secret, 'pause-reminder');
      expect(order.statusCode).toBe(200);

      const patch = (owner: SeededTenant, enabled: boolean | null) => app.inject({
        method: 'PATCH', url: `/api/store-orders/stores/${store.id}`, headers: authHeaders(owner),
        payload: { separationReminderWhatsAppEnabled: enabled },
      });
      expect((await patch(ownerB, false)).statusCode).toBe(404);
      expect((await patch(ownerA, null)).statusCode).toBe(400);
      const paused = await patch(ownerA, false);
      expect(paused.statusCode).toBe(200);
      expect(paused.json()).toMatchObject({ ...settings, separationReminderWhatsAppEnabled: false });
      const managed = await app.inject({ method: 'GET', url: '/api/store-orders/stores/manage', headers: authHeaders(ownerA) });
      expect(managed.json()).toEqual([expect.objectContaining({ id: store.id, separationReminderWhatsAppEnabled: false })]);

      const dueAt = new Date('2026-11-05T12:05:00Z');
      await deliveryScheduler.scan(dueAt);
      await app.get(StoreOrderWhatsAppReminderService).sendDue(ownerA.tenantId, enabledStore, dueAt);
      expect(send).not.toHaveBeenCalled();
      const orderWhere = { tenantId: ownerA.tenantId, id: order.json<{ id: string }>().id };
      expect((await prisma.storeOrder.findUniqueOrThrow({ where: orderWhere })).separationReminderSentAt).toEqual(dueAt);
      expect(await prisma.storeOrderWhatsAppReminder.count({ where: { tenantId: ownerA.tenantId, orderId: orderWhere.id } })).toBe(0);

      const resumed = await patch(ownerA, true);
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json()).toMatchObject({ ...settings, separationReminderWhatsAppEnabled: true });
      await deliveryScheduler.scan(new Date('2026-11-05T12:06:00Z'));
      await deliveryScheduler.scan(new Date('2026-11-05T12:07:00Z'));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(instance.instanceName, settings.separationReminderWhatsAppRecipients[0],
        expect.stringContaining('📋 Pedido #pause-reminder'), undefined, { linkPreview: false });
    } finally {
      send.mockRestore();
      configured.mockRestore();
    }
  });

  it('waits from manual order creation and shows the customer and age since creation without a link', async () => {
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const send = vi.spyOn(evolution, 'sendText').mockResolvedValue({ externalMessageId: 'reminder', raw: {} });

    try {
      const store = await createStore(ownerA);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `manual-reminder-${randomUUID()}`, status: 'CONNECTED',
      } });
      const recipient = '5511912345678';
      await prisma.store.update({ where: { tenantId: ownerA.tenantId, id: store.id }, data: {
        whatsappInstanceId: instance.id,
        separationReminderMinutes: 5,
        separationReminderWhatsAppRecipients: [recipient],
      } });
      const contact = await prisma.contact.create({ data: { tenantId: ownerA.tenantId, name: 'Cliente do manual' } });
      const response = await app.inject({
        method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(ownerA),
        payload: { storeId: store.id, contactId: contact.id, orderText: 'Itens anotados no CRM' },
      });
      expect(response.statusCode).toBe(201);
      const order = await prisma.storeOrder.findUniqueOrThrow({ where: { id: response.json().id, tenantId: ownerA.tenantId } });
      const earlyScan = new Date(order.createdAt.getTime() + 60_000);
      const oldApproval = new Date(earlyScan.getTime() - 59 * 60_000);
      await prisma.storeOrder.update({
        where: { id: order.id, tenantId: ownerA.tenantId }, data: { approvedAt: oldApproval },
      });
      expect((await approve(store.id, store.secret, '123', oldApproval.toISOString())).statusCode).toBe(200);

      await deliveryScheduler.scan(earlyScan);
      expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: order.id, tenantId: ownerA.tenantId } })).separationReminderSentAt).toBeNull();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        instance.instanceName, recipient,
        [
          '📦 *NOVOS PEDIDOS PARA SEPARAÇÃO*',
          'Loja teste · 1 pedido',
          '',
          '📋 Cliente do manual',
          'Pedido criado manualmente',
          '',
          '📦 *PEDIDOS AGUARDANDO SEPARAÇÃO*',
          'Loja teste · 1 pedido',
          '',
          '📋 Pedido #123',
          '⏱️ há 59 minutos',
        ].join('\n'),
        undefined, { linkPreview: false },
      );

      const dueAt = new Date(order.createdAt.getTime() + 5 * 60_000);
      await deliveryScheduler.scan(dueAt);
      expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: order.id, tenantId: ownerA.tenantId } })).separationReminderSentAt).toEqual(dueAt);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(
        instance.instanceName, recipient,
        [
          '📦 *PEDIDOS AGUARDANDO SEPARAÇÃO*',
          'Loja teste · 1 pedido',
          '',
          '📋 Cliente do manual',
          'Pedido criado manualmente',
          '⏱️ há 5 minutos',
        ].join('\n'),
        undefined, { linkPreview: false },
      );
    } finally {
      send.mockRestore();
      configured.mockRestore();
    }
  });

  it('batches new orders per recipient and ignores replays, bulk status changes and expired new notices', async () => {
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const send = vi.spyOn(evolution, 'sendText').mockResolvedValue({ externalMessageId: 'notice', raw: {} });

    try {
      const store = await createStore(ownerA);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `new-orders-${randomUUID()}`, status: 'CONNECTED',
      } });
      const recipients = ['5511912345678', '5521912345678'];
      const firstApproval = new Date(Date.now() - 3 * 60_000);
      expect((await approve(store.id, store.secret, 'created-before-configuration', firstApproval.toISOString())).statusCode).toBe(200);
      await prisma.store.update({ where: { tenantId: ownerA.tenantId, id: store.id }, data: {
        whatsappInstanceId: instance.id, separationReminderMinutes: 5, separationReminderWhatsAppRecipients: recipients,
      } });
      const approveNew = (id: string) => approve(store.id, store.secret, id, firstApproval.toISOString());
      const expired = await approveNew('missed-the-new-window');
      expect(expired.statusCode).toBe(200);
      const approvedAt = new Date().toISOString();
      const responses = await Promise.all(['new-1', 'new-2', 'new-3', 'new-4'].map((id) => approve(store.id, store.secret, id, approvedAt)));
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
      const move = (response: (typeof responses)[number], status: string) => app.inject({
        method: 'PATCH', url: `/api/store-orders/${response.json().id}/status`, headers: authHeaders(ownerA), payload: { status },
      });
      expect((await Promise.all(responses.slice(2).map((response) => move(response, 'OBSERVACAO')))).map(({ statusCode }) => statusCode))
        .toEqual([200, 200]);
      expect(send).not.toHaveBeenCalled();

      const scanAt = new Date(firstApproval.getTime() + 5 * 60_000);
      await Promise.all([deliveryScheduler.scan(scanAt), deliveryScheduler.scan(scanAt)]);
      expect(send.mock.calls.map(([, phone]) => phone).sort()).toEqual(recipients);
      for (const [, , message] of send.mock.calls) {
        const [fresh, overdue] = message.split('📦 *PEDIDOS AGUARDANDO SEPARAÇÃO*');
        expect(fresh).toContain('📦 *NOVOS PEDIDOS PARA SEPARAÇÃO*');
        expect(fresh).toContain('📋 Pedido #new-1');
        expect(fresh).toContain('📋 Pedido #new-2');
        expect(fresh).not.toMatch(/new-[34]|missed-the-new-window|created-before-configuration/);
        expect(overdue).toContain('📋 Pedido #missed-the-new-window');
        expect(overdue).toContain('📋 Pedido #created-before-configuration');
      }

      expect((await approve(store.id, store.secret, 'new-1', approvedAt)).json()).toMatchObject({ created: false });
      expect((await Promise.all(responses.slice(0, 2).map((response) => move(response, 'OBSERVACAO')))).map(({ statusCode }) => statusCode))
        .toEqual([200, 200]);
      expect((await Promise.all(responses.slice(0, 2).map((response) => move(response, 'SEPARANDO')))).map(({ statusCode }) => statusCode))
        .toEqual([200, 200]);
      await deliveryScheduler.scan(new Date(scanAt.getTime() + 60_000));
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      send.mockRestore();
      configured.mockRestore();
    }
  });

  it('waits for the configured interval after three failed WhatsApp attempts', async () => {
    const evolution = app.get(EvolutionClient);
    const configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
    const send = vi.spyOn(evolution, 'sendText').mockRejectedValue(new Error('Provider unavailable'));

    try {
      const store = await createStore(ownerA);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: ownerA.tenantId, name: 'WhatsApp loja', instanceName: `retry-${randomUUID()}`, status: 'CONNECTED',
      } });
      await prisma.store.update({ where: { tenantId: ownerA.tenantId, id: store.id }, data: {
        whatsappInstanceId: instance.id,
        separationReminderMinutes: 5,
        separationReminderWhatsAppRecipients: ['5511912345678'],
      } });
      expect((await approve(store.id, store.secret)).statusCode).toBe(200);

      const scanAt = (time: string) => deliveryScheduler.scan(new Date(`2026-11-05T${time}:00.000Z`));
      await scanAt('12:04');
      expect(send).not.toHaveBeenCalled();
      await scanAt('12:05');
      await scanAt('12:06');
      await scanAt('12:07');
      expect(send).toHaveBeenCalledTimes(3);
      await scanAt('12:08');
      await scanAt('12:11');
      expect(send).toHaveBeenCalledTimes(3);

      send.mockResolvedValue({ externalMessageId: 'reminder', raw: {} });
      await scanAt('12:12');
      expect(send).toHaveBeenCalledTimes(4);
      expect(send.mock.calls[3][2]).toContain('📋 Pedido #123\n⏱️ há 12 minutos');
    } finally {
      send.mockRestore();
      configured.mockRestore();
    }
  });

  describe('customer notice queue', () => {
    let configured: MockInstance<() => boolean>;
    let send: MockInstance<EvolutionClient['sendText']>;
    let sequence = 0;

    beforeEach(() => {
      const evolution = app.get(EvolutionClient);
      configured = vi.spyOn(evolution, 'configured', 'get').mockReturnValue(true);
      send = vi.spyOn(evolution, 'sendText').mockImplementation(async () => ({ externalMessageId: randomUUID(), raw: {} }));
    });

    afterEach(() => {
      send.mockRestore();
      configured.mockRestore();
    });

    const later = (base: Date, ms: number) => new Date(base.getTime() + ms);
    const sentTexts = () => send.mock.calls.map(([, , text]) => text);
    const sentInstances = () => send.mock.calls.map(([instanceName]) => instanceName);
    const notices = (orderId: string) => prisma.storeOrderCustomerNotice.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
    const link = (owner: SeededTenant, orderId: string, contactId: string) => app.inject({
      method: 'PATCH', url: `/api/store-orders/${orderId}/contact`, headers: authHeaders(owner), payload: { contactId },
    });
    const move = (owner: SeededTenant, orderId: string, status: string) => app.inject({
      method: 'PATCH', url: `/api/store-orders/${orderId}/status`, headers: authHeaders(owner), payload: { status },
    });
    const detail = (owner: SeededTenant, orderId: string) => app.inject({
      method: 'GET', url: `/api/store-orders/${orderId}`, headers: authHeaders(owner),
    });

    async function setupStore(owner: SeededTenant) {
      const store = await createStore(owner);
      const instance = await prisma.whatsAppInstance.create({ data: {
        tenantId: owner.tenantId, name: 'WhatsApp loja', instanceName: `notice-${randomUUID()}`, status: 'CONNECTED',
      } });
      await prisma.store.update({ where: { id: store.id }, data: { whatsappInstanceId: instance.id } });
      return { store, instance };
    }

    function createContact(owner: SeededTenant) {
      sequence += 1;
      return prisma.contact.create({ data: {
        tenantId: owner.tenantId, name: `Cliente ${sequence}`, phone: `55119${String(sequence).padStart(8, '0')}`,
      } });
    }

    async function createOrder(owner: SeededTenant, store: { id: string; secret: string }) {
      sequence += 1;
      const approved = await approve(store.id, store.secret, `notice-${sequence}`);
      expect(approved.statusCode).toBe(200);
      const id = approved.json().id as string;
      const contact = await createContact(owner);
      expect((await link(owner, id, contact.id)).json().contactNotification.status).toBe('SKIPPED');
      return { id, contact };
    }

    it('spaces notices per WhatsApp while another WhatsApp sends in parallel', async () => {
      const first = await setupStore(ownerA);
      const second = await setupStore(ownerA);
      const orders = [
        await createOrder(ownerA, first.store),
        await createOrder(ownerA, first.store),
        await createOrder(ownerA, first.store),
        await createOrder(ownerA, second.store),
      ];
      const moved = await Promise.all(orders.map(({ id }) => move(ownerA, id, 'SEPARADO')));
      expect(moved.map((response) => response.json().statusNotification)).toEqual(orders.map(() => ({
        status: 'QUEUED', message: 'Status atualizado. Aviso na fila de envio pelo WhatsApp da loja.',
      })));
      expect(send).not.toHaveBeenCalled();

      const start = new Date();
      await dispatcher.dispatchDue(start);
      expect(sentInstances().sort()).toEqual([first.instance.instanceName, second.instance.instanceName].sort());
      await dispatcher.dispatchDue(later(start, 5_000));
      expect(send).toHaveBeenCalledTimes(2);
      await dispatcher.dispatchDue(later(start, 15_000));
      await dispatcher.dispatchDue(later(start, 20_000));
      expect(send).toHaveBeenCalledTimes(3);
      await dispatcher.dispatchDue(later(start, 30_000));
      expect(sentInstances().slice(2)).toEqual([first.instance.instanceName, first.instance.instanceName]);

      const sent = await prisma.storeOrderCustomerNotice.findMany({ where: { tenantId: ownerA.tenantId } });
      expect(sent.map(({ status, attempts }) => [status, attempts])).toEqual(orders.map(() => ['SENT', 1]));
      const messages = await prisma.message.findMany({ where: { id: { in: sent.map(({ messageId }) => messageId!) } } });
      expect(messages.map(({ metadata }) => (metadata as { storeOrderNoticeId?: string }).storeOrderNoticeId).sort())
        .toEqual(sent.map(({ id }) => id).sort());
    });

    it('applies the interval configured for the WhatsApp and rejects invalid values', async () => {
      const { store, instance } = await setupStore(ownerA);
      const patch = (owner: SeededTenant, storeOrderNoticeIntervalSeconds: unknown) => app.inject({
        method: 'PATCH', url: `/api/whatsapp/instances/${instance.id}`, headers: authHeaders(owner),
        payload: { storeOrderNoticeIntervalSeconds },
      });
      for (const invalid of [4, 601, 2.5, '30', null]) expect((await patch(ownerA, invalid)).statusCode).toBe(400);
      expect((await patch(ownerB, 30)).statusCode).toBe(404);
      const updated = await patch(ownerA, 30);
      expect(updated.statusCode).toBe(200);
      expect(updated.json().storeOrderNoticeIntervalSeconds).toBe(30);

      const orders = [await createOrder(ownerA, store), await createOrder(ownerA, store)];
      for (const { id } of orders) expect((await move(ownerA, id, 'SEPARADO')).statusCode).toBe(200);
      const start = new Date();
      await dispatcher.dispatchDue(start);
      await dispatcher.dispatchDue(later(start, 20_000));
      expect(send).toHaveBeenCalledOnce();
      await dispatcher.dispatchDue(later(start, 31_000));
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('sends each notice at most once under concurrent requests and dispatches', async () => {
      const { store } = await setupStore(ownerA);
      const order = await createOrder(ownerA, store);
      const responses = await Promise.all([move(ownerA, order.id, 'SEPARADO'), move(ownerA, order.id, 'SEPARADO')]);
      expect(responses.map(({ statusCode }) => statusCode).sort((a, b) => a - b)).toEqual([200, 409]);
      expect(await prisma.storeOrderCustomerNotice.count({ where: { orderId: order.id } })).toBe(1);

      const now = new Date();
      await Promise.all([dispatcher.dispatchDue(now), dispatcher.dispatchDue(now), dispatcher.dispatchDue(now)]);
      await dispatcher.dispatchDue(later(now, 60_000));
      expect(send).toHaveBeenCalledOnce();
      expect(await notices(order.id)).toEqual([expect.objectContaining({ status: 'SENT', attempts: 1 })]);
    });

    it('records which status update each contact was notified about and does not repeat it', async () => {
      const { store } = await setupStore(ownerA);
      const order = await createOrder(ownerA, store);
      const other = await createContact(ownerA);
      expect((await move(ownerA, order.id, 'SEPARADO')).json().statusNotification.status).toBe('QUEUED');
      expect((await link(ownerA, order.id, order.contact.id)).json().contactNotification.status).toBe('SKIPPED');
      expect((await link(ownerA, order.id, other.id)).json().contactNotification.status).toBe('QUEUED');
      expect((await link(ownerA, order.id, order.contact.id)).json().contactNotification.status).toBe('QUEUED');

      const now = new Date();
      await dispatcher.dispatchDue(now);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][1]).toContain(order.contact.phone!);
      expect((await link(ownerA, order.id, other.id)).json().contactNotification.status).toBe('QUEUED');
      expect((await link(ownerA, order.id, order.contact.id)).json().contactNotification).toEqual({
        status: 'SKIPPED', message: 'Contato vinculado. O aviso do status atual já foi registrado para este contato.',
      });

      for (const status of ['EM_ROTA', 'OBSERVACAO', 'EM_ROTA']) expect((await move(ownerA, order.id, status)).statusCode).toBe(200);
      await dispatcher.dispatchDue(later(now, 15_000));
      await dispatcher.dispatchDue(later(now, 30_000));
      expect(sentTexts()).toEqual([expect.stringContaining('separado e pronto'), expect.stringContaining('saiu para entrega')]);
      expect((await notices(order.id)).map(({ orderStatus, contactId, status, errorCode }) => [orderStatus, contactId, status, errorCode]))
        .toEqual([
          ['SEPARADO', order.contact.id, 'SENT', null],
          ['SEPARADO', other.id, 'DISCARDED', 'ORDER_CONTACT_CHANGED'],
          ['EM_ROTA', order.contact.id, 'DISCARDED', 'ORDER_STATUS_CHANGED'],
          ['EM_ROTA', order.contact.id, 'SENT', null],
        ]);
    });

    it('sends only the current status when the order leaves for delivery before the separation notice', async () => {
      const { store } = await setupStore(ownerA);
      const order = await createOrder(ownerA, store);
      for (const status of ['SEPARADO', 'EM_ROTA']) {
        expect((await move(ownerA, order.id, status)).json().statusNotification.status).toBe('QUEUED');
      }
      await dispatcher.dispatchDue();
      expect(sentTexts()).toEqual([expect.stringContaining('saiu para entrega')]);
    });

    it.each(['automatic delivery', 'store cancellation', 'store WhatsApp change'])(
      'discards a pending notice after %s without sending it', async (change) => {
        const { store } = await setupStore(ownerA);
        const order = await createOrder(ownerA, store);
        for (const status of ['SEPARADO', 'EM_ROTA']) expect((await move(ownerA, order.id, status)).statusCode).toBe(200);
        let now = new Date();
        if (change === 'automatic delivery') {
          const { deliveryDueAt } = await prisma.storeOrder.findUniqueOrThrow({ where: { id: order.id } });
          now = later(deliveryDueAt!, 1_000);
          await deliveryScheduler.scan(now);
          expect((await prisma.storeOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('ENTREGUE');
        } else if (change === 'store cancellation') {
          await prisma.storeOrder.update({ where: { id: order.id }, data: { status: 'EXCLUIDO' } });
        } else {
          const replacement = await prisma.whatsAppInstance.create({ data: {
            tenantId: ownerA.tenantId, name: 'Outro WhatsApp', instanceName: `notice-${randomUUID()}`, status: 'CONNECTED',
          } });
          expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/stores/${store.id}`, headers: authHeaders(ownerA),
            payload: { whatsappInstanceId: replacement.id } })).statusCode).toBe(200);
        }
        await dispatcher.dispatchDue(now);
        expect(send).not.toHaveBeenCalled();
        expect((await notices(order.id)).map(({ orderStatus, status, errorCode }) => [orderStatus, status, errorCode])).toEqual([
          ['SEPARADO', 'DISCARDED', 'ORDER_STATUS_CHANGED'],
          ['EM_ROTA', 'DISCARDED', change === 'store WhatsApp change' ? 'STORE_WHATSAPP_CHANGED' : 'ORDER_STATUS_CHANGED'],
        ]);
      },
    );

    it('waits for a disconnected WhatsApp, sends after reconnecting and expires after six hours', async () => {
      const { store, instance } = await setupStore(ownerA);
      const setStatus = (status: 'CONNECTED' | 'DISCONNECTED') =>
        prisma.whatsAppInstance.update({ where: { id: instance.id }, data: { status } });
      await setStatus('DISCONNECTED');
      const waiting = await createOrder(ownerA, store);
      const expiring = await createOrder(ownerA, store);
      expect((await move(ownerA, waiting.id, 'SEPARADO')).json().statusNotification).toEqual({
        status: 'QUEUED',
        message: 'Status atualizado. Aviso na fila. O WhatsApp da loja está desconectado; o envio acontece quando ele reconectar.',
      });
      const now = new Date();
      await dispatcher.dispatchDue(now);
      expect(send).not.toHaveBeenCalled();
      expect(await notices(waiting.id)).toEqual([expect.objectContaining({ status: 'PENDING', attempts: 0 })]);

      await setStatus('CONNECTED');
      await dispatcher.dispatchDue(later(now, 1_000));
      expect(send).toHaveBeenCalledOnce();

      await setStatus('DISCONNECTED');
      expect((await move(ownerA, expiring.id, 'SEPARADO')).statusCode).toBe(200);
      await dispatcher.dispatchDue(later(now, 6 * 60 * 60 * 1000 + 60_000));
      expect(await notices(expiring.id)).toEqual([expect.objectContaining({ status: 'DISCARDED', errorCode: 'NOTICE_EXPIRED' })]);

      const expired = await detail(ownerA, expiring.id);
      expect(expired.json().customerNotices).toEqual([expect.objectContaining({
        orderStatus: 'SEPARADO', status: 'DISCARDED', reason: 'O aviso ficou mais de 6 horas na fila sem envio.',
      })]);
      expect(expired.json().customerNotices[0]).not.toHaveProperty('errorCode');
      const list = await app.inject({ method: 'GET', url: '/api/store-orders?status=SEPARADO', headers: authHeaders(ownerA) });
      expect(Object.fromEntries(list.json().data.map((order: { id: string; customerNoticeFailed: boolean }) =>
        [order.id, order.customerNoticeFailed]))).toEqual({ [waiting.id]: false, [expiring.id]: true });
    });

    it('retries provider failures up to three times before marking the notice as failed', async () => {
      const { store } = await setupStore(ownerA);
      const order = await createOrder(ownerA, store);
      send.mockRejectedValue(new EvolutionRequestError('Provider unavailable', 503));
      expect((await move(ownerA, order.id, 'SEPARADO')).statusCode).toBe(200);
      const now = new Date();
      await dispatcher.dispatchDue(now);
      expect(await notices(order.id)).toEqual([
        expect.objectContaining({ status: 'PENDING', attempts: 1, errorCode: 'EVOLUTION_HTTP_503' }),
      ]);
      await dispatcher.dispatchDue(later(now, 30_000));
      expect(send).toHaveBeenCalledOnce();
      await dispatcher.dispatchDue(later(now, 65_000));
      await dispatcher.dispatchDue(later(now, 150_000));
      expect(send).toHaveBeenCalledTimes(2);
      await dispatcher.dispatchDue(later(now, 190_000));
      await dispatcher.dispatchDue(later(now, 600_000));
      expect(send).toHaveBeenCalledTimes(3);
      expect(await notices(order.id)).toEqual([
        expect.objectContaining({ status: 'FAILED', attempts: 3, errorCode: 'EVOLUTION_HTTP_503' }),
      ]);
      expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId, status: 'FAILED' } })).toBe(3);

      expect((await detail(ownerA, order.id)).json().customerNotices).toEqual([expect.objectContaining({
        status: 'FAILED', attempts: 3, reason: 'O WhatsApp não respondeu após 3 tentativas.',
      })]);
      const list = await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(ownerA) });
      expect(list.json().data).toEqual([expect.objectContaining({ id: order.id, customerNoticeFailed: true })]);
    });

    it('pauses the WhatsApp after a rate limit and serves the next customer before retrying', async () => {
      const { store } = await setupStore(ownerA);
      const limited = await createOrder(ownerA, store);
      const next = await createOrder(ownerA, store);
      send.mockRejectedValueOnce(new EvolutionRequestError('Too many requests', 429));
      for (const { id } of [limited, next]) expect((await move(ownerA, id, 'SEPARADO')).statusCode).toBe(200);
      const now = new Date();
      await dispatcher.dispatchDue(now);
      await dispatcher.dispatchDue(later(now, 30_000));
      expect(send).toHaveBeenCalledOnce();
      await dispatcher.dispatchDue(later(now, 65_000));
      await dispatcher.dispatchDue(later(now, 80_000));
      expect(send.mock.calls.map(([, destination]) => destination)).toEqual([
        expect.stringContaining(limited.contact.phone!),
        expect.stringContaining(next.contact.phone!),
        expect.stringContaining(limited.contact.phone!),
      ]);
      expect(await notices(limited.id)).toEqual([expect.objectContaining({ status: 'SENT', attempts: 2 })]);
    });

    it.each([
      { label: 'a refused number', error: new EvolutionRequestError('Bad request', 400), code: 'EVOLUTION_HTTP_400',
        reason: 'O WhatsApp recusou o envio. Confira o número do contato.' },
      { label: 'an unconfirmed send', error: new EvolutionRequestError('Timeout'), code: 'EVOLUTION_NETWORK_UNCERTAIN',
        reason: 'Não foi possível confirmar o envio. Confira a conversa no Atendimento antes de reenviar.' },
    ])('does not retry $label', async ({ error, code, reason }) => {
      const { store } = await setupStore(ownerA);
      const order = await createOrder(ownerA, store);
      send.mockRejectedValue(error);
      expect((await move(ownerA, order.id, 'SEPARADO')).statusCode).toBe(200);
      const now = new Date();
      await dispatcher.dispatchDue(now);
      await dispatcher.dispatchDue(later(now, 10 * 60_000));
      expect(send).toHaveBeenCalledOnce();
      expect(await notices(order.id)).toEqual([expect.objectContaining({ status: 'FAILED', attempts: 1, errorCode: code })]);
      expect((await detail(ownerA, order.id)).json().customerNotices[0]).toMatchObject({ status: 'FAILED', reason });
    });

    it('recovers an interrupted send without repeating an accepted message', async () => {
      const { store } = await setupStore(ownerA);
      const accepted = await createOrder(ownerA, store);
      const interrupted = await createOrder(ownerA, store);
      expect((await move(ownerA, accepted.id, 'SEPARADO')).statusCode).toBe(200);
      const now = new Date();
      await dispatcher.dispatchDue(now);
      expect(send).toHaveBeenCalledOnce();
      const [sent] = await notices(accepted.id);
      const message = await prisma.message.findUniqueOrThrow({ where: { id: sent.messageId! } });
      await prisma.storeOrderCustomerNotice.update({ where: { id: sent.id }, data: {
        status: 'PROCESSING', sentAt: null, messageId: null, claimedUntil: later(now, 1_000),
        updatedAt: new Date(message.createdAt.getTime() - 1_000),
      } });

      expect((await move(ownerA, interrupted.id, 'SEPARADO')).statusCode).toBe(200);
      const [queued] = await notices(interrupted.id);
      await prisma.storeOrderCustomerNotice.update({ where: { id: queued.id }, data: {
        status: 'PROCESSING', attempts: 1, claimedUntil: later(now, 1_000),
      } });

      await dispatcher.dispatchDue(later(now, 15_000));
      expect(await notices(accepted.id)).toEqual([expect.objectContaining({ status: 'SENT', messageId: message.id })]);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toContain(interrupted.contact.phone!);
      expect(await notices(interrupted.id)).toEqual([expect.objectContaining({ status: 'SENT', attempts: 2 })]);
    });

    it('keeps notices isolated by tenant, module and store access', async () => {
      const a = await setupStore(ownerA);
      const b = await setupStore(ownerB);
      const orderA = await createOrder(ownerA, a.store);
      const orderB = await createOrder(ownerB, b.store);
      expect((await move(ownerA, orderA.id, 'SEPARADO')).statusCode).toBe(200);
      expect((await move(ownerB, orderB.id, 'SEPARADO')).statusCode).toBe(200);
      expect((await move(ownerA, orderB.id, 'EM_ROTA')).statusCode).toBe(404);
      const deliveries = await prisma.module.findUniqueOrThrow({ where: { key: 'deliveries' } });
      await prisma.tenantModule.create({ data: { tenantId: ownerA.tenantId, moduleId: deliveries.id, enabled: false } });

      await dispatcher.dispatchDue();
      expect(sentInstances()).toEqual([b.instance.instanceName]);
      expect(await notices(orderA.id)).toEqual([expect.objectContaining({ status: 'PENDING', attempts: 0 })]);
      expect((await detail(ownerB, orderA.id)).statusCode).toBe(404);

      const otherStore = await createStore(ownerB);
      const member = await seedMember(app, prisma, ownerB.tenantId, { name: 'Outra loja' });
      try {
        await prisma.tenantUserStore.create({ data: { tenantId: ownerB.tenantId, tenantUserId: member.membershipId, storeId: otherStore.id } });
        expect((await detail(member, orderB.id)).statusCode).toBe(404);
        expect((await detail(ownerB, orderB.id)).json().customerNotices).toEqual([
          expect.objectContaining({ status: 'SENT', orderStatus: 'SEPARADO', reason: null }),
        ]);
      } finally {
        await prisma.user.delete({ where: { id: member.userId } });
      }
    });
  });
});
