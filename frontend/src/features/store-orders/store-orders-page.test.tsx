// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({
  startConversation: vi.fn(),
  sendMessage: vi.fn(),
  useWhatsAppInstances: vi.fn(() => ({ data: { data: [] } })),
  createOrder: vi.fn(),
  listOrders: vi.fn(),
  getOrder: vi.fn(),
  getCards: vi.fn(),
  linkContact: vi.fn(),
  syncOrder: vi.fn(),
  updateStatus: vi.fn(),
}));

vi.mock('@/providers/use-realtime', () => ({ useRealtime: () => ({ socket: null }) }));
vi.mock('@/features/whatsapp/queries', () => ({
  useWhatsAppInstances: mocks.useWhatsAppInstances,
}));
vi.mock('@/features/contacts/contact-picker', () => ({
  ContactPicker: ({ onValueChange }: { onValueChange: (id: string) => void }) =>
    <button type="button" onClick={() => onValueChange('contact-1')}>Escolher contato</button>,
}));
vi.mock('./store-logo', () => ({ StoreLogo: () => <span>Logo</span> }));
vi.mock('@/features/attendance/services/attendance-service', () => ({
  attendanceService: { startConversation: mocks.startConversation, sendMessage: mocks.sendMessage },
}));
vi.mock('@/lib/api-client', () => ({
  ApiError: class ApiError extends Error {},
  apiRequest: (path: string, options?: unknown) => {
    if (path === '/store-orders/stores') return Promise.resolve([{ id: 'store-1', name: 'Loja', logoUpdatedAt: null }]);
    if (path === '/store-orders/cards') return mocks.getCards();
    if (path.startsWith('/store-orders?')) return mocks.listOrders(path);
    if (path === '/store-orders/manual') return mocks.createOrder(options);
    if (path === '/store-orders/order-1/items' || path === '/store-orders/order-1/refresh-items') return mocks.syncOrder(path, options);
    if (path === '/store-orders/order-1') return options ? mocks.syncOrder(path, options) : mocks.getOrder();
    if (path === '/store-orders/order-1/contact') return mocks.linkContact(options);
    if (/^\/store-orders\/order-\d+\/status$/.test(path)) return mocks.updateStatus(options, path);
    throw new Error(`Rota inesperada: ${path}`);
  },
}));

import { StoreOrdersPage } from './store-orders-page';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  mocks.startConversation.mockResolvedValue({ id: 'conversation-1' });
  mocks.sendMessage.mockResolvedValue({ ok: true });
  mocks.createOrder.mockResolvedValue({ id: 'order-1' });
  mocks.listOrders.mockResolvedValue({ data: [], counts: {}, canViewUberDeliveries: true });
  mocks.getCards.mockResolvedValue({ statuses: ['PENDENTE_SEPARACAO', 'SEPARANDO', 'SEPARADO', 'EM_ROTA', 'OBSERVACAO', 'ENTREGUE'] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

async function fillManualOrder() {
  fireEvent.click(screen.getByRole('button', { name: 'Criar pedido manual' }));
  await screen.findByRole('option', { name: 'Loja' });
  fireEvent.change(screen.getByLabelText('Loja'), { target: { value: 'store-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Escolher contato' }));
  fireEvent.change(screen.getByLabelText('Texto do pedido'), { target: { value: '  Dois kits de limpeza  ' } });
}

it('filters orders using a store button with only its logo visible', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);

  const store = await screen.findByRole('button', { name: 'Filtrar por Loja' });
  expect(store.textContent).toBe('Logo');
  expect(store.getAttribute('aria-pressed')).toBe('false');

  fireEvent.click(store);
  expect(store.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?storeId=store-1'));

  const allStores = screen.getByRole('button', { name: 'Todas as lojas' });
  expect(allStores.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(allStores);
  expect(allStores.getAttribute('aria-pressed')).toBe('true');
});

it('opens and focuses the mobile search and clears its filter when closed', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);

  const toggle = screen.getByRole('button', { name: 'Buscar pedidos', expanded: false });
  const searchArea = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
  expect(toggle.classList.contains('md:hidden')).toBe(true);
  expect(searchArea?.classList.contains('hidden')).toBe(true);
  expect(searchArea?.classList.contains('md:block')).toBe(true);

  fireEvent.click(toggle);
  const input = screen.getByRole('textbox', { name: 'Buscar pedido ou cliente' });
  expect(searchArea?.classList.contains('hidden')).toBe(false);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: 'Ana' } });
  await waitFor(() => expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?search=Ana'));

  fireEvent.click(screen.getByRole('button', { name: 'Fechar busca', expanded: true }));
  expect(searchArea?.classList.contains('hidden')).toBe(true);
  expect(screen.getByRole('button', { name: 'Buscar pedidos', expanded: false })).toBe(toggle);

  fireEvent.click(toggle);
  const reopened = screen.getByRole<HTMLInputElement>('textbox', { name: 'Buscar pedido ou cliente' });
  expect(reopened.value).toBe('');
});

describe('Novo pedido manual', () => {
  it('shows the Entrega heading and opens the form from the floating action', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);

    expect(screen.getByRole('heading', { name: 'Entrega', level: 1 })).toBeTruthy();
    const trigger = screen.getByRole('button', { name: 'Criar pedido manual' });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Novo pedido manual' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('opens from the menu while already on deliveries and removes the URL parameter when closed', () => {
    function CurrentSearch() {
      return <output>{useLocation().search}</output>;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/entregas']}>
        <Link to="/entregas?novo=1">Novo pedido</Link>
        <CurrentSearch />
        <QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Novo pedido' }));
    expect(screen.getByRole('dialog', { name: 'Novo pedido manual' })).toBeTruthy();
    expect(screen.getByText('?novo=1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('?novo=1')).toBeNull();
  });

  it('creates the order without a WhatsApp connection or a customer message', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    await fillManualOrder();
    expect((await screen.findByRole('switch', { name: 'Entrega pela Uber' })).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('Enviar pelo WhatsApp')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Criar pedido' }));

    await waitFor(() => expect(mocks.createOrder).toHaveBeenCalledOnce());
    expect(mocks.createOrder).toHaveBeenCalledWith({
      method: 'POST',
      body: { requestId: expect.any(String), storeId: 'store-1', contactId: 'contact-1', orderText: 'Dois kits de limpeza', uberDelivery: false },
    });
    expect(mocks.useWhatsAppInstances).not.toHaveBeenCalled();
    expect(mocks.startConversation).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('reuses the request ID when the same order is retried', async () => {
    mocks.createOrder.mockRejectedValueOnce(new Error('Falha ao salvar'));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    await fillManualOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Criar pedido' }));
    await screen.findByText('Falha ao salvar');
    fireEvent.click(screen.getByRole('button', { name: 'Criar pedido' }));

    await waitFor(() => expect(mocks.createOrder).toHaveBeenCalledTimes(2));
    expect(mocks.createOrder.mock.calls[0][0]).toEqual(mocks.createOrder.mock.calls[1][0]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('uses a new request ID when the order and delivery type are edited after a failed save', async () => {
    mocks.createOrder.mockRejectedValueOnce(new Error('Falha ao salvar'));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    await fillManualOrder();
    fireEvent.click(screen.getByRole('button', { name: 'Criar pedido' }));
    await screen.findByText('Falha ao salvar');
    fireEvent.change(screen.getByLabelText('Texto do pedido'), { target: { value: 'Três kits de limpeza' } });
    fireEvent.click(await screen.findByRole('switch', { name: 'Entrega pela Uber' }));
    fireEvent.click(screen.getByRole('button', { name: 'Criar pedido' }));

    await waitFor(() => expect(mocks.createOrder).toHaveBeenCalledTimes(2));
    const [original, edited] = mocks.createOrder.mock.calls.map(([request]) => request.body);
    expect(edited.orderText).toBe('Três kits de limpeza');
    expect(edited.uberDelivery).toBe(true);
    expect(edited.requestId).not.toBe(original.requestId);
  });
});

describe('Vínculo do contato ao pedido', () => {
  it.each([
    ['QUEUED', 'Contato vinculado. Aviso na fila de envio pelo WhatsApp da loja.', 'status'],
    ['FAILED', 'Contato vinculado, mas o aviso não foi enviado.', 'alert'],
    ['SKIPPED', 'Contato vinculado. Os avisos são enviados nos status Separado e Em rota.', 'status'],
  ])('shows the %s notification result without losing the saved contact', async (status, message, role) => {
    const order = {
      id: 'order-1', externalOrderId: '123', customerName: 'Cliente teste', orderText: null,
      uberDelivery: false,
      status: status === 'SKIPPED' ? 'PENDENTE_SEPARACAO' : 'SEPARADO',
      approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
      deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
      store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: null,
    };
    mocks.listOrders.mockResolvedValue({ data: [order], counts: {}, canViewUberDeliveries: true });
    mocks.getOrder.mockResolvedValue({ ...order, items: null, totalAmount: null });
    mocks.linkContact.mockResolvedValue({
      ...order, uberDelivery: true, contact: { id: 'contact-1', name: 'Ana', address: null },
      contactNotification: { status, message },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Cliente teste/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Escolher contato' }));
    const uberSwitch = screen.getByRole('switch', { name: 'Entrega pela Uber' });
    expect(uberSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(uberSwitch);
    fireEvent.click(screen.getByRole('button', { name: 'Vincular' }));

    expect((await screen.findByRole(role)).textContent).toBe(message);
    expect(screen.getByRole('dialog').textContent).toContain('Ana');
    expect(screen.queryByRole('button', { name: 'Vincular' })).toBeNull();
    expect(within(screen.getByRole('dialog')).getByText('Entrega pela Uber')).toBeTruthy();
    expect(mocks.linkContact).toHaveBeenCalledExactlyOnceWith({ method: 'PATCH', body: { contactId: 'contact-1', uberDelivery: true } });
  });
});

it('edita uma quantidade pela peça e cor e exibe a exclusão confirmada pela loja', async () => {
  const base = {
    id: 'order-1', externalOrderId: '123', customerName: 'Cliente teste', orderText: null,
    status: 'SEPARANDO', approvedAt: '2026-11-05T12:00:00.000Z',
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: { id: 'contact-1', name: 'Cliente teste' },
  };
  let detail = { ...base, storeRevision: 0, totalAmount: '22', syncCommands: [] as unknown[], items: [
    { productCode: '42', colorCode: '1', description: 'Azul', quantity: '1', unitPrice: '10', lineTotal: '10' },
    { productCode: '42', colorCode: '2', description: 'Preta', quantity: '1', unitPrice: '12', lineTotal: '12' },
  ] };
  mocks.listOrders.mockResolvedValue({ data: [base], counts: {} });
  mocks.getOrder.mockImplementation(async () => detail);
  mocks.syncOrder.mockImplementation(async (_path: string, options: { method: string }) => {
    const cancel = options.method === 'DELETE';
    const command = { id: cancel ? 'cancel-1' : 'edit-1', kind: cancel ? 'CANCEL' : 'EDIT_QUANTITIES', error: null };
    detail = { ...detail, storeRevision: detail.storeRevision + 1, status: cancel ? 'EXCLUIDO' : base.status,
      syncCommands: [{ ...command, completedAt: '2026-11-05T12:01:00.000Z' }] };
    return { ...command, completedAt: null };
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /Cliente teste/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Editar quantidades' }));
  expect(document.activeElement).toBe(screen.getByRole('form', { name: 'Editar quantidades' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantidade de Azul' }), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Salvar quantidades' }));
  await screen.findByText('Quantidades e total atualizados nas duas telas.');
  expect(mocks.syncOrder).toHaveBeenCalledWith('/store-orders/order-1/items', {
    method: 'PATCH', body: { revision: 0, items: [{ productCode: '42', colorCode: '1', quantity: 3 }] },
  });

  fireEvent.click(screen.getByRole('button', { name: 'Excluir pedido' }));
  const confirmation = await screen.findByRole('dialog', { name: 'Excluir pedido?' });
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Excluir pedido' }));
  expect(await screen.findByText('Excluído', { exact: true })).toBeTruthy();
  expect(mocks.syncOrder).toHaveBeenCalledWith('/store-orders/order-1', { method: 'DELETE' });
});

describe('Aviso ao mudar o status do pedido', () => {
  it.each([
    ['QUEUED', 'Status atualizado. Aviso na fila de envio pelo WhatsApp da loja.', 'status'],
    ['FAILED', 'Status atualizado. O aviso não foi enviado: configure o WhatsApp da loja em Configurações > Lojas.', 'alert'],
  ])('keeps the updated order visible with the %s sending outcome', async (status, message, role) => {
    const order = {
      id: 'order-1', externalOrderId: '123', customerName: 'Ana', orderText: null,
      status: 'SEPARANDO', approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
      deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
      store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null },
      contact: { id: 'contact-1', name: 'Ana', address: null },
    };
    mocks.listOrders.mockResolvedValue({ data: [order], counts: {} });
    mocks.getOrder.mockResolvedValue({ ...order, items: null, totalAmount: null });
    mocks.updateStatus.mockResolvedValue({ ...order, status: 'SEPARADO', statusNotification: { status, message } });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Ana/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Separado' }));
    expect((await screen.findByRole(role)).textContent).toBe(message);
    expect(screen.getByRole('dialog').textContent).toContain('Separado');
    expect(screen.getByRole('button', { name: 'Em rota' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Separado' })).toBeNull();
    expect(mocks.updateStatus).toHaveBeenCalledExactlyOnceWith(
      { method: 'PATCH', body: { status: 'SEPARADO' } }, '/store-orders/order-1/status',
    );
  });
});

describe('Movimentação de pedidos em lote', () => {
  const baseOrder = {
    orderText: null, approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
    deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null },
  };
  const ana = { ...baseOrder, id: 'order-1', externalOrderId: '101', customerName: 'Ana',
    contact: { id: 'contact-1', name: 'Ana', address: null } };
  const bia = { ...baseOrder, id: 'order-2', externalOrderId: '102', customerName: 'Bia',
    contact: { id: 'contact-2', name: 'Bia', address: null } };
  const caio = { ...baseOrder, id: 'order-3', externalOrderId: '103', customerName: 'Caio',
    contact: { id: 'contact-3', name: 'Caio', address: null } };

  async function enterSelection(data: unknown[]) {
    mocks.listOrders.mockResolvedValue({ data, counts: {} });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'Selecionar pedidos', expanded: false });
    expect(toggle.closest('header')).toBe(screen.getByRole('heading', { name: 'Entrega', level: 1 }).closest('header'));
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Movimentação em lote' }));
  }

  it.each([
    ['SEPARANDO', 'SEPARADO', 'Separado'],
    ['SEPARADO', 'EM_ROTA', 'Em rota'],
  ])('uses the status endpoint for every selected order moving from %s to %s', async (before, status, label) => {
    mocks.updateStatus.mockResolvedValue({ status, statusNotification: { status: 'QUEUED' } });
    await enterSelection([{ ...ana, status: before }, { ...bia, status: before }, { ...caio, status: before }]);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ana/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Bia/ }));
    const destination = screen.getByRole('combobox', { name: 'Status de destino' });
    expect(within(destination).getByRole('option', { name: label })).toBeTruthy();
    fireEvent.change(destination, { target: { value: status } });
    fireEvent.click(screen.getByRole('button', { name: 'Mover pedidos' }));

    expect(await screen.findByText('Pedidos atualizados: 2 de 2. Avisos na fila: 2.')).toBeTruthy();
    expect(mocks.updateStatus.mock.calls).toEqual([
      [{ method: 'PATCH', body: { status } }, '/store-orders/order-1/status'],
      [{ method: 'PATCH', body: { status } }, '/store-orders/order-2/status'],
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('offers only statuses allowed for all checked orders', async () => {
    await enterSelection([{ ...ana, status: 'SEPARANDO' }, { ...bia, status: 'SEPARADO' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Selecionar todos da lista' }));
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);

    const destination = screen.getByRole('combobox', { name: 'Status de destino' });
    expect(within(destination).getAllByRole('option').map((option) => option.textContent)).toEqual(['Escolha o status', 'Observação']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Mover pedidos' }).disabled).toBe(true);
  });

  it('dismisses the floating success notice after five seconds', async () => {
    mocks.updateStatus.mockResolvedValue({ status: 'SEPARANDO', statusNotification: { status: 'SKIPPED' } });
    await enterSelection([{ ...ana, status: 'PENDENTE_SEPARACAO' }]);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ana/ }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status de destino' }), { target: { value: 'SEPARANDO' } });

    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Mover pedidos' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      const notice = screen.getByText('Pedidos atualizados: 1 de 1.');
      expect(notice.parentElement?.classList.contains('fixed')).toBe(true);

      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.queryByText('Pedidos atualizados: 1 de 1.')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Ver falhas do último lote' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports notification and update failures separately and retries only the unconfirmed order', async () => {
    mocks.updateStatus
      .mockResolvedValueOnce({ status: 'SEPARADO', statusNotification: { status: 'QUEUED' } })
      .mockResolvedValueOnce({ status: 'SEPARADO', statusNotification: { status: 'FAILED', message: 'O contato precisa ter um telefone cadastrado.' } })
      .mockRejectedValueOnce(new Error('O pedido foi alterado por outro usuário.'))
      .mockResolvedValueOnce({ status: 'SEPARADO', statusNotification: { status: 'QUEUED' } });
    await enterSelection([ana, bia, caio].map((order) => ({ ...order, status: 'SEPARANDO' })));
    fireEvent.click(screen.getByRole('button', { name: 'Selecionar todos da lista' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status de destino' }), { target: { value: 'SEPARADO' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mover pedidos' }));

    const summary = 'Pedidos atualizados: 2 de 3. Avisos na fila: 1. Falhas: 2.';
    expect(await screen.findByText(summary)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar confirmação' }));
    expect(screen.queryByText(summary)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ver falhas do último lote' }));
    const dialog = screen.getByRole('dialog', { name: 'Falhas do último lote' });
    const issues = within(dialog).getByRole('list', { name: 'Falhas na operação em lote' });
    expect(issues.textContent).toContain('Bia · Loja · #102');
    expect(issues.textContent).toContain('O contato precisa ter um telefone cadastrado.');
    expect(issues.textContent).toContain('Caio · Loja · #103');
    expect(issues.textContent).toContain('Atualização não confirmada.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fechar' }));
    expect(screen.getAllByRole('checkbox', { checked: true })).toEqual([screen.getByRole('checkbox', { name: /Caio/ })]);

    fireEvent.click(screen.getByRole('button', { name: 'Mover pedidos' }));
    expect(await screen.findByText('Pedidos atualizados: 1 de 1. Avisos na fila: 1.')).toBeTruthy();
    expect(mocks.updateStatus).toHaveBeenCalledTimes(4);
    expect(mocks.updateStatus).toHaveBeenLastCalledWith(
      { method: 'PATCH', body: { status: 'SEPARADO' } }, '/store-orders/order-3/status',
    );
  });
});

it('shows quantities, prices and the order total when opening an order', async () => {
  const order = {
    id: 'order-1', externalOrderId: '123', customerName: 'Ana', orderText: null,
    status: 'PENDENTE_SEPARACAO', approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
    deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: null,
  };
  mocks.listOrders.mockImplementation(async (path: string) => ({
    data: path.includes('status=SEPARANDO') ? [] : [order],
    counts: { PENDENTE_SEPARACAO: 1 },
  }));
  mocks.getOrder.mockResolvedValue({ ...order, items: [{ productCode: '42', description: 'Peça azul',
    quantity: '2.0000', unitPrice: '25.5000', lineTotal: '51.0000' }], totalAmount: '51.0000' });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
  expect((await screen.findByRole('button', { name: 'Pendente: 1 pedido' })).className).toContain('bg-amber-700');
  expect(screen.getByRole('button', { name: 'Separando: 0 pedidos' }).className).toContain('bg-orange-700');
  const separatingCard = screen.getByRole('button', { name: 'Separando: 0 pedidos' });
  fireEvent.click(separatingCard);
  expect(await screen.findByText('Nenhum pedido encontrado.')).toBeTruthy();
  expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?status=SEPARANDO');
  fireEvent.click(separatingCard);
  fireEvent.click(await screen.findByRole('button', { name: /Ana/ }));
  expect(screen.getByRole('button', { name: 'Separando' }).className).toContain('bg-orange-700');
  expect(screen.getByRole('button', { name: 'Observação' }).className).toContain('bg-rose-900');
  const mobileItems = await screen.findByRole('list', { name: 'Itens para separação' });
  expect(within(mobileItems).getByText('Peça azul')).toBeTruthy();
  expect(within(mobileItems).getByText('Código 42')).toBeTruthy();
  expect(within(mobileItems).getByText('2')).toBeTruthy();
  expect(within(mobileItems).getByText(/R\$\s*25,50/)).toBeTruthy();
  expect(within(mobileItems).getByText(/R\$\s*51,00/)).toBeTruthy();
  expect(screen.getByText('Total do pedido:').parentElement?.textContent).toMatch(/R\$\s*51,00/);
});

it('flags orders that are still waiting for separation after the reminder', async () => {
  const base = {
    customerName: 'Ana', orderText: null, approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
    deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: null,
  };
  mocks.listOrders.mockResolvedValue({ data: [
    { ...base, id: 'order-1', externalOrderId: '1', status: 'PENDENTE_SEPARACAO', separationReminderSentAt: '2026-11-05T12:31:00.000Z' },
    { ...base, id: 'order-2', externalOrderId: '2', customerName: 'Bia', status: 'SEPARADO', separationReminderSentAt: '2026-11-05T12:31:00.000Z' },
  ], counts: { PENDENTE_SEPARACAO: 1, SEPARADO: 1 } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
  expect(within(await screen.findByRole('button', { name: /Ana/ })).getByText('Atrasado')).toBeTruthy();
  expect(within(screen.getByRole('button', { name: /Bia/ })).queryByText('Atrasado')).toBeNull();
});

it('flags a customer notice that was not sent and lists the notice history in the detail', async () => {
  const order = {
    id: 'order-1', externalOrderId: '123', customerName: 'Ana', orderText: null, uberDelivery: false,
    status: 'EM_ROTA', approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: '2026-11-05T12:20:00.000Z',
    deliveryDueAt: null, deliveryConfirmationMode: 'MANUAL', deliveryConfirmationSource: null,
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: { id: 'contact-1', name: 'Ana', address: null },
    customerNoticeFailed: true,
  };
  const notice = { attempts: 1, nextAttemptAt: '2026-11-05T12:21:00.000Z', sentAt: null, reason: null };
  const time = (value: string) => new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(new Date(value));
  mocks.listOrders.mockResolvedValue({ data: [order, {
    ...order, id: 'order-2', externalOrderId: '124', customerName: 'Bia', contact: { id: 'contact-2', name: 'Bia', address: null },
    customerNoticeFailed: false,
  }], counts: { EM_ROTA: 2 } });
  mocks.getOrder.mockResolvedValue({ ...order, items: null, totalAmount: null, customerNotices: [
    { ...notice, id: 'notice-6', orderStatus: 'EM_ROTA', status: 'FAILED', attempts: 3, reason: 'O WhatsApp não respondeu após 3 tentativas.' },
    { ...notice, id: 'notice-5', orderStatus: 'EM_ROTA', status: 'PENDING', nextAttemptAt: '2026-11-05T12:22:00.000Z' },
    { ...notice, id: 'notice-4', orderStatus: 'EM_ROTA', status: 'PENDING', attempts: 0 },
    { ...notice, id: 'notice-3', orderStatus: 'EM_ROTA', status: 'PROCESSING' },
    { ...notice, id: 'notice-2', orderStatus: 'SEPARADO', status: 'SENT', sentAt: '2026-11-05T12:10:00.000Z' },
    { ...notice, id: 'notice-1', orderStatus: 'SEPARADO', status: 'DISCARDED', attempts: 0, reason: 'O contato do pedido mudou antes do envio.' },
  ] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);

  const card = await screen.findByRole('button', { name: /Ana/ });
  expect(within(card).getByText('Aviso não enviado')).toBeTruthy();
  expect(within(screen.getByRole('button', { name: /Bia/ })).queryByText('Aviso não enviado')).toBeNull();
  fireEvent.click(card);
  const notices = await screen.findByRole('region', { name: 'Avisos ao cliente' });
  expect(within(notices).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'Em rota · Não enviado. O WhatsApp não respondeu após 3 tentativas.',
    `Em rota · Nova tentativa às ${time('2026-11-05T12:22:00.000Z')}`,
    'Em rota · Na fila',
    'Em rota · Enviando',
    `Separado · Enviado às ${time('2026-11-05T12:10:00.000Z')}`,
    'Separado · Descartado. O contato do pedido mudou antes do envio.',
  ]);
});

it('shows delivered orders by tapping the header icon and pages through the history', async () => {
  mocks.getCards.mockResolvedValue({ statuses: ['PENDENTE_SEPARACAO', 'ENTREGUE'] });
  const order = {
    id: 'order-1', externalOrderId: '123', customerName: 'Ana', orderText: null,
    status: 'SEPARANDO', approvedAt: '2026-11-05T12:00:00.000Z', enteredRouteAt: null,
    deliveryDueAt: null, deliveryConfirmationMode: null, deliveryConfirmationSource: null,
    store: { id: 'store-1', name: 'Loja', logoUpdatedAt: null }, contact: null,
  };
  mocks.listOrders.mockImplementation(async (path: string) => {
    const params = new URLSearchParams(path.split('?')[1]);
    const delivered = params.get('status') === 'ENTREGUE';
    const older = params.get('page') === '2';
    const filtered = params.has('storeId') || params.has('search');
    return {
      data: delivered
        ? [{ ...order, id: older ? 'order-3' : 'order-2', customerName: older ? 'Clara' : 'Bia', status: 'ENTREGUE' }]
        : [order],
      counts: { SEPARANDO: 1, ENTREGUE: filtered ? 1 : 201 },
      meta: { totalPages: delivered && !filtered ? 2 : 1 },
    };
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={queryClient}><StoreOrdersPage /></QueryClientProvider></MemoryRouter>);
  expect(await screen.findByRole('button', { name: /Ana/ })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Separando: 1 pedido' })).toBeNull());
  const delivered = screen.getByRole('button', { name: 'Pedidos entregues: 201', pressed: false });
  expect(delivered.nextElementSibling).toBe(screen.getByRole('button', { name: 'Buscar pedidos' }));
  expect(screen.queryByRole('button', { name: /Bia/ })).toBeNull();

  fireEvent.click(delivered);
  expect(await screen.findByRole('button', { name: /Bia/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Ana/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Selecionar pedidos' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Pedidos entregues: 201', pressed: true })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Próxima' }));
  expect(await screen.findByRole('button', { name: /Clara/ })).toBeTruthy();
  expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?status=ENTREGUE&page=2');

  fireEvent.click(screen.getByRole('button', { name: 'Filtrar por Loja' }));
  expect(await screen.findByRole('button', { name: 'Pedidos entregues: 1', pressed: true })).toBeTruthy();
  expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?storeId=store-1&status=ENTREGUE');

  fireEvent.click(screen.getByRole('button', { name: 'Buscar pedidos' }));
  fireEvent.change(screen.getByPlaceholderText('Buscar pedido ou cliente'), { target: { value: 'Bia' } });
  await waitFor(() => expect(mocks.listOrders).toHaveBeenCalledWith('/store-orders?storeId=store-1&search=Bia&status=ENTREGUE'));

  fireEvent.click(screen.getByRole('button', { name: 'Voltar aos pedidos em andamento' }));
  expect(await screen.findByRole('button', { name: /Ana/ })).toBeTruthy();
});
