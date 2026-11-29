import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Filter,
  Loader2,
  MessageSquare,
  Search,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { ArchiveMessage, MessageFile } from '../types';
import {
  messageMatchesTs,
  resolveCanonicalMessageTs,
} from '../utils/dedupeMessages';
import { formatDateDivider } from '../utils/format';
import { ChannelJoinGroup, isPlainChannelJoin } from './ChannelJoinGroup';
import { MessageItem } from './MessageItem';

interface MessageListProps {
  sessionKey: string;
  channelId: string;
  channelName?: string;
  loadedMonths: string[];
  isLatestLoaded: boolean;
  prevMonth: string | null;
  nextMonth: string | null;
  loadingPrev: boolean;
  loadingNext: boolean;
  messages: ArchiveMessage[];
  highlightTs?: string;
  highlightRequestKey?: number;
  initialScrollTop?: number | null;
  initialSortOrder?: 'asc' | 'desc';
  initialShowHiddenReplies?: boolean;
  initialLocalFilter?: string;
  activeThreadTs?: string;
  onLoadPrev: () => void;
  onLoadNext: () => void;
  onOpenThread: (message: ArchiveMessage) => void;
  onNavigateChannel: (channelId: string, month?: string, ts?: string) => void;
  onPreviewFile: (file: MessageFile) => void;
  onScrollTopChange?: (channelId: string, scrollTop: number) => void;
  onMarkRead?: (readAt: number) => void;
  onViewPrefsChange?: (
    channelId: string,
    prefs: {
      sortOrder: 'asc' | 'desc';
      showHiddenReplies: boolean;
      localFilter: string;
    }
  ) => void;
}

type DateGroupBlock =
  | { type: 'message'; message: ArchiveMessage; compact: boolean }
  | { type: 'joinGroup'; messages: ArchiveMessage[] };

function shouldGroupWithPrevious(
  prev: ArchiveMessage | undefined,
  curr: ArchiveMessage
): boolean {
  if (!prev) return false;
  if (prev.date !== curr.date) return false;
  if (prev.isThreadBroadcast || curr.isThreadBroadcast) return false;
  if (isPlainChannelJoin(prev) || isPlainChannelJoin(curr)) return false;
  const prevUser = prev.user.id || prev.user.displayName;
  const currUser = curr.user.id || curr.user.displayName;
  if (prevUser !== currUser) return false;
  const deltaSec = Number(curr.ts) - Number(prev.ts);
  return deltaSec >= 0 && deltaSec < 300; // within 5 minutes
}

export const MessageList: React.FC<MessageListProps> = ({
  sessionKey,
  channelId,
  channelName,
  loadedMonths,
  isLatestLoaded,
  prevMonth,
  nextMonth,
  loadingPrev,
  loadingNext,
  messages,
  highlightTs,
  highlightRequestKey = 0,
  initialScrollTop = null,
  initialSortOrder = 'asc',
  initialShowHiddenReplies = false,
  initialLocalFilter = '',
  activeThreadTs,
  onLoadPrev,
  onLoadNext,
  onOpenThread,
  onNavigateChannel,
  onPreviewFile,
  onScrollTopChange,
  onMarkRead,
  onViewPrefsChange,
}) => {
  const { locale, t } = useI18n();
  const [localFilter, setLocalFilter] = useState(initialLocalFilter);
  const [showHiddenReplies, setShowHiddenReplies] = useState(
    initialShowHiddenReplies
  );
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(initialSortOrder);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const initialReadyRef = useRef(false);
  const lastAutoTriggerRef = useRef(0);
  const prevHighlightKeyRef = useRef(highlightRequestKey);
  // True while the newest message is in view with nothing newer left to page in,
  // so revalidated messages appended at the bottom keep the feed pinned there
  const stickToLatestRef = useRef(false);
  const prependAnchorRef = useRef<{
    active: boolean;
    scrollHeight: number;
    scrollTop: number;
  }>({ active: false, scrollHeight: 0, scrollTop: 0 });

  useEffect(() => {
    onViewPrefsChange?.(channelId, {
      sortOrder,
      showHiddenReplies,
      localFilter,
    });
  }, [channelId, sortOrder, showHiddenReplies, localFilter, onViewPrefsChange]);

  const hiddenReplyCount = useMemo(
    () =>
      messages.filter((m) => m.isThreadReply && !m.isThreadBroadcast).length,
    [messages]
  );

  // Resolve any 4-decimal or 6-decimal highlightTs to the canonical deduplicated message ts
  const resolvedHighlightTs = useMemo(
    () => resolveCanonicalMessageTs(messages, highlightTs),
    [messages, highlightTs]
  );

  // Newest timestamp in the feed (including thread replies) in epoch ms
  const latestMessageTsMs = useMemo(() => {
    let max = 0;
    for (const m of messages) {
      const own = Number(m.ts);
      if (Number.isFinite(own) && own > max) max = own;
      for (const r of m.replies) {
        const reply = Number(r.ts);
        if (Number.isFinite(reply) && reply > max) max = reply;
      }
    }
    return Math.floor(max * 1000);
  }, [messages]);

  const markedReadTsRef = useRef(0);

  // Only advance the read marker once the newest edge of the feed is on screen
  const markReadIfAtLatestEdge = useCallback(() => {
    if (!onMarkRead || !isLatestLoaded || !latestMessageTsMs) return;
    if (markedReadTsRef.current >= latestMessageTsMs) return;
    const el = containerRef.current;
    if (!el) return;
    const atLatestEdge =
      sortOrder === 'asc'
        ? el.scrollHeight - el.scrollTop - el.clientHeight <= 64
        : el.scrollTop <= 64;
    if (!atLatestEdge) return;
    markedReadTsRef.current = latestMessageTsMs;
    onMarkRead(latestMessageTsMs);
  }, [onMarkRead, isLatestLoaded, latestMessageTsMs, sortOrder]);

  useEffect(() => {
    markReadIfAtLatestEdge();
  }, [markReadIfAtLatestEdge]);

  // If the highlighted ts is a hidden thread reply, reveal hidden replies automatically
  useEffect(() => {
    if (!highlightTs) return;
    const match = messages.find((m) => messageMatchesTs(m, highlightTs));
    if (match && match.isThreadReply && !match.isThreadBroadcast) {
      setShowHiddenReplies(true);
    }
  }, [highlightTs, messages]);

  const visibleMessages = useMemo(() => {
    const q = localFilter.trim().toLowerCase();
    const filtered = messages.filter((m) => {
      if (!showHiddenReplies && m.isThreadReply && !m.isThreadBroadcast) {
        return false;
      }
      if (!q) return true;
      return (
        m.text.toLowerCase().includes(q) ||
        m.user.displayName.toLowerCase().includes(q) ||
        m.user.name.toLowerCase().includes(q) ||
        m.replies.some((r) => r.text.toLowerCase().includes(q))
      );
    });

    return [...filtered].sort((a, b) =>
      sortOrder === 'asc'
        ? Number(a.ts) - Number(b.ts)
        : Number(b.ts) - Number(a.ts)
    );
  }, [messages, showHiddenReplies, localFilter, sortOrder]);

  // Group by date, collapsing consecutive plain channel_join messages into join
  // groups. Join runs are allowed to span days so a quiet week of joins does not
  // produce a separate collapsed row for every date.
  const dateGroups = useMemo(() => {
    const groups: Array<{ date: string; blocks: DateGroupBlock[] }> = [];
    let currentGroup: { date: string; blocks: DateGroupBlock[] } | null = null;
    let activeJoinGroup: Extract<DateGroupBlock, { type: 'joinGroup' }> | null =
      null;

    const ensureGroup = (date: string) => {
      if (!currentGroup || currentGroup.date !== date) {
        currentGroup = { date, blocks: [] };
        groups.push(currentGroup);
      }
      return currentGroup;
    };

    for (const msg of visibleMessages) {
      if (isPlainChannelJoin(msg)) {
        if (activeJoinGroup) {
          activeJoinGroup.messages.push(msg);
        } else {
          const group = ensureGroup(msg.date);
          activeJoinGroup = { type: 'joinGroup', messages: [msg] };
          group.blocks.push(activeJoinGroup);
        }
        continue;
      }

      activeJoinGroup = null;
      const group = ensureGroup(msg.date);
      const prevBlock = group.blocks[group.blocks.length - 1];
      const prevMsg =
        prevBlock && prevBlock.type === 'message'
          ? prevBlock.message
          : undefined;
      group.blocks.push({
        type: 'message',
        message: msg,
        compact: sortOrder === 'asc' && shouldGroupWithPrevious(prevMsg, msg),
      });
    }
    return groups;
  }, [visibleMessages, sortOrder]);

  // Keep the feed pinned to the newest message when a refresh appends to it.
  // Declared before the prepend anchor effect so it can still see an active anchor.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || !stickToLatestRef.current || prependAnchorRef.current.active) {
      return;
    }
    if (sortOrder !== 'asc' || !isLatestLoaded) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleMessages, sortOrder, isLatestLoaded]);

  // Maintain scroll position when messages are prepended at the top
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = containerRef.current;
    if (!anchor.active || !el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
      onScrollTopChange?.(channelId, el.scrollTop);
    }
    anchor.active = false;
  }, [visibleMessages, channelId, onScrollTopChange]);

  // Initial scroll behavior on mount / session switch (restore saved scrollTop or jump cleanly)
  useLayoutEffect(() => {
    initialReadyRef.current = false;
    prependAnchorRef.current.active = false;
    stickToLatestRef.current = false;

    const el = containerRef.current;
    if (!el) return;

    let timerA: ReturnType<typeof setTimeout> | undefined;
    let timerB: ReturnType<typeof setTimeout> | undefined;

    if (resolvedHighlightTs && highlightRequestKey > 0) {
      if (initialScrollTop !== null && initialScrollTop !== undefined) {
        el.scrollTop = initialScrollTop;
      }
      timerA = setTimeout(() => {
        const target = el.querySelector(
          `[data-ts="${CSS.escape(resolvedHighlightTs)}"]`
        );
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        timerB = setTimeout(() => {
          if (containerRef.current) {
            onScrollTopChange?.(channelId, containerRef.current.scrollTop);
          }
          initialReadyRef.current = true;
          markReadIfAtLatestEdge();
        }, 320);
      }, 80);
    } else if (initialScrollTop !== null && initialScrollTop !== undefined) {
      el.scrollTop = initialScrollTop;
      timerA = setTimeout(() => {
        initialReadyRef.current = true;
        markReadIfAtLatestEdge();
      }, 120);
    } else {
      timerA = setTimeout(() => {
        if (isLatestLoaded && sortOrder === 'asc') {
          el.scrollTo({ top: el.scrollHeight });
          stickToLatestRef.current = true;
        } else {
          el.scrollTo({ top: 0 });
        }
        onScrollTopChange?.(channelId, el.scrollTop);
        timerB = setTimeout(() => {
          initialReadyRef.current = true;
          markReadIfAtLatestEdge();
        }, 140);
      }, 25);
    }

    return () => {
      if (timerA) clearTimeout(timerA);
      if (timerB) clearTimeout(timerB);
      if (initialReadyRef.current && containerRef.current) {
        onScrollTopChange?.(channelId, containerRef.current.scrollTop);
      }
    };
    // Intentionally scoped to sessionKey mount/switch; subsequent highlight jumps handled below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // Subsequent highlight jumps within the same mounted channel session
  useEffect(() => {
    if (highlightRequestKey === prevHighlightKeyRef.current) return;
    prevHighlightKeyRef.current = highlightRequestKey;
    if (!highlightRequestKey || !resolvedHighlightTs) return;

    const el = containerRef.current;
    if (!el) return;
    const timer = setTimeout(() => {
      const target = el.querySelector(
        `[data-ts="${CSS.escape(resolvedHighlightTs)}"]`
      );
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => {
          if (containerRef.current) {
            onScrollTopChange?.(channelId, containerRef.current.scrollTop);
          }
        }, 320);
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [highlightRequestKey, resolvedHighlightTs, channelId, onScrollTopChange]);

  const handleToggleSortOrder = useCallback(() => {
    setSortOrder((prev) => {
      const next = prev === 'asc' ? 'desc' : 'asc';
      requestAnimationFrame(() => {
        const el = containerRef.current;
        if (!el) return;
        if (isLatestLoaded && next === 'asc') {
          el.scrollTo({ top: el.scrollHeight });
        } else {
          el.scrollTo({ top: 0 });
        }
        onScrollTopChange?.(channelId, el.scrollTop);
      });
      return next;
    });
  }, [isLatestLoaded, channelId, onScrollTopChange]);

  const triggerTopLoad = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const now = Date.now();
    if (now - lastAutoTriggerRef.current < 450) return;

    if (sortOrder === 'asc') {
      if (!prevMonth || loadingPrev) return;
      lastAutoTriggerRef.current = now;
      prependAnchorRef.current = {
        active: true,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      onLoadPrev();
    } else {
      if (!nextMonth || loadingNext) return;
      lastAutoTriggerRef.current = now;
      prependAnchorRef.current = {
        active: true,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      onLoadNext();
    }
  }, [sortOrder, prevMonth, nextMonth, loadingPrev, loadingNext, onLoadPrev, onLoadNext]);

  const triggerBottomLoad = useCallback(() => {
    const now = Date.now();
    if (now - lastAutoTriggerRef.current < 450) return;

    if (sortOrder === 'asc') {
      if (!nextMonth || loadingNext) return;
      lastAutoTriggerRef.current = now;
      onLoadNext();
    } else {
      if (!prevMonth || loadingPrev) return;
      lastAutoTriggerRef.current = now;
      onLoadPrev();
    }
  }, [sortOrder, prevMonth, nextMonth, loadingPrev, loadingNext, onLoadPrev, onLoadNext]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    stickToLatestRef.current =
      sortOrder === 'asc' &&
      isLatestLoaded &&
      el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
    if (!initialReadyRef.current) return;

    onScrollTopChange?.(channelId, el.scrollTop);

    // Near top -> load earlier (in asc) or newer (in desc)
    if (el.scrollTop < 180) {
      triggerTopLoad();
    } else {
      // Near bottom -> load newer (in asc) or earlier (in desc)
      const distToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distToBottom < 180) {
        triggerBottomLoad();
      }
    }

    markReadIfAtLatestEdge();
  };

  // Also support wheel-up at top / wheel-down at bottom when a single month fits without a scrollbar
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!initialReadyRef.current) return;
    const el = containerRef.current;
    if (!el) return;

    if (e.deltaY < 0 && el.scrollTop <= 10) {
      triggerTopLoad();
    } else if (
      e.deltaY > 0 &&
      el.scrollHeight - el.scrollTop - el.clientHeight <= 10
    ) {
      triggerBottomLoad();
    }
  };

  const scrollToLatest = () => {
    const el = containerRef.current;
    if (!el) return;
    if (sortOrder === 'asc') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const monthRangeLabel = useMemo(() => {
    if (loadedMonths.length === 0) return '';
    if (loadedMonths.length === 1) return loadedMonths[0];
    return `${loadedMonths[0]} – ${loadedMonths[loadedMonths.length - 1]}`;
  }, [loadedMonths]);

  const topHasMore = sortOrder === 'asc' ? prevMonth : nextMonth;
  const topLoading = sortOrder === 'asc' ? loadingPrev : loadingNext;
  const bottomHasMore = sortOrder === 'asc' ? nextMonth : prevMonth;
  const bottomLoading = sortOrder === 'asc' ? loadingNext : loadingPrev;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Sub-toolbar: loaded month range, sort toggle, quick jump, filter */}
      <div className="border-b border-[var(--slack-border)] bg-[var(--slack-surface-bg)] px-2.5 py-1 text-[11px] sm:px-4 sm:py-1 sm:text-xs">
        <div className="flex min-h-6 items-center justify-between gap-2">
          <div className="slack-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto whitespace-nowrap text-[var(--slack-text-muted)] sm:gap-1.5">
            <span className="shrink-0">
              <span className="hidden sm:inline">{t.messageList.showing}</span>
              <strong className="text-[var(--slack-text)]">
                {visibleMessages.length}
              </strong>{' '}
              <span className="sm:hidden">{t.messageList.msgsShort}</span>
              <span className="hidden sm:inline">{t.messageList.messagesUnit}</span>
              {monthRangeLabel && (
                <span className="hidden md:inline">
                  {' '}
                  <span className="font-mono-code">
                    {t.messageList.inRange(monthRangeLabel)}
                  </span>
                </span>
              )}
            </span>

            <button
              type="button"
              onClick={handleToggleSortOrder}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--slack-border)] bg-[var(--slack-main-bg)] px-2 py-0.5 text-[11px] text-[var(--slack-text-muted)] transition hover:text-[var(--slack-text)]"
              title={t.messageList.toggleOrderTitle}
            >
              <ArrowUpDown className="h-3 w-3" />
              <span className="sm:hidden">
                {sortOrder === 'asc'
                  ? t.messageList.oldestShort
                  : t.messageList.latestShort}
              </span>
              <span className="hidden sm:inline">
                {sortOrder === 'asc'
                  ? t.messageList.oldestToLatest
                  : t.messageList.latestToOldest}
              </span>
            </button>

            {sortOrder === 'asc' && visibleMessages.length > 5 && (
              <button
                type="button"
                onClick={scrollToLatest}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--slack-border)] bg-[var(--slack-main-bg)] px-2 py-0.5 text-[11px] text-[var(--slack-link)] transition hover:bg-[var(--slack-badge-bg)]"
                title={t.messageList.scrollToLatestTitle}
              >
                <ArrowDown className="h-3 w-3" />
                {t.messageList.latestJumpBtn}
              </button>
            )}

            {hiddenReplyCount > 0 && (
              <button
                type="button"
                onClick={() => setShowHiddenReplies((v) => !v)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition ${
                  showHiddenReplies
                    ? 'border-[var(--slack-accent)] bg-[var(--slack-accent)]/10 text-[var(--slack-link)]'
                    : 'border-[var(--slack-border)] hover:bg-[var(--slack-badge-bg)]'
                }`}
                title={t.messageList.threadRepliesTooltip}
              >
                <Filter className="h-3 w-3" />
                <span className="sm:hidden">+{hiddenReplyCount}</span>
                <span className="hidden sm:inline">
                  {showHiddenReplies
                    ? t.messageList.hidingReplies(hiddenReplyCount)
                    : t.messageList.plusReplies(hiddenReplyCount)}
                </span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setMobileFilterOpen((v) => !v)}
            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 sm:hidden ${
              mobileFilterOpen || localFilter
                ? 'border-[var(--slack-accent)] bg-[var(--slack-accent)]/10 text-[var(--slack-link)]'
                : 'border-[var(--slack-border)] bg-[var(--slack-main-bg)] text-[var(--slack-text-muted)]'
            }`}
            aria-label={t.messageList.filterMessagesLabel}
          >
            <Search className="h-3.5 w-3.5" />
          </button>

          <div className="relative hidden shrink-0 items-center sm:flex">
            <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--slack-text-muted)]" />
            <input
              type="text"
              value={localFilter}
              onChange={(e) => setLocalFilter(e.target.value)}
              placeholder={t.messageList.filterPlaceholder}
              className="h-6 w-52 rounded-md border border-[var(--slack-border)] bg-[var(--slack-main-bg)] pr-6 pl-7 text-xs text-[var(--slack-text)] placeholder:text-[var(--slack-text-muted)] focus:border-[var(--slack-accent)] focus:outline-none"
            />
            {localFilter && (
              <button
                type="button"
                onClick={() => setLocalFilter('')}
                className="absolute right-1.5 text-[var(--slack-text-muted)] hover:text-[var(--slack-text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {mobileFilterOpen && (
          <div className="relative mt-1.5 flex items-center sm:hidden">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--slack-text-muted)]" />
            <input
              type="text"
              value={localFilter}
              onChange={(e) => setLocalFilter(e.target.value)}
              placeholder={t.messageList.filterPlaceholder}
              autoFocus
              className="w-full rounded-md border border-[var(--slack-border)] bg-[var(--slack-main-bg)] py-1.5 pr-7 pl-8 text-xs text-[var(--slack-text)] placeholder:text-[var(--slack-text-muted)] focus:border-[var(--slack-accent)] focus:outline-none"
            />
            {localFilter && (
              <button
                type="button"
                onClick={() => setLocalFilter('')}
                className="absolute right-2 text-[var(--slack-text-muted)] hover:text-[var(--slack-text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Scrollable feed with infinite loading */}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        className="slack-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-6 sm:pb-8"
      >
        {/* Top infinite-load sentinel / control */}
        <div className="flex items-center justify-center pt-3 pb-1">
          {topLoading ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--slack-border)] bg-[var(--slack-surface-bg)] px-3.5 py-1 text-xs text-[var(--slack-text-muted)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--slack-accent)]" />
              <span>{t.messageList.loadingMonth(topHasMore || '')}</span>
            </div>
          ) : topHasMore ? (
            <button
              type="button"
              onClick={triggerTopLoad}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--slack-border)] bg-[var(--slack-surface-bg)] px-3.5 py-1 text-xs font-medium text-[var(--slack-link)] transition hover:bg-[var(--slack-badge-bg)]"
            >
              <ArrowUp className="h-3.5 w-3.5" />
              {sortOrder === 'asc'
                ? t.messageList.loadEarlierMonth(topHasMore)
                : t.messageList.loadNewerMonth(topHasMore)}
            </button>
          ) : visibleMessages.length > 0 ? (
            <span className="text-[11px] text-[var(--slack-text-muted)]">
              {sortOrder === 'asc'
                ? t.messageList.beginningHistory
                : t.messageList.latestMessages}
            </span>
          ) : null}
        </div>

        {dateGroups.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 py-16 text-center text-[var(--slack-text-muted)]">
            <MessageSquare className="mb-3 h-10 w-10 opacity-40" />
            <p className="text-sm font-medium text-[var(--slack-text)]">
              {t.messageList.noMessagesTitle}
            </p>
            <p className="mt-1 text-xs">{t.messageList.noMessagesHint}</p>
          </div>
        ) : (
          dateGroups.map((group) => (
            <div key={group.date} className="relative">
              {/* Sticky Date Divider Pill */}
              <div className="sticky top-0 z-10 flex items-center justify-center py-3">
                <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-[var(--slack-border)]" />
                <span className="relative rounded-full border border-[var(--slack-border)] bg-[var(--slack-main-bg)] px-3.5 py-0.5 text-xs font-semibold text-[var(--slack-text)] shadow-2xs">
                  {formatDateDivider(group.date, locale)}
                </span>
              </div>

              {group.blocks.map((block, idx) =>
                block.type === 'joinGroup' ? (
                  <ChannelJoinGroup
                    key={`join-${group.date}-${block.messages[0]?.ts || idx}`}
                    messages={block.messages}
                    channelId={channelId}
                    channelName={channelName}
                    highlightTs={highlightTs}
                    onNavigateChannel={onNavigateChannel}
                  />
                ) : (
                  <MessageItem
                    key={block.message.ts}
                    message={block.message}
                    channelId={channelId}
                    month={block.message.date.slice(0, 7) || loadedMonths[0] || ''}
                    compact={block.compact}
                    isHighlighted={messageMatchesTs(block.message, highlightTs)}
                    isThreadOpen={activeThreadTs === block.message.ts}
                    onOpenThread={onOpenThread}
                    onNavigateChannel={onNavigateChannel}
                    onPreviewFile={onPreviewFile}
                  />
                )
              )}
            </div>
          ))
        )}

        {/* Bottom infinite-load sentinel / control */}
        <div className="flex items-center justify-center pt-4 pb-[calc(0.5rem+var(--safe-bottom))]">
          {bottomLoading ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--slack-border)] bg-[var(--slack-surface-bg)] px-3.5 py-1 text-xs text-[var(--slack-text-muted)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--slack-accent)]" />
              <span>{t.messageList.loadingMonth(bottomHasMore || '')}</span>
            </div>
          ) : bottomHasMore ? (
            <button
              type="button"
              onClick={triggerBottomLoad}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--slack-border)] bg-[var(--slack-surface-bg)] px-3.5 py-1 text-xs font-medium text-[var(--slack-link)] transition hover:bg-[var(--slack-badge-bg)]"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              {sortOrder === 'asc'
                ? t.messageList.loadNewerMonth(bottomHasMore)
                : t.messageList.loadEarlierMonth(bottomHasMore)}
            </button>
          ) : visibleMessages.length > 0 ? (
            <span className="text-[11px] text-[var(--slack-text-muted)]">
              {sortOrder === 'asc'
                ? t.messageList.endHistoryLatest
                : t.messageList.beginningHistory}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
};
