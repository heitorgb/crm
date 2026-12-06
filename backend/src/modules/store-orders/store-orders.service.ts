import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, StoreOrderStatus, type StoreOrderCommandKind } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppException } from '../../common/errors/app.exception.js';
import { buildPage, skipOf } from '../../common/http/pagination.js';
import { TenantContextService } from '../../common/tenant-context/tenant-context.service.js';
import { phoneFromJid } from '../../common/whatsapp/jid.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service.js';
import { ALLOWED_AVATAR_FORMATS, MediaProcessingService } from '../../infrastructure/media/media-processing.service.js';
import { STORAGE, type StorageService } from '../../infrastructure/storage/storage.types.js';
import type { Env } from '../../config/env.validation.js';
import { ModulesService } from '../modules/modules.service.js';
import { MODULE_KEYS } from '../modules/modules.constants.js';
import { generateWebhookSecret } from '../integrations/webhooks/webhook-secret.js';
import { StoreAccessService } from '../store-access/store-access.service.js';
import { EvolutionClient } from '../whatsapp/evolution/evolution.client.js';
import {
  STATUS_MESSAGES,
  customerNoticeReason,
  discardPendingCustomerNotices,
  isFailedCustomerNotice,
  queueCustomerNotice,
  type OrderNotification,
  type QueuedCustomerNotice,
} from './store-order-customer-notice.js';
import { queueNewOrderWhatsAppNotice } from './store-order-whatsapp-reminder.service.js';
import { STORE_ORDERS_PAGE_SIZE, type CreateManualOrderDto, type CreateStoreDto, type EditOrderQuantitiesDto, type ListStoreOrdersDto, type UpdateStoreDto } from './store-orders.dto.js';

const MANAGED_STORE_SELECT = {
  id: true,
  name: true,
  externalCode: true,
  deliveryConfirmationMode: true,
  whatsappInstanceId: true,
  separationReminderMinutes: true,
  separationReminderWhatsAppEnabled: true,
  separationReminderWhatsAppRecipients: true,
  active: true,
  createdAt: true,
  logoUpdatedAt: true,
} satisfies Prisma.StoreSelect;

const REMINDER_PHONE_PATTERN = /^[1-9]\d{7,14}$/;

const CUSTOMER_NOTICE_ORDER = [{ queuedAt: 'desc' }, { id: 'desc' }] satisfies Prisma.StoreOrderCustomerNoticeOrderByWithRelationInput[];

const STATUS_TRANSITIONS: Record<StoreOrderStatus, StoreOrderStatus[]> = {
  PENDENTE_SEPARACAO: ['SEPARANDO', 'OBSERVACAO'],
  SEPARANDO: ['SEPARADO', 'OBSERVACAO'],
  SEPARADO: ['EM_ROTA', 'OBSERVACAO'],
  EM_ROTA: ['ENTREGUE', 'OBSERVACAO'],
  OBSERVACAO: ['PENDENTE_SEPARACAO', 'SEPARANDO', 'SEPARADO', 'EM_ROTA'],
  ENTREGUE: [],
  EXCLUIDO: [],
};

const ACTIVE_ORDER_GROUPS: StoreOrderStatus[][] = [
  ['SEPARANDO', 'PENDENTE_SEPARACAO'],
  ['OBSERVACAO'],
  ['SEPARADO'],
  ['EM_ROTA'],
];

@Injectable()
export class StoreOrdersService {
  private readonly logger = new Logger(StoreOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly realtime: RealtimeService,
    private readonly modules: ModulesService,
    private readonly media: MediaProcessingService,
    private readonly config: ConfigService<Env, true>,
    @Inject(STORAGE) private readonly storage: StorageService,
    private readonly storeAccess: StoreAccessService,
    private readonly evolution: EvolutionClient,
  ) {}

  async createStore(dto: CreateStoreDto) {
    const { tenantId } = this.tenantContext.requireContext();
    const name = dto.name.trim();
    const externalCode = dto.externalCode.trim();
    if (!name || !externalCode) {
      throw new AppException('STORE_FIELDS_REQUIRED', 'Informe o nome e o código da loja.', 400);
    }
    await this.assertTenantInstance(tenantId, dto.whatsappInstanceId ?? null);
    const generated = generateWebhookSecret();
    const store = await this.prisma.store.create({
      data: {
        tenantId,
        name,
        externalCode,
        deliveryConfirmationMode: dto.deliveryConfirmationMode ?? 'AUTOMATIC',
        integrationSecretHash: generated.hash,
        whatsappInstanceId: dto.whatsappInstanceId ?? null,
      },
      select: { id: true, name: true, externalCode: true, deliveryConfirmationMode: true, whatsappInstanceId: true, active: true, logoUpdatedAt: true },
    });
    return { ...store, secret: generated.secret };
  }

  manageStores() {
    const { tenantId } = this.tenantContext.requireContext();
    return this.prisma.store.findMany({
      where: { tenantId },
      select: MANAGED_STORE_SELECT,
      orderBy: { name: 'asc' },
    });
  }

  async listReminderContacts(storeId: string) {
    const { tenantId } = this.tenantContext.requireContext();
    const store = await this.prisma.store.findFirst({
      where: { id: storeId, tenantId }, select: { whatsappInstanceId: true },
    });
    if (!store) throw new AppException('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
    return this.loadReminderContacts(tenantId, store.whatsappInstanceId);
  }

  async updateStore(storeId: string, dto: UpdateStoreDto) {
    const { tenantId } = this.tenantContext.requireContext();
    const store = await this.prisma.store.findFirst({ where: { id: storeId, tenantId } });
    if (!store) throw new AppException('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
    const name = dto.name?.trim();
    if (dto.name !== undefined && !name) throw new AppException('STORE_NAME_REQUIRED', 'Informe o nome da loja.', 400);
    const instanceId = dto.whatsappInstanceId === undefined ? store.whatsappInstanceId : dto.whatsappInstanceId;
    const changesInstance = instanceId !== store.whatsappInstanceId;
    if (changesInstance) await this.assertTenantInstance(tenantId, instanceId);

    const recipients = dto.separationReminderWhatsAppRecipients === undefined
      ? undefined
      : [...new Set(dto.separationReminderWhatsAppRecipients.map((phone) =>
        phone.trim().replace(/[\s().-]/g, '').replace(/^\+/, ''),
      ))];
    if (recipients?.some((phone) => !REMINDER_PHONE_PATTERN.test(phone))) {
      throw new AppException('INVALID_REMINDER_PHONE', 'Selecione contatos com números válidos.', 400);
    }
    const newRecipients = recipients?.filter((phone) =>
      changesInstance || !store.separationReminderWhatsAppRecipients.includes(phone),
    );
    if (newRecipients?.length) {
      const contacts = await this.loadReminderContacts(tenantId, instanceId);
      const available = new Set(contacts.map((contact) => contact.phone));
      if (newRecipients.some((phone) => !available.has(phone))) {
        throw new AppException('REMINDER_CONTACT_NOT_FOUND', 'Escolha os destinatários na agenda do WhatsApp vinculado à loja.', 400);
      }
    }

    const reminderRecipients = recipients ?? (changesInstance ? [] : undefined);
    const updated = await this.prisma.store.update({
      where: {
        id: storeId, tenantId,
        ...(changesInstance || reminderRecipients !== undefined ? { whatsappInstanceId: store.whatsappInstanceId } : {}),
        ...(recipients !== undefined ? { separationReminderWhatsAppRecipients: { equals: store.separationReminderWhatsAppRecipients } } : {}),
      },
      data: { ...(name ? { name } : {}),
        ...(dto.deliveryConfirmationMode ? { deliveryConfirmationMode: dto.deliveryConfirmationMode } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        ...(changesInstance ? { whatsappInstanceId: instanceId } : {}),
        ...(dto.separationReminderMinutes !== undefined ? { separationReminderMinutes: dto.separationReminderMinutes } : {}),
        ...(dto.separationReminderWhatsAppEnabled !== undefined
          ? { separationReminderWhatsAppEnabled: dto.separationReminderWhatsAppEnabled } : {}),
        ...(reminderRecipients !== undefined ? { separationReminderWhatsAppRecipients: reminderRecipients } : {}) },
      select: MANAGED_STORE_SELECT,
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new AppException('STORE_SETTINGS_CHANGED', 'A configuração da loja mudou. Recarregue a página e tente novamente.', 409);
      }
      throw error;
    });
    if (changesInstance) await this.storeAccess.refreshRealtimeRoomsForStore(tenantId, storeId);
    return updated;
  }

  private async loadReminderContacts(tenantId: string, instanceId: string | null) {
    if (!instanceId) {
      throw new AppException('STORE_WHATSAPP_REQUIRED', 'Vincule um WhatsApp à loja para escolher os contatos.', 409);
    }
    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id: instanceId, tenantId, active: true, status: 'CONNECTED' },
      select: { instanceName: true },
    });
    if (!instance) {
      throw new AppException('WHATSAPP_INSTANCE_NOT_CONNECTED', 'Conecte o WhatsApp da loja para acessar a agenda.', 409);
    }
    const addressBook = await this.evolution.findContacts(instance.instanceName, { verifyInstance: true }).catch(() => {
      throw new AppException('STORE_WHATSAPP_CONTACTS_UNAVAILABLE', 'Não foi possível carregar a agenda do WhatsApp da loja.', 502);
    });
    const contacts = new Map<string, { phone: string; name: string; avatarUrl: string | null }>();
    for (const contact of addressBook) {
      const phone = phoneFromJid(contact.jid);
      if (!phone || !REMINDER_PHONE_PATTERN.test(phone)) continue;
      const previous = contacts.get(phone);
      contacts.set(phone, {
        phone,
        name: previous && previous.name !== phone ? previous.name : contact.name?.trim() || phone,
        avatarUrl: previous?.avatarUrl ?? contact.avatarUrl,
      });
    }
    return [...contacts.values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || a.phone.localeCompare(b.phone));
  }

  private async assertTenantInstance(tenantId: string, instanceId: string | null): Promise<void> {
    if (!instanceId) return;
    const instance = await this.prisma.whatsAppInstance.findFirst({ where: { id: instanceId, tenantId }, select: { id: true } });
    if (!instance) throw new AppException('WHATSAPP_INSTANCE_NOT_FOUND', 'WhatsApp não encontrado nesta organização.', 404);
  }

  async rotateStoreSecret(storeId: string) {
    const { tenantId } = this.tenantContext.requireContext();
    const store = await this.prisma.store.findFirst({ where: { id: storeId, tenantId } });
    if (!store) throw new AppException('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
    const generated = generateWebhookSecret();
    await this.prisma.store.update({ where: { id: storeId }, data: { integrationSecretHash: generated.hash } });
    return { id: storeId, secret: generated.secret };
  }

  async updateStoreLogo(storeId: string, input: Buffer) {
    const { tenantId } = this.tenantContext.requireContext();
    if (input.length > this.config.get('AVATAR_MAX_BYTES')) {
      throw new AppException('STORE_LOGO_TOO_LARGE', 'A logo deve ter no máximo 5 MB.', 413);
    }
    const store = await this.prisma.store.findFirst({ where: { id: storeId, tenantId }, select: { logoStorageKey: true } });
    if (!store) throw new AppException('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
    const format = await this.media.detectImageFormat(input);
    if (!format || !ALLOWED_AVATAR_FORMATS.includes(format as typeof ALLOWED_AVATAR_FORMATS[number])) {
      throw new AppException('STORE_LOGO_INVALID', 'Envie uma imagem JPEG, PNG ou WebP válida.', 422);
    }
    const optimized = await this.media.makeThumbnail(input);
    const key = `tenant/${tenantId}/stores/${storeId}/logo/${randomUUID()}.${optimized.extension}`;
    await this.storage.put(key, optimized.buffer);
    let updated;
    try {
      updated = await this.prisma.store.update({
        where: { id: storeId },
        data: { logoStorageKey: key, logoUpdatedAt: new Date() },
        select: { id: true, logoUpdatedAt: true },
      });
    } catch (error) {
      await this.storage.delete(key).catch(() => undefined);
      throw error;
    }
    if (store.logoStorageKey) await this.storage.delete(store.logoStorageKey).catch(() => undefined);
    return updated;
  }

  async removeStoreLogo(storeId: string) {
    const { tenantId } = this.tenantContext.requireContext();
    const store = await this.prisma.store.findFirst({ where: { id: storeId, tenantId }, select: { logoStorageKey: true } });
    if (!store) throw new AppException('STORE_NOT_FOUND', 'Loja não encontrada.', 404);
    await this.prisma.store.update({ where: { id: storeId }, data: { logoStorageKey: null, logoUpdatedAt: null } });
    if (store.logoStorageKey) await this.storage.delete(store.logoStorageKey).catch(() => undefined);
  }

  async readStoreLogo(storeId: string): Promise<Buffer> {
    const { tenantId } = this.tenantContext.requireContext();
    const store = await this.prisma.store.findFirst({ where: { id: storeId, tenantId }, select: { logoStorageKey: true } });
    if (!store || !store.logoStorageKey) throw new AppException('STORE_LOGO_NOT_FOUND', 'Logo não encontrada.', 404);
    return this.storage.get(store.logoStorageKey);
  }

  async listStores() {
    const { tenantId } = this.tenantContext.requireContext();
    const scope = await this.storeAccess.current();
    return this.prisma.store.findMany({
      where: { tenantId, active: true, AND: [this.storeAccess.storeFilter(scope)] },
      select: { id: true, name: true, externalCode: true, deliveryConfirmationMode: true, whatsappInstanceId: true, logoUpdatedAt: true },
      orderBy: { name: 'asc' },
    });
  }

  async getDeliveryCards() {
    const { tenantId } = this.tenantContext.requireContext();
    const tenant = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId }, select: { deliveryVisibleStatuses: true },
    });
    return { statuses: tenant.deliveryVisibleStatuses };
  }

  async updateDeliveryCards(statuses: StoreOrderStatus[]) {
    const { tenantId } = this.tenantContext.requireContext();
    const tenant = await this.prisma.tenant.update({
      where: { id: tenantId }, data: { deliveryVisibleStatuses: statuses },
      select: { deliveryVisibleStatuses: true },
    });
    this.realtime.emitToTenant(tenantId, 'store-order.cards-updated', {});
    return { statuses: tenant.deliveryVisibleStatuses };
  }

  async listOrders({ storeId, search, status, page = 1 }: ListStoreOrdersDto) {
    const { tenantId } = this.tenantContext.requireContext();
    if (storeId && !/^[0-9a-f-]{36}$/i.test(storeId)) {
      throw new AppException('STORE_ID_INVALID', 'Loja inválida.', 400);
    }
    const term = search?.trim().slice(0, 120);
    const { filter, canViewUberDeliveries } = await this.currentOrderAccess();
    const where: Prisma.StoreOrderWhereInput = {
      tenantId,
      AND: [filter],
      ...(storeId ? { storeId } : {}),
      ...(term ? { OR: [
        { externalOrderId: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
        { contact: { name: { contains: term, mode: 'insensitive' } } },
      ] } : {}),
    };
    return this.prisma.$transaction(async (tx) => {
      const grouped = await tx.storeOrder.groupBy({ by: ['status'], where, _count: { _all: true } });
      const counts: Partial<Record<StoreOrderStatus, number>> = Object.fromEntries(
        grouped.map(({ status, _count }) => [status, _count._all]),
      );
      const groups = status ? [[status]] : ACTIVE_ORDER_GROUPS;
      const groupTotals = groups.map((group) => group.reduce((sum, value) => sum + (counts[value] ?? 0), 0));
      const total = groupTotals.reduce((sum, count) => sum + count, 0);
      let skip = skipOf(page, STORE_ORDERS_PAGE_SIZE);
      let remaining = STORE_ORDERS_PAGE_SIZE;
      const data = [];
      for (const [index, group] of groups.entries()) {
        const count = groupTotals[index];
        if (skip >= count) {
          skip -= count;
          continue;
        }
        const take = Math.min(remaining, count - skip);
        const orders = await tx.storeOrder.findMany({
          where: { ...where, status: { in: group } },
          omit: { items: true },
          include: {
            store: { select: { id: true, name: true, logoUpdatedAt: true } },
            contact: { select: { id: true, name: true, address: true } },
            customerNotices: { select: { status: true, orderStatus: true, errorCode: true }, orderBy: CUSTOMER_NOTICE_ORDER, take: 1 },
          },
          orderBy: [
            ...(status === 'ENTREGUE' ? [{ deliveredAt: { sort: 'desc', nulls: 'last' } } as const] : []),
            { approvedAt: 'desc' },
            { id: 'desc' },
          ],
          skip,
          take,
        });
        data.push(...orders.map(({ customerNotices: [notice], ...order }) => ({
          ...order,
          customerNoticeFailed: notice !== undefined && notice.orderStatus === order.status && isFailedCustomerNotice(notice),
        })));
        remaining -= take;
        if (remaining === 0) break;
        skip = 0;
      }
      return { ...buildPage(data, total, page, STORE_ORDERS_PAGE_SIZE), counts, canViewUberDeliveries };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async getOrder(id: string) {
    const { tenantId } = this.tenantContext.requireContext();
    const { filter } = await this.currentOrderAccess();
    const order = await this.prisma.storeOrder.findFirst({
      where: { id, tenantId, AND: [filter] },
      include: {
        store: { select: { id: true, name: true, logoUpdatedAt: true } },
        contact: { select: { id: true, name: true, address: true } },
        syncCommands: { select: { id: true, kind: true, completedAt: true, error: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
        customerNotices: {
          select: {
            id: true, orderStatus: true, status: true, attempts: true, queuedAt: true,
            nextAttemptAt: true, sentAt: true, updatedAt: true, errorCode: true,
          },
          orderBy: CUSTOMER_NOTICE_ORDER,
          take: 5,
        },
      },
    });
    if (!order) throw new AppException('ORDER_NOT_FOUND', 'Pedido não encontrado.', 404);
    const { customerNotices, ...detail } = order;
    return {
      ...detail,
      customerNotices: customerNotices.map(({ errorCode, ...notice }) => ({
        ...notice,
        reason: notice.status === 'FAILED' || notice.status === 'DISCARDED' ? customerNoticeReason(errorCode) : null,
      })),
    };
  }

  async queueOrderChange(id: string, kind: StoreOrderCommandKind, edit?: EditOrderQuantitiesDto) {
    const { tenantId, membershipId } = this.tenantContext.requireContext();
    const { filter } = await this.currentOrderAccess();
    const order = await this.prisma.storeOrder.findFirst({
      where: { id, tenantId, AND: [filter] },
      select: { externalOrderId: true, status: true, storeRevision: true, storeId: true,
        store: { select: { active: true, integrationSecretHash: true } } },
    });
    if (!order) throw new AppException('ORDER_NOT_FOUND', 'Pedido não encontrado.', 404);
    if (!/^[1-9]\d{0,9}$/.test(order.externalOrderId) || Number(order.externalOrderId) > 2_147_483_647
      || !order.store.active || !order.store.integrationSecretHash) {
      throw new AppException('ORDER_NOT_INTEGRATED', 'O pedido não está vinculado ao sistema de pedidos da loja.', 409);
    }
    if (order.status === 'EXCLUIDO') throw new AppException('ORDER_ALREADY_CANCELLED', 'O pedido já foi excluído.', 409);
    if (edit && order.storeRevision !== edit.revision) {
      throw new AppException('ORDER_SYNC_CONFLICT', 'O pedido mudou. Atualize os itens antes de editar novamente.', 409);
    }
    try {
      const command = await this.prisma.storeOrderSyncCommand.create({
        data: {
          tenantId, storeId: order.storeId, orderId: id, actorMembershipId: membershipId, kind,
          ...(edit ? { expectedRevision: edit.revision, items: edit.items.map(({ productCode, colorCode, quantity }) => ({ productCode, colorCode, quantity })) } : {}),
        },
        select: { id: true, kind: true, completedAt: true, error: true },
      });
      this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
      return command;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppException('ORDER_SYNC_PENDING', 'Já existe uma operação aguardando retorno da loja.', 409);
      }
      throw error;
    }
  }

  async createManual(dto: CreateManualOrderDto) {
    const { tenantId, membershipId } = this.tenantContext.requireContext();
    const text = dto.orderText.trim();
    if (!text) throw new AppException('ORDER_TEXT_REQUIRED', 'Informe o texto do pedido.', 400);
    const { scope, filter, canViewUberDeliveries } = await this.currentOrderAccess();
    const uberDelivery = dto.uberDelivery ?? false;
    this.assertUberDeliveryAccess(uberDelivery, canViewUberDeliveries);
    const [store, contact] = await Promise.all([
      this.prisma.store.findFirst({ where: { id: dto.storeId, tenantId, active: true, AND: [this.storeAccess.storeFilter(scope)] } }),
      this.prisma.contact.findFirst({ where: { id: dto.contactId, tenantId, AND: [this.storeAccess.contactFilter(scope)] } }),
    ]);
    if (!store || !contact) throw new AppException('ORDER_PARTY_NOT_FOUND', 'Loja ou contato não encontrado.', 404);
    const externalOrderId = `manual:${dto.requestId ?? randomUUID()}`;
    let order;
    try {
      order = await this.prisma.$transaction(async (tx) => {
        const order = await tx.storeOrder.create({
          data: {
            tenantId, storeId: store.id, contactId: contact.id,
            externalOrderId, status: 'SEPARANDO',
            uberDelivery,
            customerName: contact.name, orderText: text, approvedAt: new Date(),
          },
        });
        await tx.storeOrderStatusChange.create({
          data: { tenantId, orderId: order.id, status: 'SEPARANDO',
            actorMembershipId: membershipId, origin: 'CRM_MANUAL' },
        });
        await queueNewOrderWhatsAppNotice(tx, store, order);
        return order;
      });
    } catch (error) {
      if (!(dto.requestId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      const existing = await this.prisma.storeOrder.findFirst({
        where: { tenantId, storeId: store.id, externalOrderId, AND: [filter] },
      });
      if (!existing || existing.contactId !== contact.id || existing.orderText !== text || existing.uberDelivery !== uberDelivery) {
        throw new AppException('ORDER_REQUEST_CONFLICT', 'Já existe um pedido com este identificador de envio.', 409);
      }
      return existing;
    }
    this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
    return order;
  }

  async updateStatus(id: string, status: StoreOrderStatus) {
    const { tenantId, membershipId } = this.tenantContext.requireContext();
    const [{ filter }, attendanceEnabled] = await Promise.all([
      this.currentOrderAccess(),
      STATUS_MESSAGES[status] ? this.modules.isEnabled(tenantId, MODULE_KEYS.ATTENDANCE) : false,
    ]);
    const { order, notification } = await this.prisma.$transaction(async (tx) => {
      const found = await tx.storeOrder.findFirst({
        where: { id, tenantId, AND: [filter] },
        include: { store: true },
      });
      if (!found) throw new AppException('ORDER_NOT_FOUND', 'Pedido não encontrado.', 404);
      if (!STATUS_TRANSITIONS[found.status].includes(status)) {
        throw new AppException('ORDER_STATUS_INVALID', 'Mudança de status não permitida.', 409);
      }
      const now = new Date();
      const enteringRoute = status === 'EM_ROTA' && found.status !== 'EM_ROTA';
      const delivered = status === 'ENTREGUE';
      const updated = await tx.storeOrder.updateMany({
        where: { id, tenantId, status: found.status, AND: [filter] },
        data: {
          status,
          ...(enteringRoute ? {
            enteredRouteAt: now,
            deliveryConfirmationMode: found.store.deliveryConfirmationMode,
            deliveryDueAt: found.store.deliveryConfirmationMode === 'AUTOMATIC'
              ? new Date(now.getTime() + 2 * 60 * 60 * 1000) : null,
          } : {}),
          ...(delivered ? { deliveredAt: now, deliveryDueAt: null,
            deliveryConfirmationSource: 'MANUAL' as const } : {}),
          ...(status === 'OBSERVACAO' ? { deliveryDueAt: null } : {}),
        },
      });
      if (updated.count !== 1) throw new AppException('ORDER_STATUS_CONFLICT', 'O pedido foi alterado por outro usuário.', 409);
      const change = await tx.storeOrderStatusChange.create({
        data: { tenantId, orderId: id, previousStatus: found.status, status,
          actorMembershipId: membershipId, origin: 'CRM_USER' },
        select: { id: true },
      });
      await discardPendingCustomerNotices(tx, { tenantId, orderId: id }, 'ORDER_STATUS_CHANGED');
      const order = await tx.storeOrder.findFirstOrThrow({
        where: { id, tenantId },
        include: { store: { select: { id: true, name: true, logoUpdatedAt: true } }, contact: { select: { id: true, name: true, address: true } } },
      });
      const contact = STATUS_MESSAGES[status] && order.contactId
        ? await tx.contact.findFirst({ where: { id: order.contactId, tenantId }, select: { id: true, phone: true } })
        : null;
      const notification = await queueCustomerNotice(tx, {
        tenantId, orderId: id, statusChangeId: change.id, orderStatus: status, contact,
        whatsappInstanceId: found.store.whatsappInstanceId, attendanceEnabled,
      });
      return { order, notification };
    });
    this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
    const statusNotification = this.reportCustomerNotice(id, status, notification);
    return { ...order, statusNotification: { ...statusNotification, message: `Status atualizado. ${statusNotification.message}` } };
  }

  async updateContact(id: string, contactId: string, uberDelivery?: boolean) {
    const { tenantId } = this.tenantContext.requireContext();
    const [{ scope, filter, canViewUberDeliveries }, attendanceEnabled] = await Promise.all([
      this.currentOrderAccess(),
      this.modules.isEnabled(tenantId, MODULE_KEYS.ATTENDANCE),
    ]);
    const { order, contactChanged, deliveryChanged, notification } = await this.prisma.$transaction(async (tx) => {
      const [found, contact] = await Promise.all([
        tx.storeOrder.findFirst({
          where: { id, tenantId, AND: [filter] },
          select: { contactId: true, status: true, uberDelivery: true, store: { select: { whatsappInstanceId: true } } },
        }),
        tx.contact.findFirst({
          where: { id: contactId, tenantId, AND: [this.storeAccess.contactFilter(scope)] },
          select: { id: true, name: true, phone: true },
        }),
      ]);
      if (!found) throw new AppException('ORDER_NOT_FOUND', 'Pedido não encontrado.', 404);
      if (!contact) throw new AppException('CONTACT_NOT_FOUND', 'Contato não encontrado.', 404);
      if (found.status === 'EXCLUIDO') throw new AppException('ORDER_ALREADY_CANCELLED', 'O pedido já foi excluído.', 409);
      this.assertUberDeliveryAccess(uberDelivery, canViewUberDeliveries);
      const contactChanged = found.contactId !== contact.id;
      const deliveryChanged = uberDelivery !== undefined && found.uberDelivery !== uberDelivery;
      if (contactChanged || deliveryChanged) {
        const updated = await tx.storeOrder.updateMany({
          where: { id, tenantId, contactId: found.contactId, status: found.status, uberDelivery: found.uberDelivery },
          data: {
            ...(contactChanged ? { contactId: contact.id, customerName: contact.name } : {}),
            ...(deliveryChanged ? { uberDelivery } : {}),
          },
        });
        if (updated.count !== 1) {
          throw new AppException('ORDER_CONTACT_CONFLICT', 'O pedido foi alterado por outro usuário. Atualize e tente novamente.', 409);
        }
      }
      let notification: QueuedCustomerNotice | null = null;
      if (contactChanged) {
        await discardPendingCustomerNotices(tx, { tenantId, orderId: id, contactId: { not: contact.id } }, 'ORDER_CONTACT_CHANGED');
        const change = STATUS_MESSAGES[found.status]
          ? await tx.storeOrderStatusChange.findFirst({
            where: { tenantId, orderId: id, status: found.status },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
          })
          : null;
        notification = await queueCustomerNotice(tx, {
          tenantId, orderId: id, statusChangeId: change?.id ?? null, orderStatus: found.status, contact,
          whatsappInstanceId: found.store.whatsappInstanceId, attendanceEnabled,
        });
      }
      return {
        order: await tx.storeOrder.findFirstOrThrow({
          where: { id, tenantId, ...(contactChanged || deliveryChanged ? {} : { AND: [filter] }) },
          include: { store: { select: { id: true, name: true, logoUpdatedAt: true } }, contact: { select: { id: true, name: true, address: true } } },
        }),
        contactChanged,
        deliveryChanged,
        notification,
      };
    });
    if (contactChanged || deliveryChanged) this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
    const reported = notification ? this.reportCustomerNotice(id, order.status, notification) : null;
    const contactNotification = reported
      ? { ...reported, message: `Contato vinculado. ${reported.message}` }
      : { status: 'SKIPPED' as const, message: deliveryChanged
        ? 'Tipo de entrega atualizado.'
        : 'Este contato já estava vinculado. Nenhum aviso foi reenviado.' };
    return { ...order, contactNotification };
  }

  private async currentOrderAccess() {
    const { tenantId, membershipId, role } = this.tenantContext.requireContext();
    const [scope, membership] = await Promise.all([
      this.storeAccess.current(),
      role === 'USER' ? this.prisma.tenantUser.findFirst({
        where: { id: membershipId, tenantId, active: true },
        select: { canViewUberDeliveries: true },
      }) : null,
    ]);
    const canViewUberDeliveries = role !== 'USER' || membership?.canViewUberDeliveries === true;
    const filter: Prisma.StoreOrderWhereInput = {
      ...this.storeAccess.storeOrderFilter(scope),
      ...(canViewUberDeliveries ? {} : { uberDelivery: false }),
    };
    return { scope, filter, canViewUberDeliveries };
  }

  private assertUberDeliveryAccess(uberDelivery: boolean | undefined, canViewUberDeliveries: boolean): void {
    if (uberDelivery && !canViewUberDeliveries) {
      throw new AppException('UBER_DELIVERY_FORBIDDEN', 'Você não tem permissão para marcar uma entrega pela Uber.', 403);
    }
  }

  private reportCustomerNotice(orderId: string, status: StoreOrderStatus, notice: QueuedCustomerNotice): OrderNotification {
    if (notice.status === 'FAILED') this.logger.warn('store-order.customer-notice.not-queued', { orderId, status, code: notice.code });
    else if (notice.status === 'QUEUED') this.logger.log('store-order.customer-notice.queued', { orderId, status });
    return { status: notice.status, message: notice.message };
  }
}
