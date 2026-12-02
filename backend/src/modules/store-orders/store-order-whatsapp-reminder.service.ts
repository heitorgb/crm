import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, Store, StoreOrder, StoreOrderStatus } from '@prisma/client';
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

type ReminderStore = Pick<Store, 'id' | 'name' | 'whatsappInstanceId' | 'separationReminderMinutes'
  | 'separationReminderWhatsAppEnabled' | 'separationReminderWhatsAppRecipients'>;
type ReminderOrder = Pick<StoreOrder, 'externalOrderId' | 'approvedAt' | 'createdAt' | 'customerName'> & {
  contact: { name: string } | null;
};

export function isManualStoreOrder(externalOrderId: string): boolean {
  return externalOrderId.startsWith(MANUAL_ORDER_PREFIX);
}

export function dueSeparationOrders(tenantId: string, storeId: string, cutoff: Date): Prisma.StoreOrderWhereInput {
  return {
    tenantId,
    storeId,
    status: { in: UNSEPARATED_STATUSES },
    OR: [
      { externalOrderId: { startsWith: MANUAL_ORDER_PREFIX }, createdAt: { lte: cutoff } },
      { externalOrderId: { not: { startsWith: MANUAL_ORDER_PREFIX } }, approvedAt: { lte: cutoff } },
    ],
  };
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
    const dueOrder = {
      ...dueSeparationOrders(tenantId, store.id, new Date(now.getTime() - intervalMs)),
      store: { active: true, whatsappInstanceId, separationReminderMinutes, separationReminderWhatsAppEnabled: true },
    } satisfies Prisma.StoreOrderWhereInput;
    const results = await Promise.allSettled(recipients.map((recipient) =>
      this.sendToRecipient(instance.instanceName, tenantId, store, dueOrder, recipient, now, intervalMs),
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
    dueOrder: Prisma.StoreOrderWhereInput,
    recipient: string,
    now: Date,
    intervalMs: number,
  ): Promise<void> {
    const reminder = { tenantId, recipient };
    const ready = {
      ...reminder,
      AND: [
        { OR: [{ sentAt: null }, { sentAt: { lte: new Date(now.getTime() - intervalMs) } }] },
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      ],
    } satisfies Prisma.StoreOrderWhatsAppReminderWhereInput;
    const orders = await this.prisma.storeOrder.findMany({
      where: {
        AND: [
          dueOrder,
          { OR: [{ whatsappReminders: { none: reminder } }, { whatsappReminders: { some: ready } }] },
        ],
      },
      select: { id: true, externalOrderId: true, approvedAt: true, createdAt: true, customerName: true, contact: { select: { name: true } } },
      orderBy: [{ approvedAt: 'asc' }, { id: 'asc' }],
      take: BATCH_SIZE,
    });
    if (orders.length === 0) return;

    const claimDuration = Math.max(intervalMs, this.config.get('EVOLUTION_REQUEST_TIMEOUT_MS') + RETRY_DELAY_MS);
    const claimUntil = new Date(Math.max(now.getTime(), Date.now()) + claimDuration);
    const claimed = await this.prisma.$transaction(async (tx) => {
      await tx.storeOrderWhatsAppReminder.createMany({
        data: orders.map(({ id }) => ({ ...reminder, orderId: id, nextAttemptAt: now })), skipDuplicates: true,
      });
      return tx.storeOrderWhatsAppReminder.updateManyAndReturn({
        where: {
          ...ready,
          orderId: { in: orders.map(({ id }) => id) },
          order: { AND: [dueOrder, { store: { separationReminderWhatsAppRecipients: { has: recipient } } }] },
        },
        data: { nextAttemptAt: claimUntil, attempts: { increment: 1 } },
        select: { orderId: true },
      });
    });
    if (claimed.length === 0) return;

    const ids = new Set(claimed.map(({ orderId }) => orderId));
    const claim = { ...reminder, orderId: { in: [...ids] }, nextAttemptAt: claimUntil };
    const included = orders.filter(({ id }) => ids.has(id));
    const text = buildSeparationWhatsAppSummary(store.name, included, now);
    const context = { tenantId, storeId: store.id, orders: included.length };
    try {
      await this.evolution.sendText(instanceName, recipient, text, undefined, { linkPreview: false });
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
}

export function buildSeparationWhatsAppSummary(storeName: string, orders: ReminderOrder[], now: Date): string {
  const shown = orders.slice(0, SUMMARY_ORDER_LIMIT);
  const remaining = orders.length - shown.length;
  const store = storeName.trim().replace(/\s+/g, ' ');
  const manualLabel = 'Pedido criado manualmente';
  return [
    `📦 *PEDIDOS AGUARDANDO SEPARAÇÃO*\n${store} · ${orders.length} ${orders.length === 1 ? 'pedido' : 'pedidos'}`,
    ...shown.map(({ externalOrderId, approvedAt, createdAt, customerName, contact }) => {
      const manual = isManualStoreOrder(externalOrderId);
      const contactName = contact?.name.trim().replace(/\s+/g, ' ');
      const manualName = contactName || customerName?.trim().replace(/\s+/g, ' ');
      const title = manual ? manualName || manualLabel : `Pedido #${externalOrderId.replace(/\s+/g, ' ')}`;
      const detail = manual ? (manualName && manualLabel) : contactName;
      const waitingSince = manual ? createdAt : approvedAt;
      const elapsedMs = now.getTime() - waitingSince.getTime();
      return [
        `📋 ${title}`,
        ...(detail ? [detail] : []),
        `⏱️ ${formatWaitingTime(elapsedMs)}`,
      ].join('\n');
    }),
    ...(remaining > 0 ? [`Mais ${remaining} ${remaining === 1 ? 'pedido' : 'pedidos'} aguardando separação.`] : []),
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
