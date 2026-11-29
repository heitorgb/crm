// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

afterEach(cleanup);

const state = vi.hoisted(() => ({
  enabled: undefined as string[] | undefined,
  pending: false,
  refetch: vi.fn(),
}));

vi.mock('./queries', () => ({
  useEnabledModules: () => ({ data: state.enabled, isPending: state.pending, refetch: state.refetch }),
}));

import { ModuleEntryRoute, ModuleRoute } from './module-route';

function renderRoute(enabled: string[] | undefined, entry = '/cobrancas') {
  state.enabled = enabled;
  state.pending = false;

  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/inicio" element={<ModuleEntryRoute />} />
        <Route path="/entregas" element={<div>Conteúdo de entregas</div>} />
        <Route path="/atendimento/conversas" element={<div>Conteúdo de atendimento</div>} />
        <Route path="/perfil" element={<div>Meu perfil</div>} />
        <Route
          path="/cobrancas"
          element={
            <ModuleRoute moduleKey="billing.charges">
              <div>Conteúdo de cobranças</div>
            </ModuleRoute>
          }
        />
        <Route path="/indisponivel" element={<div>Funcionalidade indisponível</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ModuleRoute', () => {
  it('renders the route when the module is enabled', () => {
    renderRoute(['billing.charges']);
    expect(screen.getByText('Conteúdo de cobranças')).toBeTruthy();
  });

  it('redirects to the unavailable page when the module is disabled', () => {
    renderRoute(['attendance']);
    expect(screen.getByText('Funcionalidade indisponível')).toBeTruthy();
    expect(screen.queryByText('Conteúdo de cobranças')).toBeNull();
  });

  it('keeps protected content hidden if the permission check fails and allows a retry', () => {
    renderRoute(undefined);
    expect(screen.queryByText('Conteúdo de cobranças')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(state.refetch).toHaveBeenCalled();
  });

  it.each([
    [['deliveries'], 'Conteúdo de entregas'],
    [['deliveries', 'attendance'], 'Conteúdo de atendimento'],
    [[], 'Meu perfil'],
  ])('opens the initial screen for the permitted modules %j', (modules, destination) => {
    renderRoute(modules, '/inicio');
    expect(screen.getByText(destination)).toBeTruthy();
  });
});
