import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { ConversationMuteDuration } from '@/types/attendance';

const durations: { value: ConversationMuteDuration; label: string }[] = [
  { value: 'EIGHT_HOURS', label: '8 horas' },
  { value: 'ONE_WEEK', label: '1 semana' },
  { value: 'ALWAYS', label: 'Sempre' },
];

interface ConversationMuteDialogProps {
  name: string;
  pending: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: (duration: ConversationMuteDuration) => void;
}

export function ConversationMuteDialog({ name, pending, error, onCancel, onConfirm }: ConversationMuteDialogProps) {
  const [duration, setDuration] = useState<ConversationMuteDuration>('EIGHT_HOURS');
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onCancel(); }}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-sm">
        <DialogHeader className="pr-8">
          <DialogTitle>Silenciar conversa</DialogTitle>
          <DialogDescription>Pausa o som e as notificações do app para {name} na sua conta.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!pending) onConfirm(duration); }}>
          <fieldset className="space-y-1.5" disabled={pending}>
            <legend className="sr-only">Duração do silêncio</legend>
            {durations.map(({ value, label }) => (
              <label key={value} className="flex min-h-10 cursor-pointer items-center gap-3 rounded-md border px-3 text-sm has-[:checked]:border-primary/40 has-[:checked]:bg-primary/5">
                <input
                  type="radio"
                  name="mute-duration"
                  value={value}
                  checked={duration === value}
                  onChange={() => setDuration(value)}
                  className="size-4 accent-primary"
                />
                {label}
              </label>
            ))}
          </fieldset>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? 'Salvando…' : 'Silenciar'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
