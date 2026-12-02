import { buildSeparationWhatsAppSummary } from '../../../src/modules/store-orders/store-order-whatsapp-reminder.service.js';

describe('buildSeparationWhatsAppSummary', () => {
  it.each([
    [0, 'agora'],
    [1, 'há 1 segundo'],
    [59, 'há 59 segundos'],
    [60, 'há 1 minuto'],
    [3_599, 'há 59 minutos'],
    [3_600, 'há 1 hora'],
    [86_399, 'há 23 horas'],
    [86_400, 'há 1 dia'],
    [172_801, 'há 2 dias'],
  ])('shows a single unit for a manual order created %d seconds ago', (seconds, age) => {
    const now = new Date('2026-12-02T12:00:00Z');
    const text = buildSeparationWhatsAppSummary('Loja teste', [{
      externalOrderId: 'manual:internal-id',
      customerName: 'Cliente original',
      contact: { name: 'Nome atualizado' },
      approvedAt: new Date('2026-11-01T12:00:00Z'),
      createdAt: new Date(now.getTime() - seconds * 1_000),
    }], now);

    expect(text.endsWith(`📋 Nome atualizado\nPedido criado manualmente\n⏱️ ${age}`)).toBe(true);
    expect(text).not.toContain('manual:internal-id');
  });
});
