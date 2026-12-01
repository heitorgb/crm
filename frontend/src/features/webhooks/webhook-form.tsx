import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { FormField } from '@/components/common/form-field';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useWhatsAppInstances } from '@/features/whatsapp/queries';
import { ApiError } from '@/lib/api-client';
import type { WebhookIntegration, WebhookIntegrationWithSecret } from '@/types/webhooks';
import { useCreateWebhook, useUpdateWebhook, useWebhookGroups } from './queries';

const MAX_GROUPS = 20;

interface WebhookFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  webhook?: WebhookIntegration | null;
  onCreatedWithSecret: (webhook: WebhookIntegrationWithSecret) => void;
}

export function WebhookForm({ open, onOpenChange, webhook, onCreatedWithSecret }: WebhookFormProps) {
  const instances = useWhatsAppInstances({ perPage: 100, active: true });
  const createWebhook = useCreateWebhook();
  const updateWebhook = useUpdateWebhook();

  const [name, setName] = useState(webhook?.name ?? '');
  const [whatsappInstanceId, setWhatsappInstanceId] = useState(
    webhook?.whatsappInstanceId ?? '',
  );
  const [groupJids, setGroupJids] = useState(() => webhook?.groups.map((group) => group.groupJid) ?? []);
  const [groupSearch, setGroupSearch] = useState('');
  const [active, setActive] = useState(webhook?.active ?? true);
  const [error, setError] = useState<string | null>(null);

  const groups = useWebhookGroups(whatsappInstanceId || undefined);
  const pending = createWebhook.isPending || updateWebhook.isPending;

  const instanceOptions = (instances.data?.data ?? []).filter(
    (instance) =>
      instance.status === 'CONNECTED' || instance.id === webhook?.whatsappInstanceId,
  );

  const groupOptions = new Map(groups.data?.map((group) => [group.jid, group.name]) ?? []);
  if (webhook?.whatsappInstanceId === whatsappInstanceId) {
    for (const group of webhook.groups) {
      if (!groupOptions.has(group.groupJid)) groupOptions.set(group.groupJid, group.groupName);
    }
  }
  const search = groupSearch.trim().toLocaleLowerCase('pt-BR');
  const visibleGroups = [...groupOptions].filter(
    ([jid, groupName]) => jid.includes(search) || groupName?.toLocaleLowerCase('pt-BR').includes(search),
  );

  const handleInstanceChange = (value: string): void => {
    setWhatsappInstanceId(value);
    setGroupJids([]);
    setGroupSearch('');
  };

  const toggleGroup = (jid: string, checked: boolean): void => {
    setGroupJids((current) => checked
      ? [...current, jid]
      : current.filter((selectedJid) => selectedJid !== jid));
  };

  const handleSubmit = async (): Promise<void> => {
    setError(null);
    if (name.trim().length === 0) {
      setError('Informe um nome para a integração.');
      return;
    }
    if (!whatsappInstanceId) {
      setError('Selecione a instância do WhatsApp remetente.');
      return;
    }
    if (groupJids.length === 0) {
      setError('Selecione pelo menos um grupo destinatário.');
      return;
    }

    try {
      if (webhook) {
        await updateWebhook.mutateAsync({
          id: webhook.id,
          input: {
            name: name.trim(),
            whatsappInstanceId,
            groupJids,
            active,
          },
        });
        onOpenChange(false);
      } else {
        const created = await createWebhook.mutateAsync({
          name: name.trim(),
          whatsappInstanceId,
          groupJids,
          active,
        });
        onOpenChange(false);
        onCreatedWithSecret(created);
      }
    } catch (requestError) {
      setError(
        requestError instanceof ApiError
          ? requestError.message
          : 'Não foi possível salvar a integração.',
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{webhook ? 'Editar integração' : 'Nova integração de webhook'}</DialogTitle>
        </DialogHeader>

        <div className="grid gap-4">
          <FormField id="webhook-name" label="Nome" required>
            <Input
              id="webhook-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Ex.: Notificações do sistema"
            />
          </FormField>

          <FormField
            id="webhook-instance"
            label="Instância do WhatsApp"
            required
            description="Somente instâncias conectadas podem listar grupos."
          >
            <Select value={whatsappInstanceId} onValueChange={handleInstanceChange}>
              <SelectTrigger id="webhook-instance">
                <SelectValue placeholder="Selecione a instância" />
              </SelectTrigger>
              <SelectContent>
                {instanceOptions.map((instance) => (
                  <SelectItem key={instance.id} value={instance.id}>
                    {instance.name} · {instance.instanceName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>

          <fieldset className="min-w-0 space-y-2" disabled={!whatsappInstanceId || pending}>
            <legend className="text-[13px] font-medium">Grupos destinatários</legend>
            {whatsappInstanceId && groupOptions.size > 0 ? (
              <>
                <div className="flex items-center gap-2">
                  <Input
                    aria-label="Buscar grupos"
                    placeholder="Buscar por nome ou ID"
                    value={groupSearch}
                    onChange={(event) => setGroupSearch(event.target.value)}
                  />
                  <span role="status" className="shrink-0 text-xs text-muted-foreground">
                    {groupJids.length} de {MAX_GROUPS} selecionados
                  </span>
                </div>
                <div className="max-h-44 overflow-y-auto overscroll-contain rounded-md border border-border p-1 scrollbar-thin">
                  {visibleGroups.map(([jid, groupName]) => {
                    const checked = groupJids.includes(jid);
                    return (
                      <Label key={jid} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-2 hover:bg-surface-hover">
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-primary"
                          checked={checked}
                          disabled={!checked && groupJids.length >= MAX_GROUPS}
                          onChange={(event) => toggleGroup(jid, event.target.checked)}
                        />
                        <span className="min-w-0 break-words">{groupName ?? jid}</span>
                      </Label>
                    );
                  })}
                  {visibleGroups.length === 0 && (
                    <p className="p-2 text-xs text-muted-foreground">Nenhum grupo encontrado.</p>
                  )}
                </div>
              </>
            ) : null}
            {!whatsappInstanceId ? (
              <p className="text-xs text-muted-foreground">Selecione uma instância para ver os grupos.</p>
            ) : groups.isPending ? (
              <p role="status" className="text-xs text-muted-foreground">Carregando grupos…</p>
            ) : groups.isError ? (
              <p role="alert" className="text-xs text-danger">Não foi possível listar os grupos desta instância.</p>
            ) : groupOptions.size === 0 ? (
              <p className="text-xs text-muted-foreground">Nenhum grupo disponível nesta instância.</p>
            ) : null}
          </fieldset>

          <div className="flex items-center justify-between rounded-md border border-border p-3">
            <div>
              <p className="text-sm font-medium">Integração ativa</p>
              <p className="text-xs text-muted-foreground">
                Integrações inativas recusam novas execuções externas.
              </p>
            </div>
            <Switch checked={active} onCheckedChange={setActive} />
          </div>

          {error ? <p className="text-xs font-medium text-danger">{error}</p> : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            Cancelar
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" /> : null}
            Salvar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
