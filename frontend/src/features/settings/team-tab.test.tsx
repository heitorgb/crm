// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('@/lib/api-client', () => ({
  ApiError: class ApiError extends Error {},
  apiRequest: mocks.request,
}));
vi.mock('@/components/common/user-avatar', () => ({ UserAvatar: () => null }));
vi.mock('./member-form', () => ({ MemberForm: () => null }));

import { TeamTab } from './team-tab';

const members = [
  { id: 'member-admin', userId: 'u-1', name: 'Dona', email: 'dona@x.com', avatarUrl: null, role: 'OWNER', active: true, storeIds: [], moduleAccessRestricted: false, moduleKeys: [], canViewUberDeliveries: true },
  { id: 'member-clerk', userId: 'u-2', name: 'Caio', email: 'caio@x.com', avatarUrl: null, role: 'USER', active: true, storeIds: [], moduleAccessRestricted: false, moduleKeys: [], canViewUberDeliveries: true },
];
const stores = [{ id: 'store-1', name: 'JP Peças' }, { id: 'store-2', name: 'Loja Centro' }];
const grantableModules = [{ key: 'attendance', name: 'Atendimento' }, { key: 'deliveries', name: 'Entregas' }];

afterEach(() => { cleanup(); vi.clearAllMocks(); });

function renderTab({ restricted = false, canManage = true, modules = grantableModules } = {}) {
  let clerk = { ...members[1], moduleAccessRestricted: restricted };
  mocks.request.mockImplementation((path: string, options?: { method?: string; body?: unknown }) => {
    if (path === '/members') return Promise.resolve([members[0], clerk]);
    if (path === '/store-orders/stores/manage') return Promise.resolve(stores);
    if (path === '/modules/grantable') return Promise.resolve(modules);
    if (path === '/members/member-clerk' && options?.method === 'PATCH') {
      clerk = { ...clerk, ...(options.body as object) };
      return Promise.resolve(clerk);
    }
    return Promise.reject(new Error(`Rota inesperada: ${path}`));
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><TeamTab canManage={canManage} /></QueryClientProvider>);
}

async function openPermissions() {
  const [button] = await screen.findAllByRole<HTMLButtonElement>('button', { name: 'Permissões de acesso de Caio' });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  return within(await screen.findByRole('dialog'));
}

describe('TeamTab store access', () => {
  it('links a user to the selected stores', async () => {
    renderTab();

    const [storesButton] = await screen.findAllByRole('button', { name: 'Lojas de Caio' }, { timeout: 5000 });
    expect(screen.queryAllByRole('button', { name: 'Lojas de Dona' })).toHaveLength(0);
    fireEvent.click(storesButton);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText('Loja Centro'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/members/member-clerk', {
      method: 'PATCH', body: { storeIds: ['store-2'] },
    }));
  });

  it('limits a user to the selected modules', async () => {
    renderTab();

    const dialog = await openPermissions();
    expect(screen.queryByRole('button', { name: 'Permissões de acesso de Dona' })).toBeNull();
    expect(dialog.getByRole<HTMLInputElement>('radio', { name: 'Todos os módulos habilitados na organização' }).checked).toBe(true);
    fireEvent.click(dialog.getByLabelText('Apenas os módulos selecionados'));
    fireEvent.click(dialog.getByLabelText('Entregas'));
    fireEvent.click(dialog.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/members/member-clerk', {
      method: 'PATCH', body: { moduleKeys: ['deliveries'], moduleAccessRestricted: true },
    }));
  });

  it('can explicitly block all modules even when the organization has no grantable modules', async () => {
    renderTab({ modules: [] });
    const dialog = await openPermissions();
    fireEvent.click(dialog.getByLabelText('Apenas os módulos selecionados'));
    expect(dialog.getByText('O usuário ficará sem acesso aos módulos controláveis.')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/members/member-clerk', {
      method: 'PATCH', body: { moduleKeys: [], moduleAccessRestricted: true },
    }));
    expect((await screen.findAllByText('Sem módulos liberados')).length).toBeGreaterThan(0);
  });

  it('can turn off Uber deliveries while the user inherits all modules', async () => {
    renderTab();
    const dialog = await openPermissions();
    const permission = dialog.getByRole<HTMLInputElement>('checkbox', { name: 'Visualizar entregas da Uber' });
    expect(permission.checked).toBe(true);
    fireEvent.click(permission);
    fireEvent.click(dialog.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/members/member-clerk', {
      method: 'PATCH', body: { moduleKeys: [], moduleAccessRestricted: false, canViewUberDeliveries: false },
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const reopened = await openPermissions();
    expect(reopened.getByRole<HTMLInputElement>('checkbox', { name: 'Visualizar entregas da Uber' }).checked).toBe(false);
  });

  it('restores the organization default for a restricted user', async () => {
    renderTab({ restricted: true });
    const dialog = await openPermissions();
    fireEvent.click(dialog.getByLabelText('Todos os módulos habilitados na organização'));
    fireEvent.click(dialog.getByRole('button', { name: 'Salvar' }));

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('/members/member-clerk', {
      method: 'PATCH', body: { moduleKeys: [], moduleAccessRestricted: false },
    }));
  });

  it('does not expose access controls to users who cannot manage the team', async () => {
    renderTab({ canManage: false });
    await screen.findAllByText('Caio');

    expect(screen.queryByRole('button', { name: 'Permissões de acesso de Caio' })).toBeNull();
    expect(mocks.request).not.toHaveBeenCalledWith('/modules/grantable');
  });

  it('hides the store column when the organization has no stores', async () => {
    mocks.request.mockImplementation((path: string) =>
      path === '/members' ? Promise.resolve(members) : Promise.reject(new Error('Módulo desativado')));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><TeamTab canManage /></QueryClientProvider>);

    expect((await screen.findAllByText('Caio')).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: 'Lojas de Caio' })).toHaveLength(0);
  });
});
