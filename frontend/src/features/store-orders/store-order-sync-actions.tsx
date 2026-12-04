import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ConfirmDialog } from '@/components/common/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiRequest } from '@/lib/api-client';
import { focusAndReveal } from '@/lib/focus-and-reveal';

export type StoreOrderSyncCommand = {
  id: string;
  kind: 'REFRESH' | 'EDIT_QUANTITIES' | 'CANCEL';
  completedAt: string | null;
  error: string | null;
};

type Item = { productCode: string; colorCode?: string | null; description: string; quantity: string };
type Draft = { revision: number; quantities: string[] };
type Action = { kind: 'REFRESH' } | { kind: 'CANCEL' } | {
  kind: 'EDIT_QUANTITIES';
  revision: number;
  items: { productCode: string; colorCode: string | null; quantity: number }[];
};

const results: Record<StoreOrderSyncCommand['kind'], string> = {
  REFRESH: 'Itens carregados do sistema de pedidos.',
  EDIT_QUANTITIES: 'Quantidades e total atualizados nas duas telas.',
  CANCEL: 'Pedido excluído no sistema de pedidos e no CRM.',
};

const errors: Record<string, string> = {
  ORDER_NOT_FOUND: 'A loja não encontrou este pedido.',
  ORDER_NOT_EDITABLE: 'O estado do pedido na loja impede essa operação.',
  ITEM_NOT_FOUND: 'A loja não encontrou um dos itens do pedido.',
  AMBIGUOUS_ITEMS: 'Há itens repetidos com o mesmo código e cor. Confira o pedido na loja.',
  INVALID_ITEMS: 'A loja rejeitou as quantidades informadas.',
  INSUFFICIENT_STOCK: 'O estoque da loja é insuficiente para as quantidades informadas.',
  REVISION_CONFLICT: 'O pedido mudou na loja. Confira as quantidades atualizadas antes de editar novamente.',
};

export function StoreOrderSyncActions({ id, revision, items, latest, excluded, onQueued }: {
  id: string;
  revision: number | null;
  items: Item[] | null;
  latest?: StoreOrderSyncCommand;
  excluded: boolean;
  onQueued: (command: StoreOrderSyncCommand) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const mutation = useMutation({
    mutationFn: (action: Action) => {
      const path = `/store-orders/${id}`;
      if (action.kind === 'CANCEL') return apiRequest<StoreOrderSyncCommand>(path, { method: 'DELETE' });
      if (action.kind === 'REFRESH') return apiRequest<StoreOrderSyncCommand>(`${path}/refresh-items`, { method: 'POST' });
      return apiRequest<StoreOrderSyncCommand>(`${path}/items`, {
        method: 'PATCH', body: { revision: action.revision, items: action.items },
      });
    },
    onSuccess: (command) => {
      setDraft(null);
      setConfirmCancel(false);
      onQueued(command);
    },
  });
  const pending = latest?.completedAt === null || mutation.isPending;
  const editable = revision !== null && Boolean(items?.length) && items?.every((item) => item.colorCode !== undefined);
  const outdated = draft !== null && draft.revision !== revision;

  return <div className="space-y-3 rounded-md border p-3">
    {latest && (latest.completedAt === null
      ? <p role="status" className="text-muted-foreground">Aguardando confirmação da loja…</p>
      : latest.error
        ? <p role="alert" className="text-danger">{errors[latest.error] ?? 'A loja não confirmou a operação.'}</p>
        : <p role="status" className="text-muted-foreground">{results[latest.kind]}</p>)}
    {mutation.error && <p role="alert" className="text-danger">{mutation.error.message}</p>}
    {!excluded && (!draft ? <div className="flex flex-wrap gap-2">
      {editable
        ? <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => {
            if (revision !== null && items) setDraft({ revision, quantities: items.map((item) => String(Number(item.quantity))) });
          }}>Editar quantidades</Button>
        : <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => mutation.mutate({ kind: 'REFRESH' })}>Carregar itens da loja</Button>}
      <Button type="button" size="sm" variant="outline" className="text-danger" disabled={pending} onClick={() => setConfirmCancel(true)}>Excluir pedido</Button>
    </div> : <form ref={focusAndReveal} tabIndex={-1} aria-label="Editar quantidades" className="scroll-mt-3 space-y-2" onSubmit={(event) => {
      event.preventDefault();
      if (pending || outdated || !items) return;
      const updates = items.flatMap((item, index) => {
        const quantity = Number(draft.quantities[index]);
        return quantity === Number(item.quantity) ? [] : [{
          productCode: item.productCode, colorCode: item.colorCode ?? null, quantity,
        }];
      });
      if (updates.length) mutation.mutate({ kind: 'EDIT_QUANTITIES', revision: draft.revision, items: updates });
      else setDraft(null);
    }}>
      <h3 className="font-semibold">Editar quantidades</h3>
      {outdated ? <p role="alert" className="text-warning">Os itens mudaram na loja. Abra a edição novamente.</p>
        : items?.map((item, index) => <label key={`${item.productCode}-${item.colorCode}-${index}`} className="flex items-center justify-between gap-3">
          <span>{item.description}</span>
          <Input type="number" aria-label={`Quantidade de ${item.description}`} min={0} max={2147483647} required
            className="w-24 shrink-0" disabled={pending} value={draft.quantities[index]}
            onChange={(event) => setDraft({ ...draft, quantities: draft.quantities.map((value, position) => position === index ? event.target.value : value) })}
          />
        </label>)}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={mutation.isPending} onClick={() => setDraft(null)}>Cancelar edição</Button>
        <Button type="submit" size="sm" disabled={pending || outdated}>Salvar quantidades</Button>
      </div>
    </form>)}
    <ConfirmDialog open={confirmCancel && !excluded} onOpenChange={setConfirmCancel} title="Excluir pedido?"
      className="w-[calc(100vw-1.5rem)]"
      description="A loja vai cancelar o pedido e aplicar a regra de devolução ao estoque."
      confirmLabel="Excluir pedido" destructive loading={mutation.isPending}
      onConfirm={() => mutation.mutate({ kind: 'CANCEL' })} />
  </div>;
}
