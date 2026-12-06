// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { WhatsAppHistorySync, WhatsAppInstanceStatus, WhatsAppQuota } from '@/types/whatsapp';

const state = vi.hoisted(() => ({
  quota: { used: 1, canCreate: false } as WhatsAppQuota,
  refetch: vi.fn(),
  connect: vi.fn(),
  instanceStatus: 'CONNECTED' as WhatsAppInstanceStatus,
  connectionStatus: undefined as WhatsAppInstanceStatus | undefined,
  historySync: {
    status: 'SYNCING',
    progress: 42,
    chunks: 3,
    messages: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    updatedAt: new Date().toISOString(),
    error: null,
  } as WhatsAppHistorySync,
}));

const initialSync = state.historySync;

afterEach(() => {
  cleanup();
  state.connect.mockReset();
  state.instanceStatus = 'CONNECTED';
  state.connectionStatus = undefined;
  state.historySync = initialSync;
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  };
});

vi.mock('@/providers/use-realtime', () => ({
  useRealtime: () => ({ socket: null }),
}));

vi.mock('@/features/modules/queries', () => ({
  useEnabledModules: () => ({ data: ['attendance', 'deliveries'] }),
}));

vi.mock('@/features/whatsapp/queries', () => ({
  whatsappKeys: {
    all: ['whatsapp-instances'],
    list: (params: object) => ['whatsapp-instances', 'list', params],
  },
  useWhatsAppInstances: () => ({
    data: {
      data: [
        {
          id: 'instance-1',
          name: 'Atendimento',
          instanceName: 'atendimento',
          externalInstanceId: null,
          phone: null,
          status: state.instanceStatus,
          active: true,
          hasCredentials: false,
          historySync: state.historySync,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useWhatsAppQuota: () => ({
    data: state.quota,
    refetch: state.refetch,
  }),
  useWhatsAppInstanceStatus: () => ({ data: { status: state.connectionStatus } }),
  useCreateWhatsAppInstance: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateWhatsAppInstance: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useConnectWhatsAppInstance: () => ({ mutateAsync: state.connect, isPending: false }),
  useDisconnectWhatsAppInstance: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useConfigureWhatsAppWebhook: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteWhatsAppInstance: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import { WhatsAppTab } from './whatsapp-tab';

function tabView() {
  return (
    <MemoryRouter>
      <WhatsAppTab />
    </MemoryRouter>
  );
}

function renderTab() {
  return render(tabView());
}

describe('WhatsAppTab instance limit', () => {
  it('shows a friendly message when opening a new instance at the limit', async () => {
    state.quota = { used: 1, canCreate: false };
    state.refetch.mockResolvedValue({ data: state.quota });

    renderTab();
    fireEvent.click(screen.getByRole('button', { name: /nova instância/i }));

    expect(await screen.findByText('Não é possível adicionar outra instância')).toBeTruthy();
    expect(screen.getByText(/já possui uma instância WhatsApp cadastrada/i)).toBeTruthy();
    expect(screen.queryByText(/limite/i)).toBeNull();
    expect(screen.queryByText(/administrador da plataforma/i)).toBeNull();
  });

  it('shows the real synchronization progress instead of claiming completion', () => {
    renderTab();

    expect(screen.getAllByText('Sincronizando histórico: 42%').length).toBeGreaterThan(0);
    expect(screen.queryByText('Histórico sincronizado')).toBeNull();
  });

  it('updates the connection dialog with the current instance progress and completion', async () => {
    state.instanceStatus = 'DISCONNECTED';
    state.connectionStatus = 'CONNECTED';
    state.historySync = { ...initialSync, status: 'IDLE', progress: null, updatedAt: null };
    state.connect.mockResolvedValue({
      status: 'CONNECTING',
      qrCodeBase64: 'data:image/png;base64,QR',
      pairingCode: null,
      code: null,
    });

    const { rerender } = renderTab();
    fireEvent.click(screen.getAllByRole('button', { name: 'Conectar' })[0]);

    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('WhatsApp conectado com sucesso.')).toBeTruthy();
    expect(dialog.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);

    state.historySync = { ...initialSync, progress: 64 };
    rerender(tabView());
    expect(dialog.getByText('Sincronizando mensagens…')).toBeTruthy();
    expect(dialog.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('64');

    state.historySync = { ...initialSync, status: 'COMPLETED', progress: 100 };
    rerender(tabView());
    expect(dialog.getByText('Sincronização das mensagens concluída.')).toBeTruthy();
    expect(dialog.queryByRole('progressbar')).toBeNull();
  });

  it('opens the form when there is an available slot', async () => {
    state.quota = { used: 1, canCreate: true };
    state.refetch.mockResolvedValue({ data: state.quota });

    renderTab();
    fireEvent.click(screen.getByRole('button', { name: /nova instância/i }));

    expect(await screen.findByText('Nova instância WhatsApp')).toBeTruthy();
    expect(screen.queryByText('Não é possível adicionar outra instância')).toBeNull();
  });
});
