// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, WhatsAppInstance } from '@/types/attendance';
import { ConversationList } from './conversation-list';

vi.mock('./sender-avatar', () => ({
  SenderAvatar: () => null,
}));

const conversation: Conversation = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'OPEN',
  subject: null,
  isGroup: false,
  groupName: null,
  avatarUrl: null,
  isPinned: false,
  isArchived: false,
  unreadCount: 0,
  whatsappInstanceId: '22222222-2222-4222-8222-222222222222',
  instanceName: 'Comercial',
  externalContactId: '5511999999999@s.whatsapp.net',
  contactId: null,
  contactName: 'Ana',
  contactPhone: '5511999999999',
  customerId: null,
  customerName: null,
  lastMessageAt: null,
  lastMessage: null,
  createdAt: '2026-10-20T12:00:00.000Z',
  updatedAt: '2026-10-20T12:00:00.000Z',
};

const instances: WhatsAppInstance[] = [];

function renderList(overrides: Partial<ComponentProps<typeof ConversationList>> = {}) {
  const props: ComponentProps<typeof ConversationList> = {
    conversations: [],
    activeId: null,
    onSelect: vi.fn(),
    isPending: false,
    isError: false,
    onRetry: vi.fn(),
    search: '',
    onSearchChange: vi.fn(),
    status: 'ALL',
    onStatusChange: vi.fn(),
    instanceId: 'ALL',
    onInstanceChange: vi.fn(),
    instances,
    storeId: 'ALL',
    stores: [],
    storesPending: false,
    storesError: false,
    onRetryStores: vi.fn(),
    onStoreChange: vi.fn(),
    onTogglePin: vi.fn(),
    pinPendingId: null,
    archived: false,
    onArchivedChange: vi.fn(),
    onToggleArchive: vi.fn(),
    archivePendingId: null,
    onDelete: vi.fn(),
    deletePendingId: null,
    onEditTags: vi.fn(),
    ...overrides,
  };

  const result = render(
    <MemoryRouter>
      <ConversationList {...props} />
    </MemoryRouter>,
  );

  return { ...result, props };
}

afterEach(cleanup);

describe('ConversationList audio preview', () => {
  it.each([false, true])('identifies an audio message in a conversation, group=%s', (isGroup) => {
    const item: Conversation = {
      ...conversation, isGroup, groupName: isGroup ? 'Equipe' : null,
      lastMessage: { type: 'AUDIO', content: null, direction: 'INBOUND', senderName: isGroup ? 'Ana' : null,
        occurredAt: '2026-10-20T12:00:00.000Z' },
    };
    renderList({ conversations: [item] });
    expect(screen.getByText(isGroup ? 'Ana: Áudio' : 'Áudio')).toBeTruthy();
    expect(screen.queryByText('Mídia')).toBeNull();
  });
});

describe('ConversationList toolbar', () => {
  it('shows search on demand and keeps it and the archive button outside the scrolling list', () => {
    const { container } = renderList();

    expect(screen.queryByRole('textbox', { name: 'Buscar conversa' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Buscar conversas' }));
    const search = screen.getByRole('textbox', { name: 'Buscar conversa' });
    const scrollArea = container.querySelector('.overflow-y-auto');
    expect(document.activeElement).toBe(search);
    expect(scrollArea?.contains(screen.getByRole('button', { name: 'Arquivadas' }))).toBe(false);
    expect(scrollArea?.contains(search)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Fechar busca' }));
    expect(screen.queryByRole('textbox', { name: 'Buscar conversa' })).toBeNull();
  });

  it('switches between inbox and archived conversations repeatedly', () => {
    const onArchivedChange = vi.fn();
    const { rerender, props } = renderList({ onArchivedChange });

    fireEvent.click(screen.getByRole('button', { name: 'Arquivadas', pressed: false }));
    expect(onArchivedChange).toHaveBeenLastCalledWith(true);

    rerender(
      <MemoryRouter>
        <ConversationList {...props} archived />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Arquivadas' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Arquivadas', pressed: true }));
    expect(onArchivedChange).toHaveBeenLastCalledWith(false);
  });

  it('selects and clears a store from the filters popover', () => {
    const onStoreChange = vi.fn();
    const store = { id: 'store-1', name: 'Loja A', whatsappInstanceId: conversation.whatsappInstanceId };
    const { rerender, props } = renderList({ stores: [store], onStoreChange });

    fireEvent.click(screen.getByRole('button', { name: 'Filtrar por loja' }));
    expect(screen.getByRole('button', { name: 'Todas as lojas', pressed: true })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Filtrar por WhatsApp' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Filtrar por status' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Loja A' }));
    expect(onStoreChange).toHaveBeenLastCalledWith(store.id);
    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(
      <MemoryRouter>
        <ConversationList {...props} storeId={store.id} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('link', { name: 'Conectar WhatsApp' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filtrar por loja: Loja A' }));
    expect(screen.getByRole('button', { name: 'Loja A', pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Todas as lojas' }));
    expect(onStoreChange).toHaveBeenLastCalledWith('ALL');
  });

  it('keeps search and conversation selection working with the compact toolbar', () => {
    const onSearchChange = vi.fn();
    const onSelect = vi.fn();
    renderList({
      conversations: [conversation],
      search: 'ana',
      onSearchChange,
      onSelect,
    });

    const searchInput = screen.getByRole('textbox', { name: 'Buscar conversa' });
    expect((searchInput as HTMLInputElement).value).toBe('ana');

    fireEvent.change(searchInput, { target: { value: 'cliente' } });
    expect(onSearchChange).toHaveBeenCalledWith('cliente');

    fireEvent.click(screen.getByRole('button', { name: 'Limpar busca' }));
    expect(onSearchChange).toHaveBeenLastCalledWith('');

    const conversationName = screen.getByText('Ana');
    fireEvent.touchStart(conversationName, {
      touches: [{ identifier: 1, clientX: 120, clientY: 140 }],
    });
    fireEvent.touchEnd(conversationName, {
      changedTouches: [{ identifier: 1, clientX: 120, clientY: 140 }],
      touches: [],
    });
    fireEvent.click(conversationName);
    expect(onSelect).toHaveBeenCalledWith(conversation.id);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('opens a conversation on the first click without requiring a prior touch', () => {
    const onSelect = vi.fn();
    renderList({ conversations: [conversation], onSelect });

    fireEvent.click(screen.getByText('Ana'));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(conversation.id);
  });
});

describe('ConversationList delivery status', () => {
  const lastMessage = (
    direction: 'INBOUND' | 'OUTBOUND',
    status: 'SENT' | 'DELIVERED' | 'READ' | 'RECEIVED',
  ): Conversation => ({
    ...conversation,
    lastMessageAt: '2026-10-20T12:00:00.000Z',
    lastMessage: {
      content: 'Pci a03 core',
      direction,
      status,
      senderName: null,
      occurredAt: '2026-10-20T12:00:00.000Z',
    },
  });

  it.each([
    ['SENT', 'Enviada'],
    ['DELIVERED', 'Entregue'],
    ['READ', 'Lida'],
  ] as const)('shows the %s tick before the preview of an outbound message', (status, label) => {
    renderList({ conversations: [lastMessage('OUTBOUND', status)] });

    const tick = screen.getByRole('img', { name: label });
    const preview = screen.getByText('Pci a03 core');
    expect(tick.parentElement).toBe(preview.parentElement);
    expect(tick.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not show ticks for inbound messages', () => {
    renderList({ conversations: [lastMessage('INBOUND', 'RECEIVED')] });

    expect(screen.getByText('Pci a03 core')).toBeTruthy();
    expect(screen.queryByRole('img', { name: /Enviada|Entregue|Lida/ })).toBeNull();
  });
});
