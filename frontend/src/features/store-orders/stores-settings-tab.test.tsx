// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock('@/lib/api-client', () => ({ apiRequest: mocks.apiRequest, apiUpload: vi.fn() }));
vi.mock('@/features/whatsapp/queries', () => ({ useWhatsAppInstances: () => ({ data: { data: [] } }) }));
vi.mock('./delivery-cards-settings', () => ({ DeliveryCardsSettings: () => null }));
vi.mock('./store-logo', () => ({ StoreLogo: () => null }));

import { StoresSettingsTab } from './stores-settings-tab';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });

const configuredStore = {
  id: 'store-1', name: 'Loja 1', externalCode: 'loja-1', deliveryConfirmationMode: 'AUTOMATIC',
  whatsappInstanceId: 'instance-1', separationReminderMinutes: 10, separationReminderWhatsAppEnabled: true,
  separationReminderWhatsAppRecipients: ['5511912345678'], active: true, logoUpdatedAt: null,
};

it('saves and clears the WhatsApp recipients for an individual store', async () => {
  vi.spyOn(window, 'Image').mockImplementation(function () {
    const image = document.createElement('img');
    Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 32 } });
    return image;
  });
  const avatarUrl = 'https://example.com/ana.jpg';
  const store = { ...configuredStore };
  mocks.apiRequest.mockImplementation((path: string, options?: { body: { separationReminderWhatsAppRecipients: string[] } }) => {
    if (path === '/store-orders/stores/manage') return Promise.resolve([store]);
    if (path === '/store-orders/stores/store-1/reminder-contacts') {
      return Promise.resolve([
        { name: 'Ana', phone: '5511912345678', avatarUrl },
        { name: 'Júlia', phone: '5521912345678', avatarUrl: null },
        { name: 'Bruno', phone: '5531912345678', avatarUrl: null },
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
  const agenda = within(screen.getByRole('list', { name: 'Contatos da agenda' }));
  expect(agenda.getByRole('img', { hidden: true }).getAttribute('src')).toBe(avatarUrl);
  expect(agenda.getByText('B')).toBeTruthy();
  const selected = within(screen.getByRole('list', { name: 'Destinatários selecionados' }));
  expect(selected.getByRole('img', { hidden: true }).getAttribute('src')).toBe(avatarUrl);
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

it('pauses and resumes WhatsApp reminders without removing the interval or recipients', async () => {
  let store = { ...configuredStore };
  mocks.apiRequest.mockImplementation((path: string, options?: { body: { separationReminderWhatsAppEnabled: boolean } }) => {
    if (path === '/store-orders/stores/manage') return Promise.resolve([store]);
    if (path === '/store-orders/stores/store-1' && options) {
      store = { ...store, ...options.body };
      return Promise.resolve(store);
    }
    throw new Error(`Rota inesperada: ${path}`);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><StoresSettingsTab canManage /></QueryClientProvider>);

  const name = 'Enviar lembrete de separação pelo WhatsApp';
  fireEvent.click(await screen.findByRole('switch', { name, checked: true }));
  const paused = await screen.findByRole<HTMLButtonElement>('switch', { name, checked: false });
  expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Lembrete de separação (minutos)' }).value).toBe('10');
  expect(screen.getByRole('list', { name: 'Destinatários selecionados' }).textContent).toContain('+5511912345678');
  expect(mocks.apiRequest).toHaveBeenCalledWith('/store-orders/stores/store-1', {
    method: 'PATCH', body: { separationReminderWhatsAppEnabled: false },
  });

  await waitFor(() => expect(paused.disabled).toBe(false));
  fireEvent.click(paused);
  expect(await screen.findByRole('switch', { name, checked: true })).toBeTruthy();
  expect(mocks.apiRequest).toHaveBeenCalledWith('/store-orders/stores/store-1', {
    method: 'PATCH', body: { separationReminderWhatsAppEnabled: true },
  });
});
