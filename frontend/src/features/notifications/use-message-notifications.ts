import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { playNotificationSound, primeNotificationSound } from '@/lib/notification-sound';
import { attendanceKeys, useUnreadCount } from '@/features/attendance/queries';
import { syncConversationMute, useConversationMutes, type ConversationMuteUpdate } from '@/features/attendance/conversation-mutes';
import { useEnabledModules } from '@/features/modules/queries';
import { useNotificationStore } from '@/stores/notification-store';
import { useRealtime } from '@/providers/use-realtime';
import { MODULE_KEYS } from '@/types/modules';
import type { ConversationMute } from '@/types/attendance';

const BASE_TITLE = 'OrderUp CRM';
const ATTENDANCE_PATH = '/atendimento/conversas';

interface MessageCreatedPayload {
  conversationId?: string;
  messageId?: string;
  direction?: 'INBOUND' | 'OUTBOUND';
}

/**
 * Keeps the browser tab badge and the notification sound in sync with inbound
 * messages, everywhere in the app (not only on the attendance screen). The tab
 * counter is read from the persisted server state, never from local storage.
 */
export function useMessageNotifications(): void {
  const { socket } = useRealtime();
  const location = useLocation();
  const queryClient = useQueryClient();

  const tabBadgeEnabled = useNotificationStore((state) => state.tabBadgeEnabled);
  const soundEnabled = useNotificationStore((state) => state.soundEnabled);
  const attendanceEnabled = useEnabledModules().data?.includes(MODULE_KEYS.ATTENDANCE) === true;
  const { queryKey: mutesKey } = useConversationMutes(attendanceEnabled);
  const unread = useUnreadCount(attendanceEnabled);
  const unreadCount = attendanceEnabled ? unread.data?.total ?? 0 : 0;

  const onAttendance = location.pathname === ATTENDANCE_PATH;
  const activeConversationId = new URLSearchParams(location.search).get('conversation');

  useEffect(() => {
    document.title =
      tabBadgeEnabled && unreadCount > 0 ? `(${unreadCount}) ${BASE_TITLE}` : BASE_TITLE;
    return () => {
      document.title = BASE_TITLE;
    };
  }, [tabBadgeEnabled, unreadCount]);

  useEffect(() => {
    const prime = (): void => primeNotificationSound();
    window.addEventListener('pointerdown', prime, { once: true });
    window.addEventListener('keydown', prime, { once: true });
    return () => {
      window.removeEventListener('pointerdown', prime);
      window.removeEventListener('keydown', prime);
    };
  }, []);

  useEffect(() => {
    if (!socket || !attendanceEnabled) {
      return;
    }

    const refreshUnread = (): void => {
      void queryClient.invalidateQueries({ queryKey: attendanceKeys.unreadCount });
    };

    const handleMessage = (payload: MessageCreatedPayload): void => {
      if (payload?.direction !== 'INBOUND' || !payload.conversationId) {
        return;
      }
      refreshUnread();
      const isOpen = onAttendance && activeConversationId === payload.conversationId;
      if (isOpen) {
        return;
      }

      const mutes = queryClient.getQueryData<ConversationMute[]>(mutesKey);
      const muted = mutes?.some((entry) =>
        entry.conversationId === payload.conversationId &&
        (entry.mutedUntil === null || Date.parse(entry.mutedUntil) > Date.now()));
      if (soundEnabled && mutes && !muted) {
        playNotificationSound();
      }
    };

    const handleMuteUpdate = (payload: ConversationMuteUpdate): void => {
      if (payload?.tenantId === mutesKey[1]) {
        syncConversationMute(queryClient, mutesKey, payload.conversationId, payload.mute);
      }
    };
    const refreshMutes = (): void => {
      void queryClient.invalidateQueries({ queryKey: mutesKey, exact: true });
    };

    socket.on('message.created', handleMessage);
    socket.on('conversation.updated', refreshUnread);
    socket.on('conversation.mute-updated', handleMuteUpdate);
    socket.on('connect', refreshMutes);
    return () => {
      socket.off('message.created', handleMessage);
      socket.off('conversation.updated', refreshUnread);
      socket.off('conversation.mute-updated', handleMuteUpdate);
      socket.off('connect', refreshMutes);
    };
  }, [socket, attendanceEnabled, onAttendance, activeConversationId, soundEnabled, queryClient, mutesKey]);
}
