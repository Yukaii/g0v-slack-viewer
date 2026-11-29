import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  Download,
  ExternalLink,
  Keyboard,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { fetchChannelMessages, fetchChannels, fetchStats } from './api';
import type {
  ArchiveMessage,
  ArchiveStats,
  ChannelDetailResponse,
  ChannelSummary,
  MessageFile,
} from './types';
import {
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
  isChannelUnread,
  loadDesktopSidebarOpen,
  loadReadState,
  loadRecentChannels,
  loadShortcuts,
  loadSidebarWidth,
  loadStarredChannels,
  loadTheme,
  markChannelRead,
  recordRecentChannel,
  saveDesktopSidebarOpen,
  saveReadState,
  saveShortcuts,
  saveSidebarWidth,
  saveStarredChannels,
  saveTheme,
  type ChannelReadState,
} from './utils/storage';
import {
  DEFAULT_SHORTCUTS,
  formatKeyBinding,
  matchesKeyBinding,
  type KeyBinding,
  type ShortcutActionId,
  type ShortcutMap,
} from './utils/shortcuts';
import {
  dedupeAndMergeMessages,
  messageOrReplyMatchesTs,
} from './utils/dedupeMessages';
import { useI18n } from './i18n/I18nContext';
import { Sidebar } from './components/Sidebar';
import { ChannelHeader, type ChannelInfoTab } from './components/ChannelHeader';
import { MessageList } from './components/MessageList';
import { MessageListSkeleton } from './components/MessageListSkeleton';
import { ThreadPanel } from './components/ThreadPanel';
import { ChannelInfoPanel } from './components/ChannelInfoPanel';
import { ChannelDirectory } from './components/ChannelDirectory';
import { ChannelMapProvider } from './context/ChannelMapContext';
import { CommandPalette, type PaletteMode } from './components/CommandPalette';
import { ImageLightbox } from './components/ImageLightbox';
import { G0vLogo } from './components/G0vLogo';
import { LanguagePicker } from './components/LanguagePicker';
import { ThemePicker } from './components/ThemePicker';
import { PreferencesModal } from './components/PreferencesModal';
import { PwaUpdateBanner } from './components/PwaUpdateBanner';
import { useIosPwaBlurWorkaround } from './hooks/useIosPwaBlurWorkaround';
import { usePwaInstall } from './hooks/usePwaInstall';
import { APP_THEMES, getThemeMeta, type AppThemeId } from './utils/themes';

// Duplicated in the boot prefetch script in index.html; keep both in sync
const DEFAULT_CHANNEL_ID = 'C02G2SXKX'; // #general

interface RouteState {
  viewMode: 'channel' | 'directory';
  channelId: string;
  month?: string;
  highlightTs?: string;
}

// Mirrored by the boot prefetch script in index.html
function parseLocation(): RouteState {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const ts = params.get('ts') || undefined;

  if (path === '/channels') {
    return { viewMode: 'directory', channelId: DEFAULT_CHANNEL_ID };
  }

  const chMatch = path.match(/^\/channel\/([^/]+)(?:\/(\d{4}-\d{2}))?\/?$/);
  if (chMatch) {
    return {
      viewMode: 'channel',
      channelId: decodeURIComponent(chMatch[1]),
      month: chMatch[2],
      highlightTs: ts,
    };
  }

  return {
    viewMode: 'channel',
    channelId: DEFAULT_CHANNEL_ID,
    highlightTs: ts,
  };
}

function mergeMessages(
  existing: ArchiveMessage[],
  incoming: ArchiveMessage[]
): ArchiveMessage[] {
  return dedupeAndMergeMessages(existing, incoming);
}

const MAX_CACHED_CHANNELS = 30;

interface AppRouteState {
  viewMode: 'channel' | 'directory';
  channelId: string;
  month?: string;
  highlightTs?: string;
  forceMonthReload?: boolean;
  seq: number;
}

interface MessageListRestoreState {
  scrollTop: number | null;
  sortOrder: 'asc' | 'desc';
  showHiddenReplies: boolean;
  localFilter: string;
}

interface CachedChannelState extends MessageListRestoreState {
  detail: ChannelDetailResponse;
  loadedMonths: string[];
  loadedMessages: ArchiveMessage[];
  prevMonthToLoad: string | null;
  nextMonthToLoad: string | null;
  lastHighlightTs?: string;
}

const DEFAULT_LIST_RESTORE: MessageListRestoreState = {
  scrollTop: null,
  sortOrder: 'asc',
  showHiddenReplies: false,
  localFilter: '',
};

function getInitialRoute(): AppRouteState {
  const parsed = parseLocation();
  return { ...parsed, seq: 0 };
}

export const App: React.FC = () => {
  const initialRoute = useMemo(() => getInitialRoute(), []);
  const { t } = useI18n();

  const [theme, setTheme] = useState<AppThemeId>(() => loadTheme());
  const [stats, setStats] = useState<ArchiveStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [starredIds, setStarredIds] = useState<string[]>(() =>
    loadStarredChannels()
  );
  const [recentIds, setRecentIds] = useState<string[]>(() =>
    loadRecentChannels()
  );
  const [readState, setReadState] = useState<ChannelReadState | null>(() =>
    loadReadState()
  );

  const [routeState, setRouteState] = useState<AppRouteState>(initialRoute);
  const viewMode = routeState.viewMode;
  const activeChannelId = routeState.channelId;
  const highlightTs = routeState.highlightTs;

  const [channelDetail, setChannelDetail] =
    useState<ChannelDetailResponse | null>(null);
  const [loadedMonths, setLoadedMonths] = useState<string[]>([]);
  const [loadedMessages, setLoadedMessages] = useState<ArchiveMessage[]>([]);
  const [prevMonthToLoad, setPrevMonthToLoad] = useState<string | null>(null);
  const [nextMonthToLoad, setNextMonthToLoad] = useState<string | null>(null);
  const [listRestoreState, setListRestoreState] =
    useState<MessageListRestoreState>(DEFAULT_LIST_RESTORE);
  const [highlightRequestKey, setHighlightRequestKey] = useState(
    initialRoute.highlightTs ? 1 : 0
  );
  const [loadingPrev, setLoadingPrev] = useState(false);
  const [loadingNext, setLoadingNext] = useState(false);

  const [channelLoading, setChannelLoading] = useState(
    initialRoute.viewMode === 'channel'
  );
  const [channelError, setChannelError] = useState<string | null>(null);
  const sessionRef = useRef(0);
  const highlightSeqRef = useRef(initialRoute.highlightTs ? 1 : 0);
  const channelCacheRef = useRef<Map<string, CachedChannelState>>(new Map());

  const [activeThread, setActiveThread] = useState<ArchiveMessage | null>(null);
  const [channelInfoTab, setChannelInfoTab] = useState<ChannelInfoTab | null>(
    null
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMode, setPaletteMode] = useState<PaletteMode>('switcher');
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(() => loadShortcuts());
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState<boolean>(() =>
    loadDesktopSidebarOpen()
  );
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    loadSidebarWidth()
  );
  const [previewFile, setPreviewFile] = useState<MessageFile | null>(null);
  const { canInstall: canInstallPwa, promptInstall: handleInstallPwa } =
    usePwaInstall();
  useIosPwaBlurWorkaround();

  const quickSwitcherLabel = useMemo(
    () => formatKeyBinding(shortcuts.quickSwitcher),
    [shortcuts.quickSwitcher]
  );
  const toggleSidebarLabel = useMemo(
    () => formatKeyBinding(shortcuts.toggleSidebar),
    [shortcuts.toggleSidebar]
  );
  const openDirectoryLabel = useMemo(
    () => formatKeyBinding(shortcuts.openDirectory),
    [shortcuts.openDirectory]
  );
  const toggleChannelInfoLabel = useMemo(
    () => formatKeyBinding(shortcuts.toggleChannelInfo),
    [shortcuts.toggleChannelInfo]
  );

  const toggleDesktopSidebar = useCallback(() => {
    setDesktopSidebarOpen((prev) => {
      const next = !prev;
      saveDesktopSidebarOpen(next);
      return next;
    });
  }, []);

  const handleResizeSidebarWidth = useCallback((nextWidth: number) => {
    const clamped = clampSidebarWidth(nextWidth);
    setSidebarWidth(clamped);
    saveSidebarWidth(clamped);
  }, []);

  const handleResetSidebarWidth = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const handleUpdateShortcut = useCallback(
    (action: ShortcutActionId, binding: KeyBinding) => {
      setShortcuts((prev) => {
        const next = { ...prev, [action]: binding };
        saveShortcuts(next);
        return next;
      });
    },
    []
  );

  const handleResetShortcut = useCallback((action: ShortcutActionId) => {
    setShortcuts((prev) => {
      const next = { ...prev, [action]: DEFAULT_SHORTCUTS[action] };
      saveShortcuts(next);
      return next;
    });
  }, []);

  const handleResetAllPreferences = useCallback(() => {
    const defaults = { ...DEFAULT_SHORTCUTS };
    setShortcuts(defaults);
    saveShortcuts(defaults);
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const cycleTheme = useCallback(() => {
    setTheme((prev) => {
      const idx = APP_THEMES.findIndex((t) => t.id === prev);
      return APP_THEMES[(idx + 1) % APP_THEMES.length].id;
    });
  }, []);

  // Apply data-theme attribute, dark class, and responsive PWA theme-color meta tag
  useEffect(() => {
    const root = document.documentElement;
    const meta = getThemeMeta(theme);
    root.setAttribute('data-theme', theme);
    if (meta.isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    saveTheme(theme);

    const smQuery = window.matchMedia?.('(min-width: 640px)');
    const syncThemeColor = () => {
      const themeColorMeta = document.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]'
      );
      if (!themeColorMeta) return;
      // On < 640px the dark workspace top bar is hidden and ChannelHeader sits at y=0
      const hasDesktopTopBar = smQuery ? smQuery.matches : window.innerWidth >= 640;
      themeColorMeta.content = hasDesktopTopBar ? meta.themeColor : meta.swatchBg;
    };

    syncThemeColor();
    smQuery?.addEventListener('change', syncThemeColor);
    return () => {
      smQuery?.removeEventListener('change', syncThemeColor);
    };
  }, [theme]);

  const openPalette = useCallback((mode: PaletteMode) => {
    setPaletteMode(mode);
    setPaletteOpen(true);
  }, []);

  // Global customizable keyboard shortcuts
  useEffect(() => {
    if (preferencesOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (matchesKeyBinding(e, shortcuts.toggleSidebar)) {
        e.preventDefault();
        toggleDesktopSidebar();
        return;
      }

      if (matchesKeyBinding(e, shortcuts.openDirectory)) {
        e.preventDefault();
        setPaletteOpen(false);
        setRouteState((prev) => ({
          ...prev,
          viewMode: 'directory',
          seq: prev.seq + 1,
        }));
        setActiveThread(null);
        setChannelInfoTab(null);
        window.history.pushState(null, '', '/channels');
        return;
      }

      if (matchesKeyBinding(e, shortcuts.searchMessages)) {
        e.preventDefault();
        setPaletteOpen((prevOpen) => {
          if (!prevOpen) {
            setPaletteMode('search');
            return true;
          }
          if (paletteMode !== 'search') {
            setPaletteMode('search');
            return true;
          }
          return false;
        });
        return;
      }

      if (matchesKeyBinding(e, shortcuts.quickSwitcher)) {
        e.preventDefault();
        setPaletteOpen((prevOpen) => {
          if (!prevOpen) {
            setPaletteMode('switcher');
            return true;
          }
          if (paletteMode !== 'switcher') {
            setPaletteMode('switcher');
            return true;
          }
          return false;
        });
        return;
      }

      if (
        viewMode === 'channel' &&
        matchesKeyBinding(e, shortcuts.toggleChannelInfo)
      ) {
        e.preventDefault();
        setActiveThread(null);
        setChannelInfoTab((prev) => (prev === 'about' ? null : 'about'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paletteMode, preferencesOpen, shortcuts, toggleDesktopSidebar, viewMode]);

  // Load workspace stats & channels on mount: paint the last persisted copy
  // immediately, then swap in the network response only if it differs
  useEffect(() => {
    fetchStats((stale) => {
      setStats(stale);
      setStatsLoading(false);
    })
      .then(({ data, changed }) => {
        if (changed) setStats(data);
      })
      .catch((err) => console.warn('Stats load failed:', err))
      .finally(() => setStatsLoading(false));
    fetchChannels((stale) => {
      setChannels(stale);
      setChannelsLoading(false);
    })
      .then(({ data, changed }) => {
        if (changed) setChannels(data);
      })
      .catch((err) => console.warn('Channels load failed:', err))
      .finally(() => setChannelsLoading(false));
  }, []);

  // Treat channels we have never tracked as read at their current last post,
  // so only archive updates after the baseline surface as unread
  useEffect(() => {
    if (channels.length === 0) return;
    setReadState((prev) => {
      const base = prev ?? {};
      let next: ChannelReadState | null = null;
      for (const ch of channels) {
        if (base[ch.id] === undefined && ch.lastPostedAt) {
          next = next ?? { ...base };
          next[ch.id] = ch.lastPostedAt;
        }
      }
      return next ?? prev;
    });
  }, [channels]);

  useEffect(() => {
    if (readState) saveReadState(readState);
  }, [readState]);

  // Sync browser back/forward
  useEffect(() => {
    const onPopState = () => {
      const next = parseLocation();
      setRouteState((prev) => ({
        ...next,
        forceMonthReload: false,
        seq: prev.seq + 1,
      }));
      setActiveThread(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const setCacheEntry = useCallback(
    (channelId: string, entry: CachedChannelState) => {
      const cache = channelCacheRef.current;
      cache.delete(channelId);
      cache.set(channelId, entry);
      if (cache.size > MAX_CACHED_CHANNELS) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey) cache.delete(oldestKey);
      }
    },
    []
  );

  const loadChannel = useCallback(
    async (
      channelId: string,
      month?: string,
      ts?: string,
      forceMonthReload?: boolean
    ) => {
      const cached = channelCacheRef.current.get(channelId);
      const canRestoreCached =
        !forceMonthReload &&
        Boolean(cached) &&
        (!month || cached!.loadedMonths.includes(month)) &&
        (!ts ||
          cached!.loadedMessages.some((m) => messageOrReplyMatchesTs(m, ts)));

      if (canRestoreCached && cached) {
        // Touch LRU entry without discarding loaded messages or scroll state
        setCacheEntry(channelId, cached);
        const mySession = ++sessionRef.current;
        setChannelError(null);
        setChannelLoading(false);
        setLoadingPrev(false);
        setLoadingNext(false);
        setChannelDetail(cached.detail);
        setLoadedMonths(cached.loadedMonths);
        setLoadedMessages(cached.loadedMessages);
        setPrevMonthToLoad(cached.prevMonthToLoad);
        setNextMonthToLoad(cached.nextMonthToLoad);
        setListRestoreState({
          scrollTop: cached.scrollTop,
          sortOrder: cached.sortOrder,
          showHiddenReplies: cached.showHiddenReplies,
          localFilter: cached.localFilter,
        });
        if (ts && (ts !== cached.lastHighlightTs || cached.scrollTop === null)) {
          cached.lastHighlightTs = ts;
          setHighlightRequestKey(++highlightSeqRef.current);
        } else {
          setHighlightRequestKey(0);
        }
        if (sessionRef.current === mySession) {
          setRecentIds(recordRecentChannel(channelId));
        }
        return;
      }

      const mySession = ++sessionRef.current;
      setChannelLoading(true);
      setChannelError(null);
      setLoadingPrev(false);
      setLoadingNext(false);
      const initialSortOrder = cached ? cached.sortOrder : 'asc';
      const initialShowHidden = cached ? cached.showHiddenReplies : false;

      const applyInitial = (data: ChannelDetailResponse) => {
        const dedupedMessages = dedupeAndMergeMessages(data.messages);
        const nextRestore: MessageListRestoreState = {
          scrollTop: null,
          sortOrder: initialSortOrder,
          showHiddenReplies: initialShowHidden,
          localFilter: '',
        };
        const newEntry: CachedChannelState = {
          detail: data,
          loadedMonths: [data.activeMonth],
          loadedMessages: dedupedMessages,
          prevMonthToLoad: data.previousMonth,
          nextMonthToLoad: data.nextMonth,
          lastHighlightTs: ts,
          ...nextRestore,
        };
        setCacheEntry(channelId, newEntry);
        setChannelDetail(data);
        setLoadedMonths(newEntry.loadedMonths);
        setLoadedMessages(newEntry.loadedMessages);
        setPrevMonthToLoad(newEntry.prevMonthToLoad);
        setNextMonthToLoad(newEntry.nextMonthToLoad);
        setListRestoreState(nextRestore);
        setHighlightRequestKey(ts ? ++highlightSeqRef.current : 0);
        setRecentIds(recordRecentChannel(channelId));
        setChannelLoading(false);
      };

      // Fold a newer network copy into what the persisted copy already rendered,
      // keeping any months the user paged in while the request was in flight
      const applyRevalidated = (data: ChannelDetailResponse) => {
        const entry = channelCacheRef.current.get(channelId);
        if (!entry) return;
        const onlyThisMonthLoaded =
          entry.loadedMonths.length === 1 &&
          entry.loadedMonths[0] === data.activeMonth;
        const nextMessages = onlyThisMonthLoaded
          ? dedupeAndMergeMessages(data.messages)
          : mergeMessages(entry.loadedMessages, data.messages);
        const nextMonths = Array.from(
          new Set([...entry.loadedMonths, data.activeMonth])
        ).sort();
        entry.detail = data;
        entry.loadedMessages = nextMessages;
        entry.loadedMonths = nextMonths;
        if (nextMonths[0] === data.activeMonth) {
          entry.prevMonthToLoad = data.previousMonth;
        }
        if (nextMonths[nextMonths.length - 1] === data.activeMonth) {
          entry.nextMonthToLoad = data.nextMonth;
        }
        setChannelDetail(data);
        setLoadedMessages(nextMessages);
        setLoadedMonths(nextMonths);
        setPrevMonthToLoad(entry.prevMonthToLoad);
        setNextMonthToLoad(entry.nextMonthToLoad);
      };

      let shownStale = false;
      try {
        const { data, changed } = await fetchChannelMessages(
          channelId,
          month,
          (stale) => {
            if (sessionRef.current !== mySession) return;
            shownStale = true;
            applyInitial(stale);
          }
        );
        if (sessionRef.current !== mySession) return;
        if (!shownStale) {
          applyInitial(data);
        } else if (changed) {
          applyRevalidated(data);
        }
      } catch (err) {
        if (sessionRef.current !== mySession) return;
        if (shownStale) {
          // Offline or upstream down: keep showing the persisted copy
          console.warn('Channel revalidation failed:', err);
          return;
        }
        const fallbackMsg = t.app.failedLoadChannel;
        setChannelError(err instanceof Error ? err.message : fallbackMsg);
        setChannelLoading(false);
      }
    },
    [setCacheEntry, t.app.failedLoadChannel]
  );

  // Fetch or restore channel messages on route changes in channel mode
  useEffect(() => {
    if (routeState.viewMode !== 'channel') return;
    loadChannel(
      routeState.channelId,
      routeState.month,
      routeState.highlightTs,
      routeState.forceMonthReload
    );
  }, [routeState, loadChannel]);

  const loadPrevMonth = useCallback(async () => {
    if (!prevMonthToLoad || loadingPrev || channelLoading) return;
    const mySession = sessionRef.current;
    const targetChannelId = activeChannelId;
    const targetMonth = prevMonthToLoad;
    setLoadingPrev(true);
    let data: ChannelDetailResponse;
    try {
      ({ data } = await fetchChannelMessages(targetChannelId, targetMonth));
    } catch (err) {
      console.warn('Failed to load previous month:', err);
      if (sessionRef.current === mySession) {
        setLoadingPrev(false);
      }
      return;
    }
    if (sessionRef.current !== mySession) return;
    const entry = channelCacheRef.current.get(targetChannelId);
    const nextMessages = mergeMessages(
      entry ? entry.loadedMessages : loadedMessages,
      data.messages
    );
    const nextMonths = Array.from(
      new Set([data.activeMonth, ...(entry ? entry.loadedMonths : loadedMonths)])
    ).sort();
    if (entry) {
      entry.loadedMessages = nextMessages;
      entry.loadedMonths = nextMonths;
      entry.prevMonthToLoad = data.previousMonth;
    }
    setLoadedMessages(nextMessages);
    setLoadedMonths(nextMonths);
    setPrevMonthToLoad(data.previousMonth);
    setLoadingPrev(false);
  }, [
    activeChannelId,
    prevMonthToLoad,
    loadingPrev,
    channelLoading,
    loadedMessages,
    loadedMonths,
  ]);

  const loadNextMonth = useCallback(async () => {
    if (!nextMonthToLoad || loadingNext || channelLoading) return;
    const mySession = sessionRef.current;
    const targetChannelId = activeChannelId;
    const targetMonth = nextMonthToLoad;
    setLoadingNext(true);
    let data: ChannelDetailResponse;
    try {
      ({ data } = await fetchChannelMessages(targetChannelId, targetMonth));
    } catch (err) {
      console.warn('Failed to load next month:', err);
      if (sessionRef.current === mySession) {
        setLoadingNext(false);
      }
      return;
    }
    if (sessionRef.current !== mySession) return;
    const entry = channelCacheRef.current.get(targetChannelId);
    const nextMessages = mergeMessages(
      entry ? entry.loadedMessages : loadedMessages,
      data.messages
    );
    const nextMonths = Array.from(
      new Set([...(entry ? entry.loadedMonths : loadedMonths), data.activeMonth])
    ).sort();
    if (entry) {
      entry.loadedMessages = nextMessages;
      entry.loadedMonths = nextMonths;
      entry.nextMonthToLoad = data.nextMonth;
    }
    setLoadedMessages(nextMessages);
    setLoadedMonths(nextMonths);
    setNextMonthToLoad(data.nextMonth);
    setLoadingNext(false);
  }, [
    activeChannelId,
    nextMonthToLoad,
    loadingNext,
    channelLoading,
    loadedMessages,
    loadedMonths,
  ]);

  const handleScrollTopChange = useCallback(
    (channelId: string, scrollTop: number) => {
      const entry = channelCacheRef.current.get(channelId);
      if (entry) {
        entry.scrollTop = scrollTop;
      }
    },
    []
  );

  const handleViewPrefsChange = useCallback(
    (
      channelId: string,
      prefs: {
        sortOrder: 'asc' | 'desc';
        showHiddenReplies: boolean;
        localFilter: string;
      }
    ) => {
      const entry = channelCacheRef.current.get(channelId);
      if (entry) {
        entry.sortOrder = prefs.sortOrder;
        entry.showHiddenReplies = prefs.showHiddenReplies;
        entry.localFilter = prefs.localFilter;
      }
    },
    []
  );

  const navigateToChannel = useCallback(
    (channelId: string, month?: string, ts?: string) => {
      setActiveThread(null);
      setRouteState((prev) => {
        if (
          prev.viewMode === 'channel' &&
          prev.channelId === channelId &&
          !month &&
          !ts
        ) {
          return prev;
        }
        return {
          viewMode: 'channel',
          channelId,
          month,
          highlightTs: ts,
          forceMonthReload: false,
          seq: prev.seq + 1,
        };
      });

      const path = month
        ? `/channel/${encodeURIComponent(channelId)}/${encodeURIComponent(month)}`
        : `/channel/${encodeURIComponent(channelId)}`;
      const fullUrl = ts ? `${path}?ts=${encodeURIComponent(ts)}` : path;
      if (window.location.pathname + window.location.search !== fullUrl) {
        window.history.pushState(null, '', fullUrl);
      }
    },
    []
  );

  const handleSelectMonth = useCallback(
    (month: string) => {
      setActiveThread(null);
      setRouteState((prev) => ({
        viewMode: 'channel',
        channelId: prev.channelId,
        month,
        highlightTs: undefined,
        forceMonthReload: true,
        seq: prev.seq + 1,
      }));
      const path = `/channel/${encodeURIComponent(
        activeChannelId
      )}/${encodeURIComponent(month)}`;
      if (window.location.pathname + window.location.search !== path) {
        window.history.pushState(null, '', path);
      }
    },
    [activeChannelId]
  );

  const navigateToDirectory = useCallback(() => {
    setRouteState((prev) => ({
      ...prev,
      viewMode: 'directory',
      seq: prev.seq + 1,
    }));
    setActiveThread(null);
    setChannelInfoTab(null);
    window.history.pushState(null, '', '/channels');
  }, []);

  const toggleStar = useCallback((channelId: string) => {
    setStarredIds((prev) => {
      const next = prev.includes(channelId)
        ? prev.filter((id) => id !== channelId)
        : [...prev, channelId];
      saveStarredChannels(next);
      return next;
    });
  }, []);

  const activeChannelSummary = useMemo(
    () => channels.find((c) => c.id === activeChannelId),
    [channels, activeChannelId]
  );

  const unreadChannelIds = useMemo(() => {
    const ids = new Set<string>();
    if (!readState) return ids;
    for (const ch of channels) {
      if (isChannelUnread(ch.lastPostedAt, readState[ch.id])) ids.add(ch.id);
    }
    return ids;
  }, [channels, readState]);

  // Called once the newest loaded message is actually visible in the feed
  const handleMarkRead = useCallback(
    (readAt: number) => {
      setReadState((prev) => {
        const base = prev ?? {};
        return markChannelRead(base, activeChannelId, readAt) ?? prev;
      });
    },
    [activeChannelId]
  );

  const handleOpenThread = useCallback((msg: ArchiveMessage) => {
    setChannelInfoTab(null);
    setActiveThread(msg);
  }, []);

  const handleToggleInfo = useCallback(() => {
    setActiveThread(null);
    setChannelInfoTab((prev) => (prev === 'about' ? null : 'about'));
  }, []);

  const handleToggleMembers = useCallback(() => {
    setActiveThread(null);
    setChannelInfoTab((prev) => (prev === 'members' ? null : 'members'));
  }, []);

  const closeChannelInfo = useCallback(() => setChannelInfoTab(null), []);
  const toggleActiveChannelStar = useCallback(
    () => toggleStar(activeChannelId),
    [toggleStar, activeChannelId]
  );

  const closeMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);
  const openMobileSidebar = useCallback(() => setMobileSidebarOpen(true), []);
  const openSwitcher = useCallback(() => openPalette('switcher'), [openPalette]);
  const openSearch = useCallback(() => openPalette('search'), [openPalette]);
  const selectChannelRoot = useCallback(
    (cid: string) => navigateToChannel(cid),
    [navigateToChannel]
  );

  const activeDetail =
    channelDetail?.channelId === activeChannelId ? channelDetail : null;
  const isChannelPending = !activeDetail && !channelError;
  const sessionKey = activeDetail
    ? `${activeDetail.channelId}:${activeDetail.activeMonth}`
    : `${activeChannelId}:loading`;

  return (
    <ChannelMapProvider channels={channels}>
    <div className="flex h-dvh w-full max-w-full flex-col overflow-hidden bg-[var(--slack-main-bg)] text-[var(--slack-text)]">
      {/* Real fixed opaque top cap for iOS 26/27 standalone PWA scroll-edge sampling */}
      <div className="ios-pwa-top-cap" aria-hidden="true" />

      {/* Top Slack Workspace Bar */}
      <div className="hidden shrink-0 border-b-2 border-[var(--g0v-brand-accent)] bg-[var(--slack-top-bg)] pt-[var(--pwa-top-inset)] text-white sm:block">
        <div className="flex h-9 items-center justify-between gap-3 pr-[max(0.75rem,var(--safe-right))] pl-[max(0.75rem,var(--safe-left))]">
        <div className="hidden shrink-0 items-center gap-2 text-xs text-white/75 md:flex">
          <G0vLogo variant="wordmark" size="sm" />
          <span className="whitespace-nowrap font-semibold tracking-tight text-white">
            {t.topBar.subtitle}
          </span>
          <span className="hidden shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-white/75 lg:inline-block">
            零時政府
          </span>
        </div>

        {/* Centered Global Search Trigger */}
        <button
          type="button"
          onClick={openSwitcher}
          className="flex h-6 w-full max-w-xl items-center justify-between rounded-md border border-white/15 bg-white/15 px-2.5 text-xs text-white/85 transition hover:bg-white/25"
        >
          <span className="flex items-center gap-2 truncate">
            <Search className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate sm:hidden">{t.topBar.jumpOrSearchShort}</span>
            <span className="hidden truncate sm:inline">{t.topBar.jumpOrSearchLong}</span>
          </span>
          <kbd className="hidden rounded bg-black/25 px-1.5 py-0.2 text-[10px] font-medium text-white/80 sm:inline">
            {quickSwitcherLabel}
          </kbd>
        </button>

        {/* Right utility controls */}
        <div className="flex shrink-0 items-center gap-1">
          {canInstallPwa && (
            <button
              type="button"
              onClick={() => void handleInstallPwa()}
              title={t.pwa.installAppTitle}
              aria-label={t.pwa.installAppTitle}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-white/20 bg-[var(--g0v-brand-accent)]/90 px-2 text-xs font-medium text-white transition hover:bg-[var(--g0v-brand-accent)]"
            >
              <Download className="h-3 w-3 shrink-0" />
              <span className="hidden xl:inline">{t.pwa.installApp}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setPreferencesOpen(true)}
            title={t.topBar.customizeTitle}
            aria-label={t.topBar.customizeTitle}
            className="inline-flex h-6 items-center justify-center rounded-md border border-white/15 bg-white/10 px-2 text-xs font-medium text-white/90 transition hover:bg-white/20"
          >
            <Keyboard className="h-3.5 w-3.5 opacity-90" />
          </button>
          <LanguagePicker />
          <ThemePicker theme={theme} onSelectTheme={setTheme} />
          <a
            href="https://github.com/Yukaii/g0v-slack-viewer"
            target="_blank"
            rel="noopener noreferrer"
            title={t.topBar.githubTitle}
            aria-label={t.topBar.githubTitle}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-white/80 transition hover:bg-white/15 hover:text-white"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current" aria-hidden="true">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
          </a>
          <a
            href="https://g0v-slack-archive.g0v.ronny.tw/"
            target="_blank"
            rel="noopener noreferrer"
            title={t.topBar.archiveLinkTitle}
            aria-label={t.topBar.archiveLinkTitle}
            className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-white/80 transition hover:bg-white/15 hover:text-white"
          >
            <Archive className="h-3.5 w-3.5" />
            <ExternalLink className="h-2.5 w-2.5 opacity-70" />
          </a>
        </div>
        </div>
      </div>

      {/* Main 3-Pane Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          channels={channels}
          channelsLoading={channelsLoading}
          stats={stats}
          statsLoading={statsLoading}
          activeChannelId={activeChannelId}
          viewMode={viewMode}
          starredIds={starredIds}
          recentIds={recentIds}
          unreadIds={unreadChannelIds}
          desktopOpen={desktopSidebarOpen}
          width={sidebarWidth}
          onResizeWidth={handleResizeSidebarWidth}
          onResetWidth={handleResetSidebarWidth}
          quickSwitcherShortcut={quickSwitcherLabel}
          mobileOpen={mobileSidebarOpen}
          onCloseMobile={closeMobileSidebar}
          onSelectChannel={selectChannelRoot}
          onOpenDirectory={navigateToDirectory}
          onOpenSwitcher={openSwitcher}
          onOpenSearch={openSearch}
          theme={theme}
          onToggleTheme={cycleTheme}
          canInstallPwa={canInstallPwa}
          onInstallPwa={() => void handleInstallPwa()}
        />

        {/* Center Pane */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {viewMode === 'directory' ? (
            <ChannelDirectory
              channels={channels}
              channelsLoading={channelsLoading}
              stats={stats}
              statsLoading={statsLoading}
              starredIds={starredIds}
              unreadIds={unreadChannelIds}
              desktopSidebarOpen={desktopSidebarOpen}
              sidebarToggleShortcut={toggleSidebarLabel}
              onToggleDesktopSidebar={toggleDesktopSidebar}
              onSelectChannel={selectChannelRoot}
              onToggleStar={toggleStar}
              onOpenMobileSidebar={openMobileSidebar}
            />
          ) : (
            <>
              <ChannelHeader
                summary={activeChannelSummary}
                detail={activeDetail}
                loadedMonths={activeDetail ? loadedMonths : []}
                loading={channelLoading || isChannelPending}
                channelsLoading={channelsLoading}
                isStarred={starredIds.includes(activeChannelId)}
                infoTab={activeThread ? null : channelInfoTab}
                desktopSidebarOpen={desktopSidebarOpen}
                sidebarToggleShortcut={toggleSidebarLabel}
                onToggleDesktopSidebar={toggleDesktopSidebar}
                onToggleStar={toggleActiveChannelStar}
                onToggleInfo={handleToggleInfo}
                onToggleMembers={handleToggleMembers}
                onSelectMonth={handleSelectMonth}
                onOpenMobileSidebar={openMobileSidebar}
                onOpenSwitcher={openSwitcher}
                onNavigateChannel={navigateToChannel}
              />

              {(channelLoading || isChannelPending) && !activeDetail ? (
                <MessageListSkeleton />
              ) : channelError && !activeDetail ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                  <AlertCircle className="h-9 w-9 text-rose-500" />
                  <p className="text-sm font-medium">{channelError}</p>
                  <button
                    type="button"
                    onClick={() =>
                      loadChannel(
                        activeChannelId,
                        routeState.month,
                        routeState.highlightTs,
                        routeState.forceMonthReload
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--slack-accent)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t.app.retry}
                  </button>
                </div>
              ) : activeDetail ? (
                <div className="relative flex min-h-0 flex-1 flex-col">
                  {channelLoading && (
                    <div className="absolute top-12 right-5 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--slack-border)] bg-[var(--slack-main-bg)] px-3 py-1 text-xs shadow-md">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--slack-accent)]" />
                      <span>{t.app.loading}</span>
                    </div>
                  )}
                  <MessageList
                    key={sessionKey}
                    sessionKey={sessionKey}
                    channelId={activeDetail.channelId}
                    channelName={activeDetail.channelName || activeChannelSummary?.name || ''}
                    loadedMonths={loadedMonths}
                    isLatestLoaded={!nextMonthToLoad}
                    prevMonth={prevMonthToLoad}
                    nextMonth={nextMonthToLoad}
                    loadingPrev={loadingPrev}
                    loadingNext={loadingNext}
                    messages={loadedMessages}
                    highlightTs={highlightTs}
                    highlightRequestKey={highlightRequestKey}
                    initialScrollTop={listRestoreState.scrollTop}
                    initialSortOrder={listRestoreState.sortOrder}
                    initialShowHiddenReplies={listRestoreState.showHiddenReplies}
                    initialLocalFilter={listRestoreState.localFilter}
                    activeThreadTs={activeThread?.ts}
                    onLoadPrev={loadPrevMonth}
                    onLoadNext={loadNextMonth}
                    onOpenThread={handleOpenThread}
                    onNavigateChannel={navigateToChannel}
                    onPreviewFile={setPreviewFile}
                    onScrollTopChange={handleScrollTopChange}
                    onViewPrefsChange={handleViewPrefsChange}
                    onMarkRead={handleMarkRead}
                  />
                </div>
              ) : null}
            </>
          )}
        </main>

        {/* Right Contextual Pane: Thread or Channel Info */}
        {viewMode === 'channel' && activeThread && activeDetail && (
          <ThreadPanel
            channelId={activeDetail.channelId}
            channelName={activeDetail.channelName}
            month={activeThread.date.slice(0, 7) || activeDetail.activeMonth}
            message={activeThread}
            onClose={() => setActiveThread(null)}
            onNavigateChannel={navigateToChannel}
            onPreviewFile={setPreviewFile}
          />
        )}

        {viewMode === 'channel' &&
          channelInfoTab &&
          !activeThread &&
          activeChannelSummary && (
            <ChannelInfoPanel
              channel={activeChannelSummary}
              activeTab={channelInfoTab}
              messages={loadedMessages}
              loadedMonths={loadedMonths}
              onTabChange={setChannelInfoTab}
              onClose={closeChannelInfo}
              onNavigateChannel={navigateToChannel}
            />
          )}
      </div>

      {/* Modals */}
      <CommandPalette
        open={paletteOpen}
        initialMode={paletteMode}
        channels={channels}
        starredIds={starredIds}
        recentIds={recentIds}
        activeChannelId={activeChannelId}
        viewMode={viewMode}
        theme={theme}
        onClose={() => setPaletteOpen(false)}
        onSelectChannel={(cid) => navigateToChannel(cid)}
        onJumpToMessage={(cid, m, ts) => navigateToChannel(cid, m, ts)}
        onOpenDirectory={navigateToDirectory}
        onToggleTheme={cycleTheme}
        onSelectTheme={setTheme}
        onToggleChannelInfo={handleToggleInfo}
        onToggleSidebar={toggleDesktopSidebar}
        onOpenPreferences={() => setPreferencesOpen(true)}
        quickSwitcherShortcut={quickSwitcherLabel}
        toggleSidebarShortcut={toggleSidebarLabel}
        openDirectoryShortcut={openDirectoryLabel}
        toggleChannelInfoShortcut={toggleChannelInfoLabel}
      />

      <PreferencesModal
        open={preferencesOpen}
        onClose={() => setPreferencesOpen(false)}
        desktopSidebarOpen={desktopSidebarOpen}
        onToggleDesktopSidebar={toggleDesktopSidebar}
        sidebarWidth={sidebarWidth}
        onChangeSidebarWidth={handleResizeSidebarWidth}
        onResetSidebarWidth={handleResetSidebarWidth}
        shortcuts={shortcuts}
        onUpdateShortcut={handleUpdateShortcut}
        onResetShortcut={handleResetShortcut}
        onResetAll={handleResetAllPreferences}
      />

      <ImageLightbox
        file={previewFile}
        onClose={() => setPreviewFile(null)}
      />

      <PwaUpdateBanner />
    </div>
    </ChannelMapProvider>
  );
};

export default App;
