// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebhookIntegration } from '@/types/webhooks';
import { WebhookForm } from './webhook-form';

const { update } = vi.hoisted(() => ({ update: vi.fn().mockResolvedValue({}) }));

vi.mock('@/features/whatsapp/queries', () => ({
  useWhatsAppInstances: () => ({
    data: { data: [{ id: 'instance-1', status: 'CONNECTED', name: 'Atendimento', instanceName: 'atendimento' }] },
  }),
}));

vi.mock('./queries', () => ({
  useCreateWebhook: () => ({ isPending: false }),
  useUpdateWebhook: () => ({ isPending: false, mutateAsync: update }),
  useWebhookGroups: () => ({
    data: [
      { jid: '100@g.us', name: 'Pedidos' },
      { jid: '200@g.us', name: 'Financeiro' },
      { jid: '300@g.us', name: 'Entregas' },
    ],
  }),
}));

const webhook: WebhookIntegration = {
  id: 'webhook-1',
  name: 'Notificações',
  whatsappInstanceId: 'instance-1',
  instanceName: 'Atendimento',
  instanceStatus: 'CONNECTED',
  groupJid: '100@g.us',
  groupName: 'Pedidos',
  groups: [{ groupJid: '100@g.us', groupName: 'Pedidos' }],
  active: true,
  secretHint: '1234',
  createdAt: '',
  updatedAt: '',
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('WebhookForm', () => {
  it('loads the existing destination and saves selections made across filtered results', async () => {
    render(<WebhookForm open webhook={webhook} onOpenChange={vi.fn()} onCreatedWithSecret={vi.fn()} />);

    const firstGroup = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Pedidos' });
    expect(firstGroup.checked).toBe(true);
    fireEvent.click(firstGroup);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Financeiro' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar grupos' }), { target: { value: 'Entregas' } });
    expect(screen.queryByRole('checkbox', { name: 'Financeiro' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Entregas' }));
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(update).toHaveBeenCalledWith({
      id: 'webhook-1',
      input: {
        name: 'Notificações',
        whatsappInstanceId: 'instance-1',
        groupJids: ['200@g.us', '300@g.us'],
        active: true,
      },
    }));
  });
});
