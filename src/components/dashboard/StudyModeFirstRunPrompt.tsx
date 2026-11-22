'use client';

/**
 * First-run "Which exam are you preparing for?" (22/11/2026; rules in
 * src/lib/exam-choice.ts, mirrored by the app's Home card).
 *
 * Asked once of every student who never chose a study mode: Foundation
 * (Class 9–10), JEE, NEET or PCMB, pre-selecting what onboarding suggests.
 * The answer is saved as the profile course, and as the study mode when the
 * student owns that mode's subjects; otherwise `study_mode_prompted_at` is
 * stamped so it is not asked again (no-mode students keep every subject here,
 * the server's PCMB default). The original picker asked only students owning
 * 2+ complete paid bundles, so most were never asked.
 */

import { useState } from 'react';
import { motion } from 'framer-motion';
import { GraduationCap } from 'lucide-react';
import { toast } from 'sonner';

import { useAuth } from '@/context/AuthContext';
import {
  EXAM_CHOICE_BLURB,
  EXAM_CHOICE_LABELS,
  examChoiceProfilePatch,
  examChoicesFor,
  modeForChoice,
  needsExamChoice,
  suggestedExamChoice,
  type ExamChoice,
} from '@/lib/exam-choice';
import { updateProfileAction } from '@/server/actions/profile-actions';
import { cn } from '@/lib/utils';

export default function StudyModeFirstRunPrompt() {
  const {
    user,
    studyModeExplicit,
    studyModePrompted,
    availableStudyModes,
    studyModePending,
    setStudyMode,
    dismissStudyModePrompt,
    refreshUser,
  } = useAuth();

  const [choice, setChoice] = useState<ExamChoice | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  const studentClass = user?.class ?? null;

  if (!user || done) return null;
  // Asked once, of every student who never chose (22/11/2026). Before, only
  // students owning 2+ complete paid bundles were asked, so most never were.
  if (!needsExamChoice({ role: user.role, studyModeExplicit, studyModePrompted })) return null;

  const options = examChoicesFor(studentClass);
  const suggested = suggestedExamChoice({ studentClass, selectedCourse: user.selectedCourse, subjects: user.subjects });
  const selected = choice ?? suggested;
  const busy = saving || studyModePending;

  const save = async () => {
    if (!selected || busy) return;
    setSaving(true);
    try {
      const patch = examChoiceProfilePatch(selected);
      if (Object.keys(patch).length) await updateProfileAction(patch);
      const mode = modeForChoice(selected);
      // The study mode itself can only be set when the student owns that
      // mode's subjects; otherwise the course is the record and the prompt is
      // just marked answered (they keep every subject here).
      const saved = availableStudyModes.includes(mode) ? await setStudyMode(mode) : false;
      if (!saved) await dismissStudyModePrompt();
      await refreshUser();
      setDone(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save your exam.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="neu-raised p-4 sm:p-5 relative"
    >
      <div className="flex items-center gap-2 mb-1">
        <GraduationCap className="w-4 h-4 text-primary shrink-0" />
        <h3 className="text-xs font-black text-foreground uppercase tracking-widest">
          Which exam are you preparing for?
        </h3>
      </div>
      <p className="text-[11px] font-bold text-muted-foreground mb-3">
        Origin shows the subjects you need. You can change this any time from your dashboard.
      </p>

      <div role="radiogroup" aria-label="Exam" className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
        {options.map((option) => {
          const active = option === selected;
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={busy}
              onClick={() => setChoice(option)}
              className={cn(
                'text-left rounded-xl px-3.5 py-2.5 transition-all',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                active ? 'neu-inset bg-primary/10 ring-2 ring-primary' : 'neu-raised hover:-translate-y-0.5',
              )}
            >
              <span className={cn('block text-sm font-black tracking-tight', active ? 'text-primary' : 'text-foreground')}>
                {EXAM_CHOICE_LABELS[option]}
                {option === suggested && (
                  <span className="ml-1.5 text-[9px] font-black uppercase tracking-wider text-muted-foreground">
                    suggested
                  </span>
                )}
              </span>
              <span className="block text-[11px] font-bold text-muted-foreground mt-0.5">
                {EXAM_CHOICE_BLURB[option]}
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={save}
        disabled={!selected || busy}
        className={cn(
          'neu-raised px-4 py-2 rounded-xl text-[11px] font-black uppercase tracking-wider transition-all',
          selected && !busy
            ? 'text-primary hover:-translate-y-0.5 hover:bg-primary/5'
            : 'text-muted-foreground opacity-60 cursor-not-allowed',
        )}
      >
        {busy ? 'Saving…' : 'Save'}
      </button>
    </motion.div>
  );
}
