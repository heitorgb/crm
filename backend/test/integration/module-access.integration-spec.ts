import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service.js';
import { ModulesService } from '../../src/modules/modules/modules.service.js';
import { StoreAccessService } from '../../src/modules/store-access/store-access.service.js';
import { authHeaders, cleanupTenants, createTestApp, seedMember, seedTenant, type SeededTenant, type TestApp } from './crm.helpers.js';

describe('Per-member module access (integration)', () => {
  let context: TestApp;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let owner: SeededTenant;
  let clerk: SeededTenant;

  beforeAll(async () => {
    context = await createTestApp();
    app = context.app;
    prisma = context.prisma;
  });

  afterAll(async () => { await context.close(); });

  beforeEach(async () => {
    owner = await seedTenant(app, prisma, { name: 'Modules Owner' });
    clerk = await seedMember(app, prisma, owner.tenantId, { name: 'Modules Clerk', role: 'USER' });
  });

  afterEach(async () => { await cleanupTenants(prisma, [owner, clerk]); });

  function grant(payload: { moduleKeys: string[]; moduleAccessRestricted?: boolean }, actor = owner) {
    return app.inject({ method: 'PATCH', url: `/api/members/${clerk.membershipId}`, headers: authHeaders(actor), payload });
  }

  async function enabledFor(member: SeededTenant): Promise<string[]> {
    return (await app.inject({ method: 'GET', url: '/api/modules/enabled', headers: authHeaders(member) })).json().modules as string[];
  }

  it('limits menu modules and API access to the granted modules', async () => {
    const everything = await enabledFor(clerk);
    expect(everything).toEqual(expect.arrayContaining(['attendance', 'crm', 'deliveries']));

    const granted = await grant({ moduleKeys: ['deliveries'] });
    expect(granted.statusCode).toBe(200);
    expect(granted.json()).toMatchObject({ moduleKeys: ['deliveries'], moduleAccessRestricted: true });

    const limited = await enabledFor(clerk);
    expect(limited).toContain('deliveries');
    expect(limited).not.toContain('attendance');
    expect(limited).not.toContain('crm');

    expect((await app.inject({ method: 'GET', url: '/api/store-orders', headers: authHeaders(clerk) })).statusCode).toBe(200);
    const blocked = await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(clerk) });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe('MODULE_FORBIDDEN');
    expect((await app.inject({ method: 'GET', url: '/api/tags', headers: authHeaders(clerk) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/customers', headers: authHeaders(clerk) })).json().code).toBe('MODULE_FORBIDDEN');

    expect((await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(owner) })).statusCode).toBe(200);
    expect(await enabledFor(owner)).toEqual(everything);

    expect((await grant({ moduleKeys: [] })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(clerk) })).statusCode).toBe(200);
  });

  it('can revoke all module access and restore it with the same user session', async () => {
    const denied = await grant({ moduleKeys: [], moduleAccessRestricted: true });
    expect(denied.statusCode).toBe(200);
    expect(denied.json()).toMatchObject({ moduleKeys: [], moduleAccessRestricted: true });
    expect(await enabledFor(clerk)).toEqual([]);

    const conversationAccess = await app.inject({
      method: 'GET', url: '/api/conversations', headers: authHeaders(clerk),
    });
    expect(conversationAccess.statusCode).toBe(403);
    expect(conversationAccess.json().code).toBe('MODULE_FORBIDDEN');
    expect(await app.get(StoreAccessService).conversationRoomsForMember(
      clerk.tenantId, clerk.membershipId, clerk.role,
    )).toEqual([]);
    const pushAccess = app.get(ModulesService).membersWithModule('attendance');
    expect(await prisma.tenantUser.count({
      where: { id: clerk.membershipId, tenantId: clerk.tenantId, AND: [pushAccess] },
    })).toBe(0);

    const restored = await grant({ moduleKeys: [], moduleAccessRestricted: false });
    expect(restored.json()).toMatchObject({ moduleKeys: [], moduleAccessRestricted: false });
    expect(await enabledFor(clerk)).toContain('attendance');
  });

  it('keeps organization availability above an individual grant', async () => {
    const attendance = await prisma.module.findUniqueOrThrow({ where: { key: 'attendance' } });
    await prisma.tenantModule.create({
      data: { tenantId: owner.tenantId, moduleId: attendance.id, enabled: false },
    });

    expect((await grant({ moduleKeys: ['attendance'], moduleAccessRestricted: true })).statusCode).toBe(200);
    expect(await enabledFor(clerk)).toEqual([]);
    const response = await app.inject({ method: 'GET', url: '/api/conversations', headers: authHeaders(clerk) });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('MODULE_DISABLED');
  });

  it('only lets admins see grantable modules and change grants', async () => {
    const grantable = await app.inject({ method: 'GET', url: '/api/modules/grantable', headers: authHeaders(owner) });
    expect(grantable.statusCode).toBe(200);
    expect(grantable.json().map((module: { key: string }) => module.key)).toEqual(expect.arrayContaining(['attendance', 'deliveries']));

    expect((await app.inject({ method: 'GET', url: '/api/modules/grantable', headers: authHeaders(clerk) })).statusCode).toBe(403);
    expect((await grant({ moduleKeys: [], moduleAccessRestricted: true }, clerk)).statusCode).toBe(403);
  });

  it('blocks an admin from changing a member of another organization', async () => {
    const other = await seedTenant(app, prisma, { name: 'Other Modules Admin', role: 'ADMIN' });
    try {
      expect((await grant({ moduleKeys: [], moduleAccessRestricted: true }, other)).statusCode).toBe(404);
      expect(await enabledFor(clerk)).toContain('attendance');
    } finally {
      await cleanupTenants(prisma, [other]);
    }
  });

  it('rejects modules that are not in the catalog', async () => {
    const response = await grant({ moduleKeys: ['deliveries', 'nao-existe'] });
    expect(response.statusCode).toBe(400);
    expect(await prisma.tenantUserModule.count({ where: { tenantUserId: clerk.membershipId } })).toBe(0);
  });
});
