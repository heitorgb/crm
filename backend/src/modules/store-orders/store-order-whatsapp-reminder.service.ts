import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, Store, StoreOrderStatus } from '@prisma/client';
import type { Env } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { EvolutionClient, EvolutionRequestError } from '../whatsapp/evolution/evolution.client.js';

export const UNSEPARATED_STATUSES: StoreOrderStatus[] = ['PENDENTE_SEPARACAO', 'SEPARANDO'];
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60_000;
const BATCH_SIZE = 100;
const SUMMARY_ORDER_LIMIT = 20;
const WAIT_TIME_FORMAT = new Intl.ListFormat('pt-BR');

type ReminderStore = Pick<Store, 'id' | 'name' | 'whatsappInstanceId' | 'separationReminderMinutes' | 'separationReminderWhatsAppRecipients'>;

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
    if (!this.evolution.configured || !whatsappInstanceId || separationReminderMinutes === null || recipients.length === 0) return;
    const instance = await this.prisma.whatsAppInstance.findFirst({
      where: { id: whatsappInstanceId, tenantId, active: true, status: 'CONNECTED' },
      select: { instanceName: true },
    });
    if (!instance) return;

    const intervalMs = separationReminderMinutes * 60_000;
    const dueOrder = {
      tenantId, storeId: store.id, status: { in: UNSEPARATED_STATUSES },
      approvedAt: { lte: new Date(now.getTime() - intervalMs) },
      store: { active: true, whatsappInstanceId, separationReminderMinutes },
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
        ...dueOrder,
        OR: [{ whatsappReminders: { none: reminder } }, { whatsappReminders: { some: ready } }],
      },
      select: { id: true, externalOrderId: true, approvedAt: true, contact: { select: { name: true } } },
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
    const text = this.summary(store.name, included, now);
    const context = { tenantId, storeId: store.id, orders: included.length };
    try {
      await this.evolution.sendText(instanceName, recipient, text);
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

  private summary(
    storeName: string,
    orders: { externalOrderId: string; approvedAt: Date; contact: { name: string } | null }[],
    now: Date,
  ): string {
    const appUrl = this.config.get('APP_URL');
    const url = appUrl ? new URL(appUrl) : null;
    const link = url && ['http:', 'https:'].includes(url.protocol) ? `${url.origin}/entregas` : null;
    const shown = orders.slice(0, SUMMARY_ORDER_LIMIT);
    const remaining = orders.length - shown.length;
    return [
      `${storeName}: ${orders.length} ${orders.length === 1 ? 'pedido aguardando' : 'pedidos aguardando'} separação.`,
      ...shown.map(({ externalOrderId, approvedAt, contact }) => {
        const waitingMinutes = Math.floor((now.getTime() - approvedAt.getTime()) / 60_000);
        const orderNumber = `#${externalOrderId.replace(/\s+/g, ' ')}`;
        const customerName = contact?.name.trim().replace(/\s+/g, ' ');
        const orderLabel = customerName ? `${orderNumber} · ${customerName}` : orderNumber;
        return `• ${orderLabel} · ${formatWaitingTime(waitingMinutes)}`;
      }),
      ...(remaining > 0 ? [`Mais ${remaining} na lista de Entregas.`] : []),
      link ? `Acompanhe em ${link}` : 'Confira em Entregas → Acompanhamento.',
    ].join('\n');
  }
}

function formatWaitingTime(totalMinutes: number): string {
  const minutesPerDay = 24 * 60;
  const days = Math.floor(totalMinutes / minutesPerDay);
  const hours = Math.floor((totalMinutes % minutesPerDay) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${days === 1 ? 'dia' : 'dias'}`);
  if (hours > 0) parts.push(`${hours} h`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes} min`);
  return WAIT_TIME_FORMAT.format(parts);
}
