// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock('@/lib/api-client', () => ({ apiRequest: mocks.apiRequest, apiUpload: vi.fn() }));
vi.mock('@/features/whatsapp/queries', () => ({ useWhatsAppInstances: () => ({ data: { data: [] } }) }));
vi.mock('./delivery-cards-settings', () => ({ DeliveryCardsSettings: () => null }));
vi.mock('./store-logo', () => ({ StoreLogo: () => null }));

import { StoresSettingsTab } from './stores-settings-tab';

afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('saves and clears the WhatsApp recipients for an individual store', async () => {
  const store = {
    id: 'store-1', name: 'Loja 1', externalCode: 'loja-1', deliveryConfirmationMode: 'AUTOMATIC',
    whatsappInstanceId: 'instance-1', separationReminderMinutes: 10, separationReminderWhatsAppRecipients: ['5511912345678'],
    active: true, logoUpdatedAt: null,
  };
  mocks.apiRequest.mockImplementation((path: string, options?: { body: { separationReminderWhatsAppRecipients: string[] } }) => {
    if (path === '/store-orders/stores/manage') return Promise.resolve([store]);
    if (path === '/store-orders/stores/store-1/reminder-contacts') {
      return Promise.resolve([
        { name: 'Ana', phone: '5511912345678' },
        { name: 'Júlia', phone: '5521912345678' },
        { name: 'Bruno', phone: '5531912345678' },
      ]);
    }
    if (path === '/store-orders/stores/store-1' && options) {
      store.separationReminderWhatsAppRecipients = options.body.separationReminderWhatsAppRecipients;
      return Promise.resolve(store);
    }
    throw new Error(`Rota inesperada: ${path}`);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><StoresSettingsTab canManage /></QueryClientProvider>);

  fireEvent.click(await screen.findByText('Escolher contatos'));
  expect(await screen.findByRole('checkbox', { name: /Ana/, checked: true })).toBeTruthy();
  const search = screen.getByRole('textbox', { name: 'Buscar na agenda do WhatsApp' });
  fireEvent.change(search, { target: { value: 'julia' } });
  expect(screen.queryByRole('checkbox', { name: /Bruno/ })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: /Júlia/ }));
  fireEvent.change(search, { target: { value: '+55 (31)' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /Bruno/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Salvar destinatários' }));
  await screen.findByText('Destinatários salvos.');
  expect(mocks.apiRequest).toHaveBeenCalledWith('/store-orders/stores/store-1', {
    method: 'PATCH',
    body: { separationReminderWhatsAppRecipients: ['5511912345678', '5521912345678', '5531912345678'] },
  });

  for (const name of ['Ana', 'Júlia', 'Bruno']) {
    fireEvent.click(screen.getByRole('button', { name: `Remover ${name}` }));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Salvar destinatários' }));
  await waitFor(() => expect(mocks.apiRequest).toHaveBeenCalledWith('/store-orders/stores/store-1', {
    method: 'PATCH', body: { separationReminderWhatsAppRecipients: [] },
  }));
});
