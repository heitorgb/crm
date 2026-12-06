import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Clock3, ListChecks, MapPin, Plus, Search, Square, SquareCheck, TriangleAlert, X } from 'lucide-react';
import { ContactPicker } from '@/features/contacts/contact-picker';
import { ApiError, apiRequest } from '@/lib/api-client';
import { focusAndReveal } from '@/lib/focus-and-reveal';
import { SearchInput } from '@/components/common/search-input';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useRealtime } from '@/providers/use-realtime';
import { useAuthStore } from '@/stores/auth-store';
import { StoreLogo } from './store-logo';
import { StoreOrderSyncActions, type StoreOrderSyncCommand } from './store-order-sync-actions';

type Status = 'PENDENTE_SEPARACAO' | 'SEPARANDO' | 'SEPARADO' | 'EM_ROTA' | 'OBSERVACAO' | 'ENTREGUE' | 'EXCLUIDO';
type Store = { id: string; name: string; logoUpdatedAt: string | null };
type ManualOrderRequest = { requestId: string; storeId: string; contactId: string; orderText: string; uberDelivery: boolean };
type NoticeOutcome = { status: 'QUEUED' | 'FAILED' | 'SKIPPED'; message: string };
type Order = {
  id: string; externalOrderId: string; customerName: string | null; orderText: string | null;
  status: Status; approvedAt: string; enteredRouteAt: string | null;
  uberDelivery: boolean;
  deliveryDueAt: string | null; deliveryConfirmationMode: 'AUTOMATIC' | 'MANUAL' | null;
  deliveryConfirmationSource: 'AUTOMATIC' | 'MANUAL' | null;
  separationReminderSentAt?: string | null;
  customerNoticeFailed?: boolean;
  contactNotification?: NoticeOutcome;
  statusNotification?: NoticeOutcome;
  store: { id: string; name: string; logoUpdatedAt: string | null }; contact: { id: string; name: string; address: string | null } | null;
};
const isSeparationLate = (order: Order) =>
  Boolean(order.separationReminderSentAt) && (order.status === 'PENDENTE_SEPARACAO' || order.status === 'SEPARANDO');
type OrderItem = { productCode: string; colorCode?: string | null; description: string; quantity: string; unitPrice: string; lineTotal: string };
type CustomerNotice = {
  id: string; orderStatus: Status; status: 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'DISCARDED';
  attempts: number; nextAttemptAt: string; sentAt: string | null; reason: string | null;
};
type OrderDetail = Order & {
  items: OrderItem[] | null; totalAmount: string | null; storeRevision: number | null; syncCommands: StoreOrderSyncCommand[];
  customerNotices?: CustomerNotice[];
};
type OrdersResult = {
  data: Order[];
  counts: Partial<Record<Status, number>>;
  meta: { totalPages: number };
  canViewUberDeliveries: boolean;
};
type BulkMoveResult = { order: Order } & ({ error: string } | { notification: Order['statusNotification'] });
const MAX_PARALLEL_STATUS_UPDATES = 4;
const BULK_MOVE_NOTICE_MS = 5_000;
const moneyFormatter = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 4 });
const quantityFormatter = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 4 });
const money = (value: string | number) => moneyFormatter.format(Number(value));
const quantity = (value: string) => quantityFormatter.format(Number(value));

function orderCustomerName(order: Order) {
  return order.contact?.name ?? order.customerName ?? `Pedido ${order.externalOrderId}`;
}

function UberDeliverySwitch({ id, checked, onCheckedChange, disabled }: {
  id: string; checked: boolean; onCheckedChange: (checked: boolean) => void; disabled: boolean;
}) {
  return <div className="flex items-center gap-3">
    <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
    <Label htmlFor={id} className="cursor-pointer">Entrega pela Uber</Label>
  </div>;
}

function updateOrderStatus(id: string, status: Status) {
  return apiRequest<Order>(`/store-orders/${id}/status`, { method: 'PATCH', body: { status } });
}

function BulkMoveFeedback({ results }: { results: BulkMoveResult[] }) {
  const [noticeVisible, setNoticeVisible] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setNoticeVisible(false), BULK_MOVE_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const updatedCount = results.filter((result) => !('error' in result)).length;
  const queuedCount = results.filter((result) => 'notification' in result && result.notification?.status === 'QUEUED').length;
  const issues = results.flatMap((result) => {
    if ('error' in result) return [{ order: result.order, message: `Atualização não confirmada. ${result.error}` }];
    if (result.notification?.status === 'FAILED') return [{ order: result.order, message: result.notification.message }];
    return [];
  });

  return <>
    {noticeVisible && (
      <div className="fixed bottom-[calc(4.5rem+max(0.5rem,env(safe-area-inset-bottom,0px)))] left-[max(1rem,env(safe-area-inset-left,0px))] right-[calc(5.5rem+env(safe-area-inset-right,0px))] z-40 flex items-center justify-between gap-2 rounded-lg border bg-card p-2 pl-3 text-sm shadow-lg md:bottom-6 md:left-auto md:right-24 md:w-max md:max-w-sm">
        <p role="status">
          Pedidos atualizados: {updatedCount} de {results.length}.
          {queuedCount > 0 && ` Avisos na fila: ${queuedCount}.`}
          {issues.length > 0 && ` Falhas: ${issues.length}.`}
        </p>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-9 shrink-0"
          aria-label="Fechar confirmação"
          onClick={() => setNoticeVisible(false)}
        >
          <X />
        </Button>
      </div>
    )}
    {issues.length > 0 && (
      <Dialog>
        <DialogTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-11 shrink-0 text-warning md:size-9"
            aria-label="Ver falhas do último lote"
            title="Ver falhas do último lote"
          >
            <TriangleAlert />
          </Button>
        </DialogTrigger>
        <DialogContent aria-describedby={undefined} className="w-[calc(100%-2rem)]">
          <DialogHeader><DialogTitle>Falhas do último lote</DialogTitle></DialogHeader>
          <ul aria-label="Falhas na operação em lote" className="max-h-[50dvh] space-y-2 overflow-y-auto pr-2 text-sm">
            {issues.map(({ order, message }) => <li key={order.id}>
              <strong>{orderCustomerName(order)} · {order.store.name}{!order.externalOrderId.startsWith('manual:') && ` · #${order.externalOrderId}`}</strong>
              <span className="block text-muted-foreground">{message}</span>
            </li>)}
          </ul>
        </DialogContent>
      </Dialog>
    )}
  </>;
}

function OrderItems({ items, totalAmount }: { items: OrderItem[]; totalAmount: string | null }) {
  return <div className="space-y-3">
    <h3 className="font-semibold">Itens para separação</h3>
    <div role="list" aria-label="Itens para separação" className="space-y-2 sm:hidden">
      {items.map((item, index) => <div role="listitem" key={`${item.productCode}-${index}`} className="space-y-3 rounded-lg border p-3">
        <div className="min-w-0">
          <p className="break-words font-medium">{item.description}</p>
          <p className="text-xs text-muted-foreground">Código {item.productCode}</p>
        </div>
        <div className="grid grid-cols-2 gap-3 border-t pt-3">
          <div><p className="text-xs text-muted-foreground">Quantidade</p><p className="text-2xl font-bold leading-tight text-primary">{quantity(item.quantity)}</p></div>
          <div><p className="text-xs text-muted-foreground">Valor unitário</p><p className="text-base font-bold tabular-nums">{money(item.unitPrice)}</p></div>
        </div>
        <div className="flex items-center justify-between gap-2 border-t pt-2">
          <span className="text-xs text-muted-foreground">Total do item</span>
          <span className="text-lg font-bold tabular-nums text-primary">{money(item.lineTotal)}</span>
        </div>
      </div>)}
    </div>
    <div className="hidden overflow-x-auto rounded-md border sm:block">
      <table className="w-full min-w-[520px] text-left text-sm">
        <thead className="bg-muted/50"><tr>
          <th className="p-2">Item</th><th className="p-2 text-right">Qtde</th>
          <th className="p-2 text-right">Unitário</th><th className="p-2 text-right">Total</th>
        </tr></thead>
        <tbody>{items.map((item, index) => <tr key={`${item.productCode}-${index}`} className="border-t">
          <td className="p-2"><span className="font-medium">{item.description}</span><span className="block text-xs text-muted-foreground">Código {item.productCode}</span></td>
          <td className="p-2 text-right font-bold tabular-nums">{quantity(item.quantity)}</td>
          <td className="p-2 text-right font-semibold tabular-nums">{money(item.unitPrice)}</td>
          <td className="p-2 text-right font-bold tabular-nums">{money(item.lineTotal)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p className="flex items-center justify-between gap-3 rounded-md bg-muted/50 px-3 py-3 font-semibold sm:justify-end">
      <span>Total do pedido:</span>
      <span className="text-lg tabular-nums text-primary">{money(totalAmount ?? items.reduce((sum, item) => sum + Number(item.lineTotal), 0))}</span>
    </p>
  </div>;
}

const labels: Record<Status, string> = {
  PENDENTE_SEPARACAO: 'Pendente', SEPARANDO: 'Separando', SEPARADO: 'Separado',
  EM_ROTA: 'Em rota', OBSERVACAO: 'Observação', ENTREGUE: 'Entregue', EXCLUIDO: 'Excluído',
};
const statusBackground: Record<Status, string> = {
  PENDENTE_SEPARACAO: 'bg-amber-700', SEPARANDO: 'bg-orange-700', SEPARADO: 'bg-blue-800',
  EM_ROTA: 'bg-emerald-800', OBSERVACAO: 'bg-rose-900', ENTREGUE: 'bg-slate-700', EXCLUIDO: 'bg-red-800',
};
const next: Record<Status, Status[]> = {
  PENDENTE_SEPARACAO: ['SEPARANDO', 'OBSERVACAO'], SEPARANDO: ['SEPARADO', 'OBSERVACAO'],
  SEPARADO: ['EM_ROTA', 'OBSERVACAO'], EM_ROTA: ['ENTREGUE', 'OBSERVACAO'],
  OBSERVACAO: ['PENDENTE_SEPARACAO', 'SEPARANDO', 'SEPARADO', 'EM_ROTA'], ENTREGUE: [], EXCLUIDO: [],
};
const groups = [
  { key: 'pending', label: labels.PENDENTE_SEPARACAO, status: 'PENDENTE_SEPARACAO' },
  { key: 'separating', label: 'Separando', status: 'SEPARANDO' },
  { key: 'separated', label: 'Separados', status: 'SEPARADO' },
  { key: 'route', label: 'Em rota', status: 'EM_ROTA' },
  { key: 'observation', label: 'Observação', status: 'OBSERVACAO' },
] as const;
const noticeTimeFormatter = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const noticeTime = (value: string) => noticeTimeFormatter.format(new Date(value));

function customerNoticeState(notice: CustomerNotice) {
  if (notice.status === 'PENDING') return notice.attempts > 0 ? `Nova tentativa às ${noticeTime(notice.nextAttemptAt)}` : 'Na fila';
  if (notice.status === 'PROCESSING') return 'Enviando';
  if (notice.status === 'SENT') return notice.sentAt ? `Enviado às ${noticeTime(notice.sentAt)}` : 'Enviado';
  return notice.status === 'FAILED' ? 'Não enviado' : 'Descartado';
}

function CustomerNotices({ notices }: { notices: CustomerNotice[] }) {
  return <section aria-label="Avisos ao cliente" className="space-y-2">
    <h3 className="font-semibold">Avisos ao cliente</h3>
    <ul className="space-y-1">
      {notices.map((notice) => <li key={notice.id} className="text-muted-foreground">
        <span className="font-medium text-foreground">{labels[notice.orderStatus]}</span>
        {' · '}
        <span className={notice.status === 'FAILED' ? 'font-medium text-warning' : undefined}>{customerNoticeState(notice)}</span>
        {notice.reason ? `. ${notice.reason}` : null}
      </li>)}
    </ul>
  </section>;
}

export function StoreOrdersPage() {
  const queryClient = useQueryClient();
  const { socket } = useRealtime();
  const tenantId = useAuthStore((state) => state.session?.tenant.id);
  const [searchParams, setSearchParams] = useSearchParams();
  const manualOpen = searchParams.get('novo') === '1';
  const [storeId, setStoreId] = useState('all');
  const [filter, setFilter] = useState({ group: 'all', page: 1 });
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const showSearch = searchOpen || Boolean(search);
  const searchButtonLabel = showSearch ? 'Fechar busca' : 'Buscar pedidos';
  const [selected, setSelected] = useState<Order | null>(null);
  const [bulkSelection, setBulkSelection] = useState<Set<string> | null>(null);
  const [bulkStatus, setBulkStatus] = useState<Status | ''>('');
  const [formStoreId, setFormStoreId] = useState('');
  const [contactId, setContactId] = useState('');
  const [manualUberDelivery, setManualUberDelivery] = useState(false);
  const [orderText, setOrderText] = useState('');
  const lastManualRequest = useRef<ManualOrderRequest | null>(null);
  const [error, setError] = useState('');
  const stores = useQuery({ queryKey: ['store-orders', 'stores'], queryFn: () => apiRequest<Store[]>('/store-orders/stores') });
  const cards = useQuery({
    queryKey: ['store-orders', 'cards', tenantId],
    queryFn: () => apiRequest<{ statuses: Status[] }>('/store-orders/cards'),
    refetchInterval: 30_000,
  });
  const visibleGroups = cards.data ? groups.filter((item) => cards.data.statuses.includes(item.status)) : groups;
  const selectedGroup = visibleGroups.find((item) => item.key === filter.group);
  const showingDelivered = filter.group === 'delivered';
  const activeGroup = showingDelivered ? 'delivered' : selectedGroup?.key ?? 'all';
  const status = showingDelivered ? 'ENTREGUE' : selectedGroup?.status;
  const page = filter.group === activeGroup ? filter.page : 1;
  const orders = useQuery({
    queryKey: ['store-orders', 'list', tenantId, storeId, search, status, page],
    queryFn: () => apiRequest<OrdersResult>(`/store-orders?${new URLSearchParams({
      ...(storeId !== 'all' ? { storeId } : {}), ...(search ? { search } : {}),
      ...(status ? { status } : {}), ...(page > 1 ? { page: String(page) } : {}),
    })}`),
    placeholderData: (previous, query) => {
      const [, , previousTenant, previousStore, previousSearch] = query?.queryKey ?? [];
      return previousTenant === tenantId && previousStore === storeId && previousSearch === search
        ? previous
        : undefined;
    },
    refetchInterval: 30_000,
  });
  const detail = useQuery({
    queryKey: ['store-orders', 'detail', selected?.id],
    queryFn: () => apiRequest<OrderDetail>(`/store-orders/${selected!.id}`),
    enabled: selected !== null,
    retry: (failureCount, cause) => !(cause instanceof ApiError && cause.status === 404) && failureCount < 3,
    refetchInterval: (query) => query.state.data?.syncCommands?.[0]?.completedAt === null ? 3_000 : 30_000,
  });
  const selectedStatus = detail.data?.status === 'EXCLUIDO' ? 'EXCLUIDO' : selected?.status;
  const canViewUberDeliveries = orders.data?.canViewUberDeliveries === true;
  const orderUnavailable = (detail.error instanceof ApiError && detail.error.status === 404)
    || (orders.data?.canViewUberDeliveries === false && selected?.uberDelivery);
  function setManualOpen(open: boolean) {
    setSearchParams((params) => {
      if (open) {
        params.set('novo', '1');
      } else {
        params.delete('novo');
      }
      return params;
    }, { replace: !open });
  }

  useEffect(() => {
    if (selectedStatus === 'EXCLUIDO') void queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
  }, [selectedStatus, queryClient]);

  useEffect(() => {
    if (!socket) return;
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'detail'] });
    };
    socket.on('store-order.updated', refresh);
    socket.on('connect', refresh);
    const refreshCards = () => { void queryClient.invalidateQueries({ queryKey: ['store-orders', 'cards'] }); };
    socket.on('store-order.cards-updated', refreshCards);
    return () => {
      socket.off('store-order.updated', refresh);
      socket.off('connect', refresh);
      socket.off('store-order.cards-updated', refreshCards);
    };
  }, [socket, queryClient]);
  const create = useMutation({
    mutationFn: (body: ManualOrderRequest) => apiRequest('/store-orders/manual', { method: 'POST', body }),
    onSuccess: () => {
      setFormStoreId(''); setContactId(''); setOrderText(''); setManualUberDelivery(false); setError('');
      lastManualRequest.current = null;
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
    },
    onError: (cause: Error) => setError(cause.message),
  });
  const trimmedOrderText = orderText.trim();
  const canCreateOrder = Boolean(formStoreId && contactId && trimmedOrderText) && !create.isPending;
  const move = useMutation({
    mutationFn: ({ id, status }: { id: string; status: Status }) => updateOrderStatus(id, status),
    onSuccess: async (updated) => {
      setSelected((current) => current?.id === updated.id
        ? updated.statusNotification?.status === 'SKIPPED' ? null : updated
        : current);
      setError('');
      await queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'detail'] });
      void queryClient.invalidateQueries({ queryKey: ['attendance'] });
    },
    onError: (cause: Error) => setError(cause.message),
  });
  const bulkMove = useMutation({
    mutationFn: async ({ orders, status }: { orders: Order[]; status: Status }) => {
      const results: BulkMoveResult[] = [];
      for (let index = 0; index < orders.length; index += MAX_PARALLEL_STATUS_UPDATES) {
        const batch = orders.slice(index, index + MAX_PARALLEL_STATUS_UPDATES);
        const outcomes = await Promise.all(batch.map(async (order): Promise<BulkMoveResult> => {
          try {
            const updated = await updateOrderStatus(order.id, status);
            return { order, notification: updated.statusNotification };
          } catch (cause) {
            return { order, error: cause instanceof Error ? cause.message : 'Falha ao atualizar o pedido.' };
          }
        }));
        results.push(...outcomes);
      }
      return results;
    },
    onSuccess: async (results) => {
      const failedIds = new Set(results.filter((result) => 'error' in result).map(({ order }) => order.id));
      setBulkSelection((current) => !current || failedIds.size === 0 ? null : failedIds);
      await queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'detail'] });
      void queryClient.invalidateQueries({ queryKey: ['attendance'] });
    },
  });
  const [linkContactId, setLinkContactId] = useState('');
  const [linkUberDelivery, setLinkUberDelivery] = useState(false);
  const linkContact = useMutation({
    mutationFn: ({ id, contactId, uberDelivery }: { id: string; contactId: string; uberDelivery: boolean }) =>
      apiRequest<Order>(`/store-orders/${id}/contact`, { method: 'PATCH', body: { contactId, uberDelivery } }),
    onSuccess: async (updated) => {
      setSelected((current) => current?.id === updated.id ? updated : current);
      setError('');
      await queryClient.invalidateQueries({ queryKey: ['store-orders', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['store-orders', 'detail'] });
      void queryClient.invalidateQueries({ queryKey: ['attendance'] });
    },
    onError: (cause: Error) => setError(cause.message),
  });
  const loadingOrders = orders.isPending || orders.isPlaceholderData;
  const visible = loadingOrders ? [] : orders.data?.data ?? [];
  const deliveredCount = orders.data?.counts.ENTREGUE ?? 0;
  const totalPages = orders.data?.meta?.totalPages ?? 0;
  const selectedOrders = visible.filter(({ id }) => bulkSelection?.has(id));
  const firstSelectedOrder = selectedOrders[0];
  const bulkStatuses = firstSelectedOrder
    ? next[firstSelectedOrder.status].filter((status) => selectedOrders.every((order) => next[order.status].includes(status)))
    : [];
  const destination = bulkStatuses.find((status) => status === bulkStatus) ?? '';
  const allVisibleSelected = visible.length > 0 && selectedOrders.length === visible.length;
  const selectionButtonLabel = bulkSelection ? 'Cancelar seleção' : 'Selecionar pedidos';

  function toggleBulkOrder(id: string) {
    setBulkSelection((current) => {
      if (!current) return current;
      const updated = new Set(current);
      if (updated.has(id)) updated.delete(id);
      else updated.add(id);
      return updated;
    });
  }

  function changeSearch(value: string) {
    if (value === search) return;
    setSearch(value);
    changeFilter(activeGroup);
  }

  function changeStore(id: string) {
    if (id === storeId) return;
    setStoreId(id);
    changeFilter(activeGroup);
  }

  function changeFilter(group: string, page = 1) {
    setFilter({ group, page });
    setBulkSelection(null);
  }

  return <div className="mx-auto max-w-5xl space-y-5 pb-20 sm:px-6 sm:pt-6">
    <header className="flex items-center justify-between gap-2">
      <h1 className="text-2xl font-semibold sm:text-3xl">Entrega</h1>
      <div className="flex shrink-0 items-center gap-1">
        {bulkMove.data && <BulkMoveFeedback key={bulkMove.submittedAt} results={bulkMove.data} />}
        {!showingDelivered && (visible.length > 0 || bulkSelection !== null) && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 text-muted-foreground md:h-9 md:w-auto md:border md:border-input md:px-3 md:text-foreground"
            aria-label={selectionButtonLabel}
            title={selectionButtonLabel}
            aria-expanded={bulkSelection !== null}
            aria-controls={bulkSelection ? 'store-orders-selection' : undefined}
            disabled={bulkMove.isPending || move.isPending}
            onClick={() => {
              setBulkSelection(bulkSelection ? null : new Set());
              setBulkStatus('');
            }}
          >
            {bulkSelection ? <X /> : <ListChecks />}
            <span className="hidden md:inline">{selectionButtonLabel}</span>
          </Button>
        )}
        <Button
          type="button"
          variant={showingDelivered ? 'secondary' : 'ghost'}
          className="h-11 min-w-11 gap-1.5 px-2 tabular-nums md:h-9"
          aria-label={`Pedidos entregues: ${deliveredCount}`}
          aria-pressed={showingDelivered}
          title="Pedidos entregues"
          onClick={() => changeFilter(showingDelivered ? 'all' : 'delivered')}
        >
          <img src="/images/delivered-orders.svg" alt="" className="size-6" />
          <span className="text-xs font-semibold">{deliveredCount}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 text-muted-foreground md:hidden"
          aria-label={searchButtonLabel}
          title={searchButtonLabel}
          aria-expanded={showSearch}
          aria-controls="store-orders-search"
          onClick={() => {
            setSearchOpen(!showSearch);
            if (showSearch) changeSearch('');
          }}
        >
          {showSearch ? <X /> : <Search />}
        </Button>
      </div>
    </header>
    <div className="flex gap-2 overflow-x-auto pb-1">
      <Button aria-pressed={storeId === 'all'} variant={storeId === 'all' ? 'default' : 'outline'} onClick={() => changeStore('all')} className="h-11 shrink-0 sm:h-9">Todas as lojas</Button>
      {(stores.data ?? []).map((store) => (
        <Button
          key={store.id}
          size="icon"
          variant={storeId === store.id ? 'default' : 'outline'}
          aria-label={`Filtrar por ${store.name}`}
          aria-pressed={storeId === store.id}
          onClick={() => changeStore(store.id)}
          className="size-11 shrink-0 sm:size-9"
        >
          <StoreLogo key={store.logoUpdatedAt ?? 'empty'} store={store} className="size-7 text-[10px]" />
        </Button>
      ))}
    </div>
    <div id="store-orders-search" className={showSearch ? undefined : 'hidden md:block'}>
      <SearchInput
        key={searchOpen ? 'expanded' : 'inline'}
        value={search}
        onChange={changeSearch}
        placeholder="Buscar pedido ou cliente"
        autoFocus={searchOpen}
      />
    </div>
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-3 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
      {visibleGroups.map((item) => {
        const count = orders.data?.counts[item.status] ?? 0;
        return <button key={item.key} type="button" aria-label={`${item.label}: ${count} pedido${count === 1 ? '' : 's'}`} aria-pressed={activeGroup === item.key} onClick={() => changeFilter(activeGroup === item.key ? 'all' : item.key)} className={`${statusBackground[item.status]} break-words rounded-xl border-2 p-3 text-left text-white shadow-sm transition hover:brightness-110 sm:p-4 ${activeGroup === item.key ? 'border-white ring-2 ring-primary' : 'border-transparent'}`}>
          <span className="block text-sm font-semibold uppercase sm:text-base">{item.label}</span><strong className="text-2xl">{count}</strong><span className="ml-2 text-xs">pedido{count === 1 ? '' : 's'}</span>
        </button>;
      })}
    </div>
    {activeGroup !== 'all' && <Button variant="ghost" onClick={() => changeFilter('all')}>
      {showingDelivered ? 'Voltar aos pedidos em andamento' : 'Mostrar todos'}
    </Button>}
    {bulkSelection && <section id="store-orders-selection" ref={focusAndReveal} tabIndex={-1} aria-label="Movimentação em lote"
      className="scroll-mt-3 space-y-1 rounded-md border bg-card p-2 sm:space-y-2 sm:p-3">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <p className="text-sm font-medium">Selecionados: {selectedOrders.length}</p>
        <Button
          type="button"
          variant="ghost"
          className="h-9 px-2 sm:px-4"
          aria-label={allVisibleSelected ? 'Desmarcar todos' : 'Selecionar todos da lista'}
          disabled={bulkMove.isPending || visible.length === 0}
          onClick={() => setBulkSelection(new Set(allVisibleSelected ? [] : visible.map(({ id }) => id)))}
        >
          {allVisibleSelected ? 'Desmarcar todos' : <span>Selecionar todos<span className="hidden sm:inline"> da lista</span></span>}
        </Button>
      </div>
      <form className="flex items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (destination && !bulkMove.isPending) bulkMove.mutate({ orders: selectedOrders, status: destination });
      }}>
        <select
          aria-label="Status de destino"
          className="h-10 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm sm:h-9 sm:flex-none sm:px-3"
          value={destination}
          onChange={(event) => setBulkStatus(bulkStatuses.find((status) => status === event.target.value) ?? '')}
          disabled={bulkMove.isPending || bulkStatuses.length === 0}
        >
          <option value="">Escolha o status</option>
          {bulkStatuses.map((status) => <option key={status} value={status}>{labels[status]}</option>)}
        </select>
        <Button
          type="submit"
          aria-label="Mover pedidos"
          className="h-10 shrink-0 px-3 sm:h-9 sm:px-4"
          disabled={!destination || bulkMove.isPending}
        >
          <span>Mover<span className="hidden sm:inline"> pedidos</span></span>
        </Button>
      </form>
      {selectedOrders.length > 0 && bulkStatuses.length === 0 && <p className="text-xs text-muted-foreground sm:text-sm">Os pedidos selecionados não têm um status de destino em comum.</p>}
      {(destination === 'SEPARADO' || destination === 'EM_ROTA') && <p className="text-xs text-muted-foreground sm:text-sm">Cada pedido com contato vinculado gera um aviso, enviado pela fila do WhatsApp da loja.</p>}
    </section>}
    {bulkMove.isPending && <p role="status" className="text-sm text-muted-foreground">Movendo pedidos…</p>}
    {loadingOrders ? <p className="text-sm text-muted-foreground">Carregando pedidos…</p> : orders.isError ? <p role="alert" className="text-sm text-danger">Não foi possível carregar os pedidos.</p> : visible.length === 0 ? <div className="rounded-xl border bg-card p-8 text-center text-muted-foreground">{showingDelivered ? 'Nenhum pedido entregue encontrado.' : 'Nenhum pedido encontrado.'}</div> :
      <div key={`${activeGroup}-${page}`} className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1 scrollbar-thin sm:space-y-2">{visible.map((order) => <button
        key={order.id}
        type="button"
        role={bulkSelection ? 'checkbox' : undefined}
        aria-checked={bulkSelection?.has(order.id)}
        disabled={bulkMove.isPending}
        onClick={() => {
          if (bulkSelection) toggleBulkOrder(order.id);
          else {
            setError('');
            setLinkContactId('');
            setLinkUberDelivery(order.uberDelivery);
            setSelected(order);
          }
        }}
        className={`flex w-full items-center gap-2 rounded-xl border bg-card px-3 py-2 text-left shadow-sm transition hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 sm:gap-3 sm:p-4 ${bulkSelection?.has(order.id) ? 'border-primary' : ''}`}
      >
        <StoreLogo key={order.store.logoUpdatedAt ?? 'empty'} store={order.store} className="size-8 text-xs sm:size-11 sm:text-sm" />
        <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5 sm:flex sm:flex-wrap sm:gap-x-2">
          <strong className="col-span-2 truncate text-sm leading-5 sm:text-base sm:leading-6">{orderCustomerName(order)}</strong>
          <span className="col-start-2 row-start-2 flex items-center gap-1 whitespace-nowrap sm:gap-2">
            {order.uberDelivery && <span className="rounded bg-black px-1.5 text-xs font-semibold text-white sm:px-2 sm:py-0.5" aria-label="Entrega pela Uber">Uber</span>}
            <span className={`${statusBackground[order.status]} rounded px-1.5 text-xs font-semibold text-white sm:px-2 sm:py-0.5`}>{labels[order.status]}</span>
            {isSeparationLate(order) && <span className="rounded bg-red-700 px-1.5 text-xs font-semibold text-white sm:px-2 sm:py-0.5">Atrasado</span>}
            {order.customerNoticeFailed && <span className="flex items-center gap-1 rounded bg-warning px-1 py-0.5 text-xs font-semibold text-warning-foreground sm:px-2" title="Aviso não enviado">
              <TriangleAlert className="size-3" aria-hidden="true" />
              <span className="sr-only sm:not-sr-only">Aviso não enviado</span>
            </span>}
          </span>
          <span className="col-start-1 row-start-2 truncate text-xs text-muted-foreground sm:basis-full">
            {order.store.name} · {order.externalOrderId.startsWith('manual:') ? 'Manual' : `#${order.externalOrderId}`}
          </span>
          {order.contact?.address && (
            <span className="col-span-2 mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground sm:mt-1 sm:basis-full">
              <MapPin className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{order.contact.address}</span>
            </span>
          )}
        </span>
        {bulkSelection ? (
          bulkSelection.has(order.id)
            ? <SquareCheck className="size-5 shrink-0 text-primary" aria-hidden="true" />
            : <Square className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
      </button>)}</div>}
    {(page > 1 || totalPages > 1) && (
      <nav aria-label="Paginação de pedidos" className="flex items-center justify-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={loadingOrders || page === 1}
          onClick={() => changeFilter(activeGroup, Math.min(page - 1, Math.max(totalPages, 1)))}>
          Anterior
        </Button>
        <span className="text-xs text-muted-foreground">Página {page}</span>
        <Button type="button" variant="outline" size="sm" disabled={loadingOrders || page >= totalPages}
          onClick={() => changeFilter(activeGroup, page + 1)}>
          Próxima
        </Button>
      </nav>
    )}

    <Dialog open={manualOpen} onOpenChange={setManualOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={() => setError('')}
          aria-label="Criar pedido manual"
          className="fixed bottom-[calc(4.5rem+max(0.5rem,env(safe-area-inset-bottom,0px)))] right-[calc(1rem+env(safe-area-inset-right,0px))] z-20 size-[3.25rem] rounded-full bg-[hsl(var(--brand-primary-strong))] text-white shadow-lg hover:bg-[hsl(var(--brand-primary-strong))] hover:text-white hover:brightness-110 md:bottom-6 md:right-6 [&_svg]:size-7"
        >
          <Plus strokeWidth={3.5} aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] grid-cols-1 overflow-y-auto overscroll-contain p-4 sm:max-h-[85vh] sm:p-5"><DialogHeader><DialogTitle>Novo pedido manual</DialogTitle></DialogHeader>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (!canCreateOrder) return;
        const uberDelivery = canViewUberDeliveries && manualUberDelivery;
        const previous = lastManualRequest.current;
        const requestId = previous?.storeId === formStoreId && previous.contactId === contactId
          && previous.orderText === trimmedOrderText && previous.uberDelivery === uberDelivery
          ? previous.requestId
          : crypto.randomUUID();
        const request = { requestId, storeId: formStoreId, contactId, orderText: trimmedOrderText, uberDelivery };
        lastManualRequest.current = request;
        setError('');
        create.mutate(request, { onSuccess: () => setManualOpen(false) });
      }}>
        <div className="space-y-2"><Label htmlFor="manual-store">Loja</Label><select id="manual-store" required value={formStoreId} disabled={create.isPending} onChange={(event) => setFormStoreId(event.target.value)} className="h-10 w-full rounded-md border bg-background px-3 text-sm"><option value="">Selecione a loja</option>{(stores.data ?? []).map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}</select></div>
        <div className="space-y-2"><Label htmlFor="manual-contact">Contato</Label><ContactPicker id="manual-contact" value={contactId} onValueChange={setContactId} disabled={create.isPending}/></div>
        {canViewUberDeliveries && <UberDeliverySwitch id="manual-uber-delivery" checked={manualUberDelivery} onCheckedChange={setManualUberDelivery} disabled={create.isPending} />}
        <div className="space-y-2"><Label htmlFor="manual-text">Texto do pedido</Label><Textarea id="manual-text" required maxLength={4000} value={orderText} disabled={create.isPending} onChange={(event) => setOrderText(event.target.value)} placeholder="Descreva o pedido" rows={6}/></div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <Button type="submit" className="w-full sm:w-auto" disabled={!canCreateOrder}>Criar pedido</Button>
      </form>
    </DialogContent></Dialog>

    <Dialog open={selected !== null} onOpenChange={(open) => { if (!open) setSelected(null); }}><DialogContent className="max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] grid-cols-1 overflow-y-auto p-4 sm:max-h-[85vh] sm:max-w-2xl sm:p-5"><DialogHeader><DialogTitle>Detalhe do pedido</DialogTitle></DialogHeader>
      {orderUnavailable && <p role="alert" className="text-sm text-danger">Pedido indisponível.</p>}
      {selected && selectedStatus && !orderUnavailable && <div className="space-y-4 text-sm"><p className="break-words font-medium">{selected.contact?.name ?? selected.customerName ?? 'Cliente não informado'} · {selected.store.name}</p>
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground">Status: <span className={`${statusBackground[selectedStatus]} rounded px-2 py-0.5 text-xs font-semibold text-white`}>{labels[selectedStatus]}</span>
          {selected.uberDelivery && <span className="rounded bg-black px-2 py-0.5 text-xs font-semibold text-white">Entrega pela Uber</span>}
        </p>
        {selectedStatus === 'EM_ROTA' && selected.deliveryDueAt && <p className="text-muted-foreground">Entrega presumida automaticamente após {new Date(selected.deliveryDueAt).toLocaleString('pt-BR')}, se o pedido continuar em rota.</p>}
        {selectedStatus === 'EM_ROTA' && selected.deliveryConfirmationMode === 'MANUAL' && <p className="text-muted-foreground">A entrega precisa ser confirmada manualmente.</p>}
        {selectedStatus === 'ENTREGUE' && selected.deliveryConfirmationSource === 'AUTOMATIC' && <p className="text-muted-foreground">Entrega presumida automaticamente, sem confirmação do destinatário.</p>}
        {selected.contact?.address && <p className="flex gap-2"><MapPin className="size-4 shrink-0"/><span className="min-w-0 break-words">{selected.contact.address}</span></p>}
        {!selected.contact && selectedStatus !== 'EXCLUIDO' && <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          <p className="text-xs text-muted-foreground">Nenhum contato vinculado — vincule para habilitar mensagens automáticas.</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <ContactPicker id="link-contact" value={linkContactId} onValueChange={setLinkContactId} showAvatars disabled={linkContact.isPending}/>
            <Button size="sm" disabled={!linkContactId || linkContact.isPending} onClick={() => linkContact.mutate({
              id: selected.id, contactId: linkContactId, uberDelivery: canViewUberDeliveries && linkUberDelivery,
            })}>Vincular</Button>
          </div>
          {canViewUberDeliveries && <UberDeliverySwitch id="link-uber-delivery" checked={linkUberDelivery} onCheckedChange={setLinkUberDelivery} disabled={linkContact.isPending} />}
        </div>}
        {selected.contactNotification && <p role={selected.contactNotification.status === 'FAILED' ? 'alert' : 'status'} className={selected.contactNotification.status === 'FAILED' ? 'text-warning' : 'text-muted-foreground'}>{selected.contactNotification.message}</p>}
        {selected.statusNotification && <p role={selected.statusNotification.status === 'FAILED' ? 'alert' : 'status'} className={selected.statusNotification.status === 'FAILED' ? 'text-warning' : 'text-muted-foreground'}>{selected.statusNotification.message}</p>}
        {detail.data?.customerNotices?.length ? <CustomerNotices notices={detail.data.customerNotices} /> : null}
        <p className="flex gap-2 text-muted-foreground"><Clock3 className="size-4"/>Aprovado em {new Date(selected.approvedAt).toLocaleString('pt-BR')}</p>
        {detail.isPending ? <p className="text-muted-foreground">Carregando itens…</p> : detail.isError ? <p role="alert" className="text-danger">Não foi possível carregar os itens deste pedido.</p> : detail.data?.items?.length ? <OrderItems items={detail.data.items} totalAmount={detail.data.totalAmount} /> : detail.data?.items === null ? <p className="text-muted-foreground">Itens indisponíveis para este pedido.</p> : null}
        {detail.data && /^[1-9]\d{0,9}$/.test(selected.externalOrderId) && <StoreOrderSyncActions
          key={selected.id} id={selected.id} revision={detail.data.storeRevision ?? null} items={detail.data.items}
          latest={detail.data.syncCommands?.[0]} excluded={selectedStatus === 'EXCLUIDO'}
          onQueued={(command) => {
            const queryKey = ['store-orders', 'detail', selected.id];
            queryClient.setQueryData<OrderDetail>(queryKey, (current) => current && { ...current, syncCommands: [command] });
            void queryClient.invalidateQueries({ queryKey });
          }} />}
        {selected.orderText && <div className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3">{selected.orderText}</div>}
        {error && <p role="alert" className="text-danger">{error}</p>}
        <div className="flex flex-wrap gap-2">{next[selectedStatus].map((status) => <button key={status} type="button" disabled={move.isPending} onClick={() => move.mutate({ id: selected.id, status })} className={`${statusBackground[status]} inline-flex h-9 items-center justify-center rounded-md px-4 py-2 text-sm font-medium text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50`}>{labels[status]}</button>)}</div>
      </div>}
    </DialogContent></Dialog>
  </div>;
}
