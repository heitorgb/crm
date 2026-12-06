// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WhatsAppInstance } from '@/types/whatsapp';

const state = vi.hoisted(() => ({
  modules: ['attendance', 'deliveries'],
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/features/modules/queries', () => ({
  useEnabledModules: () => ({ data: state.modules }),
}));
vi.mock('./queries', () => ({
  useCreateWhatsAppInstance: () => ({ mutateAsync: state.create, isPending: false }),
  useUpdateWhatsAppInstance: () => ({ mutateAsync: state.update, isPending: false }),
}));

import { WhatsAppInstanceForm } from './whatsapp-instance-form';

const INTERVAL_LABEL = 'Intervalo entre avisos de pedidos (segundos)';
const instance: WhatsAppInstance = {
  id: 'instance-1', name: 'Loja Centro', instanceName: 'loja-centro', externalInstanceId: null, phone: null,
  status: 'CONNECTED', statusReason: null, connectionObservedAt: null, active: true, hasCredentials: false,
  storeOrderNoticeIntervalSeconds: 15,
  historySync: { status: 'IDLE', progress: null, chunks: null, messages: null, startedAt: null, completedAt: null, updatedAt: null, error: null },
  createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z',
};

afterEach(() => {
  cleanup();
  state.modules = ['attendance', 'deliveries'];
  state.create.mockReset();
  state.update.mockReset();
});

describe('WhatsAppInstanceForm order notice interval', () => {
  it('saves the interval configured for the WhatsApp', async () => {
    state.update.mockResolvedValue(instance);
    const onOpenChange = vi.fn();
    render(<WhatsAppInstanceForm open onOpenChange={onOpenChange} instance={instance} />);

    const interval = screen.getByLabelText<HTMLInputElement>(INTERVAL_LABEL);
    expect(interval.value).toBe('15');
    fireEvent.change(interval, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(state.update).toHaveBeenCalledExactlyOnceWith({
      id: 'instance-1',
      input: { name: 'Loja Centro', phone: null, active: true, storeOrderNoticeIntervalSeconds: 30 },
    });
  });

  it.each(['4', '601', '2.5', ''])('rejects the interval "%s" before saving', async (value) => {
    render(<WhatsAppInstanceForm open onOpenChange={vi.fn()} instance={instance} />);
    fireEvent.change(screen.getByLabelText(INTERVAL_LABEL), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    expect(await screen.findByText('Informe um intervalo entre avisos de 5 a 600 segundos.')).toBeTruthy();
    expect(state.update).not.toHaveBeenCalled();
  });

  it('creates a WhatsApp with the default interval of 10 seconds', async () => {
    state.create.mockResolvedValue(instance);
    render(<WhatsAppInstanceForm open onOpenChange={vi.fn()} />);

    expect(screen.getByLabelText<HTMLInputElement>(INTERVAL_LABEL).value).toBe('10');
    fireEvent.change(screen.getByLabelText(/^Nome/), { target: { value: 'Loja Norte' } });
    fireEvent.change(screen.getByLabelText(/^instanceName/), { target: { value: 'loja-norte' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(state.create).toHaveBeenCalledExactlyOnceWith({
      name: 'Loja Norte', instanceName: 'loja-norte', phone: null, active: true, storeOrderNoticeIntervalSeconds: 10,
    }));
  });

  it('hides the interval and keeps the saved value when Deliveries is disabled', async () => {
    state.modules = ['attendance'];
    state.update.mockResolvedValue(instance);
    render(<WhatsAppInstanceForm open onOpenChange={vi.fn()} instance={instance} />);

    expect(screen.queryByLabelText(INTERVAL_LABEL)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith({
      id: 'instance-1', input: { name: 'Loja Centro', phone: null, active: true },
    }));
  });
});
