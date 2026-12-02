import type { Prisma } from '@prisma/client';

export const CONVERSATION_MUTE_DURATIONS = {
  EIGHT_HOURS: 8 * 60 * 60 * 1_000,
  ONE_WEEK: 7 * 24 * 60 * 60 * 1_000,
  ALWAYS: null,
} as const;

export type ConversationMuteDuration = keyof typeof CONVERSATION_MUTE_DURATIONS;

export function activeConversationMuteFilter(now = new Date()): Prisma.ConversationMuteWhereInput {
  return { OR: [{ mutedUntil: null }, { mutedUntil: { gt: now } }] };
}
