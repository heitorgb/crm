import { cn } from '@/lib/utils';

export function HistorySyncProgress({ progress }: { progress: number | null }) {
  return (
    <div className="mt-1.5 flex w-full items-center gap-2">
      <div
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label="Progresso da sincronização do histórico"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress ?? undefined}
      >
        <div
          className={cn(
            'h-full rounded-full',
            progress === null
              ? 'w-1/3 bg-info/70 motion-safe:animate-pulse'
              : 'bg-info motion-safe:transition-[width] motion-safe:duration-500',
          )}
          style={progress === null ? undefined : { width: `${progress}%` }}
        />
      </div>
      {progress !== null && (
        <span className="shrink-0 text-xs font-medium tabular-nums text-info">{progress}%</span>
      )}
    </div>
  );
}
