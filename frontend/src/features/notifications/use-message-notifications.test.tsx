// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import type { ConversationMute } from '@/types/attendance';
import { useMessageNotifications } from './use-message-notifications';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    handlers,
    play: vi.fn(),
    socket: {
      on: (event: string, handler: (payload: unknown) => void) => { handlers.set(event, handler); },
      off: (event: string) => { handlers.delete(event); },
    },
  };
});

vi.mock('@/providers/use-realtime', () => ({ useRealtime: () => ({ socket: mocks.socket }) }));
vi.mock('@/features/modules/queries', () => ({ useEnabledModules: () => ({ data: ['attendance'] }) }));
vi.mock('@/features/attendance/queries', () => ({
  useUnreadCount: () => ({ data: { total: 3 } }),
  attendanceKeys: { unreadCount: ['attendance', 'unread-count'] },
}));
vi.mock('@/features/attendance/services/attendance-service', () => ({
  attendanceService: { listMutes: () => new Promise(() => undefined) },
}));
vi.mock('@/lib/notification-sound', () => ({ playNotificationSound: mocks.play, primeNotificationSound: vi.fn() }));

afterEach(() => {
  cleanup();
  useAuthStore.getState().clearSession();
  vi.clearAllMocks();
});

it('skips sound for active mutes while preserving unread counts and honoring realtime changes', () => {
  useAuthStore.getState().setSession({
    accessToken: 'test', tokenType: 'Bearer', expiresIn: 3600, expiresAt: Date.now() + 3_600_000,
    tenant: { id: 'test-tenant', name: 'Loja teste' }, role: 'USER', membershipId: 'test-membership',
    user: { id: 'test-user', name: 'Ana', email: 'ana@example.test', avatarUrl: null },
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  queryClient.setQueryData<ConversationMute[]>(['conversation-mutes', 'test-tenant', 'test-membership'], [
    { conversationId: 'muted', mutedUntil: null },
    { conversationId: 'expired', mutedUntil: new Date(Date.now() - 5_000).toISOString() },
  ]);
  function Probe() {
    useMessageNotifications();
    return null;
  }
  render(<QueryClientProvider client={queryClient}><MemoryRouter><Probe /></MemoryRouter></QueryClientProvider>);
  const receiveMessage = (conversationId: string) => {
    act(() => mocks.handlers.get('message.created')?.({ conversationId, direction: 'INBOUND' }));
  };
  expect(document.title).toBe('(3) OrderUp CRM');
  receiveMessage('muted');
  expect(mocks.play).not.toHaveBeenCalled();
  receiveMessage('expired');
  expect(mocks.play).toHaveBeenCalledOnce();

  act(() => mocks.handlers.get('conversation.mute-updated')?.({
    tenantId: 'test-tenant', conversationId: 'muted', mute: null,
  }));
  receiveMessage('muted');
  expect(mocks.play).toHaveBeenCalledTimes(2);
});
