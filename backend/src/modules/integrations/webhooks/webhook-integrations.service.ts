import { Injectable } from '@nestjs/common';
import { Prisma, WhatsAppInstanceStatus } from '@prisma/client';
import { buildPage, skipOf, type PageResult } from '../../../common/http/pagination.js';
import { TenantContextService } from '../../../common/tenant-context/tenant-context.service.js';
import { isGroupJid } from '../../../common/whatsapp/jid.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import { EvolutionClient } from '../../whatsapp/evolution/evolution.client.js';
import type {
  CreateWebhookIntegrationDto,
  ListWebhookIntegrationsQueryDto,
  UpdateWebhookIntegrationDto,
} from './dto/webhook.dto.js';
import { WEBHOOK_GROUP_JID_PATTERN, WEBHOOK_MAX_GROUPS } from './dto/webhook.dto.js';
import {
  WebhookGroupInvalidError,
  WebhookGroupNotFoundError,
  WebhookInstanceUnavailableError,
  WebhookIntegrationNotFoundError,
} from './webhooks.errors.js';
import { generateWebhookSecret } from './webhook-secret.js';

export interface WebhookIntegrationView {
  id: string;
  name: string;
  whatsappInstanceId: string;
  instanceName: string;
  instanceStatus: WhatsAppInstanceStatus;
  groupJid: string;
  groupName: string | null;
  groups: WebhookDestination[];
  active: boolean;
  secretHint: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookIntegrationWithSecret extends WebhookIntegrationView {
  secret: string;
}

export interface WebhookGroupView {
  jid: string;
  name: string | null;
  size: number | null;
}

export type WebhookDestination = {
  groupJid: string;
  groupName: string | null;
};

export const WEBHOOK_GROUPS_INCLUDE = {
  orderBy: { position: 'asc' },
  select: { groupJid: true, groupName: true },
} satisfies Prisma.WebhookIntegration$additionalGroupsArgs;

const INSTANCE_SELECT = {
  id: true,
  name: true,
  instanceName: true,
  status: true,
  active: true,
} satisfies Prisma.WhatsAppInstanceSelect;

const INTEGRATION_INCLUDE = {
  instance: { select: INSTANCE_SELECT },
  additionalGroups: WEBHOOK_GROUPS_INCLUDE,
} satisfies Prisma.WebhookIntegrationInclude;

type PrismaIntegration = Prisma.WebhookIntegrationGetPayload<{
  include: typeof INTEGRATION_INCLUDE;
}>;

@Injectable()
export class WebhookIntegrationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly evolution: EvolutionClient,
  ) {}

  async list(query: ListWebhookIntegrationsQueryDto): Promise<PageResult<WebhookIntegrationView>> {
    const { tenantId } = this.tenantContext.requireContext();
    const where: Prisma.WebhookIntegrationWhereInput = { tenantId, deletedAt: null };

    if (query.active !== undefined) where.active = query.active;
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { groupName: { contains: query.search, mode: 'insensitive' } },
        { groupJid: { contains: query.search, mode: 'insensitive' } },
        {
          additionalGroups: {
            some: {
              tenantId,
              OR: [
                { groupName: { contains: query.search, mode: 'insensitive' } },
                { groupJid: { contains: query.search, mode: 'insensitive' } },
              ],
            },
          },
        },
        { instance: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [total, integrations] = await this.prisma.$transaction([
      this.prisma.webhookIntegration.count({ where }),
      this.prisma.webhookIntegration.findMany({
        where,
        orderBy: { createdAt: query.order },
        skip: skipOf(query.page, query.perPage),
        take: query.perPage,
        include: INTEGRATION_INCLUDE,
      }),
    ]);

    return buildPage(integrations.map(toView), total, query.page, query.perPage);
  }

  async findOne(id: string): Promise<WebhookIntegrationView> {
    return toView(await this.requireIntegration(id));
  }

  async create(dto: CreateWebhookIntegrationDto): Promise<WebhookIntegrationWithSecret> {
    const { tenantId } = this.tenantContext.requireContext();
    const groupJids = requestedGroupJids(dto);
    validateGroupJids(groupJids);
    const instance = await this.requireSendableInstance(tenantId, dto.whatsappInstanceId);
    const [group, ...additionalGroups] = await this.resolveGroups(instance.instanceName, groupJids);
    const generated = generateWebhookSecret();

    const integration = await this.prisma.webhookIntegration.create({
      data: {
        tenantId,
        name: dto.name.trim(),
        whatsappInstanceId: instance.id,
        groupJid: group.groupJid,
        groupName: dto.groupName?.trim() || group.groupName,
        additionalGroups: { create: positionedGroups(additionalGroups) },
        secretHash: generated.hash,
        secretHint: generated.hint,
        active: dto.active ?? true,
      },
      include: INTEGRATION_INCLUDE,
    });

    return { ...toView(integration), secret: generated.secret };
  }

  async update(id: string, dto: UpdateWebhookIntegrationDto): Promise<WebhookIntegrationView> {
    const { tenantId } = this.tenantContext.requireContext();
    const current = await this.requireIntegration(id);

    const nextInstanceId = dto.whatsappInstanceId ?? current.whatsappInstanceId;
    const currentGroups = webhookDestinations(current);
    const groupJids = requestedGroupJids(dto, currentGroups);
    validateGroupJids(groupJids);
    const instanceChanged = nextInstanceId !== current.whatsappInstanceId;
    const destinationChanged =
      instanceChanged ||
      groupJids.length !== currentGroups.length ||
      groupJids.some((groupJid, index) => groupJid !== currentGroups[index]?.groupJid);

    let destinations = currentGroups;
    if (destinationChanged) {
      const groupsByJid = new Map(
        (instanceChanged ? [] : currentGroups).map((group) => [group.groupJid, group]),
      );
      const newGroupJids = groupJids.filter((jid) => !groupsByJid.has(jid));
      if (newGroupJids.length > 0) {
        const instance = await this.requireSendableInstance(tenantId, nextInstanceId);
        for (const group of await this.resolveGroups(instance.instanceName, newGroupJids)) {
          groupsByJid.set(group.groupJid, group);
        }
      }
      destinations = groupJids.map((jid) => {
        const group = groupsByJid.get(jid);
        if (!group) throw new WebhookGroupNotFoundError();
        return group;
      });
    }
    const [group, ...additionalGroups] = destinations;
    const groupName =
      typeof dto.groupName === 'string'
        ? dto.groupName.trim() || (destinationChanged ? group.groupName : null)
        : group.groupName;

    const integration = await this.prisma.webhookIntegration.update({
      where: { id: current.id, tenantId, deletedAt: null },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        ...(destinationChanged
          ? {
              whatsappInstanceId: nextInstanceId,
              groupJid: group.groupJid,
              groupName,
              additionalGroups: {
                deleteMany: { tenantId },
                create: positionedGroups(additionalGroups),
              },
            }
          : {}),
        ...(!destinationChanged && groupName !== current.groupName ? { groupName } : {}),
      },
      include: INTEGRATION_INCLUDE,
    });

    return toView(integration);
  }

  async remove(id: string): Promise<void> {
    const { tenantId } = this.tenantContext.requireContext();
    const result = await this.prisma.webhookIntegration.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), active: false },
    });

    if (result.count === 0) {
      throw new WebhookIntegrationNotFoundError();
    }
  }

  async regenerateSecret(id: string): Promise<WebhookIntegrationWithSecret> {
    const current = await this.requireIntegration(id);
    const generated = generateWebhookSecret();

    const integration = await this.prisma.webhookIntegration.update({
      where: { id: current.id },
      data: { secretHash: generated.hash, secretHint: generated.hint },
      include: INTEGRATION_INCLUDE,
    });

    return { ...toView(integration), secret: generated.secret };
  }

  async listGroups(whatsappInstanceId: string): Promise<WebhookGroupView[]> {
    const { tenantId } = this.tenantContext.requireContext();
    const instance = await this.requireSendableInstance(tenantId, whatsappInstanceId);
    const groups = await this.evolution.findGroups(instance.instanceName);

    return groups
      .map((group) => ({
        jid: group.groupJid,
        name: group.subject,
        size: group.size,
      }))
      .sort((left, right) => (left.name ?? left.jid).localeCompare(right.name ?? right.jid));
  }

  private async requireIntegration(id: string): Promise<PrismaIntegration> {
    const { tenantId } = this.tenantContext.requireContext();
    const integration = await this.prisma.webhookIntegration.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: INTEGRATION_INCLUDE,
    });

    if (!integration) {
      throw new WebhookIntegrationNotFoundError();
    }

    return integration;
  }

  private async requireSendableInstance(tenantId: string, id: string) {
    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id, tenantId },
      select: INSTANCE_SELECT,
    });

    if (!instance || !instance.active) {
      throw new WebhookInstanceUnavailableError();
    }
    if (instance.status !== WhatsAppInstanceStatus.CONNECTED) {
      throw new WebhookInstanceUnavailableError(
        'A instância do WhatsApp precisa estar conectada para selecionar grupos.',
      );
    }

    return instance;
  }

  private async resolveGroups(
    instanceName: string,
    groupJids: string[],
  ): Promise<WebhookDestination[]> {
    return Promise.all(
      groupJids.map(async (groupJid) => {
        const group = await this.evolution.findGroupInfos(instanceName, groupJid);
        if (!group || group.groupJid !== groupJid) throw new WebhookGroupNotFoundError();
        return { groupJid, groupName: group.subject };
      }),
    );
  }
}

function requestedGroupJids(
  dto: Pick<CreateWebhookIntegrationDto, 'groupJid' | 'groupJids'>,
  currentGroups: WebhookDestination[] = [],
): string[] {
  if (dto.groupJids !== undefined) {
    if (dto.groupJid != null) throw new WebhookGroupInvalidError('Informe groupJids ou groupJid.');
    return dto.groupJids;
  }
  const currentJids = currentGroups.map((group) => group.groupJid);
  return dto.groupJid == null ? currentJids : [dto.groupJid.trim(), ...currentJids.slice(1)];
}

function validateGroupJids(groupJids: string[]): void {
  if (
    groupJids.length === 0 ||
    groupJids.length > WEBHOOK_MAX_GROUPS ||
    new Set(groupJids).size !== groupJids.length ||
    groupJids.some((jid) => !isGroupJid(jid) || !WEBHOOK_GROUP_JID_PATTERN.test(jid))
  ) {
    throw new WebhookGroupInvalidError();
  }
}

function positionedGroups(groups: WebhookDestination[]) {
  return groups.map((group, position) => ({ ...group, position }));
}

export function webhookDestinations(
  integration: WebhookDestination & { additionalGroups: WebhookDestination[] },
): WebhookDestination[] {
  const { groupJid, groupName, additionalGroups } = integration;
  return [{ groupJid, groupName }, ...additionalGroups];
}

function toView(integration: PrismaIntegration): WebhookIntegrationView {
  return {
    id: integration.id,
    name: integration.name,
    whatsappInstanceId: integration.whatsappInstanceId,
    instanceName: integration.instance.name,
    instanceStatus: integration.instance.status,
    groupJid: integration.groupJid,
    groupName: integration.groupName,
    groups: webhookDestinations(integration),
    active: integration.active,
    secretHint: integration.secretHint,
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };
}
