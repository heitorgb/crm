import { AlertTriangle, CheckCircle2, Loader2, QrCode, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import type { WhatsAppConnectionTicket, WhatsAppHistorySync, WhatsAppInstance } from '@/types/whatsapp';
import { HistorySyncProgress } from './history-sync-progress';
import { useWhatsAppInstanceStatus } from './queries';

interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  instance: WhatsAppInstance | null;
  historySync?: WhatsAppHistorySync;
  ticket: WhatsAppConnectionTicket | null;
  regenerating: boolean;
  onRegenerate: () => void;
}

const historySyncMessage = {
  IDLE: 'Aguardando o início da sincronização das mensagens…',
  SYNCING: 'Sincronizando mensagens…',
  COMPLETED: 'Sincronização das mensagens concluída.',
  FAILED: 'Não foi possível confirmar a sincronização das mensagens.',
} satisfies Record<WhatsAppHistorySync['status'], string>;

export function ConnectDialog({
  open,
  onOpenChange,
  instance,
  historySync,
  ticket,
  regenerating,
  onRegenerate,
}: ConnectDialogProps) {
  const statusQuery = useWhatsAppInstanceStatus(instance?.id, open);
  const status = statusQuery.data?.status ?? ticket?.status;
  const reason = statusQuery.data?.reason ?? null;
  const connected = status === 'CONNECTED';
  const refused = status === 'ERROR';
  const expired = status === 'DISCONNECTED' && !statusQuery.isFetching;
  const qrCode = ticket?.qrCodeBase64 ?? null;
  const pairingCode = ticket?.pairingCode ?? ticket?.code ?? null;
  const sync = historySync ?? instance?.historySync;
  const previousResult =
    ticket?.status === 'CONNECTING' &&
    (sync?.status === 'COMPLETED' || sync?.status === 'FAILED') &&
    sync.status === instance?.historySync?.status &&
    sync.updatedAt === instance.historySync.updatedAt;
  const syncStatus = previousResult ? 'IDLE' : (sync?.status ?? 'IDLE');
  const syncPending = syncStatus === 'IDLE' || syncStatus === 'SYNCING';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Conectar {instance?.name ?? 'WhatsApp'}</DialogTitle>
          <DialogDescription>
            {connected
              ? 'Esta instância já pode receber e enviar mensagens.'
              : 'Abra o WhatsApp no celular, vá em Aparelhos conectados e leia o QR code.'}
          </DialogDescription>
        </DialogHeader>

        {connected ? (
          <div role="status" className="flex flex-col items-center gap-2 py-4 text-center">
            <CheckCircle2 className="size-10 text-success" aria-hidden />
            <p className="text-sm font-medium text-foreground">WhatsApp conectado com sucesso.</p>
            <div className="mt-2 w-full space-y-2 rounded-md border border-border px-3 py-3 text-left">
              <p className="text-sm font-medium text-foreground">{historySyncMessage[syncStatus]}</p>
              {syncPending && (
                <>
                  <HistorySyncProgress progress={syncStatus === 'SYNCING' ? (sync?.progress ?? null) : null} />
                  <p className="text-xs text-muted-foreground">
                    As mensagens sincronizadas aparecem aos poucos no Atendimento. Você pode fechar esta janela.
                  </p>
                </>
              )}
            </div>
          </div>
        ) : refused ? (
          <div className="flex flex-col items-center gap-2 py-6 text-center">
            <AlertTriangle className="size-10 text-danger" aria-hidden />
            <p className="text-sm font-medium text-foreground">
              Não foi possível concluir a conexão.
            </p>
            <p className="text-xs text-muted-foreground">
              {reason === 428 || reason === 500
                ? 'O limite de QR codes desta tentativa foi atingido. Gere um novo QR code para tentar novamente.'
                : 'A Evolution API recusou a sessão. Gere um novo QR code para tentar novamente.'}
            </p>
          </div>
        ) : expired && (qrCode || pairingCode) ? (
          <div className="flex flex-col items-center gap-2 py-6 text-center">
            <AlertTriangle className="size-10 text-warning" aria-hidden />
            <p className="text-sm font-medium text-foreground">O QR code expirou.</p>
            <p className="text-xs text-muted-foreground">
              A tentativa de conexão foi encerrada. Gere um novo QR code e escaneie novamente.
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4 py-2">
            {qrCode ? (
              <img
                key={ticket?.updatedAt ?? ticket?.code ?? qrCode}
                src={qrCode}
                alt="QR code de conexão do WhatsApp"
                className="size-56 rounded-md border border-border bg-white p-2"
              />
            ) : pairingCode ? (
              <div className="w-full space-y-2 rounded-md border border-border p-4 text-center">
                <QrCode className="mx-auto size-5 text-muted-foreground" aria-hidden />
                <p className="text-xs text-muted-foreground">Código de pareamento</p>
                <p className="font-mono text-lg font-semibold tracking-widest text-foreground">
                  {pairingCode}
                </p>
              </div>
            ) : (
              <Skeleton className="size-56" />
            )}

            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {statusQuery.isFetching ? <Loader2 className="size-3.5 animate-spin" /> : null}
              Aguardando conexão…
            </div>
            {ticket?.updatedAt ? (
              <p className="text-xs text-muted-foreground">
                O código é renovado automaticamente enquanto esta janela estiver aberta.
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Fechar
          </Button>
          {!connected ? (
            <Button onClick={onRegenerate} disabled={regenerating}>
              {regenerating ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              Gerar novo QR
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
