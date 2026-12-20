'use client';

/**
 * Lesson explainer — a live answer on the board, and the box to ask in
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4).
 *
 * `LiveAnswerBoard` shows what `useLiveAnswer` streams: the same board as a
 * lesson, captions, and a small set of controls. The lesson player shows it in
 * place of the lesson's board during a doubt; Ask mode shows it on its own.
 * `AskBox` is the question box both use. Layout and wiring only.
 */

import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Loader2, Pause, Play, RotateCcw, X } from 'lucide-react';

import type { LiveAnswerApi } from '@/features/lesson/useLiveAnswer';
import { sceneMathSpans } from '@/lib/lesson/board-state';
import { cn } from '@/lib/utils';

import { LessonBoard } from './LessonBoard';

const ICON_BUTTON =
  'inline-flex size-12 shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';
const PILL_BUTTON =
  'inline-flex min-h-12 items-center justify-center gap-2 rounded-full px-5 text-base font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-40';

const NO_SPANS: Record<string, string[]> = {};

export type LiveAnswerBoardProps = {
  live: LiveAnswerApi;
  reducedMotion: boolean;
  /** For a doubt: "Back to the lesson". Leave out for no close button. */
  closeLabel?: string;
  onClose?: () => void;
  /** Under the controls: reply chips, a follow-up box. */
  footer?: ReactNode;
  className?: string;
};

export function LiveAnswerBoard({
  live,
  reducedMotion,
  closeLabel,
  onClose,
  footer,
  className,
}: LiveAnswerBoardProps) {
  const captionId = useId();
  const timeline = live.answer?.timeline ?? null;
  const mathSpans = useMemo(() => (timeline ? sceneMathSpans(timeline) : NO_SPANS), [timeline]);
  const playing = live.status === 'playing';
  const canToggle = playing || live.status === 'paused';

  return (
    <div className={cn('flex flex-col gap-3', className)} role="region" aria-label="Ori's answer">
      {live.question && (
        <p className="text-muted-foreground line-clamp-2 px-1 text-sm">
          <span className="text-foreground font-semibold">You asked:</span> {live.question}
        </p>
      )}

      <div className="relative">
        <LessonBoard
          layout={live.answer?.layout ?? 'full'}
          board={live.board}
          mathSpans={mathSpans}
          getTime={live.getTime}
          reducedMotion={reducedMotion}
          handleRef={live.boardHandle}
        />
        {live.status === 'thinking' && (
          <div className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
            <span className="bg-surface-2/90 text-foreground inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              Ori is thinking…
            </span>
          </div>
        )}
      </div>

      <p
        id={captionId}
        className="text-foreground min-h-[3.25rem] px-1 text-center text-sm leading-snug sm:text-base"
        aria-live="off"
      >
        {live.caption?.text ?? ''}
      </p>

      <p className="sr-only" aria-live="polite">
        {live.status === 'thinking'
          ? 'Ori is thinking.'
          : live.status === 'ended'
            ? 'The answer is finished.'
            : ''}
      </p>
      {live.waiting && (
        <p className="text-muted-foreground px-1 text-sm">Ori is writing the next step…</p>
      )}
      {live.error && (
        <p role="alert" className="text-destructive px-1 text-sm">
          {live.error.message}
        </p>
      )}

      <div className="bg-surface-1 flex flex-wrap items-center gap-1 rounded-[18px] px-2 py-2">
        <button
          type="button"
          className={cn(ICON_BUTTON, 'bg-primary text-primary-foreground hover:bg-primary/90')}
          aria-label={playing ? 'Pause the answer' : 'Play the answer'}
          aria-controls={captionId}
          disabled={!canToggle}
          onClick={playing ? live.pause : live.resume}
        >
          {playing ? <Pause className="size-5" /> : <Play className="size-5 translate-x-px" />}
        </button>
        <button
          type="button"
          className={ICON_BUTTON}
          aria-label="Play the answer again"
          disabled={
            !live.answer || live.answer.scene.beats.length === 0 || live.status === 'thinking'
          }
          onClick={live.replay}
        >
          <RotateCcw className="size-5" />
        </button>
        {closeLabel && onClose && (
          <button
            type="button"
            className={cn(
              PILL_BUTTON,
              'bg-surface-3 text-foreground hover:bg-surface-3/80 ml-auto'
            )}
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
            {closeLabel}
          </button>
        )}
      </div>

      {footer}
    </div>
  );
}

export type AskBoxProps = {
  label: string;
  placeholder: string;
  submitLabel: string;
  /** Called inside the tap (sound can start). Return nothing; the parent shows the answer. */
  onAsk: (question: string) => void;
  onCancel?: () => void;
  disabled?: boolean;
  initial?: string;
  className?: string;
};

export const ASK_MAX_CHARS = 1000;

export function AskBox({
  label,
  placeholder,
  submitLabel,
  onAsk,
  onCancel,
  disabled,
  initial = '',
  className,
}: AskBoxProps) {
  const [text, setText] = useState(initial);
  const inputId = useId();
  const trimmed = text.trim();

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!trimmed || disabled) return;
    onAsk(trimmed.slice(0, ASK_MAX_CHARS));
    setText('');
  };

  return (
    <form
      onSubmit={submit}
      className={cn('bg-surface-2 flex flex-col gap-2 rounded-[18px] p-3', className)}
    >
      <label htmlFor={inputId} className="text-sm font-semibold">
        {label}
      </label>
      <textarea
        id={inputId}
        value={text}
        maxLength={ASK_MAX_CHARS}
        rows={2}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
          }
          if (event.key === 'Escape' && onCancel) onCancel();
        }}
        className="border-border bg-surface-1 focus-visible:ring-primary min-h-12 w-full resize-none rounded-[12px] border px-3 py-2 text-base focus-visible:ring-2 focus-visible:outline-none"
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCancel && (
          <button
            type="button"
            className={cn(PILL_BUTTON, 'text-foreground hover:bg-surface-3')}
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={!trimmed || disabled}
          className={cn(PILL_BUTTON, 'bg-primary text-primary-foreground hover:bg-primary/90')}
        >
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

/** Reply chips under a Teach me step. */
export function ReplyChips({
  chips,
  onPick,
  disabled,
}: {
  chips: string[];
  onPick: (chip: string) => void;
  disabled?: boolean;
}) {
  if (chips.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Quick replies">
      {chips.map((chip) => (
        <li key={chip}>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick(chip)}
            className="border-border bg-surface-1 hover:border-primary focus-visible:ring-primary min-h-12 rounded-full border px-4 text-base transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40"
          >
            {chip}
          </button>
        </li>
      ))}
    </ul>
  );
}
