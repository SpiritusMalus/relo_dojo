import { isCurrentAccountScope, subscribeAccountScope, type AccountScope } from "../store/accountScope";
import { selectNext, type ExerciseDraws } from "../store/adaptive";
import { evidenceKindFor } from "../store/curriculum";
import { loadJourney, stageFromGoals, STAGE_GOAL } from "../store/journey";
import { loadMistakes, mistakeHintsForTopic, type Mistake } from "../store/mistakes";
import { buildContext } from "../store/onboarding";
import { DEFAULT_STEERING, mergeSteering, type Progress, type Steering } from "../store/progress";
import type { Exercise } from "./api";
import type { FetchParams } from "./exerciseQueue";
import { createLearningSessionTracker } from "./learningSession";

const STARTER_TOPICS = new Set(["word order", "articles", "prepositions"]);
const TRANSFER_TTL_MS = 15_000;

type SelectionOptions = {
  progress: Progress;
  topic?: string;
  steering?: Steering | null;
  mistakes: Mistake[];
  journeyGoal: string | null;
  first: boolean;
  draws?: ExerciseDraws;
  after?: Exercise;
};

export function selectOrdinaryPracticeParams({
  progress, topic: forcedTopic, steering: sessionSteering, mistakes, journeyGoal, first, draws, after,
}: SelectionOptions): FetchParams {
  const steering = mergeSteering(progress.steering, sessionSteering ?? DEFAULT_STEERING);
  const { topic, cefr, type } = selectNext(progress, forcedTopic, steering, undefined, draws);
  const beginner = cefr === "A1" || cefr === "A2";
  const useStarterFormat = beginner && first && STARTER_TOPICS.has(topic)
    && Object.keys(steering.formatPrefs).length === 0;
  // The authored exercise bank rotates examples by attempt index. The current answer is still pending.
  const pendingAttempt = after?.topic === topic && evidenceKindFor(after.type, after.evidence_kind) === "topic" ? 1 : 0;
  return {
    topic,
    level: cefr,
    type: useStarterFormat ? "multiple-choice" : type,
    practice_index: (progress.topics[topic]?.attempts ?? 0) + pendingAttempt,
    ...(beginner ? { practice_start: first } : {}),
    context: buildContext(progress.profile, undefined, journeyGoal),
    mistakes: mistakeHintsForTopic(mistakes, topic),
  };
}

type PreparedFirstCard = { exercise: Exercise; params: FetchParams; journeyGoal: string | null };

export type PracticePreparation = Readonly<{
  scope: AccountScope;
  topic: string;
  tracker: ReturnType<typeof createLearningSessionTracker>;
  draws: ExerciseDraws;
  result: Promise<PreparedFirstCard | null>;
  cancel(): void;
}>;

type Transfer = {
  ticket: string;
  entry: PracticePreparation;
  expiry: ReturnType<typeof setTimeout>;
  unsubscribe: () => void;
};

const transferable = new WeakSet<PracticePreparation>();
let pendingTransfer: Transfer | undefined;
let ticketSequence = 0;

function closeTransfer(transfer: Transfer) {
  if (pendingTransfer !== transfer) return;
  pendingTransfer = undefined;
  clearTimeout(transfer.expiry);
  transfer.unsubscribe();
}

export function prepareOrdinaryPractice(
  scope: AccountScope, signedIn: boolean, topic: string, progress: Progress,
): PracticePreparation {
  const tracker = createLearningSessionTracker(scope, signedIn);
  const controller = new AbortController();
  const { signal } = controller;
  const draws = { topic: Math.random(), format: Math.random() };
  const active = () => !signal.aborted && isCurrentAccountScope(scope);

  async function prepare(): Promise<PreparedFirstCard | null> {
    if (!active()) return null;
    const [mistakes, journey] = await Promise.all([loadMistakes(scope), loadJourney(scope)]);
    if (!active()) return null;
    const journeyGoal = STAGE_GOAL[journey?.stage ?? stageFromGoals(progress.profile?.goals)];
    const params = selectOrdinaryPracticeParams({ progress, topic, mistakes, journeyGoal, draws, first: true });
    const exercise = await tracker.fetch(params, signal);
    return active() ? { exercise, params, journeyGoal } : null;
  }

  const entry: PracticePreparation = {
    scope,
    topic,
    tracker,
    draws,
    // Practice can retry a failed warmup using the same tracker and ordinal.
    result: prepare().catch(() => null),
    cancel() {
      if (signal.aborted) return;
      transferable.delete(entry);
      if (pendingTransfer?.entry === entry) closeTransfer(pendingTransfer);
      controller.abort();
      void tracker.dispose();
    },
  };
  transferable.add(entry);
  return entry;
}

export function transferPracticePreparation(entry: PracticePreparation): string | undefined {
  if (!transferable.delete(entry)) return undefined;
  if (!isCurrentAccountScope(entry.scope)) {
    entry.cancel();
    return undefined;
  }
  pendingTransfer?.entry.cancel();
  const ticket = `practice-${++ticketSequence}-${Math.random().toString(36).slice(2)}`;
  pendingTransfer = {
    ticket,
    entry,
    expiry: setTimeout(() => entry.cancel(), TRANSFER_TTL_MS),
    unsubscribe: subscribeAccountScope(() => {
      if (!isCurrentAccountScope(entry.scope)) entry.cancel();
    }),
  };
  return ticket;
}

export function claimPracticePreparation(
  ticket: string, scope: AccountScope, topic: string,
): PracticePreparation | null {
  const transfer = pendingTransfer;
  if (!transfer || transfer.ticket !== ticket) return null;
  closeTransfer(transfer);
  if (transfer.entry.scope !== scope || transfer.entry.topic !== topic || !isCurrentAccountScope(scope)) {
    transfer.entry.cancel();
    return null;
  }
  return transfer.entry;
}
