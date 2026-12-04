import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  MessageSquare,
  Mic,
  MoreVertical,
  Pin,
  PinOff,
  Search,
  Smartphone,
  Store,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import { EmptyState } from '@/components/common/empty-state';
import { SearchInput } from '@/components/common/search-input';
import { StatusBadge } from '@/components/common/status-badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { Conversation, ConversationStatus, ConversationStore, WhatsAppInstance } from '@/types/attendance';
import {
  conversationLabel,
  conversationPreview,
  conversationStatusLabel,
  conversationStatusTone,
  formatListTime,
} from './attendance-utils';
import { DeliveryTicks } from './delivery-ticks';
import { SenderAvatar } from './sender-avatar';

interface ConversationListProps {
  conversations: Conversation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  status: ConversationStatus | 'ALL';
  onStatusChange: (value: ConversationStatus | 'ALL') => void;
  instanceId: string;
  onInstanceChange: (value: string) => void;
  instances: Array<Pick<WhatsAppInstance, 'id' | 'name' | 'active' | 'status'>>;
  storeId: string;
  stores: ConversationStore[];
  storesPending: boolean;
  storesError: boolean;
  onRetryStores: () => void;
  onStoreChange: (value: string) => void;
  onTogglePin: (conversation: Conversation) => void;
  pinPendingId: string | null;
  archived: boolean;
  onArchivedChange: (value: boolean) => void;
  onToggleArchive: (conversation: Conversation) => void;
  archivePendingId: string | null;
  mutedConversationIds?: ReadonlySet<string>;
  onToggleMute?: (conversation: Conversation) => void;
  mutePending?: boolean;
  onDelete: (conversation: Conversation) => void;
  deletePendingId: string | null;
  onEditTags: (conversation: Conversation) => void;
}

export function ConversationList({
  conversations,
  activeId,
  onSelect,
  isPending,
  isError,
  onRetry,
  search,
  onSearchChange,
  status,
  onStatusChange,
  instanceId,
  onInstanceChange,
  instances,
  storeId,
  stores,
  storesPending,
  storesError,
  onRetryStores,
  onStoreChange,
  onTogglePin,
  pinPendingId,
  archived,
  onArchivedChange,
  onToggleArchive,
  archivePendingId,
  mutedConversationIds,
  onToggleMute,
  mutePending,
  onDelete,
  deletePendingId,
  onEditTags,
}: ConversationListProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeConversation = conversations.find((item) => item.id === activeId) ?? null;
  const showSearch = searchOpen || Boolean(search);
  const selectedStore = stores.find((store) => store.id === storeId);
  const filterActive = storeId !== 'ALL' || instanceId !== 'ALL' || status !== 'ALL';
  const hasFilters = filterActive || Boolean(search.trim());
  const hasConnectedInstance = instances.some((instance) => instance.active && instance.status === 'CONNECTED');
  const storeOptions = [{ id: 'ALL', name: 'Todas as lojas' }, ...stores];

  return (
    <div className="flex h-full min-h-0 w-full flex-col border-r border-border bg-card">
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-3 sm:px-4">
        <h2 className="truncate text-sm font-semibold text-foreground">
          {archived ? 'Arquivadas' : 'Conversas'}
        </h2>
        <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
          {activeConversation ? (
            <Button
              variant="ghost"
              size="icon"
              className="hidden lg:inline-flex"
              aria-label="Etiquetas"
              title="Etiquetas"
              onClick={() => onEditTags(activeConversation)}
            >
              <Tags />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            className="size-11 lg:size-9"
            aria-label={showSearch ? 'Fechar busca' : 'Buscar conversas'}
            title={showSearch ? 'Fechar busca' : 'Buscar conversas'}
            aria-expanded={showSearch}
            onClick={() => {
              setSearchOpen(!showSearch);
              if (showSearch) onSearchChange('');
            }}
          >
            {showSearch ? <X /> : <Search />}
          </Button>
          <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn('h-11 w-12 gap-0.5 lg:h-9', filterActive && 'bg-primary/10 text-primary')}
                aria-label={selectedStore ? `Filtrar por loja: ${selectedStore.name}` : 'Filtrar por loja'}
                title={selectedStore?.name ?? 'Filtrar conversas'}
              >
                <Store />
                <ChevronDown className="!size-3" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              collisionPadding={12}
              aria-label="Filtros de conversas"
              className="max-h-[var(--radix-popover-content-available-height)] w-64 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl p-2"
            >
              <p className="px-2 pb-1 pt-1 text-xs font-medium text-muted-foreground">Lojas disponíveis</p>
              <div className="max-h-52 space-y-1 overflow-y-auto" role="group" aria-label="Lojas disponíveis">
                {storeOptions.map((store) => (
                  <button
                    key={store.id}
                    type="button"
                    aria-pressed={store.id === storeId}
                    onClick={() => {
                      onStoreChange(store.id);
                      setFiltersOpen(false);
                    }}
                    className={cn(
                      'flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:min-h-9',
                      store.id === storeId ? 'bg-primary/10 font-medium text-primary' : 'bg-muted/40',
                    )}
                  >
                    <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', store.id === 'ALL' ? 'bg-muted-foreground' : 'bg-primary/70')} />
                    <span className="min-w-0 flex-1 truncate" title={store.name}>{store.name}</span>
                    {store.id === storeId ? <Check className="size-4 shrink-0" aria-hidden="true" /> : null}
                  </button>
                ))}
              </div>
              {storesPending ? (
                <p role="status" className="px-2 py-2 text-xs text-muted-foreground">Carregando lojas…</p>
              ) : storesError ? (
                <div className="space-y-1 px-2 py-2">
                  <p className="text-xs text-muted-foreground">Não foi possível carregar as lojas.</p>
                  <Button size="sm" variant="outline" onClick={onRetryStores}>Tentar novamente</Button>
                </div>
              ) : stores.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">Nenhuma loja com WhatsApp vinculado.</p>
              ) : null}
              <div className="mt-2 space-y-2 border-t border-border pt-2">
                <Select value={instanceId} onValueChange={onInstanceChange}>
                  <SelectTrigger aria-label="Filtrar por WhatsApp" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Todos os WhatsApps</SelectItem>
                    {instances.map((instance) => (
                      <SelectItem key={instance.id} value={instance.id}>{instance.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={status}
                  onValueChange={(value) => onStatusChange(value as ConversationStatus | 'ALL')}
                >
                  <SelectTrigger aria-label="Filtrar por status" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Todos os status</SelectItem>
                    <SelectItem value="OPEN">Abertas</SelectItem>
                    <SelectItem value="CLOSED">Encerradas</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </PopoverContent>
          </Popover>
          <Button
            variant="ghost"
            size="icon"
            className={cn('size-11 lg:size-9', archived && 'bg-primary/10 text-primary')}
            aria-label="Arquivadas"
            aria-pressed={archived}
            title={archived ? 'Voltar à caixa de entrada' : 'Arquivadas'}
            onClick={() => onArchivedChange(!archived)}
          >
            <svg
              aria-hidden="true"
              className="!size-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 8h18v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8l2-4h14l2 4M12 11v6m-3-3 3 3 3-3" />
            </svg>
          </Button>
        </div>
      </div>

      {showSearch ? (
        <div className="shrink-0 border-b border-border p-2.5 sm:p-3">
          <SearchInput value={search} onChange={onSearchChange} placeholder="Buscar conversa" autoFocus={searchOpen} />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        {isPending ? (
          <div className="space-y-1 p-2">
            {Array.from({ length: 8 }).map((_, index) => (
              <Skeleton key={index} className="h-16 w-full" />
            ))}
          </div>
        ) : isError ? (
          <div className="flex flex-col items-center gap-3 p-8 text-center">
            <p className="text-sm font-medium text-danger">Não foi possível carregar as conversas.</p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              Tentar novamente
            </Button>
          </div>
        ) : conversations.length === 0 ? (
          <div className="p-4">
            {archived ? (
              <EmptyState
                icon={Archive}
                title="Nenhuma conversa arquivada"
                description={hasFilters ? 'Nenhuma conversa corresponde aos filtros atuais.' : 'As conversas que você arquivar aparecem aqui.'}
              />
            ) : (
              <EmptyState
                icon={MessageSquare}
                title="Nenhuma conversa"
                description={hasFilters ? 'Nenhuma conversa corresponde aos filtros atuais.' : 'As conversas aparecem aqui quando o WhatsApp receber mensagens.'}
                action={hasFilters || hasConnectedInstance ? undefined : (
                  <Button variant="outline" asChild>
                    <Link to="/configuracoes?tab=whatsapp">
                      <Smartphone />
                      Conectar WhatsApp
                    </Link>
                  </Button>
                )}
              />
            )}
          </div>
        ) : (
          conversations.map((item) => {
            const active = item.id === activeId;
            const unread = item.unreadCount;
            const pinPending = pinPendingId === item.id;
            const archivePending = archivePendingId === item.id;
            const muted = mutedConversationIds?.has(item.id) === true;
            const deletePending = deletePendingId === item.id;
            return (
              <div
                key={item.id}
                className="conversation-row group relative border-b border-border/70"
              >
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  className={cn(
                    'flex w-full gap-3 px-3 py-3 pr-12 text-left transition-colors md:pr-3',
                    active ? 'bg-primary/10' : 'hover:bg-surface-hover',
                  )}
                >
                  <SenderAvatar
                    conversationId={item.id}
                    jid={item.isGroup ? null : item.externalContactId}
                    name={conversationLabel(item)}
                    src={item.avatarUrl}
                    className="size-12"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">
                          {conversationLabel(item)}
                        </span>
                        <p className="mt-0.5 flex min-w-0 items-center gap-1 text-[13px] text-muted-foreground">
                          {item.lastMessage?.direction === 'OUTBOUND' && item.lastMessage.status ? (
                            <DeliveryTicks
                              status={item.lastMessage.status}
                              className="inline-flex shrink-0"
                            />
                          ) : null}
                          {item.lastMessage?.type === 'AUDIO' && <Mic className="size-3.5 shrink-0" aria-hidden="true" />}
                          <span className="min-w-0 truncate">{conversationPreview(item)}</span>
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        <span
                          className={cn(
                            'flex items-center gap-1 text-[11px]',
                            unread > 0 ? 'font-medium text-success' : 'text-muted-foreground',
                          )}
                        >
                          {item.isPinned ? (
                            <Pin
                              className="size-3.5 shrink-0 text-primary"
                              aria-label="Conversa fixada"
                            />
                          ) : null}
                          {muted && <BellOff className="size-3.5 shrink-0 text-muted-foreground" aria-label="Conversa silenciada" />}
                          {item.lastMessageAt ? formatListTime(item.lastMessageAt) : ''}
                        </span>
                        {unread > 0 ? (
                          <span
                            className="inline-flex min-w-5 items-center justify-center rounded-full bg-success px-1.5 py-0.5 text-[11px] font-semibold leading-none text-success-foreground"
                            aria-label={`${unread} mensagem${unread > 1 ? 's' : ''} não lida${unread > 1 ? 's' : ''}`}
                          >
                            {unread > 99 ? '99+' : unread}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      <StatusBadge tone={conversationStatusTone[item.status]}>
                        {conversationStatusLabel[item.status]}
                      </StatusBadge>
                      {item.isGroup ? (
                        <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          Grupo
                        </span>
                      ) : null}
                      <span className="max-w-[9rem] truncate rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {item.instanceName}
                      </span>
                      {(item.tags ?? []).slice(0, 2).map((tag) => (
                        <span key={tag.id} className="inline-flex max-w-[7rem] items-center gap-1 truncate rounded-full border border-border px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: tag.color ? `${tag.color}18` : undefined }}>
                          <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: tag.color ?? '#94a3b8' }} />{tag.name}
                        </span>
                      ))}
                    </div>
                  </div>
                </button>
                <div
                  className="conversation-row-actions absolute right-1 top-1 z-10"
                >
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-9 bg-card/90 text-muted-foreground"
                        disabled={pinPending || archivePending || deletePending}
                        aria-label="Ações da conversa"
                      >
                        <MoreVertical className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() => onTogglePin(item)}
                        disabled={pinPending || archivePending || deletePending}
                      >
                        {item.isPinned ? <PinOff /> : <Pin />}
                        {item.isPinned ? 'Desafixar' : 'Fixar'}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => onToggleArchive(item)}
                        disabled={pinPending || archivePending || deletePending}
                      >
                        {archived ? <ArchiveRestore /> : <Archive />}
                        {archived ? 'Desarquivar' : 'Arquivar'}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => onEditTags(item)}>
                        <Tags />
                        Etiquetas
                      </DropdownMenuItem>
                      {onToggleMute && (
                        <DropdownMenuItem onSelect={() => onToggleMute(item)} disabled={mutePending}>
                          {muted ? <Bell /> : <BellOff />}
                          {muted ? 'Reativar notificações' : 'Silenciar notificações'}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={() => onDelete(item)}
                        disabled={pinPending || archivePending || deletePending}
                        destructive
                      >
                        <Trash2 />
                        Excluir conversa
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
