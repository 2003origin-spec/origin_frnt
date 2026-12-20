'use client';

/**
 * Lesson explainer — the player (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1).
 *
 * The board with what surrounds it: captions, the concept-check card, the
 * controls and the transcript. It has no site chrome of its own, so it can
 * sit in a page today and inside an app screen later.
 *
 * Rules live in src/lib/lesson/ (pure, unit-tested); time is moved by
 * src/features/lesson/useLessonPlayer.ts. This file is layout and wiring.
 *
 * Keys, when the player has focus: Space or K play / pause, ← → 10 s,
 * C captions, T transcript, F fullscreen, < > speed.
 *
 * Doubts (Phase 4): with `doubts` set, "Ask" pauses the lesson and Ori answers
 * on a fresh board in place of the lesson's; "Back to the lesson" returns to
 * the same moment. A second wrong answer at a concept check offers "Explain it
 * differently", which asks the same way.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Captions,
  CaptionsOff,
  Maximize,
  MessageCircleQuestion,
  Mic,
  MicOff,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  ScrollText,
} from 'lucide-react';

import Ori2D from '@/features/mascot/Ori2D';
import type { MascotState } from '@/features/mascot/mascot-state';
import {
  useFullscreen,
  useLessonMediaSession,
  useLessonMusicHold,
  usePrefersReducedMotion,
  useScreenAwake,
} from '@/features/lesson/player-effects';
import { useLessonPlayer } from '@/features/lesson/useLessonPlayer';
import { useLessonVoice } from '@/features/lesson/useLessonVoice';
import { useLiveAnswer } from '@/features/lesson/useLiveAnswer';
import { mainScenes, type BoardScript, type Gate } from '@/lib/lesson/board-script';
import { sceneMathSpans } from '@/lib/lesson/board-state';
import {
  PLAYBACK_RATES,
  nextRate,
  scoreSummary,
  type GateResult,
  type GateView,
  type PlaybackRate,
} from '@/lib/lesson/player';
import { buildTimelines, type SceneTimeline } from '@/lib/lesson/timeline';
import { cn } from '@/lib/utils';

import { LessonBoard } from './LessonBoard';
import { AskBox, LiveAnswerBoard } from './LiveAnswerBoard';

export type LessonPlayerEvent =
  | { type: 'gate_answer'; sceneId: string; correct: boolean; attempts: number }
  | { type: 'complete'; right: number; total: number }
  | { type: 'doubt'; source: DoubtSource };

type DoubtSource = 'typed' | 'check' | 'spoken';

export type LessonPosition = {
  sceneId: string;
  tMs: number;
  lessonMs: number;
  playing: boolean;
};

export type LessonPlayerProps = {
  script: BoardScript;
  /** Compiled timelines (real TTS timings). Estimated from the narration when missing. */
  timelines?: Record<string, SceneTimeline>;
  /** Scene id → narration link. */
  audio?: Record<string, string>;
  /** Asset id → link, for images on the board. */
  assets?: Record<string, string>;
  resume?: { sceneId: string; tMs: number } | null;
  onEvent?: (event: LessonPlayerEvent) => void;
  /** Where the student is, a few times a second while it moves. Main scenes only. */
  onPosition?: (position: LessonPosition) => void;
  /** Shown inside the end card, under the score (for example practice links). */
  endSlot?: React.ReactNode;
  /** Carries the handwriting font variable (features/lesson/lesson-font.ts). */
  fontClassName?: string;
  className?: string;
  /**
   * Doubts on the board (the lessonDoubts flag): the published version being played, and
   * whether the student may also ask by voice (lessonVoice).
   */
  doubts?: { versionId: string; voice?: boolean } | null;
};

type DoubtView = 'closed' | 'asking' | 'answer';

const NO_SPANS: Record<string, string[]> = {};

export function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const ICON_BUTTON =
  'inline-flex size-12 shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

export function LessonPlayer({
  script,
  timelines,
  audio,
  assets,
  resume,
  onEvent,
  onPosition,
  endSlot,
  fontClassName,
  className,
  doubts,
}: LessonPlayerProps) {
  const compiled = useMemo(() => timelines ?? buildTimelines(script), [timelines, script]);
  const player = useLessonPlayer({ script, timelines: compiled, audio, resume });
  const { state, dispatch, scene, timeline, board, timeMap } = player;

  const rootRef = useRef<HTMLElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const fullscreen = useFullscreen(rootRef);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const captionsId = useId();

  const playing = state.status === 'playing';
  const live = useLiveAnswer();
  const [doubtView, setDoubtView] = useState<DoubtView>('closed');
  /** Whether the lesson was playing when the doubt began, so closing it can carry on. */
  const resumeAfterDoubt = useRef(false);
  const answerSounding = live.status === 'playing' || live.status === 'thinking';
  const voice = useLessonVoice({
    pageContext: {
      pageKind: 'lesson',
      pathname: typeof window !== 'undefined' ? window.location.pathname : undefined,
      questionTitle: script.title,
      questionSubject: script.subject,
      questionChapter: scene?.title ?? null,
    },
    // Ori's board tool: draw the answer, unless one is already being drawn.
    onBoardRequest: (question) => {
      if (live.status === 'thinking' || live.status === 'playing') return;
      askDoubt(question, 'spoken');
    },
  });
  const voiceOn = voice.status !== 'off' && voice.status !== 'error';
  const { setMuted: setVoiceMuted, stop: stopVoice } = voice;
  // Ori must not hear its own board answer through the mic.
  useEffect(() => {
    setVoiceMuted(answerSounding);
  }, [answerSounding, setVoiceMuted]);
  // The lesson playing again ends the call: Ori would hear the narration.
  useEffect(() => {
    if (playing && voiceOn) stopVoice();
  }, [playing, voiceOn, stopVoice]);
  useScreenAwake(playing || answerSounding);
  useLessonMusicHold(playing || answerSounding);
  useLessonMediaSession({
    title: script.title,
    playing,
    onPlay: () => dispatch({ type: 'play' }),
    onPause: () => dispatch({ type: 'pause' }),
    onSkip: player.skip,
  });

  // Tell the page about finished checks and the end of the lesson, once each.
  const reported = useRef<Record<string, GateResult>>({});
  const completed = useRef(false);
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  });
  useEffect(() => {
    for (const [sceneId, result] of Object.entries(state.results)) {
      if (reported.current[sceneId] === result) continue;
      reported.current[sceneId] = result;
      onEventRef.current?.({ type: 'gate_answer', sceneId, ...result });
    }
    if (Object.keys(state.results).length === 0) reported.current = {};
  }, [state.results]);
  useEffect(() => {
    if (state.status !== 'ended') {
      completed.current = false;
      return;
    }
    if (completed.current) return;
    completed.current = true;
    onEventRef.current?.({ type: 'complete', ...scoreSummary(state) });
  }, [state]);

  // Report the position on the lesson's own clock. A remediation scene is not on it.
  const onPositionRef = useRef(onPosition);
  useEffect(() => {
    onPositionRef.current = onPosition;
  });
  const positionSceneId = state.sceneId;
  const positionLessonMs = player.lessonMs;
  const positionSceneMs = player.sceneMs;
  const positionStatus = state.status;
  const mainOrder = state.order;
  useEffect(() => {
    if (!positionSceneId || positionLessonMs === null) return;
    if (positionStatus === 'idle' || positionStatus === 'ended') return;
    if (!mainOrder.includes(positionSceneId)) return;
    onPositionRef.current?.({
      sceneId: positionSceneId,
      tMs: Math.round(positionSceneMs),
      lessonMs: Math.round(positionLessonMs),
      playing: positionStatus === 'playing',
    });
  }, [positionSceneId, positionLessonMs, positionSceneMs, positionStatus, mainOrder]);

  const mathSpans = useMemo(() => (timeline ? sceneMathSpans(timeline) : NO_SPANS), [timeline]);
  const main = useMemo(() => mainScenes(script), [script]);
  const sceneNumber = scene ? main.findIndex((s) => s.id === scene.id) + 1 : 0;
  const inRemediation = Boolean(scene && scene.kind === 'remediation');
  const gate = state.status === 'gate' && state.gate ? state.gates[state.gate.sceneId] : null;
  const cardOpen = Boolean(gate) || state.status === 'ended';

  const openDoubt = () => {
    if (!doubts) return;
    resumeAfterDoubt.current = state.status === 'playing';
    if (state.status === 'playing') dispatch({ type: 'pause' });
    setDoubtView('asking');
  };

  /** Called inside the tap that asks (or after the mic tap primed sound), so the answer's sound may start. */
  const askDoubt = (question: string, source: DoubtSource = 'typed') => {
    if (!doubts || !state.sceneId) return;
    onEventRef.current?.({ type: 'doubt', source });
    live.setRate(state.rate);
    live.ask(
      {
        kind: 'doubt',
        body: {
          versionId: doubts.versionId,
          sceneId: state.sceneId,
          tMs: Math.round(player.getTime()),
          question,
        },
      },
      question
    );
    setDoubtView('answer');
  };

  /** The mic: a tap connects Ori and pauses the lesson; another tap hangs up. */
  const toggleVoice = () => {
    if (!doubts?.voice) return;
    if (voiceOn) {
      voice.stop();
      if (doubtView === 'closed' && resumeAfterDoubt.current) dispatch({ type: 'play' });
      resumeAfterDoubt.current = false;
      return;
    }
    // This tap is the gesture that lets a later board answer make sound.
    live.prime();
    if (doubtView === 'closed') resumeAfterDoubt.current = state.status === 'playing';
    if (state.status === 'playing') dispatch({ type: 'pause' });
    if (doubtView === 'asking') setDoubtView('closed');
    voice.start();
  };

  const closeDoubt = () => {
    live.stop();
    voice.stop();
    setDoubtView('closed');
    if (resumeAfterDoubt.current && state.status === 'paused') dispatch({ type: 'play' });
    resumeAfterDoubt.current = false;
    rootRef.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (doubtView === 'answer') {
      if (event.key === 'Escape') closeDoubt();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const onButton = Boolean(target.closest('button, a'));
    switch (event.key) {
      case ' ':
        if (onButton) return;
        event.preventDefault();
        dispatch({ type: 'toggle' });
        return;
      case 'k':
      case 'K':
        dispatch({ type: 'toggle' });
        return;
      case 'ArrowLeft':
        event.preventDefault();
        player.skip(-10_000);
        return;
      case 'ArrowRight':
        event.preventDefault();
        player.skip(10_000);
        return;
      case 'c':
      case 'C':
        dispatch({ type: 'toggleCaptions' });
        return;
      case 't':
      case 'T':
        setTranscriptOpen((open) => !open);
        return;
      case 'f':
      case 'F':
        fullscreen.toggle();
        return;
      case '>':
      case '.':
        dispatch({
          type: 'setRate',
          rate: PLAYBACK_RATES[
            Math.min(PLAYBACK_RATES.length - 1, PLAYBACK_RATES.indexOf(state.rate) + 1)
          ],
        });
        return;
      case '<':
      case ',':
        dispatch({
          type: 'setRate',
          rate: PLAYBACK_RATES[Math.max(0, PLAYBACK_RATES.indexOf(state.rate) - 1)],
        });
        return;
      default:
    }
  };

  const mascot: MascotState =
    doubtView === 'answer'
      ? live.status === 'thinking'
        ? 'curious'
        : 'answering'
      : state.status === 'gate'
        ? 'curious'
        : state.status === 'ended'
          ? 'success'
          : playing
            ? 'answering'
            : 'idle';
  const shownMs = player.lessonMs ?? 0;

  return (
    <section
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label={`Lesson: ${script.title}`}
      className={cn(
        'bg-background text-foreground focus-visible:ring-primary mx-auto flex w-full flex-col gap-3 rounded-[26px] p-3 outline-none focus-visible:ring-2 sm:p-4',
        // The whole player fits the screen height, in the page and in fullscreen. A page with
        // more above the player (a back link, an app header) sets --lesson-chrome to say so.
        'max-w-[min(100%,calc((100dvh-var(--lesson-chrome,15rem))*4/3))]',
        fullscreen.active && 'max-w-none justify-center overflow-y-auto',
        fontClassName,
        className
      )}
    >
      <header className="flex items-center gap-3">
        <div className="size-11 shrink-0" aria-hidden="true">
          <Ori2D state={mascot} float={playing && !reducedMotion} title="" />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg leading-tight font-semibold">{script.title}</h1>
          <p className="text-muted-foreground truncate text-sm">
            {doubtView === 'answer'
              ? 'Answering your doubt · the lesson is paused'
              : inRemediation
                ? 'A closer look'
                : sceneNumber > 0
                  ? `Part ${sceneNumber} of ${main.length}`
                  : ''}
            {doubtView !== 'answer' && scene?.title ? ` · ${scene.title}` : ''}
          </p>
        </div>
      </header>

      {doubtView === 'answer' ? (
        <LiveAnswerBoard
          live={live}
          reducedMotion={reducedMotion}
          closeLabel="Back to the lesson"
          onClose={closeDoubt}
          footer={
            <>
              {voiceOn && <VoiceLine voice={voice} />}
              {live.status === 'ended' || live.status === 'error' ? (
                <AskBox
                  label={voiceOn ? 'Or type a follow-up' : 'Still unsure? Ask a follow-up'}
                  placeholder="Type what is still not clear"
                  submitLabel="Ask Ori"
                  onAsk={askDoubt}
                />
              ) : null}
            </>
          }
        />
      ) : (
        <>
          {/* While a card is open the board gives up some height, so the question and the board are seen together. */}
          <div
            className={cn(
              'mx-auto w-full transition-[max-width] duration-300 motion-reduce:transition-none',
              fullscreen.active && 'max-w-[min(100%,calc((100dvh-16rem)*4/3))]',
              cardOpen &&
                'sm:max-w-[max(22rem,min(100%,calc((100dvh-var(--lesson-chrome,15rem)-18rem)*4/3)))]'
            )}
          >
            <LessonBoard
              layout={scene?.layout ?? 'full'}
              board={board}
              mathSpans={mathSpans}
              assets={assets}
              getTime={player.getTime}
              reducedMotion={reducedMotion}
              handleRef={player.boardHandle}
            />
          </div>

          {!cardOpen && (
            <p
              id={captionsId}
              className="text-foreground min-h-[3.75rem] px-1 text-center text-sm leading-snug sm:min-h-[3.25rem] sm:text-base"
              aria-live="off"
            >
              {state.captions ? (player.caption?.text ?? '') : ''}
            </p>
          )}

          {gate && state.gate && (
            <GateCard
              gate={gate}
              view={state.gate}
              onAnswer={(value) => dispatch({ type: 'answer', value })}
              onContinue={() => dispatch({ type: 'continue' })}
              onExplain={
                doubts
                  ? () => {
                      resumeAfterDoubt.current = false;
                      askDoubt(
                        `I got this check wrong: "${gate.prompt}" Explain it differently.`,
                        'check'
                      );
                    }
                  : undefined
              }
            />
          )}

          {state.status === 'ended' && (
            <EndCard score={scoreSummary(state)} onRestart={() => dispatch({ type: 'restart' })}>
              {endSlot}
            </EndCard>
          )}

          <div className="bg-surface-1 flex flex-col gap-1 rounded-[18px] px-2 py-2">
            <input
              type="range"
              aria-label="Lesson position"
              aria-valuetext={`${formatClock(shownMs)} of ${formatClock(timeMap.totalMs)}`}
              min={0}
              max={Math.max(1, timeMap.totalMs)}
              step={250}
              value={Math.min(shownMs, timeMap.totalMs)}
              disabled={inRemediation}
              onChange={(event) => player.seekLesson(Number(event.target.value))}
              className="accent-primary h-6 w-full cursor-pointer disabled:cursor-default"
            />
            {/* Two groups: on a narrow screen the second one wraps under the first and stays to the right. */}
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className={cn(
                    ICON_BUTTON,
                    'bg-primary text-primary-foreground hover:bg-primary/90'
                  )}
                  aria-label={playing ? 'Pause' : 'Play'}
                  disabled={state.status === 'gate' || state.status === 'idle'}
                  onClick={() => dispatch({ type: 'toggle' })}
                >
                  {playing ? (
                    <Pause className="size-5" />
                  ) : (
                    <Play className="size-5 translate-x-px" />
                  )}
                </button>
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label="Back 10 seconds"
                  onClick={() => player.skip(-10_000)}
                >
                  <RotateCcw className="size-5" />
                </button>
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label="Forward 10 seconds"
                  onClick={() => player.skip(10_000)}
                >
                  <RotateCw className="size-5" />
                </button>
                <span className="text-muted-foreground ml-1 font-mono text-sm whitespace-nowrap tabular-nums">
                  {inRemediation
                    ? 'Extra'
                    : `${formatClock(shownMs)} / ${formatClock(timeMap.totalMs)}`}
                </span>
              </div>
              <div className="ml-auto flex items-center gap-1">
                {doubts && (
                  <button
                    type="button"
                    className={cn(ICON_BUTTON, 'w-auto gap-1.5 px-3 text-sm font-semibold')}
                    aria-label="Ask a doubt"
                    aria-expanded={doubtView === 'asking'}
                    disabled={state.status === 'idle' || state.status === 'ended' || !state.sceneId}
                    onClick={() => (doubtView === 'asking' ? setDoubtView('closed') : openDoubt())}
                  >
                    <MessageCircleQuestion className="size-5" aria-hidden="true" />
                    <span className="hidden sm:inline">Ask</span>
                  </button>
                )}
                {doubts?.voice && (
                  <button
                    type="button"
                    className={cn(ICON_BUTTON, voiceOn && 'bg-primary/15 text-primary')}
                    aria-label={voiceOn ? 'Stop talking to Ori' : 'Talk to Ori'}
                    aria-pressed={voiceOn}
                    disabled={state.status === 'idle' || state.status === 'ended' || !state.sceneId}
                    onClick={toggleVoice}
                  >
                    {voiceOn ? <MicOff className="size-5" /> : <Mic className="size-5" />}
                  </button>
                )}
                <button
                  type="button"
                  className={cn(ICON_BUTTON, 'w-auto min-w-12 px-3 font-mono text-sm')}
                  aria-label={`Speed ${state.rate} times. Change speed`}
                  onClick={() => dispatch({ type: 'setRate', rate: nextRate(state.rate) })}
                >
                  {rateLabel(state.rate)}
                </button>
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label="Captions"
                  aria-pressed={state.captions}
                  aria-controls={captionsId}
                  onClick={() => dispatch({ type: 'toggleCaptions' })}
                >
                  {state.captions ? (
                    <Captions className="size-5" />
                  ) : (
                    <CaptionsOff className="size-5" />
                  )}
                </button>
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label="Transcript"
                  aria-pressed={transcriptOpen}
                  onClick={() => setTranscriptOpen((open) => !open)}
                >
                  <ScrollText className="size-5" />
                </button>
                {fullscreen.supported && (
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    aria-label={fullscreen.active ? 'Leave full screen' : 'Full screen'}
                    onClick={fullscreen.toggle}
                  >
                    {fullscreen.active ? (
                      <Minimize className="size-5" />
                    ) : (
                      <Maximize className="size-5" />
                    )}
                  </button>
                )}
              </div>
            </div>
            {doubts?.voice && voice.status !== 'off' && <VoiceLine voice={voice} />}
            {player.needsGesture && (
              <p className="text-muted-foreground px-2 pb-1 text-sm">
                Tap play to start the sound.
              </p>
            )}
          </div>

          {doubtView === 'asking' && (
            <AskBox
              label="What is not clear here?"
              placeholder="For example: why is the vertical speed zero at the top?"
              submitLabel="Ask Ori"
              onAsk={askDoubt}
              onCancel={() => {
                setDoubtView('closed');
                if (resumeAfterDoubt.current) dispatch({ type: 'play' });
                resumeAfterDoubt.current = false;
              }}
            />
          )}

          {transcriptOpen && (
            <Transcript
              script={script}
              timelines={compiled}
              currentBeatId={player.caption?.id ?? null}
              onPick={(sceneId, tMs) => player.seekScene(sceneId, tMs)}
            />
          )}
        </>
      )}
    </section>
  );
}

/** What the mic is doing, in a line. */
function VoiceLine({ voice }: { voice: ReturnType<typeof useLessonVoice> }) {
  const label =
    voice.status === 'connecting'
      ? 'Connecting to Ori…'
      : voice.status === 'listening'
        ? 'Listening. Say your doubt.'
        : voice.status === 'thinking'
          ? 'Ori is thinking…'
          : voice.status === 'speaking'
            ? 'Ori is speaking.'
            : '';
  return (
    <div className="px-2 pb-1 text-sm" aria-live="polite">
      {label && <p className="text-foreground font-medium">{label}</p>}
      {voice.heard && voice.status !== 'connecting' && (
        <p className="text-muted-foreground line-clamp-2">You said: {voice.heard}</p>
      )}
      {voice.error && (
        <p role="alert" className="text-destructive">
          {voice.error}
        </p>
      )}
    </div>
  );
}

function rateLabel(rate: PlaybackRate): string {
  return `${rate}×`;
}

// ─── Concept check ──────────────────────────────────────────────────────────

const CARD = 'rounded-[18px] bg-surface-2 p-4 sm:p-5';
const PRIMARY_BUTTON =
  'inline-flex min-h-12 items-center justify-center rounded-full bg-primary px-6 text-base font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-40';

export function GateCard({
  gate,
  view,
  onAnswer,
  onContinue,
  onExplain,
}: {
  gate: Gate;
  view: GateView;
  onAnswer: (value: number | string) => void;
  onContinue: () => void;
  /** Offered after the second wrong answer: Ori explains the idea again on the board. */
  onExplain?: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const asking = view.phase === 'ask';
  const final = view.phase === 'right' || view.phase === 'wrong_final';

  // Move focus to the question when it appears, and to the result when it changes.
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
    // Not every screen fits the board and the card together; bring the card into view.
    cardRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [view.phase, view.sceneId]);

  return (
    <div ref={cardRef} className={CARD} role="group" aria-label="Concept check">
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="text-base leading-snug font-semibold outline-none sm:text-lg"
      >
        {gate.prompt}
      </h2>

      {gate.type === 'mcq' ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {gate.options.map((option, index) => {
            const chosen = view.chosen === index;
            const isAnswer = final && index === gate.answer;
            const isWrongPick = !asking && chosen && index !== gate.answer;
            return (
              <li key={option}>
                <button
                  type="button"
                  disabled={!asking}
                  onClick={() => onAnswer(index)}
                  className={cn(
                    'border-border bg-surface-1 flex min-h-12 w-full items-center rounded-[12px] border px-4 py-2 text-left text-base transition-colors',
                    'hover:border-primary focus-visible:ring-primary disabled:hover:border-border focus-visible:ring-2 focus-visible:outline-none disabled:cursor-default',
                    isAnswer && 'border-success text-success disabled:hover:border-success',
                    isWrongPick &&
                      'border-destructive text-destructive disabled:hover:border-destructive'
                  )}
                >
                  {option}
                  {isAnswer && <span className="sr-only"> (correct answer)</span>}
                  {isWrongPick && <span className="sr-only"> (your answer)</span>}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        // Keyed by the try, so a second attempt starts with an empty box.
        <NumericAnswer
          key={view.attempts}
          unit={gate.unit}
          asking={asking}
          given={view.chosen}
          onAnswer={onAnswer}
        />
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3" aria-live="polite">
        {view.phase === 'right' && (
          <p className="min-w-0 flex-1 text-base">
            <span className="text-success font-semibold">Correct.</span> {gate.explain}
          </p>
        )}
        {view.phase === 'wrong_retry' && (
          <p className="min-w-0 flex-1 text-base">
            <span className="text-destructive font-semibold">Not quite.</span> Let us look at it
            another way, then you can try again.
          </p>
        )}
        {view.phase === 'wrong_final' && (
          <p className="min-w-0 flex-1 text-base">
            <span className="text-destructive font-semibold">Not this time.</span>{' '}
            {gate.type === 'numeric'
              ? `The answer is ${gate.answer_value}${gate.unit ? ` ${gate.unit}` : ''}. `
              : ''}
            {gate.explain}
          </p>
        )}
        {view.phase === 'wrong_final' && onExplain && (
          <button
            type="button"
            className="border-border text-foreground hover:bg-surface-3 focus-visible:ring-primary inline-flex min-h-12 items-center justify-center rounded-full border px-5 text-base font-semibold transition-colors focus-visible:ring-2 focus-visible:outline-none"
            onClick={onExplain}
          >
            Explain it differently
          </button>
        )}
        {!asking && (
          <button type="button" className={PRIMARY_BUTTON} onClick={onContinue}>
            {view.phase === 'wrong_retry' ? 'Show me' : 'Continue'}
          </button>
        )}
      </div>
    </div>
  );
}

function NumericAnswer({
  unit,
  asking,
  given,
  onAnswer,
}: {
  unit: string;
  asking: boolean;
  given: number | string | null;
  onAnswer: (value: string) => void;
}) {
  const [typed, setTyped] = useState('');
  const inputId = useId();
  return (
    <form
      className="mt-3 flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (asking && typed.trim()) onAnswer(typed);
      }}
    >
      <label className="sr-only" htmlFor={inputId}>
        Your answer{unit ? ` in ${unit}` : ''}
      </label>
      <input
        id={inputId}
        inputMode="decimal"
        autoComplete="off"
        value={asking ? typed : String(given ?? typed)}
        disabled={!asking}
        onChange={(event) => setTyped(event.target.value)}
        className="border-border bg-surface-1 focus-visible:ring-primary h-12 w-36 rounded-[12px] border px-4 font-mono text-base focus-visible:ring-2 focus-visible:outline-none"
      />
      {unit && <span className="text-muted-foreground font-mono text-base">{unit}</span>}
      {asking && (
        <button type="submit" className={PRIMARY_BUTTON} disabled={!typed.trim()}>
          Check
        </button>
      )}
    </form>
  );
}

function EndCard({
  score,
  onRestart,
  children,
}: {
  score: { right: number; total: number };
  onRestart: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className={CARD} role="status">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold">Lesson complete</h2>
          {score.total > 0 && (
            <p className="text-muted-foreground text-base">
              You got {score.right} of {score.total} checks right.
            </p>
          )}
        </div>
        <button type="button" className={PRIMARY_BUTTON} onClick={onRestart}>
          Watch again
        </button>
      </div>
      {children}
    </div>
  );
}

// ─── Transcript ─────────────────────────────────────────────────────────────

function Transcript({
  script,
  timelines,
  currentBeatId,
  onPick,
}: {
  script: BoardScript;
  timelines: Record<string, SceneTimeline>;
  currentBeatId: string | null;
  onPick: (sceneId: string, tMs: number) => void;
}) {
  return (
    <div className={cn(CARD, 'max-h-72 overflow-y-auto')} role="region" aria-label="Transcript">
      {mainScenes(script).map((scene, index) => (
        <div key={scene.id} className="mb-3 last:mb-0">
          <h3 className="text-muted-foreground text-sm font-semibold">
            {index + 1}. {scene.title ?? 'Part'}
          </h3>
          <ul className="mt-1">
            {(timelines[scene.id]?.beats ?? []).map((beat) => (
              <li key={beat.id}>
                <button
                  type="button"
                  onClick={() => onPick(scene.id, beat.startMs)}
                  aria-current={beat.id === currentBeatId ? 'true' : undefined}
                  className={cn(
                    'hover:bg-surface-3 focus-visible:ring-primary w-full rounded-[8px] px-2 py-2 text-left text-base leading-snug transition-colors focus-visible:ring-2 focus-visible:outline-none',
                    beat.id === currentBeatId && 'bg-surface-3 font-medium'
                  )}
                >
                  {beat.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
