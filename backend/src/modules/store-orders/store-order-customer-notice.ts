import type { Prisma, StoreOrderStatus } from '@prisma/client';

export const STATUS_MESSAGES: Partial<Record<StoreOrderStatus, string>> = {
  SEPARADO: 'Seu pedido está separado e pronto para envio! 📦',
  EM_ROTA: 'Seu pedido saiu para entrega! 🛵',
};

export interface OrderNotification {
  status: 'QUEUED' | 'FAILED' | 'SKIPPED';
  message: string;
}

export interface QueuedCustomerNotice extends OrderNotification {
  code?: string;
}

interface CustomerNoticeInput {
  tenantId: string;
  orderId: string;
  statusChangeId: string | null;
  orderStatus: StoreOrderStatus;
  contact: { id: string; phone: string | null } | null;
  whatsappInstanceId: string | null;
  attendanceEnabled: boolean;
}

const NOTICE_REASONS: Record<string, string> = {
  EVOLUTION_HTTP_429: 'O WhatsApp limitou os envios desta conta.',
  EVOLUTION_HTTP_401: 'O WhatsApp da loja recusou o envio. Verifique a conexão em Configurações > WhatsApp.',
  EVOLUTION_HTTP_403: 'O WhatsApp da loja recusou o envio. Verifique a conexão em Configurações > WhatsApp.',
  EVOLUTION_NETWORK_UNCERTAIN: 'Não foi possível confirmar o envio. Confira a conversa no Atendimento antes de reenviar.',
  EVOLUTION_SEND_FAILED: 'Não foi possível confirmar o envio. Confira a conversa no Atendimento antes de reenviar.',
  NOTICE_OUTCOME_UNCERTAIN: 'Não foi possível confirmar o envio. Confira a conversa no Atendimento antes de reenviar.',
  EVOLUTION_UNAVAILABLE: 'O envio pelo WhatsApp não está disponível no servidor.',
  NOTICE_SEND_FAILED: 'O aviso não foi enviado após 3 tentativas.',
  ORDER_STATUS_CHANGED: 'O pedido mudou de status antes do envio.',
  ORDER_CONTACT_CHANGED: 'O contato do pedido mudou antes do envio.',
  STORE_WHATSAPP_CHANGED: 'O WhatsApp da loja mudou antes do envio.',
  NOTICE_EXPIRED: 'O aviso ficou mais de 6 horas na fila sem envio.',
  CONTACT_PHONE_REQUIRED: 'O contato precisa ter um telefone cadastrado.',
  CONTACT_NOT_FOUND: 'O contato não está mais disponível.',
  WHATSAPP_INSTANCE_NOT_FOUND: 'O WhatsApp da loja não está mais disponível.',
  ATTENDANCE_UNAVAILABLE: 'Os avisos de status por WhatsApp estão indisponíveis nesta organização.',
};

export function customerNoticeReason(errorCode: string | null): string | null {
  if (!errorCode) return null;
  const known = NOTICE_REASONS[errorCode];
  if (known) return known;
  const httpStatus = Number(/^EVOLUTION_HTTP_(\d{3})$/.exec(errorCode)?.[1]);
  if (httpStatus >= 500) return 'O WhatsApp não respondeu após 3 tentativas.';
  if (httpStatus >= 400) return 'O WhatsApp recusou o envio. Confira o número do contato.';
  return 'O aviso não foi enviado.';
}

export function isFailedCustomerNotice(notice: { status: string; errorCode: string | null }): boolean {
  return notice.status === 'FAILED' || (notice.status === 'DISCARDED' && notice.errorCode === 'NOTICE_EXPIRED');
}

export async function queueCustomerNotice(
  tx: Prisma.TransactionClient,
  input: CustomerNoticeInput,
): Promise<QueuedCustomerNotice> {
  const { tenantId, orderId, statusChangeId, orderStatus, contact, whatsappInstanceId } = input;
  if (!STATUS_MESSAGES[orderStatus]) {
    return { status: 'SKIPPED', message: 'Os avisos são enviados nos status Separado e Em rota.' };
  }
  if (!statusChangeId) {
    return { status: 'FAILED', code: 'STATUS_CHANGE_NOT_FOUND',
      message: 'O aviso não foi enviado: o histórico de status do pedido não foi encontrado.' };
  }
  if (!contact) {
    return { status: 'FAILED', code: 'ORDER_CONTACT_REQUIRED', message: 'O aviso não foi enviado: vincule um contato ao pedido.' };
  }
  if (!whatsappInstanceId) {
    return { status: 'FAILED', code: 'STORE_WHATSAPP_REQUIRED',
      message: 'O aviso não foi enviado: configure o WhatsApp da loja em Configurações > Lojas.' };
  }
  if (!input.attendanceEnabled) {
    return { status: 'FAILED', code: 'ATTENDANCE_UNAVAILABLE',
      message: 'O aviso não foi enviado: os avisos de status por WhatsApp estão indisponíveis nesta organização.' };
  }
  if (!contact.phone) {
    return { status: 'FAILED', code: 'CONTACT_PHONE_REQUIRED',
      message: 'O aviso não foi enviado. O contato precisa ter um telefone cadastrado.' };
  }
  const instance = await tx.whatsAppInstance.findFirst({
    where: { id: whatsappInstanceId, tenantId },
    select: { active: true, status: true },
  });
  if (!instance) {
    return { status: 'FAILED', code: 'WHATSAPP_INSTANCE_NOT_FOUND',
      message: 'O aviso não foi enviado. O WhatsApp configurado na loja não está disponível.' };
  }

  const now = new Date();
  const created = await tx.storeOrderCustomerNotice.createMany({
    data: [{
      tenantId, orderId, statusChangeId, orderStatus, contactId: contact.id, whatsappInstanceId, queuedAt: now, nextAttemptAt: now,
    }],
    skipDuplicates: true,
  });
  if (created.count === 0) {
    const rearmed = await tx.storeOrderCustomerNotice.updateMany({
      where: { tenantId, statusChangeId, contactId: contact.id, status: { in: ['FAILED', 'DISCARDED'] } },
      data: {
        status: 'PENDING', whatsappInstanceId, attempts: 0, queuedAt: now, nextAttemptAt: now,
        claimedUntil: null, messageId: null, errorCode: null, sentAt: null,
      },
    });
    if (rearmed.count === 0) {
      return { status: 'SKIPPED', message: 'O aviso do status atual já foi registrado para este contato.' };
    }
  }
  return instance.active && instance.status === 'CONNECTED'
    ? { status: 'QUEUED', message: 'Aviso na fila de envio pelo WhatsApp da loja.' }
    : { status: 'QUEUED', message: 'Aviso na fila. O WhatsApp da loja está desconectado; o envio acontece quando ele reconectar.' };
}

export function discardPendingCustomerNotices(
  tx: Prisma.TransactionClient,
  where: Prisma.StoreOrderCustomerNoticeWhereInput,
  errorCode: string,
) {
  return tx.storeOrderCustomerNotice.updateMany({
    where: { ...where, status: 'PENDING' },
    data: { status: 'DISCARDED', errorCode },
  });
}
