import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import sharp from 'sharp';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service.js';
import { EvolutionRequestError } from '../../src/modules/whatsapp/evolution/evolution.client.js';
import { WebhookImageInvalidError } from '../../src/modules/integrations/webhooks/webhooks.errors.js';
import {
  authHeaders,
  cleanupTenants,
  createTestApp,
  seedTenant,
  type SeededTenant,
  type TestApp,
} from './crm.helpers.js';

const GROUP_JID = '120363000000000000@g.us';
const WEBHOOK_SECRET = process.env.EVOLUTION_WEBHOOK_SECRET ?? 'test-webhook-secret';

class FakeEvolution {
  configured = true;
  readonly sent: { instance: string; number: string; text: string }[] = [];
  readonly sentMedia: {
    instance: string;
    number: string;
    mediatype: string;
    media: string;
    fileName?: string;
    caption?: string;
    mimetype?: string;
  }[] = [];
  failWith?: EvolutionRequestError;
  groupSubject: string | null = 'Grupo Notificações';
  private counter = 0;

  reset() {
    this.sent.length = 0;
    this.sentMedia.length = 0;
    this.failWith = undefined;
    this.groupSubject = 'Grupo Notificações';
    this.counter = 0;
  }

  async findGroupInfos(_instance: string, groupJid: string) {
    if (!groupJid.endsWith('@g.us')) {
      return null;
    }
    return {
      groupJid,
      subject: this.groupSubject,
      pictureUrl: 'https://cdn.example/group.jpg',
      size: 3,
    };
  }

  async findGroups() {
    return [
      {
        groupJid: GROUP_JID,
        subject: this.groupSubject,
        pictureUrl: 'https://cdn.example/group.jpg',
        size: 3,
      },
    ];
  }

  async sendText(instance: string, number: string, text: string) {
    if (this.failWith) {
      throw this.failWith;
    }
    this.counter += 1;
    this.sent.push({ instance, number, text });
    return { externalMessageId: `integration-${this.counter}`, raw: {} };
  }

  async sendMedia(
    instance: string,
    input: {
      number: string;
      mediatype: string;
      media: string;
      fileName?: string;
      caption?: string;
      mimetype?: string;
    },
  ) {
    if (this.failWith) {
      throw this.failWith;
    }
    this.counter += 1;
    this.sentMedia.push({ ...input, instance });
    return { externalMessageId: `integration-media-${this.counter}`, raw: {} };
  }
}

class FakeImageService {
  buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  failWith?: Error;
  readonly urls: string[] = [];

  async fetch(url: string) {
    this.urls.push(url);
    if (this.failWith) {
      throw this.failWith;
    }
    return {
      buffer: this.buffer,
      mimeType: 'image/png',
      fileName: 'card.png',
    };
  }
}

const evolution = new FakeEvolution();
const imageService = new FakeImageService();
let imageBuffer: Buffer<ArrayBufferLike>;

describe('Webhook integrations (integration)', () => {
  let context: TestApp;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let ownerA: SeededTenant;
  let ownerB: SeededTenant;

  beforeAll(async () => {
    imageBuffer = await sharp({
      create: { width: 320, height: 160, channels: 3, background: '#16a34a' },
    })
      .png()
      .toBuffer();
    imageService.buffer = imageBuffer;
    context = await createTestApp({ evolution, imageService });
    app = context.app;
    prisma = context.prisma;
  });

  afterAll(async () => {
    await context.close();
  });

  beforeEach(async () => {
    evolution.reset();
    imageService.buffer = imageBuffer;
    imageService.failWith = undefined;
    imageService.urls.length = 0;
    ownerA = await seedTenant(app, prisma, { name: 'Webhook Org A', role: 'OWNER' });
    ownerB = await seedTenant(app, prisma, { name: 'Webhook Org B', role: 'OWNER' });
  });

  afterEach(async () => {
    await cleanupTenants(prisma, [ownerA, ownerB]);
  });

  async function createInstance(tenant: SeededTenant): Promise<string> {
    const instance = await prisma.whatsAppInstance.create({
      data: {
        tenantId: tenant.tenantId,
        name: `Instância ${randomUUID()}`,
        instanceName: `webhook-inst-${randomUUID()}`,
        status: 'CONNECTED',
        active: true,
      },
      select: { id: true, instanceName: true },
    });
    return instance.id;
  }

  async function createWebhook(
    tenant: SeededTenant,
    instanceId: string,
    overrides: Record<string, unknown> = {},
  ) {
    return app.inject({
      method: 'POST',
      url: '/api/integrations/webhooks',
      headers: authHeaders(tenant),
      payload: {
        name: 'Integração de teste',
        whatsappInstanceId: instanceId,
        groupJid: GROUP_JID,
        ...overrides,
      },
    });
  }

  function execute(id: string, secret: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: `/api/integrations/webhooks/${id}/execute`,
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      },
      payload,
    });
  }

  it('creates an integration returning the secret once and isolates organizations', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);

    expect(created.statusCode).toBe(201);
    expect(created.json().secret).toMatch(/^whk_/);
    expect(created.json().groupJid).toBe(GROUP_JID);
    expect(created.json().groupName).toBe('Grupo Notificações');
    expect(created.json()).not.toHaveProperty('secretHash');

    const listA = await app.inject({
      method: 'GET',
      url: '/api/integrations/webhooks',
      headers: authHeaders(ownerA),
    });
    expect(listA.json().data).toHaveLength(1);
    expect(listA.json().data[0]).not.toHaveProperty('secret');

    const listB = await app.inject({
      method: 'GET',
      url: '/api/integrations/webhooks',
      headers: authHeaders(ownerB),
    });
    expect(listB.json().data).toHaveLength(0);

    const foreignRead = await app.inject({
      method: 'GET',
      url: `/api/integrations/webhooks/${created.json().id}`,
      headers: authHeaders(ownerB),
    });
    expect(foreignRead.statusCode).toBe(404);
  });

  it('saves, searches, replaces and executes all configured groups without replaying sends', async () => {
    const instanceId = await createInstance(ownerA);
    const secondGroupJid = '120363000000000001@g.us';
    const thirdGroupJid = '120363000000000002@g.us';
    const created = await createWebhook(ownerA, instanceId, {
      groupJid: undefined,
      groupJids: [GROUP_JID, secondGroupJid, thirdGroupJid],
    });
    expect(created.statusCode).toBe(201);
    const { id, secret, groups } = created.json();
    expect(groups.map((group: { groupJid: string }) => group.groupJid)).toEqual([
      GROUP_JID, secondGroupJid, thirdGroupJid,
    ]);

    const found = await app.inject({
      method: 'GET',
      url: '/api/integrations/webhooks?search=000001%40g.us',
      headers: authHeaders(ownerA),
    });
    expect(found.json().data).toEqual([expect.objectContaining({ id })]);

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/integrations/webhooks/${id}`,
      headers: authHeaders(ownerA),
      payload: { groupJids: [secondGroupJid, thirdGroupJid] },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().groups.map((group: { groupJid: string }) => group.groupJid))
      .toEqual([secondGroupJid, thirdGroupJid]);

    const request = {
      method: 'POST' as const,
      url: `/api/integrations/webhooks/${id}/execute`,
      headers: { authorization: `Bearer ${secret}`, 'idempotency-key': 'multi-group-order' },
      payload: { message: 'Mensagem para dois grupos' },
    };
    const sent = await app.inject(request);
    expect(sent.statusCode).toBe(200);
    expect(sent.json().deliveries).toMatchObject([
      { groupJid: secondGroupJid, status: 'SUCCESS' },
      { groupJid: thirdGroupJid, status: 'SUCCESS' },
    ]);
    const replayed = await app.inject(request);
    expect(replayed.json()).toEqual(sent.json());
    expect(evolution.sent.map((message) => message.number)).toEqual([secondGroupJid, thirdGroupJid]);
    expect(await prisma.conversation.count({
      where: { tenantId: ownerA.tenantId, externalContactId: { in: [secondGroupJid, thirdGroupJid] } },
    })).toBe(2);
  });

  it.each([
    { groupJids: [] },
    { groupJids: [GROUP_JID, GROUP_JID] },
    { groupJids: [GROUP_JID, '5511999999999@s.whatsapp.net'] },
  ])(
    'rejects invalid or duplicate multi-group destinations (%j)',
    async ({ groupJids }) => {
      const instanceId = await createInstance(ownerA);
      const response = await createWebhook(ownerA, instanceId, { groupJid: undefined, groupJids });

      expect(response.statusCode).toBe(400);
    },
  );

  it('does not allow using an instance from another organization', async () => {
    const instanceA = await createInstance(ownerA);

    const response = await createWebhook(ownerB, instanceA);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('WEBHOOK_INSTANCE_UNAVAILABLE');
  });

  it('rejects an arbitrary destination that is not a group', async () => {
    const instanceId = await createInstance(ownerA);

    const response = await createWebhook(ownerA, instanceId, {
      groupJid: '5511999999999@s.whatsapp.net',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('BAD_REQUEST');
  });

  it('executes with the configured instance/group, persists the group conversation and is idempotent with the Evolution event', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const secret = created.json().secret as string;

    const response = await execute(created.json().id, secret, { message: 'Olá, grupo!' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      status: 'SUCCESS',
      externalMessageId: 'integration-1',
    });
    expect(evolution.sent).toEqual([
      expect.objectContaining({ number: GROUP_JID, text: 'Olá, grupo!' }),
    ]);

    const conversation = await prisma.conversation.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(conversation.isGroup).toBe(true);
    expect(conversation.externalContactId).toBe(GROUP_JID);
    expect(conversation.groupName).toBe('Grupo Notificações');

    const message = await prisma.message.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(message.direction).toBe('OUTBOUND');
    expect(message.externalMessageId).toBe('integration-1');

    const history = await app.inject({
      method: 'GET',
      url: `/api/integrations/webhooks/${created.json().id}/executions`,
      headers: authHeaders(ownerA),
    });
    expect(history.json().data[0]).toMatchObject({
      status: 'SUCCESS',
      externalMessageId: 'integration-1',
    });

    const evolutionEvent = await app.inject({
      method: 'POST',
      url: `/api/webhooks/evolution?token=${WEBHOOK_SECRET}`,
      payload: {
        event: 'messages.upsert',
        instance: await prisma.whatsAppInstance
          .findUniqueOrThrow({ where: { id: instanceId }, select: { instanceName: true } })
          .then((row) => row.instanceName),
        data: {
          key: { remoteJid: GROUP_JID, fromMe: true, id: 'integration-1' },
          message: { conversation: 'Olá, grupo!' },
        },
      },
    });
    expect(evolutionEvent.statusCode).toBe(200);
    expect(evolutionEvent.json().ignored).toBe('reconciled_message');

    const messages = await prisma.message.count({ where: { tenantId: ownerA.tenantId } });
    expect(messages).toBe(1);
  });

  it('rejects an invalid credential and an inactive integration', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const id = created.json().id as string;

    const unauthorized = await execute(id, 'wrong-secret', { message: 'Olá' });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.json().code).toBe('WEBHOOK_UNAUTHORIZED');

    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/integrations/webhooks/${id}`,
      headers: authHeaders(ownerA),
      payload: { active: false },
    });
    expect(disabled.statusCode).toBe(200);

    const inactive = await execute(id, created.json().secret as string, { message: 'Olá' });
    expect(inactive.statusCode).toBe(409);
    expect(inactive.json().code).toBe('WEBHOOK_INTEGRATION_INACTIVE');
    expect(evolution.sent).toHaveLength(0);
  });

  it('blocks cadastro, consulta e execução when the webhooks module is disabled', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const id = created.json().id as string;
    const secret = created.json().secret as string;

    const module = await prisma.module.findUniqueOrThrow({ where: { key: 'webhooks' } });
    await prisma.tenantModule.create({
      data: { tenantId: ownerA.tenantId, moduleId: module.id, enabled: false },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/api/integrations/webhooks',
      headers: authHeaders(ownerA),
    });
    expect(list.statusCode).toBe(403);
    expect(list.json().code).toBe('MODULE_DISABLED');

    const execution = await execute(id, secret, { message: 'Olá' });
    expect(execution.statusCode).toBe(403);
    expect(execution.json().code).toBe('MODULE_DISABLED');
    expect(evolution.sent).toHaveLength(0);
  });

  it('records a sanitized provider failure without persisting a message', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    evolution.failWith = new EvolutionRequestError('provider token leaked?', 500);

    const response = await execute(created.json().id, created.json().secret as string, {
      message: 'Vai falhar',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().code).toBe('WEBHOOK_PROVIDER_ERROR');
    expect(evolution.sent).toHaveLength(0);

    const execution = await prisma.webhookExecution.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(execution.status).toBe('FAILED');
    expect(execution.errorCode).toBe('EVOLUTION_HTTP_500');
    expect(execution.errorMessage).not.toContain('token');

    const messages = await prisma.message.count({ where: { tenantId: ownerA.tenantId } });
    expect(messages).toBe(0);
  });

  it('rejects invalid and oversized payloads', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const id = created.json().id as string;
    const secret = created.json().secret as string;

    const empty = await execute(id, secret, { message: '' });
    expect(empty.statusCode).toBe(400);

    const extra = await execute(id, secret, { message: 'Olá', groupJid: GROUP_JID });
    expect(extra.statusCode).toBe(400);

    const oversized = await execute(id, secret, { message: 'x'.repeat(4097) });
    expect(oversized.statusCode).toBe(400);

    const emptyImage = await execute(id, secret, { message: 'Olá', imageUrl: '' });
    expect(emptyImage.statusCode).toBe(400);
    expect(evolution.sent).toHaveLength(0);
  });

  it('treats a null imageUrl as a text-only message', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);

    const response = await execute(created.json().id, created.json().secret as string, {
      message: 'Olá, pessoal!',
      imageUrl: null,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, status: 'SUCCESS' });
    expect(evolution.sent).toHaveLength(1);
    expect(evolution.sent[0].text).toBe('Olá, pessoal!');
    expect(evolution.sentMedia).toHaveLength(0);
    expect(imageService.urls).toHaveLength(0);
  });

  it('supports idempotency keys without sending twice', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const id = created.json().id as string;
    const secret = created.json().secret as string;

    const first = await app.inject({
      method: 'POST',
      url: `/api/integrations/webhooks/${id}/execute`,
      headers: {
        authorization: `Bearer ${secret}`,
        'idempotency-key': 'external-order-1',
      },
      payload: { message: 'Uma vez' },
    });
    const second = await app.inject({
      method: 'POST',
      url: `/api/integrations/webhooks/${id}/execute`,
      headers: {
        authorization: `Bearer ${secret}`,
        'idempotency-key': 'external-order-1',
      },
      payload: { message: 'Uma vez' },
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().executionId).toBe(first.json().executionId);
    expect(evolution.sent).toHaveLength(1);
    expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId } })).toBe(1);
  });

  it('sends an image with caption and stores it in the group conversation', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const id = created.json().id as string;
    const secret = created.json().secret as string;

    const response = await execute(id, secret, {
      message: 'Oi, pessoal! Segue o resumo:\nhttps://example.com/lista',
      imageUrl: 'https://example.com/card.png',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, status: 'SUCCESS' });
    expect(imageService.urls).toEqual(['https://example.com/card.png']);
    expect(evolution.sent).toHaveLength(0);
    expect(evolution.sentMedia).toHaveLength(1);
    expect(evolution.sentMedia[0]).toMatchObject({
      instance: expect.any(String),
      number: GROUP_JID,
      mediatype: 'image',
      caption: 'Oi, pessoal! Segue o resumo:\nhttps://example.com/lista',
      mimetype: 'image/jpeg',
    });

    const message = await prisma.message.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(message.type).toBe('IMAGE');
    expect(message.direction).toBe('OUTBOUND');
    expect(message.content).toContain('Segue o resumo');

    const attachment = await prisma.messageAttachment.findFirstOrThrow({
      where: { messageId: message.id },
    });
    expect(attachment.mimeType).toBe('image/jpeg');
    expect(attachment.size).toBeGreaterThan(0);

    const conversation = await prisma.conversation.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(conversation.isGroup).toBe(true);
    expect(conversation.externalContactId).toBe(GROUP_JID);
  });

  it('sends a short image caption followed by the full text when the caption is too long', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    const message = 'x'.repeat(1025);

    const response = await execute(created.json().id, created.json().secret as string, {
      message,
      imageUrl: 'https://example.com/card.png',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, status: 'SUCCESS' });
    expect(imageService.urls).toEqual(['https://example.com/card.png']);
    expect(evolution.sentMedia).toHaveLength(1);
    expect(evolution.sentMedia[0]).toMatchObject({
      caption: 'Atualização da contribuição',
      mimetype: 'image/jpeg',
    });
    expect(evolution.sent).toHaveLength(1);
    expect(evolution.sent[0]).toMatchObject({
      number: GROUP_JID,
      text: message,
    });

    expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId } })).toBe(2);
    const imageMessage = await prisma.message.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId, type: 'IMAGE' },
    });
    expect(imageMessage.content).toBe('Atualização da contribuição');
    const textMessage = await prisma.message.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId, type: 'TEXT' },
    });
    expect(textMessage.content).toBe(message);
  });

  it('records a sanitized failure when the image cannot be fetched', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    imageService.failWith = new WebhookImageInvalidError();

    const response = await execute(created.json().id, created.json().secret as string, {
      message: 'Com imagem',
      imageUrl: 'https://example.com/card.txt',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('WEBHOOK_IMAGE_INVALID');
    expect(evolution.sentMedia).toHaveLength(0);

    const execution = await prisma.webhookExecution.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(execution.status).toBe('FAILED');
    expect(execution.errorCode).toBe('WEBHOOK_IMAGE_INVALID');
    expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId } })).toBe(0);
  });

  it('records a provider failure for an image send without persisting a message', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);
    evolution.failWith = new EvolutionRequestError('media failed', 500);

    const response = await execute(created.json().id, created.json().secret as string, {
      message: 'Com imagem',
      imageUrl: 'https://example.com/card.png',
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().code).toBe('WEBHOOK_PROVIDER_ERROR');
    expect(await prisma.message.count({ where: { tenantId: ownerA.tenantId } })).toBe(0);

    const execution = await prisma.webhookExecution.findFirstOrThrow({
      where: { tenantId: ownerA.tenantId },
    });
    expect(execution.status).toBe('FAILED');
    expect(execution.errorCode).toBe('EVOLUTION_HTTP_500');
  });

  it('soft deletes integrations and keeps them out of the list', async () => {
    const instanceId = await createInstance(ownerA);
    const created = await createWebhook(ownerA, instanceId);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/integrations/webhooks/${created.json().id}`,
      headers: authHeaders(ownerA),
    });
    expect(removed.statusCode).toBe(204);

    const list = await app.inject({
      method: 'GET',
      url: '/api/integrations/webhooks',
      headers: authHeaders(ownerA),
    });
    expect(list.json().data).toHaveLength(0);

    const stored = await prisma.webhookIntegration.findUniqueOrThrow({
      where: { id: created.json().id },
    });
    expect(stored.deletedAt).not.toBeNull();
    expect(stored.active).toBe(false);
  });
});
