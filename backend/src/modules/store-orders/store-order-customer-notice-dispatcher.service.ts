import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MessageStatus, type Prisma, type StoreOrderStatus } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception.js';
import type { TenantContext } from '../../common/tenant-context/tenant-context.types.js';
import { TenantContextService } from '../../common/tenant-context/tenant-context.service.js';
import type { Env } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { JOB_NAMES, JOB_QUEUE, type JobQueue } from '../../infrastructure/queue/job-queue.types.js';
import { RealtimeService } from '../../infrastructure/realtime/realtime.service.js';
import { ConversationProcessingService } from '../conversations/conversation-processing.service.js';
import { WhatsAppInstanceNotConnectedError } from '../conversations/conversations.errors.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { MODULE_KEYS } from '../modules/modules.constants.js';
import { ModulesService } from '../modules/modules.service.js';
import { STATUS_MESSAGES } from './store-order-customer-notice.js';

const DISPATCH_INTERVAL_MS = 2_000;
const NOTICE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [60_000, 120_000];
const AUTH_PAUSE_MS = 15 * 60_000;
const CLAIM_MARGIN_MS = 60_000;
const RECOVERY_WINDOW_MS = 5_000;
const CANDIDATE_LIMIT = 20;
const RECOVERY_BATCH_SIZE = 100;
const SYSTEM_USER_ID = '00000000-0000-4000-8000-000000000001';
const SYSTEM_MEMBERSHIP_ID = '00000000-0000-4000-8000-000000000002';

const CLAIMED_NOTICE_SELECT = {
  id: true, tenantId: true, orderId: true, orderStatus: true, contactId: true, whatsappInstanceId: true, attempts: true,
} satisfies Prisma.StoreOrderCustomerNoticeSelect;

type ClaimedNotice = Prisma.StoreOrderCustomerNoticeGetPayload<{ select: typeof CLAIMED_NOTICE_SELECT }> & { claimedUntil: Date };
type NoticeLog = { id: string; tenantId: string; orderId: string; orderStatus: StoreOrderStatus };
type SendOutcome =
  | { kind: 'sent'; messageId: string }
  | { kind: 'failed'; code: string; messageId?: string }
  | { kind: 'wait' };

export interface NoticeRetryPolicy {
  retryAfterMs: number | null;
  pauseMs: number;
}

export function noticeRetryPolicy(errorCode: string, attempts: number): NoticeRetryPolicy {
  const httpStatus = Number(/^EVOLUTION_HTTP_(\d{3})$/.exec(errorCode)?.[1]);
  const canRetry = attempts < MAX_ATTEMPTS;
  const retryDelay = RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1];
  if (httpStatus === 429) return { retryAfterMs: canRetry ? retryDelay : null, pauseMs: retryDelay };
  if (httpStatus === 401 || httpStatus === 403) {
    return { retryAfterMs: canRetry ? AUTH_PAUSE_MS : null, pauseMs: AUTH_PAUSE_MS };
  }
  if (httpStatus >= 500) return { retryAfterMs: canRetry ? retryDelay : null, pauseMs: 0 };
  return { retryAfterMs: null, pauseMs: 0 };
}

@Injectable()
export class StoreOrderCustomerNoticeDispatcherService implements OnModuleInit {
  private readonly logger = new Logger(StoreOrderCustomerNoticeDispatcherService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    private readonly modules: ModulesService,
    private readonly realtime: RealtimeService,
    private readonly config: ConfigService<Env, true>,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    private readonly conversations: ConversationsService,
    private readonly processing: ConversationProcessingService,
  ) {}

  onModuleInit(): void {
    this.queue.registerProcessor(JOB_NAMES.STORE_ORDER_CUSTOMER_NOTICE_DISPATCH, () => this.dispatchDue());
    if (this.config.get('NODE_ENV') === 'test') return;
    void this.queue.scheduleRepeatable(JOB_NAMES.STORE_ORDER_CUSTOMER_NOTICE_DISPATCH, DISPATCH_INTERVAL_MS, {})
      .catch((error: unknown) => {
        this.logger.warn(`Could not schedule customer notice dispatch: ${error instanceof Error ? error.message : 'unknown'}`);
      });
  }

  async dispatchDue(now = new Date()): Promise<void> {
    const startedAt = Date.now();
    const changedTenants = new Set<string>();
    try {
      await this.recoverStaleClaims(now, changedTenants);
      await this.expireStaleNotices(now, changedTenants);
      const queues = await this.prisma.storeOrderCustomerNotice.groupBy({
        by: ['tenantId', 'whatsappInstanceId'],
        where: { status: 'PENDING', nextAttemptAt: { lte: now } },
      });
      const results = await Promise.allSettled(queues.map(({ tenantId, whatsappInstanceId }) =>
        this.dispatchInstance(tenantId, whatsappInstanceId, now, startedAt, changedTenants),
      ));
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.name : 'unknown'] : []);
      if (errors.length > 0) {
        this.logger.warn('store-order.customer-notice.processing-failed', { failures: errors.length, errors: [...new Set(errors)] });
      }
    } finally {
      for (const tenantId of changedTenants) this.realtime.emitToTenant(tenantId, 'store-order.updated', {});
    }
  }

  private async dispatchInstance(
    tenantId: string,
    whatsappInstanceId: string,
    now: Date,
    startedAt: number,
    changedTenants: Set<string>,
  ): Promise<void> {
    const context: TenantContext = { tenantId, userId: SYSTEM_USER_ID, membershipId: SYSTEM_MEMBERSHIP_ID, role: 'SYSTEM' };
    await this.tenantContext.run({ tenant: context }, async () => {
      if (!(await this.modules.isEnabled(tenantId, MODULE_KEYS.DELIVERIES))) return;
      if (!(await this.modules.isEnabled(tenantId, MODULE_KEYS.ATTENDANCE))) {
        const failed = await this.prisma.storeOrderCustomerNotice.updateManyAndReturn({
          where: { tenantId, whatsappInstanceId, status: 'PENDING' },
          data: { status: 'FAILED', errorCode: 'ATTENDANCE_UNAVAILABLE' },
          select: { id: true, tenantId: true, orderId: true, orderStatus: true },
        });
        for (const notice of failed) this.log('failed', notice, { code: 'ATTENDANCE_UNAVAILABLE' });
        if (failed.length > 0) changedTenants.add(tenantId);
        return;
      }
      const instance = await this.prisma.whatsAppInstance.findFirst({
        where: { id: whatsappInstanceId, tenantId, active: true, status: 'CONNECTED' },
        select: { storeOrderNoticeIntervalSeconds: true },
      });
      if (!instance) return;

      const claimedUntil = new Date(now.getTime() + this.config.get('EVOLUTION_REQUEST_TIMEOUT_MS') + CLAIM_MARGIN_MS);
      const { notice, discarded } = await this.claimNext(tenantId, whatsappInstanceId, now, claimedUntil);
      for (const item of discarded) this.log('discarded', item, { code: item.code });
      if (discarded.length > 0) changedTenants.add(tenantId);
      if (!notice) return;
      changedTenants.add(tenantId);

      const outcome = await this.send(notice);
      await this.finish(notice, outcome, instance.storeOrderNoticeIntervalSeconds * 1_000, now, startedAt);
    });
  }

  private claimNext(tenantId: string, whatsappInstanceId: string, now: Date, claimedUntil: Date) {
    return this.prisma.$transaction(async (tx) => {
      const discarded: Array<NoticeLog & { code: string }> = [];
      await tx.storeOrderNoticeSlot.createMany({ data: [{ whatsappInstanceId, tenantId, nextSendAt: now }], skipDuplicates: true });
      const reserved = await tx.storeOrderNoticeSlot.updateMany({
        where: {
          whatsappInstanceId, tenantId, nextSendAt: { lte: now },
          OR: [{ busyUntil: null }, { busyUntil: { lte: now } }],
        },
        data: { busyUntil: claimedUntil },
      });
      if (reserved.count === 0) return { notice: null, discarded };

      const candidates = await tx.storeOrderCustomerNotice.findMany({
        where: { tenantId, whatsappInstanceId, status: 'PENDING', nextAttemptAt: { lte: now } },
        select: {
          id: true, tenantId: true, orderId: true, orderStatus: true, contactId: true,
          order: { select: { status: true, contactId: true, store: { select: { whatsappInstanceId: true } } } },
        },
        orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
        take: CANDIDATE_LIMIT,
      });
      for (const candidate of candidates) {
        const { order } = candidate;
        const mismatch = order.status !== candidate.orderStatus ? 'ORDER_STATUS_CHANGED'
          : order.contactId !== candidate.contactId ? 'ORDER_CONTACT_CHANGED'
            : order.store.whatsappInstanceId !== whatsappInstanceId ? 'STORE_WHATSAPP_CHANGED' : null;
        if (mismatch) {
          const result = await tx.storeOrderCustomerNotice.updateMany({
            where: { id: candidate.id, tenantId, status: 'PENDING' },
            data: { status: 'DISCARDED', errorCode: mismatch },
          });
          if (result.count === 1) discarded.push({ ...candidate, code: mismatch });
          continue;
        }
        const [notice] = await tx.storeOrderCustomerNotice.updateManyAndReturn({
          where: {
            id: candidate.id, tenantId, whatsappInstanceId, status: 'PENDING', nextAttemptAt: { lte: now },
            order: { status: candidate.orderStatus, contactId: candidate.contactId, store: { whatsappInstanceId } },
          },
          data: { status: 'PROCESSING', attempts: { increment: 1 }, claimedUntil },
          select: CLAIMED_NOTICE_SELECT,
        });
        if (notice) return { notice: { ...notice, claimedUntil }, discarded };
      }
      await tx.storeOrderNoticeSlot.updateMany({
        where: { whatsappInstanceId, busyUntil: claimedUntil },
        data: { busyUntil: null },
      });
      return { notice: null, discarded };
    });
  }

  private async send(notice: ClaimedNotice): Promise<SendOutcome> {
    const text = STATUS_MESSAGES[notice.orderStatus];
    if (!text) return { kind: 'failed', code: 'ORDER_STATUS_CHANGED' };
    try {
      const conversation = await this.conversations.startFromContact({
        contactId: notice.contactId, whatsappInstanceId: notice.whatsappInstanceId,
      });
      const sent = await this.processing.sendStoredTextToConversation({
        tenantId: notice.tenantId,
        conversationId: conversation.id,
        text,
        metadata: { storeOrderId: notice.orderId, storeOrderStatus: notice.orderStatus, storeOrderNoticeId: notice.id },
      });
      if (sent.status === MessageStatus.SENT) return { kind: 'sent', messageId: sent.messageId };
      return { kind: 'failed', code: sent.errorCode ?? 'EVOLUTION_SEND_FAILED', messageId: sent.messageId };
    } catch (error) {
      if (error instanceof WhatsAppInstanceNotConnectedError) return { kind: 'wait' };
      if (error instanceof AppException) return { kind: 'failed', code: error.code };
      throw error;
    }
  }

  private async finish(notice: ClaimedNotice, outcome: SendOutcome, intervalMs: number, now: Date, startedAt: number) {
    const finishedAt = new Date(now.getTime() + Math.max(0, Date.now() - startedAt));
    let data: Prisma.StoreOrderCustomerNoticeUpdateManyMutationInput;
    let nextSendAt: Date | undefined;
    if (outcome.kind === 'sent') {
      data = { status: 'SENT', messageId: outcome.messageId, sentAt: finishedAt, errorCode: null };
      nextSendAt = new Date(finishedAt.getTime() + intervalMs);
    } else if (outcome.kind === 'wait') {
      data = { status: 'PENDING', attempts: { decrement: 1 } };
    } else {
      const policy = noticeRetryPolicy(outcome.code, notice.attempts);
      data = {
        status: policy.retryAfterMs === null ? 'FAILED' : 'PENDING',
        errorCode: outcome.code,
        messageId: outcome.messageId ?? null,
        ...(policy.retryAfterMs === null ? {} : { nextAttemptAt: new Date(finishedAt.getTime() + policy.retryAfterMs) }),
      };
      if (outcome.messageId) nextSendAt = new Date(finishedAt.getTime() + Math.max(intervalMs, policy.pauseMs));
    }
    const [updated] = await this.prisma.$transaction([
      this.prisma.storeOrderCustomerNotice.updateMany({
        where: { id: notice.id, tenantId: notice.tenantId, status: 'PROCESSING', claimedUntil: notice.claimedUntil },
        data: { ...data, claimedUntil: null },
      }),
      this.prisma.storeOrderNoticeSlot.updateMany({
        where: { whatsappInstanceId: notice.whatsappInstanceId, busyUntil: notice.claimedUntil },
        data: { busyUntil: null, ...(nextSendAt ? { nextSendAt } : {}) },
      }),
    ]);
    if (updated.count !== 1) return;
    if (outcome.kind === 'sent') this.log('sent', notice, { messageId: outcome.messageId });
    else if (outcome.kind === 'failed') {
      this.log(data.status === 'FAILED' ? 'failed' : 'retry', notice, {
        code: outcome.code, attempts: notice.attempts, messageId: outcome.messageId,
      });
    }
  }

  private async recoverStaleClaims(now: Date, changedTenants: Set<string>): Promise<void> {
    const stale = await this.prisma.storeOrderCustomerNotice.findMany({
      where: { status: 'PROCESSING', claimedUntil: { lte: now } },
      select: { id: true, tenantId: true, orderId: true, orderStatus: true, attempts: true, claimedUntil: true, updatedAt: true },
      orderBy: { claimedUntil: 'asc' },
      take: RECOVERY_BATCH_SIZE,
    });
    for (const notice of stale) {
      const message = await this.prisma.message.findFirst({
        where: {
          tenantId: notice.tenantId,
          direction: 'OUTBOUND',
          createdAt: { gte: new Date(notice.updatedAt.getTime() - RECOVERY_WINDOW_MS) },
          metadata: { path: ['storeOrderNoticeId'], equals: notice.id },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, externalMessageId: true, createdAt: true },
      });
      const data: Prisma.StoreOrderCustomerNoticeUpdateManyMutationInput = message?.externalMessageId
        ? { status: 'SENT', messageId: message.id, sentAt: message.createdAt, errorCode: null }
        : message
          ? { status: 'FAILED', messageId: message.id, errorCode: 'NOTICE_OUTCOME_UNCERTAIN' }
          : notice.attempts < MAX_ATTEMPTS
            ? { status: 'PENDING', nextAttemptAt: now }
            : { status: 'FAILED', errorCode: 'NOTICE_SEND_FAILED' };
      const result = await this.prisma.storeOrderCustomerNotice.updateMany({
        where: { id: notice.id, tenantId: notice.tenantId, status: 'PROCESSING', claimedUntil: notice.claimedUntil },
        data: { ...data, claimedUntil: null },
      });
      if (result.count !== 1) continue;
      changedTenants.add(notice.tenantId);
      if (data.status === 'SENT') this.log('sent', notice, { messageId: message?.id, recovered: true });
      else if (data.status === 'FAILED') this.log('failed', notice, { code: data.errorCode, recovered: true });
      else this.log('retry', notice, { code: 'NOTICE_CLAIM_EXPIRED', attempts: notice.attempts, recovered: true });
    }
  }

  private async expireStaleNotices(now: Date, changedTenants: Set<string>): Promise<void> {
    const expired = await this.prisma.storeOrderCustomerNotice.updateManyAndReturn({
      where: { status: 'PENDING', queuedAt: { lte: new Date(now.getTime() - NOTICE_TTL_MS) } },
      data: { status: 'DISCARDED', errorCode: 'NOTICE_EXPIRED' },
      select: { id: true, tenantId: true, orderId: true, orderStatus: true },
    });
    for (const notice of expired) {
      changedTenants.add(notice.tenantId);
      this.log('discarded', notice, { code: 'NOTICE_EXPIRED' });
    }
  }

  private log(event: 'sent' | 'failed' | 'retry' | 'discarded', notice: NoticeLog, details: Record<string, unknown>): void {
    const context = { tenantId: notice.tenantId, orderId: notice.orderId, noticeId: notice.id, status: notice.orderStatus, ...details };
    if (event === 'sent') this.logger.log('store-order.customer-notice.sent', context);
    else this.logger.warn(`store-order.customer-notice.${event}`, context);
  }
}
