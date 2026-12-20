'use client';

/**
 * Lesson explainer — Ask mode (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4).
 *
 * A blank board. The student types a problem or a concept, or arrives from an
 * OGCode question (`question`), and picks:
 *   Teach me     one step at a time; Ori ends each step with a question, and
 *                the student replies with a chip or in words (the session
 *                lives on the server, so each step builds on the stored ones);
 *   Quick solve  the whole solution in one go, the answer boxed; for a bank
 *                question it opens only after an attempt (checked on the server).
 * Layout and wiring only; the answer itself is useLiveAnswer + LiveAnswerBoard.
 */

import { useState } from 'react';

import LatexRenderer from '@/components/ui/LatexRenderer';
import Ori2D from '@/features/mascot/Ori2D';
import { usePrefersReducedMotion, useLessonMusicHold } from '@/features/lesson/player-effects';
import { useLiveAnswer } from '@/features/lesson/useLiveAnswer';
import { trackEvent } from '@/lib/analytics';
import { cn } from '@/lib/utils';

import { AskBox, LiveAnswerBoard, ReplyChips } from './LiveAnswerBoard';

export type AskQuestion = {
  id: string;
  text: string;
  subject: string;
  chapter: string;
  attempted: boolean;
};

type Mode = 'teach' | 'solve';
type Lang = 'en-IN' | 'hi-Latn';

const TOGGLE =
  'inline-flex min-h-12 items-center justify-center rounded-full px-4 text-base font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

function Toggle<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string; disabled?: boolean; hint?: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="bg-surface-1 inline-flex gap-1 rounded-full p-1"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          disabled={option.disabled}
          title={option.hint}
          onClick={() => onChange(option.value)}
          className={cn(
            TOGGLE,
            value === option.value
              ? 'bg-primary text-primary-foreground'
              : 'text-foreground hover:bg-surface-3'
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function AskPage({
  question,
  fontClassName,
}: {
  question: AskQuestion | null;
  fontClassName?: string;
}) {
  const live = useLiveAnswer();
  const reducedMotion = usePrefersReducedMotion();
  const [mode, setMode] = useState<Mode>('teach');
  const [lang, setLang] = useState<Lang>('en-IN');
  const [speech, setSpeech] = useState(true);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  useLessonMusicHold(live.status === 'playing' || live.status === 'thinking');

  const solveLocked = Boolean(question && !question.attempted);
  const answering =
    live.status === 'thinking' || live.status === 'playing' || live.status === 'paused';
  const teachOpen = mode === 'teach' && live.final && !live.final.done;
  // The session id arrives with each step's final event; keep the latest.
  const currentSession = live.final?.sessionId || sessionId;

  /** Called inside the tap, so sound can start. */
  const ask = (text: string, next: { continueSession?: boolean } = {}) => {
    const continuing = next.continueSession && mode === 'teach' && currentSession;
    if (continuing) setSessionId(currentSession);
    else setSessionId(null);
    setStarted(true);
    if (!continuing)
      trackEvent('lesson_ask', { action: mode, source: question ? 'bank' : 'typed' });
    live.ask(
      {
        kind: 'ask',
        body: {
          mode,
          question: text,
          ...(question ? { questionId: question.id } : {}),
          ...(continuing ? { sessionId: currentSession } : {}),
          lang,
          speech: mode === 'teach' ? true : speech,
        },
      },
      text
    );
  };

  const startOver = () => {
    live.stop();
    setSessionId(null);
    setStarted(false);
  };

  const firstPrompt =
    mode === 'teach'
      ? question
        ? 'Teach me how to solve this question.'
        : null
      : question
        ? 'Solve this question.'
        : null;

  return (
    <section
      aria-label="Ask Ori on the board"
      className={cn(
        'bg-background text-foreground mx-auto flex w-full max-w-[min(100%,calc((100dvh-15rem)*4/3))] flex-col gap-3 rounded-[26px] p-3 sm:p-4',
        fontClassName
      )}
    >
      <header className="flex items-center gap-3">
        <div className="size-11 shrink-0" aria-hidden="true">
          <Ori2D
            state={live.status === 'thinking' ? 'curious' : answering ? 'answering' : 'idle'}
            float={answering && !reducedMotion}
            title=""
          />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg leading-tight font-semibold">Ask Ori on the board</h1>
          <p className="text-muted-foreground truncate text-sm">
            {mode === 'teach'
              ? 'Teach me · one step at a time'
              : 'Quick solve · the whole solution'}
          </p>
        </div>
      </header>

      {question && (
        <div className="bg-surface-2 rounded-[18px] p-4">
          <p className="text-muted-foreground mb-1 text-xs font-semibold tracking-wide uppercase">
            {question.subject} · {question.chapter}
          </p>
          <LatexRenderer content={question.text} className="text-base leading-relaxed" />
        </div>
      )}

      {!started && (
        <div className="flex flex-wrap items-center gap-2">
          <Toggle<Mode>
            label="How should Ori explain?"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'teach', label: 'Teach me' },
              {
                value: 'solve',
                label: 'Quick solve',
                disabled: solveLocked,
                hint: solveLocked
                  ? 'Try the question first; Quick solve opens after an attempt.'
                  : undefined,
              },
            ]}
          />
          <Toggle<Lang>
            label="Language"
            value={lang}
            onChange={setLang}
            options={[
              { value: 'en-IN', label: 'English' },
              { value: 'hi-Latn', label: 'Hinglish' },
            ]}
          />
          {mode === 'solve' && (
            <label className="text-foreground inline-flex min-h-12 items-center gap-2 px-2 text-base">
              <input
                type="checkbox"
                checked={speech}
                onChange={(event) => setSpeech(event.target.checked)}
                className="accent-primary size-5"
              />
              Read it aloud
            </label>
          )}
        </div>
      )}
      {solveLocked && !started && (
        <p className="text-muted-foreground text-sm">
          Quick solve opens after you have tried this question. Teach me can guide you now, without
          giving the answer away.
        </p>
      )}

      {started ? (
        <LiveAnswerBoard
          live={live}
          reducedMotion={reducedMotion}
          closeLabel="New question"
          onClose={startOver}
          footer={
            live.status === 'ended' || live.status === 'error' ? (
              teachOpen ? (
                <div className="flex flex-col gap-3">
                  <ReplyChips
                    chips={live.final?.chips ?? []}
                    onPick={(chip) => ask(chip, { continueSession: true })}
                  />
                  <AskBox
                    label="Your reply"
                    placeholder="Answer Ori's question, or say what is unclear"
                    submitLabel="Reply"
                    onAsk={(text) => ask(text, { continueSession: true })}
                  />
                </div>
              ) : (
                <AskBox
                  label="Ask something else"
                  placeholder="Type a new problem or concept"
                  submitLabel="Ask Ori"
                  onAsk={(text) => ask(text)}
                />
              )
            ) : null
          }
        />
      ) : firstPrompt ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => ask(firstPrompt)}
            className={cn(TOGGLE, 'bg-primary text-primary-foreground hover:bg-primary/90 px-6')}
          >
            {mode === 'teach' ? 'Start teaching me' : 'Solve it on the board'}
          </button>
        </div>
      ) : (
        <AskBox
          label="What should Ori explain?"
          placeholder="Type a problem, or a concept like 'why is the range largest at 45 degrees?'"
          submitLabel={mode === 'teach' ? 'Teach me' : 'Solve it'}
          onAsk={(text) => ask(text)}
        />
      )}
    </section>
  );
}
