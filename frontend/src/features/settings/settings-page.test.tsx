// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const moduleState = vi.hoisted(() => ({ deliveriesEnabled: true }));
vi.mock('@/features/modules/queries', () => ({
  useEnabledModules: () => ({ data: moduleState.deliveriesEnabled ? ['deliveries'] : [] }),
}));

vi.mock('./appearance-tab', () => ({ AppearanceTab: () => <div>Aparência</div> }));
vi.mock('./attendance-tab', () => ({ AttendanceTab: () => <div>Atendimento</div> }));
vi.mock('./notifications-tab', () => ({ NotificationsTab: () => <div>Notificações</div> }));
vi.mock('./organization-tab', () => ({ OrganizationTab: () => <div>Organização</div> }));
vi.mock('./team-tab', () => ({ TeamTab: () => <div>Equipe</div> }));
vi.mock('./whatsapp-tab', () => ({ WhatsAppTab: () => <div>WhatsApp</div> }));
vi.mock('@/features/custom-menu/custom-menu-tab', () => ({
  CustomMenuTab: () => <div>Menu Personalizado</div>,
}));
vi.mock('@/features/ai/ai-settings-tab', () => ({
  AiSettingsTab: () => <div>IA</div>,
}));

import { useAuthStore } from '@/stores/auth-store';
import { SettingsPage } from './settings-page';

beforeEach(() => { useAuthStore.setState({ session: {
    accessToken: 'test', tokenType: 'Bearer', expiresIn: 900, expiresAt: Date.now() + 900_000,
    user: { id: 'user-1', name: 'Admin', email: 'admin@example.com', avatarUrl: null },
    tenant: { id: 'tenant-1', name: 'Empresa' }, membershipId: 'member-1', role: 'ADMIN',
  } }); });

afterEach(() => { cleanup(); moduleState.deliveriesEnabled = true; });

function renderSettings(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/configuracoes" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SettingsPage', () => {
  it.each(['team', 'whatsapp', 'ai'])('blocks a regular user opening %s directly', (tab) => {
    const session = useAuthStore.getState().session!;
    useAuthStore.setState({ session: { ...session, role: 'USER' } });
    renderSettings(`/configuracoes?tab=${tab}`);
    expect(screen.queryByRole('tab', { name: 'Equipe' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'WhatsApp' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'IA' })).toBeNull();
    expect(screen.getByRole('tabpanel').textContent).toBe('Organização');
  });

  it('shows the section selected by the tab query parameter', () => {
    renderSettings('/configuracoes?tab=whatsapp');

    expect(screen.getByRole('tabpanel').textContent).toBe('WhatsApp');
  });

  it('opens the AI section from the tab query parameter', () => {
    renderSettings('/configuracoes?tab=ai');

    expect(screen.getByRole('tabpanel').textContent).toBe('IA');
  });

  it('falls back to the organization section without a tab parameter', () => {
    renderSettings('/configuracoes');

    expect(screen.getByRole('tabpanel').textContent).toBe('Organização');
  });

  it('keeps the tabs on desktop and hides them on mobile', () => {
    renderSettings('/configuracoes');

    const tabs = screen.getByRole('tablist');

    expect(tabs.classList.contains('hidden')).toBe(true);
    expect(tabs.classList.contains('lg:inline-flex')).toBe(true);
  });

  it('hides store settings when deliveries is disabled', () => {
    moduleState.deliveriesEnabled = false;
    renderSettings('/configuracoes?tab=stores');

    expect(screen.queryByRole('tab', { name: 'Lojas' })).toBeNull();
    expect(screen.getByRole('tabpanel').textContent).toBe('Organização');
  });
});
