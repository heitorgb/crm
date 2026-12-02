import { IsIn } from 'class-validator';
import { CONVERSATION_MUTE_DURATIONS, type ConversationMuteDuration } from '../conversation-mute.js';

export class ConversationMuteDto {
  @IsIn(Object.keys(CONVERSATION_MUTE_DURATIONS))
  duration!: ConversationMuteDuration;
}
