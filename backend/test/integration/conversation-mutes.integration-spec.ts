import { randomUUID } from 'node:crypto';
import { FcmClient } from '../../src/infrastructure/push/fcm.client.js';
import { RealtimeService } from '../../src/infrastructure/realtime/realtime.service.js';
import { MessagePushService } from '../../src/modules/push-notifications/message-push.service.js';
import { authHeaders, cleanupTenants, createTestApp, seedMember, seedTenant, type SeededTenant, type TestApp } from './crm.helpers.js';

describe('Conversation mutes (integration)', () => {
  let harness: TestApp;
  let owner: SeededTenant;
  let colleague: SeededTenant;
  let foreign: SeededTenant;
  let conversationId: string;

  beforeAll(async () => { harness = await createTestApp(); });
  afterAll(async () => { await harness?.close(); });

  beforeEach(async () => {
    const { app, prisma } = harness;
    owner = await seedTenant(app, prisma, { name: 'Mute owner' });
    colleague = await seedMember(app, prisma, owner.tenantId, { name: 'Mute colleague' });
    foreign = await seedTenant(app, prisma, { name: 'Mute foreign' });
    const instance = await prisma.whatsAppInstance.create({
      data: { tenantId: owner.tenantId, name: 'WhatsApp', instanceName: `mute-${randomUUID()}` },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId: owner.tenantId, whatsappInstanceId: instance.id, subject: 'Conversa de teste' },
    });
    conversationId = conversation.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTenants(harness.prisma, [owner, colleague, foreign]);
  });

  const list = (member: SeededTenant) => harness.app.inject({
    method: 'GET', url: '/api/conversations/mutes', headers: authHeaders(member),
  });
  const mute = (member: SeededTenant, duration: string) => harness.app.inject({
    method: 'PUT', url: `/api/conversations/${conversationId}/mute`, headers: authHeaders(member), payload: { duration },
  });
  const unmute = (member: SeededTenant) => harness.app.inject({
    method: 'DELETE', url: `/api/conversations/${conversationId}/mute`, headers: authHeaders(member),
  });

  it('persists the chosen duration and exposes the mute only to the member who set it', async () => {
    const emit = vi.spyOn(harness.app.get(RealtimeService), 'emitToUser');
    expect((await mute(foreign, 'ALWAYS')).statusCode).toBe(404);
    expect((await mute(owner, 'ONE_MINUTE')).statusCode).toBe(400);

    for (const [duration, hours] of [['EIGHT_HOURS', 8], ['ONE_WEEK', 168]] as const) {
      const before = Date.now();
      const result = await mute(owner, duration);
      expect(result.statusCode).toBe(200);
      const expiresAt = Date.parse(result.json<{ mutedUntil: string }>().mutedUntil);
      expect(expiresAt).toBeGreaterThanOrEqual(before + hours * 3_600_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + hours * 3_600_000);
    }
    const muted = await mute(owner, 'ALWAYS');
    expect(muted.statusCode).toBe(200);
    const entry = { conversationId, mutedUntil: null };
    expect(muted.json()).toEqual(entry);
    expect((await list(owner)).json()).toEqual([entry]);
    expect((await list(colleague)).json()).toEqual([]);
    expect((await list(foreign)).json()).toEqual([]);
    expect(emit).toHaveBeenLastCalledWith(owner.tenantId, owner.userId, 'conversation.mute-updated', {
      tenantId: owner.tenantId, conversationId, mute: entry,
    });
    expect((await unmute(colleague)).statusCode).toBe(204);
    expect((await list(owner)).json()).toEqual([entry]);
    expect((await mute(colleague, 'ALWAYS')).statusCode).toBe(200);
    const restrictedStore = await harness.prisma.store.create({
      data: { tenantId: owner.tenantId, name: 'Outra loja', externalCode: 'restricted-mutes' },
    });
    await harness.prisma.tenantUserStore.create({
      data: { tenantId: owner.tenantId, tenantUserId: colleague.membershipId, storeId: restrictedStore.id },
    });
    expect((await list(colleague)).json()).toEqual([]);
    expect((await mute(colleague, 'ALWAYS')).statusCode).toBe(404);
    expect((await unmute(owner)).statusCode).toBe(204);
    expect((await list(owner)).json()).toEqual([]);
  });

  it('keeps unread messages and skips push only for the muted member until the mute expires', async () => {
    const { app, prisma } = harness;
    await prisma.pushDevice.createMany({
      data: [owner, colleague].map((member) => ({
        tenantId: member.tenantId, tenantUserId: member.membershipId, token: member.userId, platform: 'ANDROID',
      })),
    });
    const inbound = await prisma.message.create({
      data: { tenantId: owner.tenantId, conversationId, direction: 'INBOUND', content: 'Mensagem de teste' },
    });
    const fcm = app.get(FcmClient);
    vi.spyOn(fcm, 'isConfigured').mockReturnValue(true);
    const send = vi.spyOn(fcm, 'send').mockResolvedValue('sent');
    const push = () => app.get(MessagePushService).process({ tenantId: owner.tenantId, messageId: inbound.id });

    expect((await mute(owner, 'EIGHT_HOURS')).statusCode).toBe(200);
    await push();
    expect(send).toHaveBeenCalledExactlyOnceWith(colleague.userId, expect.objectContaining({ body: 'Mensagem de teste' }));
    const unread = await app.inject({
      method: 'GET', url: '/api/conversations/unread-count', headers: authHeaders(owner),
    });
    expect(unread.json()).toEqual({ total: 1 });

    await prisma.conversationMute.updateMany({
      where: { tenantId: owner.tenantId, tenantUserId: owner.membershipId, conversationId },
      data: { mutedUntil: new Date(Date.now() - 1_000) },
    });
    expect((await list(owner)).json()).toEqual([]);
    send.mockClear();
    await push();
    expect(send.mock.calls.map(([token]) => token).sort()).toEqual([owner.userId, colleague.userId].sort());
  });
});
