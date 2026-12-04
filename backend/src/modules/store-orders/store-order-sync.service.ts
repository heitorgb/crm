import { Injectable } from '@nestjs/common';
import { Prisma, StoreOrderStatus } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service.js';
import { extractWebhookSecret, webhookSecretMatches } from '../integrations/webhooks/webhook-secret.js';
import { MODULE_KEYS } from '../modules/modules.constants.js';
import { ModuleDisabledError } from '../modules/modules.errors.js';
import { ModulesService } from '../modules/modules.service.js';
import { queueNewOrderWhatsAppNotice } from './store-order-whatsapp-reminder.service.js';
import type { ApprovedOrderDto, ApprovedOrderItemDto, CompleteOrderCommandDto, StoreOrderSnapshotDto } from './store-orders.dto.js';

const STORE_ORDER_SELECT = { id: true, tenantId: true, status: true } satisfies Prisma.StoreOrderSelect;

function orderItems(items: ApprovedOrderItemDto[]): Prisma.InputJsonArray {
  return items.map(({ productCode, description, colorCode, quantity, unitPrice, lineTotal }) => ({
    productCode: productCode.trim(), description: description.trim(),
    ...(colorCode !== undefined ? { colorCode } : {}), quantity, unitPrice, lineTotal,
  }));
}

@Injectable()
export class StoreOrderSyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly modules: ModulesService,
  ) {}

  async receiveApproved(storeId: string, authorization: string | undefined, dto: ApprovedOrderDto) {
    const store = await this.requireStore(storeId, authorization);
    const { tenantId } = store;
    const externalOrderId = dto.externalOrderId.trim();
    if (!externalOrderId) throw new AppException('ORDER_ID_REQUIRED', 'O ID do pedido é obrigatório.', 400);
    if (externalOrderId.startsWith('manual:')) throw new AppException('ORDER_ID_INVALID', 'Identificador externo do pedido inválido.', 400);
    const approvedAt = new Date(dto.approvedAt);
    if (Number.isNaN(approvedAt.getTime())) throw new AppException('APPROVED_AT_INVALID', 'Data de aprovação inválida.', 400);
    const snapshot = this.approvalSnapshot(dto);
    const status = snapshot?.cancelled ? StoreOrderStatus.EXCLUIDO : StoreOrderStatus.SEPARANDO;
    try {
      const order = await this.prisma.$transaction(async (tx) => {
        const created = await tx.storeOrder.create({
          data: {
            tenantId, storeId, externalOrderId, status, approvedAt,
            customerName: dto.customerName?.trim() || null, orderText: dto.orderText?.trim() || null,
            ...(dto.items ? { items: orderItems(dto.items) } : {}),
            ...(dto.totalAmount !== undefined ? { totalAmount: dto.totalAmount } : {}),
            ...(snapshot ? { storeRevision: snapshot.revision } : {}),
          },
          select: { ...STORE_ORDER_SELECT, externalOrderId: true, approvedAt: true, createdAt: true },
        });
        await tx.storeOrderStatusChange.create({
          data: { tenantId, orderId: created.id, status, origin: 'STORE_APPROVAL' },
        });
        await queueNewOrderWhatsAppNotice(tx, store, created);
        return created;
      });
      this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
      return { id: order.id, status: order.status, created: true };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      const existing = await this.prisma.storeOrder.findFirstOrThrow({
        where: { tenantId, storeId, externalOrderId }, select: STORE_ORDER_SELECT,
      });
      if (snapshot) {
        const result = await this.prisma.$transaction((tx) => this.applySnapshot(tx, tenantId, existing.id, snapshot));
        if (result.changed) this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
        return { id: existing.id, status: result.status, created: false };
      }
      if (dto.items) {
        const enriched = await this.prisma.storeOrder.updateMany({
          where: { id: existing.id, tenantId, items: { equals: Prisma.DbNull }, storeRevision: null },
          data: { items: orderItems(dto.items), ...(dto.totalAmount !== undefined ? { totalAmount: dto.totalAmount } : {}) },
        });
        if (enriched.count === 1) this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
      }
      return { id: existing.id, status: existing.status, created: false };
    }
  }

  async listCommands(storeId: string, authorization: string | undefined) {
    const { tenantId } = await this.requireStore(storeId, authorization);
    const commands = await this.prisma.storeOrderSyncCommand.findMany({
      where: { tenantId, storeId, completedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20,
      select: { id: true, kind: true, expectedRevision: true, items: true, order: { select: { externalOrderId: true } } },
    });
    return commands.map(({ order, ...command }) => ({ ...command, externalOrderId: order.externalOrderId }));
  }

  async completeCommand(storeId: string, id: string, authorization: string | undefined, dto: CompleteOrderCommandDto) {
    const { tenantId } = await this.requireStore(storeId, authorization);
    if (!dto.error && !dto.snapshot) throw new AppException('ORDER_RESULT_REQUIRED', 'Informe o resultado da operação.', 400);
    const completed = await this.prisma.$transaction(async (tx) => {
      const command = await tx.storeOrderSyncCommand.findFirst({ where: { tenantId, storeId, id } });
      if (!command) throw new AppException('ORDER_COMMAND_NOT_FOUND', 'Operação não encontrada.', 404);
      if (!dto.error && dto.snapshot && (
        (command.kind === 'CANCEL' && !dto.snapshot.cancelled)
        || (command.kind === 'EDIT_QUANTITIES' && (dto.snapshot.cancelled || dto.snapshot.revision <= (command.expectedRevision ?? -1)))
      )) throw new AppException('ORDER_RESULT_INVALID', 'O pedido retornado não corresponde à operação solicitada.', 400);
      const result = await tx.storeOrderSyncCommand.updateMany({
        where: { tenantId, storeId, id, completedAt: null }, data: { completedAt: new Date(), error: dto.error ?? null },
      });
      if (result.count === 0) return false;
      if (dto.snapshot) await this.applySnapshot(tx, tenantId, command.orderId, dto.snapshot, command.actorMembershipId);
      return true;
    });
    if (completed) this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
  }

  private approvalSnapshot(dto: ApprovedOrderDto): StoreOrderSnapshotDto | undefined {
    if (dto.revision === undefined && dto.cancelled === undefined) return undefined;
    if (!Number.isInteger(dto.revision) || dto.revision === undefined || typeof dto.cancelled !== 'boolean' || !dto.items || dto.totalAmount == null) {
      throw new AppException('ORDER_SNAPSHOT_REQUIRED', 'Informe a revisão, o estado, os itens e o total do pedido.', 400);
    }
    return { revision: dto.revision, cancelled: dto.cancelled, items: dto.items, totalAmount: dto.totalAmount };
  }

  private async applySnapshot(tx: Prisma.TransactionClient, tenantId: string, id: string, snapshot: StoreOrderSnapshotDto, actorMembershipId?: string) {
    const order = await tx.storeOrder.findFirstOrThrow({ where: { id, tenantId }, select: { status: true, storeRevision: true } });
    if (order.storeRevision !== null && order.storeRevision >= snapshot.revision) return { changed: false, status: order.status };

    const excluded = snapshot.cancelled && order.status !== 'EXCLUIDO';
    const status = excluded ? StoreOrderStatus.EXCLUIDO : order.status;
    const result = await tx.storeOrder.updateMany({
      where: { id, tenantId, storeRevision: order.storeRevision, ...(excluded ? { status: order.status } : {}) },
      data: {
        items: orderItems(snapshot.items), totalAmount: snapshot.totalAmount, storeRevision: snapshot.revision,
        ...(excluded ? { status, deliveryDueAt: null } : {}),
      },
    });
    if (result.count !== 1) throw new AppException('ORDER_SYNC_CONFLICT', 'O pedido foi atualizado durante a sincronização.', 409);
    if (excluded) {
      await tx.storeOrderStatusChange.create({ data: {
        tenantId, orderId: id, previousStatus: order.status, status, actorMembershipId,
        origin: actorMembershipId ? 'CRM_SYNC' : 'STORE_SYNC',
      } });
    }
    return { changed: true, status };
  }

  private async requireStore(storeId: string, authorization: string | undefined) {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId }, select: {
        tenantId: true, active: true, integrationSecretHash: true, whatsappInstanceId: true,
        separationReminderMinutes: true, separationReminderWhatsAppEnabled: true, separationReminderWhatsAppRecipients: true,
      },
    });
    const secret = extractWebhookSecret(authorization, undefined);
    if (!store?.active || !store.integrationSecretHash || !secret || !webhookSecretMatches(secret, store.integrationSecretHash)) {
      throw new AppException('STORE_UNAUTHORIZED', 'Credencial da loja inválida.', 401);
    }
    if (!(await this.modules.isEnabled(store.tenantId, MODULE_KEYS.DELIVERIES))) throw new ModuleDisabledError(MODULE_KEYS.DELIVERIES);
    return store;
  }
}
