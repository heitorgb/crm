import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service.js';
import { authHeaders, cleanupTenants, createTestApp, seedMember, seedTenant, type SeededTenant, type TestApp } from './crm.helpers.js';

describe('Store-restricted member access (integration)', () => {
  let context: TestApp;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let owner: SeededTenant;
  let clerk: SeededTenant;
  let otherOwner: SeededTenant;

  beforeAll(async () => {
    context = await createTestApp();
    app = context.app;
    prisma = context.prisma;
  });

  afterAll(async () => { await context.close(); });

  beforeEach(async () => {
    owner = await seedTenant(app, prisma, { name: 'Access Owner' });
    clerk = await seedMember(app, prisma, owner.tenantId, { name: 'Access Clerk', role: 'USER' });
    otherOwner = await seedTenant(app, prisma, { name: 'Access Other' });
  });

  afterEach(async () => { await cleanupTenants(prisma, [owner, clerk, otherOwner]); });

  async function seedStoreWithConversation(tenantId: string, label: string) {
    const instance = await prisma.whatsAppInstance.create({
      data: { tenantId, name: label, instanceName: `access-${randomUUID()}`, status: 'CONNECTED', active: true },
    });
    const store = await prisma.store.create({
      data: { tenantId, name: label, externalCode: randomUUID(), whatsappInstanceId: instance.id },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId, whatsappInstanceId: instance.id, externalContactId: `55119${Date.now() % 100000000}@s.whatsapp.net` },
    });
    const order = await prisma.storeOrder.create({
      data: { tenantId, storeId: store.id, externalOrderId: randomUUID(), approvedAt: new Date(), customerName: label },
    });
    return { instance, store, conversation, order };
  }

  it('limits a linked member to the orders and conversations of their stores', async () => {
    const mine = await seedStoreWithConversation(owner.tenantId, 'Loja A');
    const theirs = await seedStoreWithConversation(owner.tenantId, 'Loja B');

    const linked = await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`,
      headers: authHeaders(owner), payload: { storeIds: [mine.store.id] } });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ storeIds: [mine.store.id] });

    const stores = await app.inject({ method: 'GET', url: '/api/store-orders/stores', headers: authHeaders(clerk) });
    expect(stores.json().map((store: { id: string }) => store.id)).toEqual([mine.store.id]);

    const orders = await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(clerk) });
    expect(orders.json().data.map((order: { id: string }) => order.id)).toEqual([mine.order.id]);
    expect((await app.inject({ method: 'GET', url: `/api/store-orders/${theirs.order.id}`, headers: authHeaders(clerk) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/store-orders/${theirs.order.id}/status`,
      headers: authHeaders(clerk), payload: { status: 'SEPARANDO' } })).statusCode).toBe(404);

    const conversations = await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(clerk) });
    expect(conversations.json().data.map((conversation: { id: string }) => conversation.id)).toEqual([mine.conversation.id]);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${mine.conversation.id}`, headers: authHeaders(clerk) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${theirs.conversation.id}`, headers: authHeaders(clerk) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${theirs.conversation.id}/messages`, headers: authHeaders(clerk) })).statusCode).toBe(404);

    const instances = await app.inject({ method: 'GET', url: '/api/whatsapp/instances/channels', headers: authHeaders(clerk) });
    expect(instances.statusCode).toBe(200);
    expect(instances.json().data.map((instance: { id: string }) => instance.id)).toEqual([mine.instance.id]);
    for (const field of ['instanceName', 'externalInstanceId', 'hasCredentials', 'statusReason', 'connectionObservedAt']) {
      expect(instances.json().data[0]).not.toHaveProperty(field);
    }
    for (const path of ['/api/whatsapp/instances', '/api/whatsapp/instances/quota', `/api/whatsapp/instances/${mine.instance.id}`]) {
      expect((await app.inject({ method: 'GET', url: path, headers: authHeaders(clerk) })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: path, headers: authHeaders(owner) })).statusCode).toBe(200);
    }

    const ownerConversations = await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(owner) });
    expect(ownerConversations.json().data).toHaveLength(2);
  });

  it('lists and filters conversation stores within the current member scope', async () => {
    const mine = await seedStoreWithConversation(owner.tenantId, 'Loja A');
    const theirs = await seedStoreWithConversation(owner.tenantId, 'Loja B');
    const foreign = await seedStoreWithConversation(otherOwner.tenantId, 'Loja externa');
    const shared = await prisma.store.create({
      data: { tenantId: owner.tenantId, name: 'Loja C', externalCode: randomUUID(), whatsappInstanceId: mine.instance.id },
    });
    await prisma.store.create({
      data: { tenantId: owner.tenantId, name: 'Sem WhatsApp', externalCode: randomUUID() },
    });
    const archived = await prisma.conversation.create({
      data: {
        tenantId: owner.tenantId,
        whatsappInstanceId: mine.instance.id,
        externalContactId: '5511945357654@s.whatsapp.net',
        isArchived: true,
      },
    });
    const linked = await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`,
      headers: authHeaders(owner), payload: { storeIds: [mine.store.id] } });
    expect(linked.statusCode).toBe(200);

    const listStores = (member: SeededTenant) =>
      app.inject({ method: 'GET', url: '/api/conversations/stores', headers: authHeaders(member) });
    const ownerStores = await listStores(owner);
    expect(ownerStores.statusCode).toBe(200);
    expect(ownerStores.json()).toEqual([
      { id: mine.store.id, name: 'Loja A', whatsappInstanceId: mine.instance.id },
      { id: theirs.store.id, name: 'Loja B', whatsappInstanceId: theirs.instance.id },
      { id: shared.id, name: 'Loja C', whatsappInstanceId: mine.instance.id },
    ]);
    const clerkStores = await listStores(clerk);
    expect(clerkStores.statusCode).toBe(200);
    expect(clerkStores.json()).toEqual([
      { id: mine.store.id, name: 'Loja A', whatsappInstanceId: mine.instance.id },
    ]);

    const listConversations = (member: SeededTenant, query: string) =>
      app.inject({ method: 'GET', url: `/api/conversations?${query}`, headers: authHeaders(member) });
    const filtered = await listConversations(owner, `storeId=${theirs.store.id}&perPage=1`);
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json()).toMatchObject({ data: [{ id: theirs.conversation.id }], meta: { total: 1 } });
    expect((await listConversations(clerk, `storeId=${mine.store.id}`)).json().data)
      .toMatchObject([{ id: mine.conversation.id }]);
    expect((await listConversations(clerk, `storeId=${mine.store.id}&archived=true`)).json().data)
      .toMatchObject([{ id: archived.id }]);

    for (const storeId of [theirs.store.id, shared.id, foreign.store.id]) {
      const denied = await listConversations(clerk, `storeId=${storeId}`);
      expect(denied.statusCode).toBe(200);
      expect(denied.json()).toMatchObject({ data: [], meta: { total: 0 } });
    }
    expect((await listConversations(owner, `storeId=${mine.store.id}&whatsappInstanceId=${theirs.instance.id}`)).json().data)
      .toEqual([]);
  });

  it('keeps members without linked stores unrestricted and can lift the restriction', async () => {
    const mine = await seedStoreWithConversation(owner.tenantId, 'Loja A');
    await seedStoreWithConversation(owner.tenantId, 'Loja B');

    expect((await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(clerk) })).json().data).toHaveLength(2);

    await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`, headers: authHeaders(owner), payload: { storeIds: [mine.store.id] } });
    expect((await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(clerk) })).json().data).toHaveLength(1);

    await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`, headers: authHeaders(owner), payload: { storeIds: [] } });
    expect((await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(clerk) })).json().data).toHaveLength(2);
  });

  it('rejects stores and WhatsApp instances from another tenant', async () => {
    const foreign = await seedStoreWithConversation(otherOwner.tenantId, 'Loja externa');

    const linkForeignStore = await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`,
      headers: authHeaders(owner), payload: { storeIds: [foreign.store.id] } });
    expect(linkForeignStore.statusCode).toBe(400);
    expect(await prisma.tenantUserStore.count({ where: { tenantUserId: clerk.membershipId } })).toBe(0);

    const createWithForeignInstance = await app.inject({ method: 'POST', url: '/api/store-orders/stores',
      headers: authHeaders(owner), payload: { name: 'Loja', externalCode: randomUUID(), whatsappInstanceId: foreign.instance.id } });
    expect(createWithForeignInstance.statusCode).toBe(404);
  });

  it('shows a linked member only the contacts of their stores', async () => {
    const mine = await seedStoreWithConversation(owner.tenantId, 'Loja A');
    const theirs = await seedStoreWithConversation(owner.tenantId, 'Loja B');
    const contact = (name: string) => prisma.contact.create({
      data: { tenantId: owner.tenantId, name, phone: `5511${Math.floor(Math.random() * 1e9)}` },
    });
    const viaConversation = await contact('Conversa A');
    await prisma.conversation.update({ where: { id: mine.conversation.id }, data: { contactId: viaConversation.id } });
    const viaOrder = await contact('Pedido A');
    await prisma.storeOrder.update({ where: { id: mine.order.id }, data: { contactId: viaOrder.id } });
    const viaLink = await contact('Vinculado A');
    const otherStore = await contact('Conversa B');
    await prisma.conversation.update({ where: { id: theirs.conversation.id }, data: { contactId: otherStore.id } });
    const unrelated = await contact('Sem loja');

    await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`, headers: authHeaders(owner), payload: { storeIds: [mine.store.id] } });
    expect((await app.inject({ method: 'PATCH', url: `/api/contacts/${viaLink.id}/stores`,
      headers: authHeaders(owner), payload: { storeIds: [mine.store.id] } })).statusCode).toBe(200);

    const listed = await app.inject({ method: 'GET', url: '/api/contacts?perPage=100', headers: authHeaders(clerk) });
    expect(listed.json().data.map((item: { id: string }) => item.id).sort())
      .toEqual([viaConversation.id, viaOrder.id, viaLink.id].sort());
    expect((await app.inject({ method: 'GET', url: `/api/contacts/${otherStore.id}`, headers: authHeaders(clerk) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/contacts/${unrelated.id}`,
      headers: authHeaders(clerk), payload: { name: 'Novo nome' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/store-orders/manual', headers: authHeaders(clerk),
      payload: { storeId: mine.store.id, contactId: otherStore.id, orderText: 'Pedido' } })).statusCode).toBe(404);

    const created = await app.inject({ method: 'POST', url: '/api/contacts', headers: authHeaders(clerk),
      payload: { name: 'Novo cliente', phone: '5511912345678' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ storeIds: [mine.store.id] });
    expect((await app.inject({ method: 'GET', url: `/api/contacts/${created.json().id}`, headers: authHeaders(clerk) })).statusCode).toBe(200);

    const ownerList = await app.inject({ method: 'GET', url: '/api/contacts?perPage=100', headers: authHeaders(owner) });
    expect(ownerList.json().data).toHaveLength(6);
    expect((await app.inject({ method: 'PATCH', url: `/api/contacts/${unrelated.id}/stores`,
      headers: authHeaders(clerk), payload: { storeIds: [mine.store.id] } })).statusCode).toBe(403);
  });

  it('only lets admins change member stores', async () => {
    const mine = await seedStoreWithConversation(owner.tenantId, 'Loja A');
    const response = await app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`,
      headers: authHeaders(clerk), payload: { storeIds: [mine.store.id] } });
    expect(response.statusCode).toBe(403);
  });
});
