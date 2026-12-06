import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import type { AuthSession } from '@/types/auth';

const mocks = vi.hoisted(() => ({ io: vi.fn(), refreshSession: vi.fn() }));

vi.mock('socket.io-client', () => ({ io: mocks.io }));
vi.mock('./session-refresh', async (importOriginal) => ({
  ...await importOriginal<typeof import('./session-refresh')>(),
  refreshSession: mocks.refreshSession,
}));

import { realtimeStore } from './realtime-store';

function createSocket() {
  const listeners = new Map<string, () => void>();
  return {
    disconnect: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
    emitEvent: (event: string) => listeners.get(event)?.(),
  };
}

const session: AuthSession = {
  accessToken: 'current-token', tokenType: 'Bearer', expiresIn: 900, expiresAt: 0,
  user: { id: 'user-1', name: 'Ana', email: 'ana@example.com', avatarUrl: null },
  tenant: { id: 'tenant-1', name: 'Empresa' }, membershipId: 'member-1', role: 'USER',
};

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().setSession({ ...session, expiresAt: Date.now() + 900_000 });
  mocks.refreshSession.mockResolvedValue('refreshed');
});

afterEach(() => {
  realtimeStore.disconnect();
  useAuthStore.getState().clearSession();
});

describe('realtime session recovery', () => {
  it('preserves a valid session across immediate connection failures and reconnection', () => {
    const socket = createSocket();
    mocks.io.mockReturnValue(socket);
    realtimeStore.connect(session.accessToken);

    socket.emitEvent('disconnect');
    socket.emitEvent('connect_error');
    socket.emitEvent('connect_error');

    expect(realtimeStore.getConnected()).toBe(false);
    expect(mocks.refreshSession).not.toHaveBeenCalled();
    expect(useAuthStore.getState().status).toBe('authenticated');

    socket.emitEvent('connect');
    expect(realtimeStore.getConnected()).toBe(true);
  });

  it('refreshes a session whose access token expired while the browser was in the background', () => {
    const socket = createSocket();
    mocks.io.mockReturnValue(socket);
    useAuthStore.getState().setSession({ ...session, expiresAt: Date.now() - 1000 });
    realtimeStore.connect(session.accessToken);

    socket.emitEvent('connect_error');

    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
  });

  it('ignores late events from a socket replaced after a new access token was issued', () => {
    const previous = createSocket();
    const current = createSocket();
    mocks.io.mockReturnValueOnce(previous).mockReturnValueOnce(current);
    realtimeStore.connect(session.accessToken);
    useAuthStore.getState().setSession({ ...session, accessToken: 'new-token', expiresAt: Date.now() - 1000 });
    realtimeStore.connect('new-token');

    previous.emitEvent('disconnect');
    previous.emitEvent('connect_error');

    expect(mocks.refreshSession).not.toHaveBeenCalled();
    expect(realtimeStore.getConnected()).toBe(true);
  });

  it('ignores connection errors after logout', () => {
    const socket = createSocket();
    mocks.io.mockReturnValue(socket);
    realtimeStore.connect(session.accessToken);
    useAuthStore.getState().clearSession();
    realtimeStore.disconnect();

    socket.emitEvent('connect_error');

    expect(mocks.refreshSession).not.toHaveBeenCalled();
    expect(useAuthStore.getState().session).toBeNull();
  });
});
