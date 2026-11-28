// Exercises are selected from the current learner snapshot. Practice can prepare a specific next
// request while the current card is open; fixed-spec exams can prefetch on serve. A model revision change
// invalidates both buffered cards and in-flight results, including an on-demand cold fetch.
import { ApiError, getExercise, type Exercise } from "./api";
import { captureAccountScope, isCurrentAccountScope, subscribeAccountScope } from "../store/accountScope";

export type FetchParams = { topic: string; level: string; type: string; context: string; mistakes?: string[]; practice_index?: number; practice_start?: boolean; assessment?: boolean };
type FetchCard = (params: FetchParams, signal?: AbortSignal) => Promise<Exercise>;
export type PrefetchRequest = { params: FetchParams; fetch: FetchCard };

export type QueueDeps = {
  selectParams: () => FetchParams;
  fetch?: FetchCard;
  size?: number;
  retryDelayMs?: number;
  /** Learner-model revision (e.g. total recorded answers). An older card must never cross it. */
  revision?: () => number | string;
  /** Disable automatic refilling when the caller supplies its own preparation. */
  prefetchOnServe?: boolean;
};

export type ExerciseQueue = {
  next: () => Promise<Exercise>;
  prefetch: (request?: PrefetchRequest) => void;
  clear: () => void;
  /** Permanently end this queue on screen unmount; unlike adaptive clear(), it cannot be reused. */
  dispose: () => void;
  readyCount: () => number;
};

export function createExerciseQueue(deps: QueueDeps): ExerciseQueue {
  // A queue belongs to the account that created it for its entire lifetime. Adaptive revisions
  // may replace its cards, but must never turn an old A queue into a new B request source.
  const scope = captureAccountScope();
  const size = deps.size ?? 2;
  const fetchFn = deps.fetch ?? getExercise;
  const retryDelayMs = deps.retryDelayMs ?? 1500;
  let ready: Exercise[] = [];
  let inFlight = 0;
  let gen = 0;
  let revision = deps.revision?.();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  const waiters = new Set<() => void>();
  const controllers = new Set<AbortController>();
  let pendingNext: Promise<Exercise> | null = null;
  let terminalError: ApiError | null = null;
  let endLifetime!: () => void;
  const lifetimeEnded = new Promise<void>((resolve) => { endLifetime = resolve; });
  let unsubscribe = () => {};

  function wakeWaiters(): void {
    for (const wake of waiters) wake();
    waiters.clear();
  }

  function cancelPrefetchRetries(): void {
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
  }

  function dropWork(): void {
    gen++;
    ready = [];
    for (const controller of controllers) controller.abort();
    controllers.clear();
    // Old fetch finalizers must not consume the new generation's slots.
    inFlight = 0;
    cancelPrefetchRetries();
    wakeWaiters();
  }

  function end(error: ApiError): void {
    if (terminalError) return;
    terminalError = error;
    dropWork();
    endLifetime();
    unsubscribe();
  }

  function ownsScope(): boolean {
    if (!terminalError && !isCurrentAccountScope(scope)) {
      end(new ApiError("The signed-in account changed.", 409, "session_changed"));
    }
    return terminalError === null;
  }

  function assertScope(): void {
    if (!ownsScope()) throw terminalError;
  }

  function clear(): void {
    if (!ownsScope()) return;
    dropWork();
    revision = deps.revision?.();
  }

  async function fetchOwned(params: FetchParams, fetch = fetchFn): Promise<Exercise> {
    assertScope();
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const exercise = await Promise.race([
        fetch(params, controller.signal),
        lifetimeEnded.then(() => { throw terminalError; }),
      ]);
      assertScope();
      if (params.assessment && (
        exercise.type !== params.type || exercise.level !== params.level || exercise.topic !== params.topic
        || (exercise.evidence_kind && exercise.evidence_kind !== "topic")
      )) {
        throw new ApiError("Assessment item doesn't match the requested format, topic and level.", 503, "assessment_unavailable");
      }
      return exercise;
    } finally {
      controllers.delete(controller);
    }
  }

  function reconcileRevision(): void {
    if (!ownsScope()) return;
    if (deps.revision && deps.revision() !== revision) clear();
  }

  function current(myGen: number): boolean {
    if (!ownsScope()) return false;
    reconcileRevision();
    return myGen === gen;
  }

  function prefetchOne(retriesLeft = 1, prepared?: PrefetchRequest): void {
    const myGen = gen;
    const params = prepared?.params ?? deps.selectParams();
    inFlight++;
    let request: Promise<Exercise>;
    try { request = fetchOwned(params, prepared?.fetch); } catch (error) { request = Promise.reject(error); }
    void request
      .then((ex) => {
        if (current(myGen)) ready.push(ex);
      })
      .catch(() => {
        if (retriesLeft > 0 && current(myGen)) {
          const timer = setTimeout(() => {
            retryTimers.delete(timer);
            if (current(myGen) && ready.length + inFlight < size) prefetchOne(retriesLeft - 1, prepared);
          }, retryDelayMs);
          retryTimers.add(timer);
        }
      })
      .finally(() => {
        if (myGen === gen) {
          inFlight--;
          wakeWaiters();
        }
      });
  }

  function prefetch(request?: PrefetchRequest): void {
    if (!ownsScope()) return;
    reconcileRevision();
    if (request) {
      if (ready.length + inFlight < size) {
        cancelPrefetchRetries();
        prefetchOne(1, request);
      }
      return;
    }
    while (ownsScope() && ready.length + inFlight < size) prefetchOne();
  }

  async function takeNext(): Promise<Exercise> {
    for (;;) {
      assertScope();
      reconcileRevision();
      if (ready.length > 0) {
        const ex = ready.shift() as Exercise;
        if (deps.prefetchOnServe !== false) prefetch();
        assertScope();
        return ex;
      }
      if (inFlight > 0) {
        // Next can be tapped before preparation finishes. Reuse that work instead
        // of launching a third paid request alongside the two prefetches.
        await new Promise<void>((resolve) => waiters.add(resolve));
        continue;
      }
      const myGen = gen;
      // This foreground request replaces a failed prefetch for the same slot.
      cancelPrefetchRetries();
      try {
        const ex = await fetchOwned(deps.selectParams());
        // Steering/model changed while this slow request was running: fetch the current spec.
        if (!current(myGen)) continue;
        if (deps.prefetchOnServe !== false) prefetch();
        assertScope();
        return ex;
      } catch (error) {
        assertScope();
        if (!current(myGen)) continue;
        throw error;
      }
    }
  }

  function next(): Promise<Exercise> {
    pendingNext ??= takeNext().finally(() => { pendingNext = null; });
    return pendingNext;
  }

  unsubscribe = subscribeAccountScope(() => { ownsScope(); });
  return { next, prefetch, clear,
    dispose: () => end(new ApiError("The exercise queue is closed.", 409, "queue_disposed")),
    readyCount: () => { reconcileRevision(); return ready.length; } };
}
