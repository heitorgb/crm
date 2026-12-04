import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, Store, StoreOrder, StoreOrderStatus, StoreOrderWhatsAppReminderKind } from '@prisma/client';
import type { Env } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { EvolutionClient, EvolutionRequestError } from '../whatsapp/evolution/evolution.client.js';

const UNSEPARATED_STATUSES: StoreOrderStatus[] = ['PENDENTE_SEPARACAO', 'SEPARANDO'];
const MANUAL_ORDER_PREFIX = 'manual:';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60_000;
const BATCH_SIZE = 100;
const SUMMARY_ORDER_LIMIT = 20;
const WAIT_TIME_FORMAT = new Intl.RelativeTimeFormat('pt-BR');

type ReminderSettings = Pick<Store, 'whatsappInstanceId' | 'separationReminderMinutes'
  | 'separationReminderWhatsAppEnabled' | 'separationReminderWhatsAppRecipients'>;
type ReminderStore = ReminderSettings & Pick<Store, 'id' | 'name'>;
type ReminderOrder = Pick<StoreOrder, 'externalOrderId' | 'approvedAt' | 'createdAt' | 'customerName'> & {
  contact: { name: string } | null;
};
type ReminderRecipient = { tenantId: string; recipient: string; kind: StoreOrderWhatsAppReminderKind };

export function isManualStoreOrder(externalOrderId: string): boolean {
  return externalOrderId.startsWith(MANUAL_ORDER_PREFIX);
}

export function dueSeparationOrders(tenantId: string, storeId: string, cutoff: Date): Prisma.StoreOrderWhereInput {
  return unseparatedOrders(tenantId, storeId, { lte: cutoff });
}

function unseparatedOrders(tenantId: string, storeId: string, waitingSince: Prisma.DateTimeFilter): Prisma.StoreOrderWhereInput {
  return {
    tenantId,
    storeId,
    status: { in: UNSEPARATED_STATUSES },
    OR: [
      { externalOrderId: { startsWith: MANUAL_ORDER_PREFIX }, createdAt: waitingSince },
      { externalOrderId: { not: { startsWith: MANUAL_ORDER_PREFIX } }, approvedAt: waitingSince },
    ],
  };
}

export async function queueNewOrderWhatsAppNotice(
  tx: Prisma.TransactionClient,
  settings: ReminderSettings,
  order: Pick<StoreOrder, 'id' | 'tenantId' | 'status' | 'externalOrderId' | 'createdAt' | 'approvedAt'>,
): Promise<void> {
  const { whatsappInstanceId, separationReminderMinutes, separationReminderWhatsAppRecipients: recipients } = settings;
  if (!settings.separationReminderWhatsAppEnabled || !whatsappInstanceId || separationReminderMinutes === null ||
    recipients.length === 0 || !UNSEPARATED_STATUSES.includes(order.status)) return;

  const waitingSince = isManualStoreOrder(order.externalOrderId) ? order.createdAt : order.approvedAt;
  if (order.createdAt.getTime() - waitingSince.getTime() >= separationReminderMinutes * 60_000) return;

  await tx.storeOrderWhatsAppReminder.createMany({
    data: recipients.map((recipient) => ({ tenantId: order.tenantId, orderId: order.id, recipient, kind: 'NEW_ORDER' })),
    skipDuplicates: true,
  });
}

@Injectable()
export class StoreOrderWhatsAppReminderService {
  private readonly logger = new Logger(StoreOrderWhatsAppReminderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly evolution: EvolutionClient,
  ) {}

  async sendDue(tenantId: string, store: ReminderStore, now: Date): Promise<void> {
    const { whatsappInstanceId, separationReminderMinutes, separationReminderWhatsAppRecipients: recipients } = store;
    if (!store.separationReminderWhatsAppEnabled || !this.evolution.configured ||
      !whatsappInstanceId || separationReminderMinutes === null || recipients.length === 0) return;
    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id: whatsappInstanceId, tenantId, active: true, status: 'CONNECTED' },
      select: { instanceName: true },
    });
    if (!instance) return;

    const intervalMs = separationReminderMinutes * 60_000;
    const cutoff = new Date(now.getTime() - intervalMs);
    const storeFilter = { active: true, whatsappInstanceId, separationReminderMinutes, separationReminderWhatsAppEnabled: true };
    const orderFilters = {
      OVERDUE: { ...dueSeparationOrders(tenantId, store.id, cutoff), store: storeFilter },
      NEW_ORDER: { ...unseparatedOrders(tenantId, store.id, { gt: cutoff, lte: now }), createdAt: { lte: now }, store: storeFilter },
    } satisfies Record<StoreOrderWhatsAppReminderKind, Prisma.StoreOrderWhereInput>;
    const results = await Promise.allSettled(recipients.map((recipient) =>
      this.sendToRecipient(instance.instanceName, tenantId, store, orderFilters, recipient, now, intervalMs),
    ));
    const failures = results.filter((result) => result.status === 'rejected').length;
    if (failures > 0) {
      this.logger.warn('store-order.separation-reminder.whatsapp.processing-failed', { tenantId, storeId: store.id, recipients: failures });
    }
  }

  private async sendToRecipient(
    instanceName: string,
    tenantId: string,
    store: ReminderStore,
    orderFilters: Record<StoreOrderWhatsAppReminderKind, Prisma.StoreOrderWhereInput>,
    recipient: string,
    now: Date,
    intervalMs: number,
  ): Promise<void> {
    const claimDuration = Math.max(intervalMs, this.config.get('EVOLUTION_REQUEST_TIMEOUT_MS') + RETRY_DELAY_MS);
    const claimUntil = new Date(Math.max(now.getTime(), Date.now()) + claimDuration);
    const { overdue, fresh } = await this.prisma.$transaction(async (tx) => {
      const overdue = await this.claimOrders(tx, { tenantId, recipient, kind: 'OVERDUE' }, orderFilters.OVERDUE, now, intervalMs, claimUntil);
      const fresh = await this.claimOrders(tx, { tenantId, recipient, kind: 'NEW_ORDER' }, orderFilters.NEW_ORDER, now, intervalMs, claimUntil);
      return { overdue, fresh };
    });
    if (overdue.length === 0 && fresh.length === 0) return;

    const claim = {
      tenantId, recipient, nextAttemptAt: claimUntil,
      OR: [
        { kind: 'OVERDUE', orderId: { in: overdue.map(({ id }) => id) } },
        { kind: 'NEW_ORDER', orderId: { in: fresh.map(({ id }) => id) } },
      ],
    } satisfies Prisma.StoreOrderWhatsAppReminderWhereInput;
    const sections = [];
    if (fresh.length > 0) sections.push(buildNewOrdersWhatsAppSummary(store.name, fresh));
    if (overdue.length > 0) sections.push(buildSeparationWhatsAppSummary(store.name, overdue, now));
    const context = { tenantId, storeId: store.id, orders: overdue.length + fresh.length };
    try {
      await this.evolution.sendText(instanceName, recipient, sections.join('\n\n'), undefined, { linkPreview: false });
    } catch (error) {
      await this.prisma.$transaction([
        this.prisma.storeOrderWhatsAppReminder.updateMany({
          where: { ...claim, attempts: { lt: MAX_ATTEMPTS } },
          data: { nextAttemptAt: new Date(now.getTime() + RETRY_DELAY_MS) },
        }),
        this.prisma.storeOrderWhatsAppReminder.updateMany({
          where: { ...claim, attempts: { gte: MAX_ATTEMPTS } },
          data: { attempts: 0, nextAttemptAt: new Date(now.getTime() + intervalMs) },
        }),
      ]);
      this.logger.warn('store-order.separation-reminder.whatsapp.failed', {
        ...context, httpStatus: error instanceof EvolutionRequestError ? error.httpStatus : undefined,
      });
      return;
    }
    await this.prisma.storeOrderWhatsAppReminder.updateMany({
      where: claim, data: { attempts: 0, nextAttemptAt: null, sentAt: now },
    });
    this.logger.log('store-order.separation-reminder.whatsapp.sent', context);
  }

  private async claimOrders(
    tx: Prisma.TransactionClient,
    reminder: ReminderRecipient,
    orderFilter: Prisma.StoreOrderWhereInput,
    now: Date,
    intervalMs: number,
    claimUntil: Date,
  ): Promise<Array<ReminderOrder & { id: string }>> {
    const recurring = reminder.kind === 'OVERDUE';
    const ready = {
      ...reminder,
      AND: [
        recurring
          ? { OR: [{ sentAt: null }, { sentAt: { lte: new Date(now.getTime() - intervalMs) } }] }
          : { sentAt: null },
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      ],
    } satisfies Prisma.StoreOrderWhatsAppReminderWhereInput;
    const orders = await tx.storeOrder.findMany({
      where: {
        AND: [
          orderFilter,
          { OR: [
            { whatsappReminders: { some: ready } },
            ...(recurring ? [{ whatsappReminders: { none: reminder } }] : []),
          ] },
        ],
      },
      select: { id: true, externalOrderId: true, approvedAt: true, createdAt: true, customerName: true, contact: { select: { name: true } } },
      orderBy: [{ approvedAt: 'asc' }, { id: 'asc' }],
      take: BATCH_SIZE,
    });
    if (orders.length === 0) return [];

    if (recurring) {
      await tx.storeOrderWhatsAppReminder.createMany({
        data: orders.map(({ id }) => ({ ...reminder, orderId: id, nextAttemptAt: now })), skipDuplicates: true,
      });
    }
    const claimed = await tx.storeOrderWhatsAppReminder.updateManyAndReturn({
      where: {
        ...ready,
        orderId: { in: orders.map(({ id }) => id) },
        order: { AND: [orderFilter, { store: { separationReminderWhatsAppRecipients: { has: reminder.recipient } } }] },
      },
      data: { nextAttemptAt: claimUntil, attempts: { increment: 1 } },
      select: { orderId: true },
    });
    const ids = new Set(claimed.map(({ orderId }) => orderId));
    return orders.filter(({ id }) => ids.has(id));
  }
}

export function buildSeparationWhatsAppSummary(storeName: string, orders: ReminderOrder[], now: Date): string {
  return buildWhatsAppSummary('PEDIDOS AGUARDANDO SEPARAÇÃO', storeName, orders, 'aguardando separação', (order) => {
    const waitingSince = isManualStoreOrder(order.externalOrderId) ? order.createdAt : order.approvedAt;
    return `⏱️ ${formatWaitingTime(now.getTime() - waitingSince.getTime())}`;
  });
}

function buildNewOrdersWhatsAppSummary(storeName: string, orders: ReminderOrder[]): string {
  return buildWhatsAppSummary('NOVOS PEDIDOS PARA SEPARAÇÃO', storeName, orders, 'para separação');
}

function buildWhatsAppSummary(
  heading: string,
  storeName: string,
  orders: ReminderOrder[],
  remainingLabel: string,
  waitingTime?: (order: ReminderOrder) => string,
): string {
  const shown = orders.slice(0, SUMMARY_ORDER_LIMIT);
  const remaining = orders.length - shown.length;
  const store = storeName.trim().replace(/\s+/g, ' ');
  const manualLabel = 'Pedido criado manualmente';
  return [
    `📦 *${heading}*\n${store} · ${orders.length} ${orders.length === 1 ? 'pedido' : 'pedidos'}`,
    ...shown.map((order) => {
      const { externalOrderId, customerName, contact } = order;
      const manual = isManualStoreOrder(externalOrderId);
      const contactName = contact?.name.trim().replace(/\s+/g, ' ');
      const manualName = contactName || customerName?.trim().replace(/\s+/g, ' ');
      const title = manual ? manualName || manualLabel : `Pedido #${externalOrderId.replace(/\s+/g, ' ')}`;
      const detail = manual ? (manualName && manualLabel) : contactName;
      return [
        `📋 ${title}`,
        ...(detail ? [detail] : []),
        ...(waitingTime ? [waitingTime(order)] : []),
      ].join('\n');
    }),
    ...(remaining > 0 ? [`Mais ${remaining} ${remaining === 1 ? 'pedido' : 'pedidos'} ${remainingLabel}.`] : []),
  ].join('\n\n');
}

function formatWaitingTime(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1_000);
  if (seconds >= 86_400) return WAIT_TIME_FORMAT.format(-Math.floor(seconds / 86_400), 'day');
  if (seconds >= 3_600) return WAIT_TIME_FORMAT.format(-Math.floor(seconds / 3_600), 'hour');
  if (seconds >= 60) return WAIT_TIME_FORMAT.format(-Math.floor(seconds / 60), 'minute');
  if (seconds > 0) return WAIT_TIME_FORMAT.format(-seconds, 'second');
  return 'agora';
}
