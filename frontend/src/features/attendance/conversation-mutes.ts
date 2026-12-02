import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth-store';
import type { ConversationMute, ConversationMuteDuration } from '@/types/attendance';
import { attendanceService } from './services/attendance-service';

type MuteQueryKey = readonly ['conversation-mutes', string | undefined, string | undefined];

export interface ConversationMuteUpdate {
  tenantId: string;
  conversationId: string;
  mute: ConversationMute | null;
}

function useMuteQueryKey(): MuteQueryKey {
  const tenantId = useAuthStore((state) => state.session?.tenant.id);
  const membershipId = useAuthStore((state) => state.session?.membershipId);
  return useMemo(() => ['conversation-mutes', tenantId, membershipId] as const, [tenantId, membershipId]);
}

export function useConversationMutes(enabled = true) {
  const queryKey = useMuteQueryKey();
  const query = useQuery({
    queryKey,
    queryFn: attendanceService.listMutes,
    enabled: enabled && Boolean(queryKey[1] && queryKey[2]),
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) => {
      const next = state.data?.reduce((earliest, mute) =>
        mute.mutedUntil ? Math.min(earliest, Date.parse(mute.mutedUntil)) : earliest, Infinity) ?? Infinity;
      return Number.isFinite(next) ? Math.max(1_000, next - Date.now()) : false;
    },
  });
  return { mutes: query.data, queryKey };
}

export function syncConversationMute(
  client: QueryClient,
  queryKey: MuteQueryKey,
  conversationId: string,
  mute: ConversationMute | null,
): void {
  void client.cancelQueries({ queryKey, exact: true });
  client.setQueryData<ConversationMute[]>(queryKey, (current) => {
    if (!current) return current;
    const remaining = current.filter((entry) => entry.conversationId !== conversationId);
    return mute ? [...remaining, mute] : remaining;
  });
  void client.invalidateQueries({ queryKey, exact: true });
}

export function useSetConversationMute() {
  const client = useQueryClient();
  const queryKey = useMuteQueryKey();
  return useMutation({
    mutationFn: async ({ id, duration }: { id: string; duration: ConversationMuteDuration | null }) => {
      if (duration === null) {
        await attendanceService.unmute(id);
        return { queryKey, mute: null };
      }
      return { queryKey, mute: await attendanceService.mute(id, duration) };
    },
    onSuccess: (result, { id }) => syncConversationMute(client, result.queryKey, id, result.mute),
  });
}
