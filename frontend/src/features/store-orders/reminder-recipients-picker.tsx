import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronsUpDown, X } from 'lucide-react';
import { UserAvatar } from '@/components/common/user-avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { apiRequest } from '@/lib/api-client';

const MAX_RECIPIENTS = 20;
const PAGE_SIZE = 50;

interface ReminderContact {
  name: string;
  phone: string;
  avatarUrl: string | null;
}

interface Props {
  storeId: string;
  instanceId: string | null;
  recipients: string[];
  pending: boolean;
  saved: boolean;
  onSave: (recipients: string[]) => void;
}

function normalizeName(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR');
}

export function ReminderRecipientsPicker({ storeId, instanceId, recipients, pending, saved, onSave }: Props) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState(recipients);
  const contacts = useQuery({
    queryKey: ['store-orders', 'reminder-contacts', storeId, instanceId],
    queryFn: () => apiRequest<ReminderContact[]>(`/store-orders/stores/${storeId}/reminder-contacts`),
    enabled: Boolean(instanceId) && (open || recipients.length > 0),
    staleTime: 60_000,
    retry: false,
  });

  const searchName = normalizeName(search.trim());
  const searchPhone = /^[\d+().\s-]+$/.test(search) ? search.replace(/\D/g, '') : '';
  const matches = (contacts.data ?? []).filter((contact) => !searchName ||
    normalizeName(contact.name).includes(searchName) || (searchPhone && contact.phone.includes(searchPhone)));
  const contactsByPhone = new Map(contacts.data?.map((contact) => [contact.phone, contact]));
  const changed = selected.join(',') !== recipients.join(',');
  const pickerId = `recipients-${storeId}`;
  const remove = (phone: string) => setSelected((current) => current.filter((recipient) => recipient !== phone));

  return (
    <form className="min-w-0 space-y-2 sm:col-span-2" onSubmit={(event) => {
      event.preventDefault();
      if (pending || !changed) return;
      setOpen(false);
      onSave(selected);
    }}>
      <Label htmlFor={pickerId}>Destinatários do lembrete por WhatsApp</Label>
      <div>
        <Popover open={open} onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          setSearch('');
          setLimit(PAGE_SIZE);
        }}>
          <PopoverTrigger asChild>
            <Button id={pickerId} type="button" variant="outline" className="w-full justify-between font-normal sm:max-w-sm"
              aria-describedby={`${pickerId}-help`} disabled={pending || !instanceId}>
              <span className="truncate">Escolher contatos</span>
              <ChevronsUpDown className="text-muted-foreground" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="Agenda do WhatsApp da loja"
            className="max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] overflow-y-auto p-2">
            <Input aria-label="Buscar na agenda do WhatsApp" placeholder="Buscar por nome ou telefone" value={search}
              onChange={(event) => { setSearch(event.target.value); setLimit(PAGE_SIZE); }} />
            {contacts.isPending ? (
              <p role="status" className="p-3 text-sm text-muted-foreground">Carregando a agenda…</p>
            ) : contacts.isError ? (
              <div className="space-y-2 p-2 text-sm">
                <p role="alert" className="text-danger">{contacts.error.message}</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void contacts.refetch()} disabled={contacts.isFetching}>Tentar novamente</Button>
              </div>
            ) : matches.length === 0 ? (
              <p className="p-3 text-sm text-muted-foreground">{searchName ? 'Nenhum contato encontrado.' : 'A agenda do WhatsApp está vazia.'}</p>
            ) : (
              <ul aria-label="Contatos da agenda" className="mt-1 max-h-64 overflow-y-auto scrollbar-thin">
                {matches.slice(0, limit).map(({ name, phone, avatarUrl }) => {
                  const checked = selected.includes(phone);
                  return (
                    <li key={phone}>
                      <label className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-2 hover:bg-surface-hover">
                        <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={checked}
                          disabled={pending || (!checked && selected.length >= MAX_RECIPIENTS)}
                          onChange={() => checked ? remove(phone) : setSelected((current) => [...current, phone])} />
                        <span aria-hidden="true"><UserAvatar name={name} src={avatarUrl} /></span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium">{name === phone ? `+${phone}` : name}</span>
                          {name !== phone && <span className="block truncate text-xs text-muted-foreground">+{phone}</span>}
                        </span>
                      </label>
                    </li>
                  );
                })}
                {matches.length > limit && <li className="px-2 py-1"><Button type="button" variant="ghost" size="sm" onClick={() => setLimit((current) => current + PAGE_SIZE)}>Mostrar mais contatos</Button></li>}
              </ul>
            )}
          </PopoverContent>
        </Popover>
      </div>
      <p id={`${pickerId}-help`} className="text-xs text-muted-foreground">
        {instanceId ? 'Selecione até 20 contatos da agenda. Ao trocar o WhatsApp da loja, escolha os destinatários novamente.' : 'Vincule um WhatsApp à loja para acessar a agenda.'}
      </p>
      {selected.length > 0 && (
        <ul aria-label="Destinatários selecionados" className="flex flex-wrap gap-2">
          {selected.map((phone) => {
            const contact = contactsByPhone.get(phone);
            const name = contact?.name;
            const label = name && name !== phone ? name : `+${phone}`;
            return (
              <li key={phone} className="flex max-w-full items-center gap-1.5 rounded-full bg-muted py-0.5 pl-0.5 pr-1 text-xs">
                <span aria-hidden="true"><UserAvatar name={label} src={contact?.avatarUrl} className="size-6" /></span>
                <span className="min-w-0 truncate">{label}</span>
                <button type="button" aria-label={`Remover ${label}`} className="rounded-full p-1 hover:bg-surface-hover" onClick={() => remove(phone)} disabled={pending}>
                  <X className="size-3" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="outline" size="sm" disabled={pending || !changed}>Salvar destinatários</Button>
        {saved && !changed && <p role="status" className="text-xs text-muted-foreground">Destinatários salvos.</p>}
      </div>
    </form>
  );
}
