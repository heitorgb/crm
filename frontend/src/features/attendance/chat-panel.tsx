import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowDown,
  ArrowLeft,
  Bell,
  BellOff,
  Eye,
  EyeOff,
  Info,
  Loader2,
  MessageSquare,
  MoreVertical,
  RefreshCw,
  RotateCcw,
  Search,
  UserRound,
  XCircle,
} from 'lucide-react';
import { EmptyState } from '@/components/common/empty-state';
import { ConfirmDialog } from '@/components/common/confirm-dialog';
import { StatusBadge } from '@/components/common/status-badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { useAttendanceStore } from '@/stores/attendance-store';
import type {
  Conversation,
  ConversationMessage,
  ConversationMessageSearchResult,
  QuotedMessage,
} from '@/types/attendance';
import {
  areGrouped,
  computeMessageScrollTop,
  conversationLabel,
  conversationStatusLabel,
  conversationStatusTone,
  conversationSubtitle,
  dayKey,
  findQuotedMessage,
  formatDayLabel,
  QUOTE_HIGHLIGHT_MS,
  readQuotedMessage,
} from './attendance-utils';
import { ConversationMessageSearch } from './conversation-message-search';
import { ConversationPresenceIndicator } from './conversation-presence';
import { MessageBubble } from './message-bubble';
import { MessageComposer, type ComposerInsertion } from './message-composer';
import { MessageEditor } from './message-editor';
import { ForwardMessageDialog } from './forward-message-dialog';
import { useDeleteMessageForEveryone, useDeleteMessageForMe } from './queries';
import { SenderAvatar } from './sender-avatar';

const SCROLL_BOTTOM_THRESHOLD = 96;
const LOAD_OLDER_THRESHOLD = 300;
const BACK_SWIPE_EDGE = 32;
const BACK_SWIPE_DISTANCE = 80;
const BACK_SWIPE_VERTICAL_TOLERANCE = 72;
const SEARCH_MAX_OLDER_LOADS = 50;

interface SearchTarget {
  conversationId: string;
  messageId: string;
  occurredAt: string;
}

interface ChatPanelProps {
  conversation: Conversation;
  messages: ConversationMessage[];
  messagesPending: boolean;
  messagesError: boolean;
  onRetryMessages: () => void;
  hasOlderMessages: boolean;
  loadingOlderMessages: boolean;
  onLoadOlderMessages: () => void;
  onBack?: () => void;
  onToggleInfo?: () => void;
  muted?: boolean;
  onToggleMute?: () => void;
  mutePending?: boolean;
  closePending: boolean;
  onClose: () => void;
  reopenPending: boolean;
  onReopen: () => void;
  refreshPending: boolean;
  onRefreshGroup: () => void;
  composerInsertion?: ComposerInsertion | null;
  onComposerInsertionHandled?: () => void;
}

export function ChatPanel({
  conversation,
  messages,
  messagesPending,
  messagesError,
  onRetryMessages,
  hasOlderMessages,
  loadingOlderMessages,
  onLoadOlderMessages,
  onBack,
  onToggleInfo,
  muted,
  onToggleMute,
  mutePending,
  closePending,
  onClose,
  reopenPending,
  onReopen,
  refreshPending,
  onRefreshGroup,
  composerInsertion,
  onComposerInsertionHandled,
}: ChatPanelProps) {
  const showAgentName = useAttendanceStore((state) => state.showAgentName);
  const setShowAgentName = useAttendanceStore((state) => state.setShowAgentName);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const initialPositionDoneRef = useRef(false);
  const lastMessageCountRef = useRef(0);
  const conversationIdRef = useRef(conversation.id);
  const previousScrollHeightRef = useRef(0);
  const prependingRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const isGroup = conversation.isGroup;
  const hasMessages = messages.length > 0;
  const [replyTo, setReplyTo] = useState<ConversationMessage | null>(null);
  const [editing, setEditing] = useState<ConversationMessage | null>(null);
  const [forwarding, setForwarding] = useState<ConversationMessage | null>(null);
  const [deleting, setDeleting] = useState<{ message: ConversationMessage; scope: 'me' | 'everyone' } | null>(null);
  const deleteMessage = useDeleteMessageForEveryone();
  const deleteForMe = useDeleteMessageForMe();
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const backSwipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const [searchOpenFor, setSearchOpenFor] = useState<string | null>(null);
  const [searchTarget, setSearchTarget] = useState<SearchTarget | null>(null);
  const searchLoadsRef = useRef(0);
  const searchOpen = searchOpenFor === conversation.id;

  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>): void => {
    if (
      !onBack ||
      !window.matchMedia('(max-width: 767px)').matches ||
      event.touches.length !== 1
    ) {
      backSwipeStartRef.current = null;
      return;
    }

    const touch = event.touches[0];
    backSwipeStartRef.current =
      touch.clientX <= BACK_SWIPE_EDGE ? { x: touch.clientX, y: touch.clientY } : null;
  };

  const handleTouchEnd = (event: ReactTouchEvent<HTMLDivElement>): void => {
    const start = backSwipeStartRef.current;
    backSwipeStartRef.current = null;
    if (!start || !onBack) {
      return;
    }

    const touch = event.changedTouches[0];
    if (!touch) {
      return;
    }

    const deltaX = touch.clientX - start.x;
    const deltaY = Math.abs(touch.clientY - start.y);
    if (
      deltaX >= BACK_SWIPE_DISTANCE &&
      deltaY <= BACK_SWIPE_VERTICAL_TOLERANCE &&
      deltaX > deltaY * 1.2
    ) {
      onBack();
    }
  };

  useLayoutEffect(() => {
    if (conversationIdRef.current === conversation.id) {
      return;
    }
    conversationIdRef.current = conversation.id;
    initialPositionDoneRef.current = false;
    lastMessageCountRef.current = 0;
    atBottomRef.current = true;
  }, [conversation.id]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    loadingOlderRef.current = loadingOlderMessages;
    if (!loadingOlderMessages) {
      prependingRef.current = false;
    }
  }, [loadingOlderMessages]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!prependingRef.current || !element) {
      return;
    }
    const delta = element.scrollHeight - previousScrollHeightRef.current;
    if (delta > 0) {
      element.scrollTop += delta;
    }
    prependingRef.current = false;
  }, [messages.length]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || messagesPending || messagesError) {
      return;
    }

    if (!initialPositionDoneRef.current) {
      if (messages.length === 0) {
        lastMessageCountRef.current = 0;
        return;
      }
      element.scrollTop = element.scrollHeight;
      previousScrollHeightRef.current = element.scrollHeight;
      atBottomRef.current = true;
      initialPositionDoneRef.current = true;
      lastMessageCountRef.current = messages.length;
      return;
    }

    const grew = messages.length > lastMessageCountRef.current;
    lastMessageCountRef.current = messages.length;

    if (!grew || loadingOlderRef.current || !atBottomRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
    previousScrollHeightRef.current = element.scrollHeight;
  }, [conversation.id, messages.length, messagesPending, messagesError]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    const element = scrollRef.current;
    if (!content || !element || typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver(() => {
      if (
        !initialPositionDoneRef.current ||
        !atBottomRef.current ||
        prependingRef.current ||
        loadingOlderRef.current
      ) {
        return;
      }
      element.scrollTop = element.scrollHeight;
      previousScrollHeightRef.current = element.scrollHeight;
    });

    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMessages]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const atBottom = distance < SCROLL_BOTTOM_THRESHOLD;
    atBottomRef.current = atBottom;
    setShowJumpToBottom(!atBottom && messages.length > 0);

    if (
      element.scrollTop <= LOAD_OLDER_THRESHOLD &&
      hasOlderMessages &&
      !loadingOlderRef.current
    ) {
      loadingOlderRef.current = true;
      prependingRef.current = true;
      previousScrollHeightRef.current = element.scrollHeight;
      onLoadOlderMessages();
    }
  };

  const scrollToBottom = (): void => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    atBottomRef.current = true;
    setShowJumpToBottom(false);
  };

  const showNotice = (text: string): void => {
    setNotice(text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 2600);
  };

  const highlightMessage = (messageId: string): void => {
    setHighlightedId(messageId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId(null);
      highlightTimerRef.current = null;
    }, QUOTE_HIGHLIGHT_MS);
  };

  const scrollToMessage = (messageId: string): boolean => {
    const container = scrollRef.current;
    const element = container?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageId)}"]`,
    );
    if (!container || !element) {
      return false;
    }

    const containerRect = container.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const top = computeMessageScrollTop({
      containerTop: containerRect.top,
      containerHeight: container.clientHeight,
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      elementTop: elementRect.top,
      elementHeight: elementRect.height,
    });

    atBottomRef.current = false;
    container.scrollTo({ top, behavior: 'smooth' });
    highlightMessage(messageId);
    return true;
  };

  const handleNavigateToQuote = (quoted: QuotedMessage): void => {
    const target = findQuotedMessage(messages, conversation.id, quoted);
    if (!target || !scrollToMessage(target.id)) {
      showNotice('Mensagem original não disponível');
    }
  };

  const handleSelectSearchResult = (result: ConversationMessageSearchResult): void => {
    searchLoadsRef.current = 0;
    setSearchOpenFor(null);
    setSearchTarget({ conversationId: conversation.id, messageId: result.id, occurredAt: result.occurredAt });
  };

  const activeSearchTarget = searchTarget?.conversationId === conversation.id ? searchTarget : null;

  // The jump can only run after the older pages are rendered, because it scrolls to a DOM node.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!activeSearchTarget || messagesPending) {
      return;
    }
    if (messages.some((message) => message.id === activeSearchTarget.messageId)) {
      if (!scrollToMessage(activeSearchTarget.messageId)) {
        showNotice('Mensagem não disponível');
      }
      setSearchTarget(null);
      return;
    }
    if (loadingOlderMessages) {
      return;
    }
    const oldest = messages[0];
    const targetIsOlder =
      !oldest || new Date(activeSearchTarget.occurredAt).getTime() <= new Date(oldest.occurredAt).getTime();
    if (hasOlderMessages && targetIsOlder && searchLoadsRef.current < SEARCH_MAX_OLDER_LOADS) {
      searchLoadsRef.current += 1;
      loadingOlderRef.current = true;
      prependingRef.current = true;
      previousScrollHeightRef.current = scrollRef.current?.scrollHeight ?? 0;
      onLoadOlderMessages();
      return;
    }
    showNotice('Mensagem não disponível');
    setSearchTarget(null);
    // scrollToMessage, showNotice and onLoadOlderMessages are recreated every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSearchTarget, messages, messagesPending, loadingOlderMessages, hasOlderMessages]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const handleStartReply = (message: ConversationMessage): void => {
    setEditing(null);
    setReplyTo(message);
  };

  const handleStartEdit = (message: ConversationMessage): void => {
    setReplyTo(null);
    setEditing(message);
  };

  return (
    <div
      data-testid="chat-panel"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden touch-pan-y"
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={() => {
        backSwipeStartRef.current = null;
      }}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border bg-wa-header px-1 pb-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] sm:gap-2 sm:px-4 sm:py-3">
        {onBack ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 rounded-full md:hidden"
            type="button"
            onClick={onBack}
            aria-label="Voltar para conversas"
          >
            <ArrowLeft />
          </Button>
        ) : null}
        <SenderAvatar
          conversationId={conversation.id}
          jid={isGroup ? null : conversation.externalContactId}
          name={conversationLabel(conversation)}
          src={conversation.avatarUrl}
          className="size-10"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-foreground">
            {conversationLabel(conversation)}
          </p>
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <ConversationPresenceIndicator
              conversationId={conversation.id}
              isGroup={conversation.isGroup}
            />
            <span aria-hidden className="text-muted-foreground/50">
              ·
            </span>
            <span className="truncate">{conversationSubtitle(conversation)}</span>
          </div>
        </div>
        <StatusBadge
          tone={conversationStatusTone[conversation.status]}
          className="hidden sm:inline-flex"
        >
          {conversationStatusLabel[conversation.status]}
        </StatusBadge>
        <Button
          variant="ghost"
          size="icon"
          type="button"
          onClick={() => setSearchOpenFor(searchOpen ? null : conversation.id)}
          aria-label="Pesquisar mensagens na conversa"
          aria-pressed={searchOpen}
        >
          <Search />
        </Button>
        {onToggleInfo ? (
          <Button variant="ghost" size="icon" onClick={onToggleInfo} aria-label="Informações">
            <Info />
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Mais ações">
              <MoreVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {onToggleMute && (
              <DropdownMenuItem onSelect={onToggleMute} disabled={mutePending}>
                {muted ? <Bell /> : <BellOff />}
                {muted ? 'Reativar notificações' : 'Silenciar notificações'}
              </DropdownMenuItem>
            )}
            {conversation.status === 'CLOSED' ? (
              <DropdownMenuItem onSelect={onReopen} disabled={reopenPending}>
                <RotateCcw />
                Reabrir conversa
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={onClose} disabled={closePending} destructive>
                <XCircle />
                Encerrar conversa
              </DropdownMenuItem>
            )}
            {isGroup ? (
              <DropdownMenuItem onSelect={onRefreshGroup} disabled={refreshPending}>
                <RefreshCw />
                Atualizar dados do grupo
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              className="md:hidden"
              onSelect={() => setShowAgentName(!showAgentName)}
            >
              {showAgentName ? <EyeOff /> : <Eye />}
              {showAgentName ? 'Ocultar nome do atendente' : 'Exibir nome do atendente'}
            </DropdownMenuItem>
            {conversation.contactId ? (
              <DropdownMenuItem asChild>
                <Link to={`/contatos/${conversation.contactId}`}>
                  <UserRound />
                  Ver contato
                </Link>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {searchOpen ? (
        <ConversationMessageSearch
          conversationId={conversation.id}
          onClose={() => setSearchOpenFor(null)}
          onSelect={handleSelectSearchResult}
        />
      ) : null}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="chat-messages"
        className="chat-wallpaper relative min-h-0 flex-1 overflow-y-auto scrollbar-thin px-3 py-4 sm:px-6"
      >
        {messagesPending ? (
          <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, index) => (
              <Skeleton
                key={index}
                className={index % 2 === 0 ? 'h-12 w-2/5' : 'ml-auto h-12 w-1/3'}
              />
            ))}
          </div>
        ) : messagesError ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <p className="text-sm font-medium text-danger">Não foi possível carregar as mensagens.</p>
            <Button variant="outline" size="sm" onClick={onRetryMessages}>
              <RefreshCw />
              Tentar novamente
            </Button>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={MessageSquare}
              title="Nenhuma mensagem ainda"
              description="Envie a primeira mensagem para iniciar esta conversa."
              className="border-none bg-transparent"
            />
          </div>
        ) : (
          <div ref={contentRef}>
            {loadingOlderMessages ? (
              <div className="flex justify-center py-2">
                <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
              </div>
            ) : null}
            {messages.map((message, index) => {
              const previous = messages[index - 1];
              const showDay =
                !previous || dayKey(previous.occurredAt) !== dayKey(message.occurredAt);
              const storedQuote = readQuotedMessage(message);
              const quoteTarget = storedQuote
                ? findQuotedMessage(messages, conversation.id, storedQuote)
                : null;
              return (
                <Fragment key={message.id}>
                  {showDay ? (
                    <div className="flex justify-center pb-1 pt-4">
                      <span className="rounded-md bg-wa-day px-2.5 py-1 text-[11px] font-medium text-muted-foreground shadow-sm">
                        {formatDayLabel(message.occurredAt)}
                      </span>
                    </div>
                  ) : null}
                  <MessageBubble
                    conversationId={message.conversationId}
                    message={message}
                    isGroup={isGroup}
                    whatsappInstanceId={conversation.whatsappInstanceId}
                    groupedWithPrevious={areGrouped(previous, message, isGroup)}
                    highlighted={highlightedId === message.id || editing?.id === message.id}
                    quoteTarget={quoteTarget}
                    onReply={handleStartReply}
                    onEdit={handleStartEdit}
                    onForward={setForwarding}
                    onDelete={(target) => setDeleting({ message: target, scope: 'everyone' })}
                    onDeleteForMe={(target) => setDeleting({ message: target, scope: 'me' })}
                    onNavigateToQuote={handleNavigateToQuote}
                  />
                </Fragment>
              );
            })}
          </div>
        )}
        <div ref={bottomRef} />
        {showJumpToBottom ? (
          <div className="pointer-events-none sticky bottom-3 z-10 flex justify-end">
            <Button
              variant="outline"
              size="icon"
              className="pointer-events-auto size-9 rounded-full border-border bg-card shadow-md"
              onClick={scrollToBottom}
              aria-label="Ir para as últimas mensagens"
            >
              <ArrowDown />
            </Button>
          </div>
        ) : null}
      </div>

      {forwarding ? (
        <ForwardMessageDialog sourceConversationId={conversation.id} messageId={forwarding.id}
          onClose={() => setForwarding(null)} />
      ) : null}
      <ConfirmDialog open={deleting !== null} onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={deleting?.scope === 'me' ? 'Apagar mensagem para mim?' : 'Apagar mensagem para todos?'}
        description={deleting?.scope === 'me' ? 'A mensagem desaparecerá apenas para você no CRM.' : 'A mensagem será apagada no WhatsApp para todos os participantes.'}
        confirmLabel={deleting?.scope === 'me' ? 'Apagar para mim' : 'Apagar para todos'} destructive
        loading={deleteMessage.isPending || deleteForMe.isPending}
        onConfirm={() => { if (deleting) void (deleting.scope === 'me' ? deleteForMe : deleteMessage)
          .mutateAsync({ id: conversation.id, messageId: deleting.message.id })
          .then(() => setDeleting(null)).catch(() => showNotice('Não foi possível apagar a mensagem.')); }} />

      {editing ? (
        <MessageEditor
          key={editing.id}
          conversationId={conversation.id}
          message={editing}
          onCancel={() => setEditing(null)}
          onSaved={() => setEditing(null)}
        />
      ) : (
        <MessageComposer
          key={conversation.id}
          conversationId={conversation.id}
          replyTo={replyTo}
          onCancelReply={() => setReplyTo(null)}
          insertion={composerInsertion}
          onInsertionHandled={onComposerInsertionHandled}
        />
      )}

      {notice ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-24 z-30 flex justify-center px-4">
          <span
            role="status"
            className="pointer-events-auto rounded-md bg-foreground/90 px-3 py-1.5 text-xs font-medium text-background shadow-md"
          >
            {notice}
          </span>
        </div>
      ) : null}
    </div>
  );
}
