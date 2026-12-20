'use client';

import React from 'react';
import { AnimatePresence } from 'framer-motion';
import dynamic from 'next/dynamic';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { useOriHidden } from '@/lib/ori-visibility';
import { useGlobalPresence } from '@/features/presence/useGlobalPresence';
import { armSoundUnlock } from '@/lib/sound-manager';
import type { ViewState } from '@/types';
import Navbar from './Navbar';
import { useTheme } from 'next-themes';
import { TutorialProvider } from '@/features/tutorial/TutorialProvider';
import { cn } from '@/lib/utils';
import { useResizable } from '@/hooks/use-resizable';
import { markAppNavigation } from '@/hooks/useAppBack';
import AiSidebar from './AiSidebar';
import LaunchCover from '@/components/launch/LaunchCover';
import { MotionConfig } from 'framer-motion';
import { useIsMobile } from '@/hooks/use-mobile';
import { LayoutProvider, useLayout } from '@/context/LayoutContext';
import { TimeTrackerProvider } from '@/context/TimeTrackerContext';
import { startHighlightCapture, stopHighlightCapture } from '@/features/origin-ai/highlight-capture';
import { useAiAccess } from '@/context/AiAccessContext';
import { StudyMusicProvider } from '@/features/study-music/StudyMusicProvider';
import { MusicMiniPlayer } from '@/features/study-music/MusicMiniPlayer';

const FloatingChat = dynamic(() => import('./FloatingChat'), { ssr: false });
const TutorialOverlay = dynamic(() =>
  import('@/features/tutorial/TutorialOverlay').then((module) => module.TutorialOverlay),
  { ssr: false },
);
const BadgeUnlockPopup = dynamic(() => import('@/components/BadgeUnlockPopup'), { ssr: false });

const ROUTES: Record<string, string> = {
  'landing': '/',
  'dashboard': '/dashboard',
  'auth': '/auth',
  'test-list': '/tests',
  'test-interface': '/tests',
  'test-result': '/tests/result',
  'study-rooms': '/study-rooms',
  'ogcode': '/ogcode',
  'ogcode-workspace': '/ogcode',
  'doubt-solver': '/doubt-solver',
  'dpp': '/dpp',
  'tasks-goals': '/tasks',
  'explore': '/explore',
  'connect': '/connect',
  'social': '/social',
  'profile': '/profile',
  'premium': '/premium',
  'study-corner': '/study-corner',
  'pomodoro': '/pomodoro',
  'leaderboard': '/leaderboard',
  'snap-solve': '/snap-solve',
  'contest': '/contest',
  'mindmaps': '/mindmaps',
  'notes': '/notes',
  'lessons': '/learn',
  'milestones': '/milestones',
  'prestige-milestones': '/milestones',
};

function resolveRoute(view: string) {
  return ROUTES[view] || `/${view}`;
}

function ClientShellInner({ children, connectEnabled, premiumEnabled, socialEnabled, contestEnabled, notesEnabled, lessonsEnabled, messagingEnabled, studyMusicEnabled, coverActive, launchAt }: { children: React.ReactNode; connectEnabled?: boolean; premiumEnabled?: boolean; socialEnabled?: boolean; contestEnabled?: boolean; notesEnabled?: boolean; lessonsEnabled?: boolean; messagingEnabled?: boolean; studyMusicEnabled?: boolean; coverActive?: boolean; launchAt?: string | null }) {
  const { user, logout, isNavigationLocked, refreshUser } = useAuth();
  // Register this screen in the global "active screens" presence set while
  // signed in — feeds the landing "solving right now" counter.
  useGlobalPresence(!!user);
  // Prime the sound engine on the first user gesture so answer/notification
  // sounds (which fire after awaited server calls) are allowed to play.
  React.useEffect(() => { armSoundUnlock(); }, []);
  const aiAccess = useAiAccess();
  const pathname = usePathname();
  const router = useRouter();

  // In-app navigation depth for useAppBack: counts route changes this JS
  // session so the shared Back button only calls history.back() when the
  // previous entry is guaranteed to be an in-app page (never exits the site).
  React.useEffect(() => {
    markAppNavigation(pathname);
  }, [pathname]);
  // AI Feature Toggle epic — AI UI is students-only and only when Ori is enabled
  // for them. This single flag gates the sidebar, mascot, Ask-Ori pill, and the
  // selection-capture engine app-wide (doc 06 §2).
  const aiUiAllowed = !!user && user.role === 'student' && aiAccess.originAi;

  const isTestsPath = pathname === '/tests' || pathname.startsWith('/tests/');
  const isStudyRoomTestPath = /^\/study-rooms\/[^/]+\/test/.test(pathname);
  // The join screen is a single-action code entry; on mobile the floating Origin
  // AI launcher overlaps the Join button, so hide it there. The study-rooms
  // LOBBY carries the same room-code + JOIN row at the bottom of the panel and
  // was not covered by this rule — on a 360px viewport the mascot sat directly
  // on the button, hiding "IN" and, because the launcher is itself a button,
  // swallowing taps meant for JOIN.
  const isStudyRoomJoinPath = pathname === '/study-rooms/join' || pathname === '/study-rooms';
  // The CBT exam surface (student player + login/join links) must never show the
  // floating Ori AI — a logged-in student who opens a CBT link would otherwise
  // get an AI helper mid-exam. CBT is its own proctored test app; suppress Ori
  // across the whole /cbt route.
  const isCbtPath = pathname === '/cbt' || pathname.startsWith('/cbt/');
  // The live contest attempt (/contest/<id>/play) is a timed, proctored surface —
  // suppress the floating Ori AI so a taker can't get an AI helper mid-contest.
  const isContestAttemptPath = /^\/contest\/[^/]+\/play\/?$/.test(pathname);
  const isResultPath = pathname.endsWith('/result');
  // Result pages are post-test summaries — keep the nav so students can leave.
  // Contest attempt hides the app navbar/sidebar (proctored surface) but keeps
  // page scroll (isFullViewportApp stays false) — the player is min-h-dvh and
  // relies on the content wrapper's overflow-y-auto for long questions/images.
  const isSpecialPath = (pathname.startsWith('/tests/') && !isResultPath) || pathname.startsWith('/ogcode/') || isStudyRoomTestPath || isContestAttemptPath;
  // A message thread (/messages/<id>) is a chat: its own list scrolls and the
  // composer stays pinned above the mobile tab bar.
  const isMessageThreadPath = /^\/messages\/[^/]+\/?$/.test(pathname);
  const isFullViewportApp = pathname === '/doubt-solver' || (pathname.startsWith('/tests/') && !isResultPath) || pathname.startsWith('/ogcode/') || isStudyRoomTestPath || isMessageThreadPath;
  // A lesson (/learn/<lesson>) has its own Ori in the player header; the design
  // language allows one Ori per screen, so the floating one stays off there.
  // The catalog at /learn keeps it.
  const isLessonPlayerPath = pathname.startsWith('/learn/');
  const shouldHideOriginAi = isTestsPath || isStudyRoomTestPath || isStudyRoomJoinPath || isCbtPath || isContestAttemptPath || isLessonPlayerPath;

  const { resolvedTheme, setTheme } = useTheme();
  const { 
    setSidebarWidth, 
    setIsAiOpen: setContextAiOpen, 
    askSelectionNonce: globalAskNonce,
    triggerAskSelection
  } = useLayout();
  const [mounted, setMounted] = React.useState(false);
  const [deferredUiReady, setDeferredUiReady] = React.useState(false);
  const [badgePopupNames, setBadgePopupNames] = React.useState<string[]>([]);
  const [navExpanded, setNavExpanded] = React.useState(false);

  // Restore the nav expanded preference.
  React.useEffect(() => {
    try {
      if (localStorage.getItem('nav_expanded') === '1') setNavExpanded(true);
    } catch { /* ignore */ }
  }, []);

  const toggleNavExpanded = React.useCallback(() => {
    setNavExpanded((prev) => {
      const next = !prev;
      try { localStorage.setItem('nav_expanded', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);

  // Badges the user has already dismissed this session. Prevents the popup from
  // re-appearing when refreshUser() returns a user whose pendingBadges the server
  // hasn't cleared yet (or the badges/seen call lagged/failed).
  const dismissedBadgesRef = React.useRef<Set<string>>(new Set());

  // Show badge unlock popup whenever the server delivers *new* pending badges.
  React.useEffect(() => {
    const pending = (user?.pendingBadges ?? []).filter((n) => !dismissedBadgesRef.current.has(n));
    if (pending.length > 0) setBadgePopupNames(pending);
  }, [user?.pendingBadges]);

  const dismissBadgePopup = React.useCallback(() => {
    setBadgePopupNames((current) => {
      current.forEach((n) => dismissedBadgesRef.current.add(n));
      return [];
    });
  }, []);

  const mainRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    const mainElement = mainRef.current;
    if (mainElement) {
      mainElement.scrollTop = 0;
    }
  }, [pathname]);

  // Select-to-ask must never engage on test surfaces. The pill is already gated
  // by `shouldShowFloatingOriginAi`, but the capture engine's global listeners
  // persist across navigation and would still paint the selection highlight and
  // hold captured text. Tear the engine down on test routes; restore it after.
  React.useEffect(() => {
    if (shouldHideOriginAi || !aiUiAllowed) {
      stopHighlightCapture();
    } else {
      startHighlightCapture();
    }
  }, [shouldHideOriginAi, aiUiAllowed]);

  // Side AI State
  const [isAiOpen, setIsAiOpenInternal] = React.useState(false);
  // Student preference: the floating Ori can be hidden (long-press → Hide Ori,
  // or the Profile toggle). Only hides the mascot button; AI itself is untouched.
  const oriHidden = useOriHidden();
  // 768px — the same breakpoint the bottom nav uses (md:hidden).
  const isMobile = useIsMobile();

  // Sync state with context
  React.useEffect(() => {
    setContextAiOpen(isAiOpen);
  }, [isAiOpen, setContextAiOpen]);

  // AI Feature Toggle epic — if access flips off while the sidebar is open,
  // close it (the render gate unmounts it; this keeps reopen state clean).
  React.useEffect(() => {
    if (!aiUiAllowed) setIsAiOpenInternal(false);
  }, [aiUiAllowed]);

  const [aiSide, setAiSide] = React.useState<'left' | 'right'>('right');

  // Auto-open AI when global ask nonce changes
  React.useEffect(() => {
    if (globalAskNonce > 0) {
      setIsAiOpenInternal(true);
    }
  }, [globalAskNonce]);

  const { width: aiWidth, isResizing, startResizing } = useResizable({
    initialWidth: typeof window !== 'undefined' ? window.innerWidth * 0.2 : 400,
    minWidth: 320,
    maxWidth: 800,
    side: aiSide,
  });

  // Sync with layout context
  React.useEffect(() => {
    setSidebarWidth(isAiOpen ? aiWidth : 0);
  }, [aiWidth, isAiOpen, setSidebarWidth]);

  const toggleAi = React.useCallback((options?: { autoAskSelection?: boolean }) => {
    if (options?.autoAskSelection) {
      triggerAskSelection();
    }
    setIsAiOpenInternal(true);
  }, [triggerAskSelection]);

  React.useEffect(() => {
    setMounted(true);
  }, []);

  React.useEffect(() => {
    if (!mounted) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setDeferredUiReady(true);
    }, 100);

    return () => window.clearTimeout(timeoutId);
  }, [mounted]);

  const prefetchRoute = React.useCallback((view: string) => {
    router.prefetch(resolveRoute(view));
  }, [router]);

  React.useEffect(() => {
    if (!mounted || !user || isNavigationLocked) {
      return;
    }

    const routesToPrefetch = user.role === 'teacher'
      ? ['/dashboard', '/profile']
      : ['/dashboard', '/ogcode', '/tests', '/dpp', '/tasks', '/study-corner', '/pomodoro', '/leaderboard', '/milestones', '/profile'];

    const timeoutId = window.setTimeout(() => {
      routesToPrefetch.forEach((route) => router.prefetch(route));
    }, 250);

    return () => window.clearTimeout(timeoutId);
  }, [isNavigationLocked, mounted, router, user]);

  const handleNavigate = (view: string) => {
    router.push(resolveRoute(view));
  };

  const noNavbarPaths = ['/', '/auth', '/onboarding', '/role-selection'];
  const shouldShowFloatingOriginAi =
    deferredUiReady &&
    aiUiAllowed &&
    !noNavbarPaths.includes(pathname) &&
    !shouldHideOriginAi;
  
  const currentTheme = (mounted ? resolvedTheme : 'light') || 'light';
  const showNavbar = mounted && !!user && user.role === 'student' && !isNavigationLocked && !noNavbarPaths.includes(pathname) && !isSpecialPath;

  // Pre-launch cover: when active it hides the whole site on every URL. Admin
  // (/admin), auth (/auth — so the admin can sign in), and the separate CBT app
  // (/cbt) are always exempt so the launch can be controlled and reversed.
  const coverExempt = pathname.startsWith('/admin') || pathname.startsWith('/auth') || pathname.startsWith('/cbt');
  if (coverActive && !coverExempt) {
    return <LaunchCover launchAt={launchAt ?? null} />;
  }

  // Study Music: students and teachers (decision D6), behind the flag. The
  // provider is always mounted so signing in or out never remounts the page.
  const studyMusicOn = !!studyMusicEnabled && !!user && (user.role === 'student' || user.role === 'teacher');

  return (
    <StudyMusicProvider enabled={studyMusicOn}>
    <TutorialProvider>
      {/* CSS Highlight API — PostCSS rejects ::highlight() so we inject it at runtime.
          Withheld on test surfaces so no selection mark can paint during an attempt. */}
      {!shouldHideOriginAi && aiUiAllowed && (
        <style dangerouslySetInnerHTML={{ __html: `::highlight(origin-ai-selection){background-color:rgba(244,63,94,.22);color:inherit;text-decoration:none}` }} />
      )}
      <div id="tutorial-welcome" className={cn(
        "h-dvh bg-background text-foreground font-sans antialiased overflow-hidden relative flex transition-colors duration-700",
        aiSide === 'right' ? 'flex-row' : 'flex-row-reverse'
      )}>
        {/* Main Content Area */}
        <div className="flex-1 flex flex-col min-w-0 relative h-dvh">
          <div className="absolute inset-0 z-0 pointer-events-none overflow-hidden opacity-40 dark:opacity-20">
            <div className="absolute top-[-20%] right-[-10%] w-[70%] h-[70%] bg-primary/10 rounded-full blur-[120px]" />
            <div className="absolute bottom-[-20%] left-[-10%] w-[60%] h-[60%] bg-primary/10 rounded-full blur-[100px]" />
          </div>

          {/* Paints the status-bar strip so page content cannot be seen scrolling
              under it. See `.status-bar-cover` in globals.css — it is 0px tall,
              and so has no effect, anywhere the safe-area inset is 0. Below the
              z-[300] modal layer on purpose: a full-screen dialog owns the whole
              screen including this strip. */}
          <div aria-hidden className="status-bar-cover z-[60]" />

          {mounted && showNavbar && (
            <Navbar
              user={user}
              currentView={pathname.replace('/', '') as ViewState}
              onNavigate={handleNavigate}
              onPrefetch={prefetchRoute}
              onLogout={logout}
              theme={currentTheme as "dark" | "light" | "system"}
              setTheme={setTheme}
              connectEnabled={connectEnabled}
              premiumEnabled={premiumEnabled}
              socialEnabled={socialEnabled}
              contestEnabled={contestEnabled}
              notesEnabled={notesEnabled}
              lessonsEnabled={lessonsEnabled}
              messagingEnabled={messagingEnabled}
              onOpenOri={shouldShowFloatingOriginAi && !oriHidden ? () => toggleAi() : undefined}
              oriActive={isAiOpen}
              leftOffset={aiSide === 'left' && isAiOpen ? aiWidth : 0}
              expanded={navExpanded}
              onToggleExpanded={toggleNavExpanded}
            />
          )}
          <main
            ref={mainRef}
            className={cn(
              "flex-1 flex flex-col relative z-10 overflow-x-hidden custom-scrollbar",
              isFullViewportApp ? "overflow-hidden" : "overflow-y-auto",
              "transition-all duration-300 min-w-[320px]",
              mounted && showNavbar
                // `pt-topbar` is gone: the mobile top bar was removed, so reserving
                // 56px for it would swap a visible bar for 56px of nothing. Content
                // still clears the status bar via safe-top.
                // `safe-top`, not `pt-topbar`: the mobile top bar is gone again
                // (2026-09-21, second removal — see Navbar). Reserving 3.5rem for
                // a bar that does not exist would swap a visible bar for 56px of
                // nothing, which is the whole reason it was removed.
                ? (navExpanded ? 'md:pl-[150px]' : 'md:pl-[72px]') + ' safe-top md:pt-0 ' +
                  // Full-viewport apps (chat/test) don't scroll here, so their tight
                  // clearance can stay on <main> and behaves normally.
                  //
                  // Scrollable pages CANNOT put it here: <main> is the scroll
                  // container AND display:flex, and Chromium omits a flex scroll
                  // container's end padding from its scrollable overflow area — the
                  // padding renders but you can't scroll to it, so the last element
                  // stays trapped under the fixed mobile tab bar. Measured on a
                  // 411x914 viewport: 112px of padding-bottom produced 0px of
                  // clearance. It moves to the inner wrapper below, which is a
                  // normal flex ITEM whose own padding does join the scroll area.
                  (isFullViewportApp ? 'pb-nav-tight' : '')
                // Pages WITHOUT the app-shell mobile top bar (auth/onboarding/
                // role-selection, full-viewport test & ogcode-workspace, teacher &
                // admin) still need the status-bar inset now that viewport-fit=cover
                // is on, or their own headers slide under the status bar. The
                // landing ('/') self-handles via its own fixed header + full-bleed
                // hero, so it's excluded. (MOBILE_UI_REDESIGN_PLAN Phase 0)
                : (pathname === '/' ? '' : 'safe-top')
            )}
          >
            <div className={cn(
              "flex-1 flex flex-col relative w-full max-w-full",
              // `min-h-0` only for full-viewport apps (chat/test), which need the
              // wrapper clamped to <main> so their own inner panes scroll.
              // Scrollable pages must NOT have it: `flex-1 min-h-0` lets this item
              // be SHORTER than its content, so the page overflows past the
              // wrapper and any padding-bottom (here or on <main>) ends up above
              // the overflow and never joins the scroll extent — the last element
              // stays stuck under the fixed mobile tab bar. Without min-h-0 the
              // item's automatic minimum size is its content, so it grows and the
              // clearance below actually becomes scrollable.
              isFullViewportApp ? "h-full min-h-0" : "h-auto",
              // Bottom clearance for the fixed mobile tab bar lives here, not on
              // <main> — see the note above. Collapses to 0 at >=768px, where the
              // tab bar is replaced by the desktop sidebar rail.
              mounted && showNavbar && !isFullViewportApp && "pb-mobile-nav"
            )}>
              {children}
            </div>
          </main>
        </div>

        {/* Resizable AI Sidebar */}
        {shouldShowFloatingOriginAi && (
           <AiSidebar 
            isOpen={isAiOpen}
            onClose={() => setIsAiOpenInternal(false)}
            width={aiWidth}
            isResizing={isResizing}
            onResizeStart={startResizing}
            side={aiSide}
            onSideToggle={() => setAiSide(prev => prev === 'left' ? 'right' : 'left')}
            autoAskSelectionNonce={globalAskNonce}
          />
        )}

        {shouldShowFloatingOriginAi && (
          <FloatingChat
            onOpen={toggleAi}
            autoAskSelectionNonce={globalAskNonce}
            // On mobile Ori now lives in the bottom nav, so the floating
            // launcher is redundant AND is the overlay that kept covering
            // content (audit X-2 — captured sitting on top of "View
            // milestones"). Desktop has no bottom nav, so it stays there.
            hideMainButton={isAiOpen || oriHidden || isMobile}
            userName={user?.name}
          />
        )}

        {deferredUiReady ? <TutorialOverlay /> : null}

        {/* Badge unlock celebration popup */}
        <AnimatePresence>
          {badgePopupNames.length > 0 && (
            <BadgeUnlockPopup
              key="badge-popup"
              badgeNames={badgePopupNames}
              onDismiss={dismissBadgePopup}
              onAfterSeen={() => refreshUser()}
            />
          )}
        </AnimatePresence>

        {/* Study Music mini player: bottom-left on desktop, above the tab bar on mobile. */}
        {mounted && (
          <MusicMiniPlayer
            pathname={pathname}
            withTabBar={showNavbar}
            railWidth={showNavbar ? (navExpanded ? 150 : 72) : 0}
          />
        )}
      </div>
    </TutorialProvider>
    </StudyMusicProvider>
  );
}

export default function ClientShell({ children, connectEnabled, premiumEnabled, socialEnabled, contestEnabled, notesEnabled, lessonsEnabled, messagingEnabled, studyMusicEnabled, coverActive, launchAt }: { children: React.ReactNode; connectEnabled?: boolean; premiumEnabled?: boolean; socialEnabled?: boolean; contestEnabled?: boolean; notesEnabled?: boolean; lessonsEnabled?: boolean; messagingEnabled?: boolean; studyMusicEnabled?: boolean; coverActive?: boolean; launchAt?: string | null }) {
  return (
    // reducedMotion="user" makes EVERY framer-motion animation in the app honour
    // the OS "reduce motion" setting. 56 files import framer-motion and almost
    // none called useReducedMotion, so until now that preference was ignored
    // app-wide — the CSS @media blocks only ever covered CSS transitions.
    // Phase 4 item 14 of MOBILE_UI_REDESIGN_PLAN, never started until now.
    <MotionConfig reducedMotion="user">
      <LayoutProvider>
        <TimeTrackerProvider>
          <ClientShellInner connectEnabled={connectEnabled} premiumEnabled={premiumEnabled} socialEnabled={socialEnabled} contestEnabled={contestEnabled} notesEnabled={notesEnabled} lessonsEnabled={lessonsEnabled} messagingEnabled={messagingEnabled} studyMusicEnabled={studyMusicEnabled} coverActive={coverActive} launchAt={launchAt}>{children}</ClientShellInner>
        </TimeTrackerProvider>
      </LayoutProvider>
    </MotionConfig>
  );
}
