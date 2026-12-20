import type { Subject } from '@/lib/entitlements';
import type { SoundPreferences } from '@/lib/sound-preferences';
import type { StudyMode } from '@/lib/study-mode';

export interface User {
  id: string;
  name: string;
  email: string;
  /** Unique student mobile number (collected at first-time onboarding). */
  mobile?: string | null;
  /** Whether the user has set their own password (Google signups start false). */
  passwordSet?: boolean;
  role: 'student' | 'teacher' | 'admin' | 'cbt_teacher';
  class?: '9' | '10' | '11' | '12' | 'dropper';
  fieldOfInterest?: string;
  referralSource?: string;
  avatar?: string;
  streak: number;
  totalStudyTime: number;
  joinedAt: Date;
  isPremium: boolean;
  premiumExpiry?: Date;
  /** Subjects the user is currently entitled to (Phase 13). Derived at read
   * time from active subscriptions; empty/absent means free tier. */
  entitledSubjects?: Subject[];
  isOnboarded: boolean;
  selectedCourse?: string;
  isDropper: boolean;
  // Teacher specific fields
  yearsOfExperience?: string;
  subjects?: string[];
  studentCapacity?: string;
  streakData?: StreakData;
  dailyQuestionsPracticed?: number;
  points?: number;
  timeAnalytics?: Array<{
    date: string;
    dayName: string;
    webpageTime: number;
    practiceTime: number;
    pomodoroTime: number;
  }>;
  contributionData?: Array<{
    date: string;
    count: number;
  }>;
  location?: string;
  voiceMinutesUsedToday?: number;
  tokensUsedToday?: number;
  usageResetAt?: string;
  /** Public @handle for the student-social surface (unique, case-insensitive). */
  username?: string;
  /** When true the public profile shows only the minimal card. */
  profilePrivate?: boolean;
  /** Badge tier names newly unlocked since the user last dismissed the popup. */
  pendingBadges?: string[];
  /** OGCode answer sound preferences */
  ogcodeCorrectSound?: string | null;
  ogcodeWrongSound?: string | null;
  /** App-wide sound-effect preferences (see src/lib/sound-preferences.ts). */
  soundPreferences?: SoundPreferences | null;
  /**
   * Study Mode (JEE / NEET / PCMB). `null`/absent = never chosen, which resolves
   * to DEFAULT_STUDY_MODE ('pcmb'). See src/lib/study-mode.ts.
   */
  studyMode?: StudyMode | null;
  /** True once the first-run mode picker has been shown (so it never re-asks). */
  studyModePrompted?: boolean;
  /**
   * Whether to offer the Study Mode toggle. Server-derived (it depends on
   * feature flags the browser never sees) — false for free students and for
   * anyone who owns fewer than a complete JEE / NEET / PCMB subject set.
   */
  studyModeAvailable?: boolean;
  /** Modes whose subjects the student fully owns — the only selectable ones. */
  availableStudyModes?: StudyMode[];
}

export interface Classroom {
  id: string;
  name: string;
  subject: string;
  schedule: string;
  studentCount: number;
  avgAttendance: number;
  students: User[];
}

/**
 * One blueprint section of a full-length mock, as snapshotted onto the test when
 * it was generated. See V1/FULL_LENGTH_MOCK_TESTS_PLAN.md §4.
 */
export interface TestBlueprintSection {
  id: string;
  label: string;
  shortLabel: string;
  subject: string;
  stream: string | null;
  kind: string;
  plannedCount: number;
  count: number;
  marks: { correct: number; incorrect: number; unattempted: number; partialPerCorrectOption?: number };
}

export interface TestBlueprint {
  preset?: string;
  label?: string;
  totalMarks?: number;
  sections?: TestBlueprintSection[];
  /** One sentence naming anything the bank could not supply as specified. */
  adaptationSummary?: string | null;
}

/** A question's exam marking inside a full-length paper. */
export interface TestQuestionMarking {
  questionId: string;
  sectionId: string | null;
  marks: number;
  negativeMarks: number;
}

export interface Test {
  id: string;
  title: string;
  description: string;
  subject: 'physics' | 'chemistry' | 'mathematics' | 'biology' | 'mixed';
  chapter?: string;
  difficulty: 'easy' | 'medium' | 'hard';
  duration: number; // in minutes
  totalQuestions: number;
  questions: Question[];
  isPremium: boolean;
  isCustom?: boolean;
  attempted?: boolean;
  score?: number;
  attemptCount?: number;
  allScores?: number[];
  // ── Full-length mocks only; absent on every other test.
  /** "jee-main" | "jee-advanced" | "neet", or null/absent for ordinary tests. */
  examPreset?: string | null;
  blueprint?: TestBlueprint | null;
  questionMarking?: TestQuestionMarking[];
  // ── Teacher-assigned tests only, read per request (never from a cache).
  /** Assignment window (null bound = unbounded). The server enforces it. */
  windowStartsAt?: string | null;
  windowEndsAt?: string | null;
  /** The database clock when the window was read, so the client can cap its timer. */
  serverNow?: string;
  /** The server's end for this sitting, once Start was pressed (null before). */
  attemptEndsAt?: string | null;
}

export interface TestPreview {
  id: string;
  title: string;
  description: string;
  subject: string;
  chapter?: string;
  difficulty: string;
  duration: number;
  totalQuestions: number;
  isPremium: boolean;
  isCustom?: boolean;
  // Phase 4 — derived classification for the Tests hub tabs (Institute / PYQ /
  // My Tests). Server-computed; the client filters on these instead of matching
  // raw title strings.
  origin?: "platform" | "teacher" | "custom";
  isPyq?: boolean;
  examType?: "jee-main" | "jee-advanced" | "neet" | null;
  attempted?: boolean;
  score?: number;
  attemptCount?: number;
  allScores?: number[];
  // Phase 14 — teacher-assigned tests surfaced to enrolled students.
  createdByTeacher?: boolean;
  assignmentId?: string;
  workspaceId?: string;
  source?: "self" | "teacher_assigned";
  /** Teacher-assigned window (IST display only — the server enforces it). */
  windowStartsAt?: string | null;
  windowEndsAt?: string | null;
}

export interface Question {
  id: string;
  text: string;
  options: string[];
  /** Parallel to `options`: optional per-option image URL (or null). */
  optionImages?: (string | null)[] | null;
  correctOption?: number;
  explanation?: string;
  hint?: string;
  subject: string;
  chapter: string;
  concept: string;
  difficulty: 'easy' | 'medium' | 'hard' | 'insane';
  image?: string;
  questionType?: 'mcq' | 'subjective' | 'numerical' | 'msq' | 'matrix_match' | 'range';
  answerText?: string;
  tags?: string[] | string;
  matrixData?: { column_a: string[]; column_b: string[]; correct_pairs: number[][] };
  presentationId?: string;
  presentation_id?: string;
}

export interface PracticeQuestion {
  id: string;
  text: string;
  title?: string;
  difficulty: 'easy' | 'medium' | 'hard' | 'insane';
  subject: string;
  concept: string;
  chapter: string;
  isSolved: boolean;
  status?: 'unattempted' | 'solved' | 'attempted';
  attempted?: boolean;
  attemptCount?: number;
  questionType: 'mcq' | 'msq' | 'numerical' | 'matrix_match' | 'subjective' | 'range';
  options?: string[];
  presentationId?: string;
  presentation_id?: string;
  correctOption?: number;
  correct_option?: number;
  correctOptions?: number[];
  correct_options?: number[];
  matrixData?: { column_a: string[]; column_b: string[]; correct_pairs: number[][] };
  tags?: string[] | string;
  image?: string;
  tolerance?: number;
  acceptance_rate?: number; // Backend uses snake_case in manual list construction
  frequency?: number;
  hint?: string;
  explanation?: string;
  answerText?: string;
  /** Institute hallmark (Admin Control Plane): teacher-contributed OG-Code questions. */
  isContributed?: boolean;
  attributionName?: string | null;
  attributionLogoUrl?: string | null;
  contributorWorkspaceId?: string | null;
  /** Exam / book the question appeared in, e.g. "JEE Main 2023". */
  occurrence?: string | null;
  /** Target class level (11 or 12). */
  classLevel?: number | null;
  /** Previous year exam identifier, e.g. "JEE Advanced 2019". */
  previousYearQuestion?: string | null;
  /** §10 Liked Questions: public like count + whether the viewer liked it. */
  likeCount?: number;
  likedByMe?: boolean;
}

export interface PracticeQuestionPage {
  items: PracticeQuestion[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface SubjectRank {
  subject: string;
  questionsSolved: number;
  totalQuestions?: number;
  rankScore: number;
  rankPosition: number;
  rank?: number;
}
export interface TopicAccuracy {
  topic: string;
  accuracy: number;
}

export interface UserAnswer {
  questionId: string;
  selectedOption: number | null;
  selectedOptions?: number[];
  matrixPairs?: number[][];
  answerText?: string; // Add phase 7 support for non-mcq
  timeSpent: number;
  isMarkedForReview: boolean;
  presentationId?: string | null;
}

export interface TestResult {
  id?: string;
  testId: string;
  score: number;
  correctAnswers: number;
  wrongAnswers: number;
  unattempted: number;
  timeTaken: number;
  answers: UserAnswer[];
  weakAreas: TopicAccuracy[];
  strongAreas: TopicAccuracy[];
  subjectStats?: Record<string, {
    score: number;
    total_marks: number;
    correct: number;
    incorrect: number;
    unattempted: number;
    total_qs: number;
    accuracy: number;
    time_spent_correct: number;
    time_spent_incorrect: number;
    time_spent_unattempted: number;
    total_time_spent: number;
  }>;
  aiAnalysis: AIAnalysis;
  isMalpractice?: boolean;
  degraded?: boolean;
  degradedReason?: string | null;
  degraded_reason?: string | null;
  analysisStatus?: 'pending' | 'complete' | 'failed';
  analysis_status?: 'pending' | 'complete' | 'failed';
  analysisError?: string | null;
  analysis_error?: string | null;
  percentage?: number;
  createdAt?: string;
}

export interface AIAnalysis {
  summary: string;
  mistakes: MistakeAnalysis[];
  reviewEntries?: ReviewEntry[];
  recommendations: string[];
  dppGenerated: boolean;
}

export interface MistakeAnalysis {
  questionId: string;
  concept: string;
  error: string;
  explanation: string;
  howToApproach: string;
}

export interface ReviewEntry {
  questionId: string;
  concept: string;
  status: 'correct' | 'incorrect' | 'unattempted';
  error: string;
  explanation: string;
  howToApproach: string;
}

export interface DPP {
  id: string;
  title: string;
  questions: Question[];
  generatedFrom: string[];
  createdAt: Date;
  completed: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  image?: string;
  attachments?: ChatAttachment[];
  metadata?: Record<string, unknown>;
}

export interface ChatAttachment {
  id?: string;
  type: 'image' | string;
  storage?: string;
  bucket?: string;
  objectKey?: string;
  url?: string | null;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  uploadedAt?: string;
}

export interface DoubtSession {
  id: string;
  title: string;
  subject?: string;
  activeConcept?: string | null;
  messages: ChatMessage[];
  createdAt: Date;
  updatedAt: Date;
}

export interface PomodoroSession {
  duration: number;
  breakDuration: number;
  isRunning: boolean;
  isBreak: boolean;
  timeRemaining: number;
}

export interface StreakData {
  currentStreak: number;
  longestStreak: number;
  lastStudyDate: Date | null;
  weeklyData: boolean[];
  /** Streak freezes left this month (auto-consumed to bridge a missed day). */
  freezesRemaining?: number;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  avatar?: string;
  score: number;
  studyTime: number;
  location?: string;
  isLive: boolean;
}

export interface StudyActivity {
  date: Date;
  studyTime: number;
  testsCompleted: number;
  doubtsSolved: number;
}

export interface Notification {
  id: string;
  title: string;
  message: string;
  type: 'info' | 'success' | 'warning';
  read: boolean;
  createdAt: Date;
  /** Optional deep link for server-emitted notifications (Phase 6). */
  href?: string;
}
export interface Task {
  id: string;
  text: string;
  completed: boolean;
  due: string;
  category?: string;
  priority?: 'low' | 'medium' | 'high';
}
export interface BookChapter {
  id: string;
  title: string;
  pages: number;
  pdfFile?: string;
}

export interface Book {
  id: string;
  title: string;
  bookClass: string;
  subject: string;
  coverImage: string;
  chapters: BookChapter[];
  isLiked?: boolean;
  basePath?: string;
}

export interface Note {
  id: string;
  bookId: string;
  chapterId?: string;
  pageNumber?: number;
  content: string;
  color: string;
  createdAt: Date;
  updatedAt: Date;
  tags: string[];
}

export interface Bookmark {
  id: string;
  bookId: string;
  pageNumber: number;
  title: string;
  createdAt: Date;
}

export interface Highlight {
  id: string;
  bookId: string;
  pageNumber: number;
  text: string;
  color: string;
  rects?: { x: number; y: number; width: number; height: number }[]; // Coordinates if we were doing real PDF rendering
  createdAt: Date;
}

export type ViewState =
  | 'landing'
  | 'role-selection'
  | 'auth'
  | 'onboarding'
  | 'dashboard'
  | 'test-list'
  | 'test-interface'
  | 'test-result'
  | 'study-rooms'
  | 'dpp'
  | 'doubt-solver'
  | 'leaderboard'
  | 'profile'
  | 'teacher-profile'
  | 'premium'
  | 'ogcode'
  | 'ogcode-workspace'
  | 'pomodoro'
  | 'study-corner'
  | 'explore'
  | 'connect'
  | 'social'
  | 'tasks-goals'
  | 'graphs'
  | 'prestige-milestones'
  // Coming-Soon destinations — see V1/HOME_REDESIGN_PLAN.md §4/§5.
  | 'snap-solve'
  | 'contest'
  | 'mindmaps'
  // Origin Notes — V1/NOTES_PLAN.md.
  | 'notes'
  // Lesson explainer catalog — allmd/LESSON_EXPLAINER_PLAN.md.
  | 'lessons'
  // Student messaging (studentMessaging flag).
  | 'messages'
  // Rank Predictor (rankPredictor flag) — V1/PERCENTILE_PREDICTOR_PLAN.md.
  | 'rank-predictor';

export type OriginAiPageKind =
  | 'dashboard'
  | 'dpp'
  | 'test_active'
  | 'test_result'
  | 'tests_index'
  | 'ogcode_question'
  | 'ogcode_index'
  | 'study_corner'
  | 'pomodoro'
  | 'profile'
  | 'tasks'
  | 'doubt_solver'
  | 'lesson'
  | 'lesson_ask'
  | 'unknown';

export type OriginAiPolicyMode = 'normal' | 'hint_only' | 'answer_blocked';

export interface OriginAiVisibleQuestion {
  id: string;
  number: number;
  title: string;
  chapter?: string | null;
  concept?: string | null;
  difficulty?: string | null;
  subject?: string | null;
  tags?: string[];
  isSolved?: boolean;
}

export interface OriginAiPageContext {
  pathname: string;
  pageKind: OriginAiPageKind;
  testId: string | null;
  questionId: string | null;
  title: string | null;
  subject: string | null;
  chapter: string | null;
  concept: string | null;
  hint: string | null;
  questionAttempted: boolean | null;
  questionSolved: boolean | null;
  searchQuery: string | null;
  activeSubject: string | null;
  activeDifficulty: string | null;
  activeStatus: string | null;
  selectedChapters: string[];
  totalVisibleQuestions: number | null;
  visibleQuestions: OriginAiVisibleQuestion[];
}

export interface OriginAiPagePolicy {
  mode: OriginAiPolicyMode;
  title: string;
  reason: string;
}

export interface OriginAiReminder {
  id: string;
  userId: string;
  kind: 'dpp' | 'revision' | 'assignment' | 'habit';
  title: string;
  message: string;
  priority: 'high' | 'medium' | 'low';
  sourceId: string | null;
  createdAt: Date;
}

export interface OriginAiMemory {
  preferredName: string;
  identitySummary: string;
  pinnedFacts: string[];
  lastWeakTopics: string[];
  pendingDppCount: number;
  pendingAssignmentCount: number;
  currentStreak: number;
  lastTestSummary: string | null;
}

export interface OriginAiSession {
  id: string;
  title: string;
  summary: string | null;
  lastPathname: string | null;
  lastPageKind: string | null;
  createdAt: Date;
  updatedAt: Date;
  messages: ChatMessage[];
  threadId: string | null;
  subject: string | null;
  activeConcept: string | null;
}

export interface OriginAiThread {
  id: string;
  threadId: string;
  title: string;
  subject: string | null;
  activeConcept: string | null;
  lastPathname: string | null;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  lastMessageSnippet: string | null;
}

export interface OriginAiSnapshot {
  session: OriginAiSession;
  memory: OriginAiMemory;
  reminders: OriginAiReminder[];
  pageContext: OriginAiPageContext;
  pagePolicy: OriginAiPagePolicy;
  provider: string;
}

export interface OriginAiReply extends OriginAiSnapshot {
  userMessage: ChatMessage;
  aiMessage: ChatMessage;
}

export interface OriginAiVoiceConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface OriginAiVoiceConfig {
  transport: 'server_voice' | 'livekit';
  provider: 'gemini';
  speechToTextModel: string;
  textToSpeechModel: string;
  voiceName: string;
  livekit?: {
    url: string;
    token: string;
    roomName: string;
  };
}

export interface OriginAiVoiceBootstrap extends OriginAiSnapshot {
  browserSessionId: string;
  liveSystemInstruction?: string | null;
  contextSeed: string;
  conversationSeed: OriginAiVoiceConversationTurn[];
  voice: OriginAiVoiceConfig;
}

export interface OriginAiVoiceAudio {
  data: string;
  mimeType: string;
  provider: 'gemini';
  model: string;
  voiceName: string;
  transport: 'server_tts';
}

export interface OriginAiVoiceReply extends OriginAiReply {
  userTranscript: string;
  assistantTranscript: string;
  voiceAudio: OriginAiVoiceAudio | null;
}

export interface OriginAiVoiceSpeakResponse {
  voiceAudio: OriginAiVoiceAudio | null;
  voiceAudioSegments: OriginAiVoiceAudio[];
  fallbackText?: string | null;
  synthesisError?: string | null;
}

export type OriginAiVoiceStatus =
  | 'idle'
  | 'bootstrapping'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';
