import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Animated, Easing, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ApiError, gateKind, postSessionSummary, type Exercise, type ResponseValue, type SessionAnswer } from "../services/api";
import { track, trackExerciseAnswered } from "../services/analytics";
import { createLearningSessionTracker } from "../services/learningSession";
import { createExerciseQueue, type ExerciseQueue, type FetchParams } from "../services/exerciseQueue";
import { claimPracticePreparation, selectOrdinaryPracticeParams, type PracticePreparation } from "../services/practicePreparation";
import ActivationBanner from "../components/ui/ActivationBanner";
import LimitSheet from "../components/ui/LimitSheet";
import { beltProgress } from "../store/dojo";
import ExerciseCard from "../components/ExerciseCard";
import ResultPanel from "../components/ResultPanel";
import { useProgress, DEFAULT_STEERING, type Steering } from "../store/progress";
import { effectiveSkill, levelToCefr, LISTENING_FORMATS, applySteeringAction, type ExerciseDraws, type SwerveAction } from "../store/adaptive";
import SwerveSheet, { type SwerveScope } from "../components/ui/SwerveSheet";
import RuleSheet from "../components/ui/RuleSheet";
import { masteryOf, RULE_CARDS } from "../store/curriculum";
import PronunciationCard from "../components/ui/PronunciationCard";
import { canServePronunciation, voiceFeatureEnabled } from "../services/voice";
import { useVoiceConsent } from "../store/voiceConsent";
import { useExerciseCheck } from "../store/useExerciseCheck";
import { useExerciseQueueLifetime } from "../store/useExerciseQueueLifetime";
import { useAccountScope } from "../store/useAccountScope";
import { isCurrentAccountScope, type AccountScope } from "../store/accountScope";
import { useI18n } from "../store/i18n";
import { loadMistakes, type Mistake } from "../store/mistakes";
import { loadingMessageFor } from "../i18n/loading";
import { RU_TOPIC_LABELS } from "../i18n/strings";
import { TOPIC_LABELS } from "../store/onboarding";
import { useTheme } from "../theme/theme";
import Button from "../components/ui/Button";
import Icon from "../components/ui/Icon";
import Txt from "../components/ui/Txt";
import ProgressBar from "../components/ui/ProgressBar";
import Card from "../components/ui/Card";
import Confetti from "../components/ui/Confetti";
import Scroll from "../components/ui/Scroll";
import { ensureOffer } from "../store/offers";
import { useDojoRoom } from "../store/dojoRoom";
import { dojoItemName } from "../store/dojoRoomCopy";
import DojoItemArtwork from "../components/ui/DojoItemArtwork";
import { learningGoalRoute, nextLearningGoal, type LearningGoal } from "../store/nextLearningGoal";
import { learningLoopCopy } from "../i18n/learningLoopCopy";
import { useAuth } from "../store/auth";
import { recordLessonFinished } from "../store/registerWall";
import { recordJourneySession, loadJourney, stageFromGoals, STAGE_GOAL } from "../store/journey";

const SESSION_LEN = 10;

type PreparedExercise = { after: Exercise; draws: ExerciseDraws; params: FetchParams };
type PracticeRouteProps = { scope: AccountScope; routeTopic?: string };

export default function PracticeRoute() {
  const scope = useAccountScope();
  const params = useLocalSearchParams<{ topic?: string; prepared?: string }>();
  const routeTopic = typeof params.topic === "string" ? params.topic : undefined;
  const ticket = typeof params.prepared === "string" ? params.prepared : undefined;
  if (!ticket || !routeTopic) return <PracticeScreen key={scope.epoch} scope={scope} routeTopic={routeTopic} />;
  return <PreparedPracticeRoute key={JSON.stringify([scope.epoch, routeTopic, ticket])}
    scope={scope} routeTopic={routeTopic} ticket={ticket} />;
}

function PreparedPracticeRoute({ scope, routeTopic, ticket }: {
  scope: AccountScope; routeTopic: string; ticket: string;
}) {
  const claimed = useRef<PracticePreparation | null | undefined>(undefined);
  const mounted = useRef(false);
  const [preparation, setPreparation] = useState<PracticePreparation | null>();
  useEffect(() => {
    mounted.current = true;
    if (claimed.current === undefined) claimed.current = claimPracticePreparation(ticket, scope, routeTopic);
    setPreparation(claimed.current);
    return () => {
      mounted.current = false;
      // A claimed request belongs to this route, even if the card has not mounted yet.
      void Promise.resolve().then(() => { if (!mounted.current) claimed.current?.cancel(); });
    };
  }, [scope, routeTopic, ticket]);
  if (preparation === undefined) return null;
  return <PracticeScreen scope={scope} routeTopic={routeTopic} preparation={preparation ?? undefined} />;
}

function PracticeScreen({ scope, routeTopic, preparation }: PracticeRouteProps & { preparation?: PracticePreparation }) {
  const t = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { progress, updateProfile, setSteering } = useProgress();
  const { token } = useAuth();
  // Opt-in pronunciation (voice-direction): dormant unless the build flag + voice consent + the
  // learner's pronunciation pref all hold. Off by default → this never renders today.
  const { granted: voiceGranted } = useVoiceConsent();
  const showPronun = canServePronunciation(voiceFeatureEnabled(), voiceGranted, progress.steering.formatPrefs.pronunciation);
  const { t: tr, lang } = useI18n();
  const copy = learningLoopCopy(lang);
  const room = useDojoRoom();
  const trackerRef = useRef<{ scope: typeof scope; tracker: ReturnType<typeof createLearningSessionTracker> } | null>(null);
  if (!trackerRef.current || trackerRef.current.scope !== scope) {
    trackerRef.current = { scope, tracker: preparation?.tracker ?? createLearningSessionTracker(scope, !!token) };
  }
  const sessionTracker = trackerRef.current.tracker;
  const mountedTracker = useRef<typeof sessionTracker | null>(sessionTracker);
  useEffect(() => {
    mountedTracker.current = sessionTracker;
    return () => {
      mountedTracker.current = null;
      // Match the queue's lifetime guard while allowing React's immediate effect replay.
      if (!preparation) {
        void Promise.resolve().then(() => { if (mountedTracker.current !== sessionTracker) void sessionTracker.dispose(); });
      }
    };
  }, [sessionTracker, preparation]);
  // Stage 2 Progress Agent: every answer of this session, pushed once at the summary screen.
  const sessionAnswersRef = useRef<SessionAnswer[]>([]);
  const summarySentRef = useRef(false);
  const { result, checking, submissionLocked, error: checkError, checkErrorKey, explainError, levelUp, explained, explainLoading, check, doExplain, reset, beginAttempt, markHintUsed } =
    useExerciseCheck();
  const routeTopicRef = useRef(routeTopic);
  routeTopicRef.current = routeTopic;
  // A mid-session topic swerve outranks the route's drilled topic: selectNext lets forcedTopic win
  // unconditionally, so without this override "switch topic" silently never applied in a drilled
  // session. undefined = untouched (follow the route), string = re-drilled onto that topic,
  // null = drill released (the learner muted the drilled topic).
  const [steeredTopic, setSteeredTopic] = useState<string | null | undefined>(undefined);
  const forcedTopic = steeredTopic === undefined ? routeTopic : steeredTopic ?? undefined;
  // Latest progress/topic for selecting/grading without stale closures.
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const forcedTopicRef = useRef(forcedTopic);
  forcedTopicRef.current = forcedTopic;
  // Current relocation-journey emphasis (a journey goal id) → biases generated scenarios toward the
  // learner's stage. Loaded once; seeded from goals until a journey is persisted. Ref keeps
  // selectParams sync.
  const journeyGoalRef = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    loadJourney(scope).then((j) => {
      if (!active || !isCurrentAccountScope(scope)) return;
      const stage = j?.stage ?? stageFromGoals(progressRef.current.profile?.goals);
      journeyGoalRef.current = STAGE_GOAL[stage];
    });
    return () => {
      active = false;
    };
  }, [scope]);

  // Recent misses (per device), refreshed on each load; fed back to the generator to target weak
  // points in a fresh sentence (personalized practice). Kept in a ref so selectParams stays sync.
  const mistakesRef = useRef<Mistake[]>([]);
  // "Just now" swerve overlay: tweaks the live queue without persisting (the persisted slice lives in
  // progress.steering). Merged on top of it per fetch so a session nudge layers over the saved one.
  const sessionSteeringRef = useRef<Steering | null>(null);
  const firstCardPending = useRef(true);
  const firstPreparation = useRef(preparation);
  const selectionRevision = useRef(0);
  const prepared = useRef<PreparedExercise | null>(null);
  const selectParams = useCallback((draws?: ExerciseDraws, after?: Exercise): FetchParams =>
    selectOrdinaryPracticeParams({
      progress: progressRef.current,
      topic: forcedTopicRef.current,
      steering: sessionSteeringRef.current,
      mistakes: mistakesRef.current,
      journeyGoal: journeyGoalRef.current,
      first: firstCardPending.current,
      draws,
      after,
    }), []);
  const queueRef = useRef<ExerciseQueue | null>(null);
  const queueScopeRef = useRef(scope);
  if (queueRef.current === null || queueScopeRef.current !== scope) {
    queueRef.current?.dispose();
    queueScopeRef.current = scope;
    const queueScope = scope;
    const sessionTracker = trackerRef.current.tracker;
    queueRef.current = createExerciseQueue({
      size: 1,
      prefetchOnServe: false,
      fetch: (params, signal) => {
        if (!isCurrentAccountScope(queueScope)) return Promise.reject(new Error("The signed-in account changed."));
        return sessionTracker.fetch(params, signal);
      },
      selectParams,
    });
  }
  useExerciseQueueLifetime(queueRef.current);
  const [exercise, setExercise] = useState<Exercise | null>(null);
  useEffect(() => { if (exercise) beginAttempt(exercise); }, [exercise, beginAttempt]);
  const [round, setRound] = useState(0); // bumps to remount ExerciseCard on each new exercise
  const [response, setResponse] = useState<ResponseValue | null>(null);
  const [responseDisplay, setResponseDisplay] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [gated, setGated] = useState(false); // 403: account not activated / starter limit reached
  const [limited, setLimited] = useState(false); // 403 "daily_limit": free-tier cap → upsell sheet
  const [solved, setSolved] = useState(0);
  const [sessionCorrect, setSessionCorrect] = useState(0);
  const [sessionXp, setSessionXp] = useState(0);
  const [sessionUnaided, setSessionUnaided] = useState(0);
  const [sessionKoku, setSessionKoku] = useState<number | null>(null);
  const [nextGoal, setNextGoal] = useState<LearningGoal | null>(null);
  const [dojoSave, setDojoSave] = useState<"saving" | "saved" | "pending" | "expired" | null>(null);
  const finishStartedRef = useRef(false);
  const dojoSavingRef = useRef(false);
  const [showScroll, setShowScroll] = useState(false); // end-of-session summary + reward scroll
  const [swerveOpen, setSwerveOpen] = useState(false); // learner's "steer the lesson" sheet
  const [ruleOpen, setRuleOpen] = useState(false); // 📖 rule card for the current card's topic
  const submitting = useRef(false);
  const advancedFrom = useRef(0);

  const shake = useRef(new Animated.Value(0)).current;

  const loadingRef = useRef<{ queue: ExerciseQueue; topic: string | undefined } | null>(null);
  const loadExercise = useCallback(async () => {
    const queue = queueRef.current!;
    if (!isCurrentAccountScope(scope) || mountedTracker.current !== sessionTracker
      || routeTopicRef.current !== routeTopic || submitting.current) return;
    if (loadingRef.current?.queue === queue && loadingRef.current.topic === routeTopic) return;
    const request = { queue, topic: routeTopic };
    selectionRevision.current++;
    prepared.current = null;
    loadingRef.current = request;
    const current = () => loadingRef.current === request && routeTopicRef.current === routeTopic
      && isCurrentAccountScope(scope) && mountedTracker.current === sessionTracker;
    setLoading(true);
    setLoadError(null);
    setGated(false);
    setLimited(false);
    reset();
    setResponse(null);
    setResponseDisplay("");
    setExercise(null);
    try {
      // Refresh the local miss list so freshly-refilled cards can target the latest weak points.
      const initial = firstPreparation.current;
      firstPreparation.current = undefined;
      const [list, warmed] = await Promise.all([loadMistakes(scope), initial?.result]);
      if (!current()) return;
      mistakesRef.current = list;
      let next: Exercise | undefined;
      if (initial && warmed) {
        journeyGoalRef.current ??= warmed.journeyGoal;
        const selected = selectParams(initial.draws);
        const { params } = warmed;
        if (selected.topic === params.topic && selected.level === params.level && selected.type === params.type
          && selected.practice_index === params.practice_index) next = warmed.exercise;
      }
      if (!next) next = await queue.next();
      if (!current()) return;
      firstCardPending.current = false;
      setExercise(next);
      setRound((r) => r + 1);
      if (solved + 1 < SESSION_LEN) {
        const draws = { topic: Math.random(), format: Math.random() };
        const params = selectParams(draws, next);
        prepared.current = { after: next, draws, params };
        queue.prefetch({
          params,
          fetch: (request, signal) => sessionTracker.fetchFollowing(next, request, signal),
        });
      }
    } catch (e) {
      if (!current()) return;
      // 403 routes by gate kind: "limit" → limit sheet with the upsell; "gated" → the activation
      // prompt. Never a raw error.
      const gate = gateKind(e);
      if (gate === "limit") {
        setLimited(true);
        // Trigger: first limit hit ever → open the one-shot 48h double-pack offer.
        void ensureOffer("limit48");
      } else if (gate === "gated") setGated(true);
      else setLoadError(e instanceof Error ? e.message : "Failed to load exercise");
    } finally {
      if (current()) setLoading(false);
      if (loadingRef.current === request) loadingRef.current = null;
    }
  }, [reset, scope, routeTopic, sessionTracker, selectParams, solved]);

  const openedRoute = useRef<{ queue: ExerciseQueue; topic: string | undefined } | null>(null);
  useEffect(() => {
    const queue = queueRef.current!;
    const previous = openedRoute.current;
    if (previous?.queue === queue && previous.topic === routeTopic) return;
    openedRoute.current = { queue, topic: routeTopic };
    // An explicit route change invalidates the old request. A render or progress hydration does not.
    if (previous?.queue === queue) queue.clear();
    forcedTopicRef.current = routeTopic;
    setSteeredTopic(undefined);
    void loadExercise();
  }, [routeTopic, loadExercise]);

  // Apply a swerve from the sheet. "remember" persists to the steering slice (adaptive.ts honors it
  // next time); "just now" layers a session-only overlay. Either way we drop the buffer and, if the
  // learner hasn't answered the current card yet, swap it for one chosen under the new steering.
  const applySwerve = useCallback(
    (action: SwerveAction, scope: SwerveScope) => {
      if (submitting.current || (submissionLocked && !result)) return;
      if (scope === "remember") {
        const next = applySteeringAction(progressRef.current.steering, action);
        // setSteering is async state — but the swap fetch below reads progressRef synchronously,
        // so the fresh steering must land in the ref NOW or the new card is chosen under the OLD
        // rules (the "remember" swerve sometimes visibly not applying). The ref realigns with the
        // store on the next render either way.
        progressRef.current = { ...progressRef.current, steering: next };
        setSteering(next);
      } else {
        sessionSteeringRef.current = applySteeringAction(sessionSteeringRef.current ?? DEFAULT_STEERING, action);
      }
      // Topic gestures also override the route's drilled topic — selectNext lets forcedTopic win,
      // so without this "switch topic" never applies in a drilled session, and muting the drilled
      // topic would keep serving it. Ref first (the swap fetch is synchronous), state second
      // (re-render + header).
      if (action.kind === "pinTopic") {
        forcedTopicRef.current = action.topic;
        setSteeredTopic(action.topic);
      } else if (action.kind === "muteTopic" && action.topic === forcedTopicRef.current) {
        forcedTopicRef.current = undefined;
        setSteeredTopic(null);
      }
      selectionRevision.current++;
      prepared.current = null;
      queueRef.current!.clear();
      if (!result) void loadExercise();
      else if (solved < SESSION_LEN) queueRef.current!.prefetch();
    },
    [setSteering, result, submissionLocked, loadExercise, solved]
  );

  function onChange(value: ResponseValue | null, display: string) {
    if (submitting.current || submissionLocked || result) return;
    setResponse(value);
    setResponseDisplay(display);
  }

  function runShake() {
    if (t.reduceMotion) return;
    shake.setValue(0);
    Animated.sequence([
      Animated.timing(shake, { toValue: -7, duration: 60, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 6, duration: 60, useNativeDriver: true }),
      Animated.timing(shake, { toValue: -4, duration: 60, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 3, duration: 60, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 0, duration: 60, useNativeDriver: true }),
    ]).start();
  }

  async function onCheck() {
    if (!exercise || response === null || checking || submitting.current || result || routeTopicRef.current !== routeTopic) return;
    const queue = queueRef.current!;
    const revision = selectionRevision.current;
    const currentSelection = () => queueRef.current === queue && selectionRevision.current === revision
      && routeTopicRef.current === routeTopic && isCurrentAccountScope(scope)
      && mountedTracker.current === sessionTracker;
    submitting.current = true;
    try {
      const res = await check(exercise, response, runShake, responseDisplay);
      if (!res || !isCurrentAccountScope(scope) || mountedTracker.current !== sessionTracker) return;
      if (res.progressAfter) progressRef.current = res.progressAfter;
      sessionTracker.recordGraded(exercise);
      if (solved + 1 < SESSION_LEN && currentSelection()) {
        const plan = prepared.current;
        // Replay the same draws to detect a change caused by the grade, rather than a new random pick.
        const updated = plan?.after === exercise ? selectParams(plan.draws) : null;
        const selected = plan?.params;
        if (!updated || !selected || updated.topic !== selected.topic
          || updated.level !== selected.level || updated.type !== selected.type) {
          prepared.current = null;
          queue.clear();
          void loadMistakes(scope).then((list) => {
            if (!currentSelection()) return;
            mistakesRef.current = list;
            queue.prefetch();
          });
        }
      }
      setSolved((s) => s + 1);
      if (res.correct) setSessionCorrect((c) => c + 1);
      setSessionXp((n) => n + (res.xpEarned ?? 0));
      if (res.correct && !res.hintUsed) setSessionUnaided((n) => n + 1);
      if (typeof res.coins_earned === "number") setSessionKoku((n) => (n ?? 0) + res.coins_earned!);
      sessionAnswersRef.current.push({ topic: exercise.topic, correct: res.correct, level: exercise.level });
      trackExerciseAnswered({ topic: exercise.topic, correct: res.correct, level: exercise.level, mode: "practice" });
    } finally {
      submitting.current = false;
    }
  }

  function advance(skip = false) {
    if (round <= advancedFrom.current || submitting.current || (skip && submissionLocked)) return;
    advancedFrom.current = round;
    // Skipping replaces the current ungraded slot. The prepared card belongs to its successor.
    if (skip) queueRef.current!.clear();
    void loadExercise();
  }

  async function saveDojoDay() {
    const tracker = trackerRef.current?.tracker;
    const current = () => isCurrentAccountScope(scope) && mountedTracker.current === tracker;
    if (!current() || !tracker?.hasBoundSession() || dojoSavingRef.current) return;
    dojoSavingRef.current = true;
    setDojoSave("saving");
    try {
      const receipt = await tracker.complete();
      if (!current()) return;
      if (!receipt) { setDojoSave(null); return; }
      if (receipt.dojo) room.acceptSnapshot(receipt.dojo, scope);
      else await room.refresh();
      if (!current()) return;
      setDojoSave("saved");
      track("dojo_session_saved", { items: receipt.session.graded_count });
    } catch (error) {
      if (current()) setDojoSave(error instanceof ApiError && error.status === 410 ? "expired" : "pending");
    } finally { dojoSavingRef.current = false; }
  }

  function finishSession() {
    if (!isCurrentAccountScope(scope) || finishStartedRef.current || solved < SESSION_LEN) return;
    finishStartedRef.current = true;
    pushSessionSummary();
    if (!token) void recordLessonFinished();
    void recordJourneySession(progressRef.current.profile?.goals);
    setShowScroll(true);
    const tracker = sessionTracker;
    void loadMistakes(scope).then((deck) => {
      if (isCurrentAccountScope(scope) && mountedTracker.current === tracker) setNextGoal(nextLearningGoal(progressRef.current, deck, new Date().toISOString()));
    });
    void saveDojoDay();
  }

  // Fire-and-forget memory update (auth required server-side; anonymous callers just 401 → ignored).
  // The agent's "wins" line comes back for the Progress tab; weak-spot memory updates server-side.
  function pushSessionSummary() {
    if (!isCurrentAccountScope(scope) || summarySentRef.current || sessionAnswersRef.current.length === 0) return;
    summarySentRef.current = true;
    // North-star instrumentation: a completed practice session is the core retention signal.
    track("session_complete", {
      items: sessionAnswersRef.current.length,
      correct: sessionCorrect,
      mode: "practice",
    });
    postSessionSummary(sessionAnswersRef.current)
      .then((r) => {
        if (isCurrentAccountScope(scope) && r.wins) updateProfile({ wins: r.wins });
      })
      .catch(() => {}); // best-effort: offline / logged out / model down
  }

  function onExplain() {
    if (!exercise) return;
    doExplain(exercise, responseDisplay);
  }

  const canSubmit = response !== null && !checking;
  // The header names what's ACTUALLY on screen: the current card's topic (it can never lie, and it
  // follows a mid-session swerve the moment the new card lands). Before the first card: the drilled
  // topic if any, else the mix title. Lang-aware, same labels the swerve sheet shows.
  const labelFor = (id: string) => (lang === "ru" ? RU_TOPIC_LABELS[id] : TOPIC_LABELS[id]) ?? TOPIC_LABELS[id] ?? id;
  const headerTopic = exercise?.topic ?? forcedTopic;
  const evidence = exercise?.evidence_kind ?? (exercise?.type === "order-the-dialog" ? "dialogue"
    : exercise && LISTENING_FORMATS.has(exercise.type) ? "listening" : "topic");
  const topicLabel = evidence === "dialogue" ? tr("exercise.dialogue")
    : evidence === "listening" ? tr("lt.skillListening")
    : headerTopic ? labelFor(headerTopic) : tr("btn.mix.title");

  // X mid-session: confirm before discarding answered cards and the end-of-session scroll.
  // Free exit before the first answer and once the summary is showing (nothing left to lose).
  function onClose() {
    if (solved === 0 || showScroll) {
      router.back();
      return;
    }
    Alert.alert(tr("exit.title"), tr("exit.msg"), [
      { text: tr("exit.stay"), style: "cancel" },
      { text: tr("exit.leave"), style: "destructive", onPress: () => router.back() },
    ]);
  }

  const newPiece = dojoSave === "saved" ? room.snapshot?.receipts[0] : undefined;
  function leaveCompletedLesson(toDojo = false) {
    if (!isCurrentAccountScope(scope)) return;
    if (newPiece) void room.acknowledge(newPiece.id).catch(() => {});
    router.replace(toDojo ? "/dojo" : "/(tabs)");
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.c.screen, paddingTop: insets.top }}>
      <StatusBar style={t.name === "dark" ? "light" : "dark"} />

      {/* Close, session progress and completed exercise count. */}
      <View style={styles.header}>
        <Pressable onPress={onClose} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel={lang === "ru" ? "Закрыть тренировку" : "Close practice"}>
          <Icon name="x" size={24} color={t.c.ink2} />
        </Pressable>
        <View style={{ flex: 1, marginHorizontal: 14 }}>
          <ProgressBar pct={(Math.min(solved, SESSION_LEN) / SESSION_LEN) * 100} height={10} />
        </View>
        <Txt variant="bodyStrong" color={t.c.ink2} accessibilityLabel={lang === "ru" ? `Выполнено ${solved} из ${SESSION_LEN}` : `${solved} of ${SESSION_LEN} complete`}>
          {`${Math.min(solved, SESSION_LEN)} / ${SESSION_LEN}`}
        </Txt>
      </View>

      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 100 }]} showsVerticalScrollIndicator={false}>
        {!showScroll && <View style={{ gap: 8, marginTop: 6, marginBottom: 8 }}>
          <Txt variant="screenTitle">{topicLabel}</Txt>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {exercise && <Txt variant="secondary" color={t.c.ink2}>
              {exercise.level || levelToCefr(effectiveSkill(progress, exercise.topic))}
            </Txt>}
            {exercise && evidence === "topic" && RULE_CARDS[exercise.topic] && (
              <Pressable
                onPress={() => { if (!submitting.current) { markHintUsed(); setRuleOpen(true); } }}
                accessibilityRole="button"
                accessibilityLabel={tr("course.rule")}
                style={({ pressed }) => [styles.swerveBtn, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Icon name="scroll" size={18} color={t.c.ink2} />
                <Txt variant="secondary" color={t.c.ink2} style={{ flexShrink: 1 }}>{tr("course.rule")}</Txt>
              </Pressable>
            )}
            {exercise && (
              <Pressable
                onPress={() => { if (!submitting.current && (!submissionLocked || result)) setSwerveOpen(true); }}
                accessibilityRole="button"
                accessibilityLabel={tr("swerve.open")}
                style={({ pressed }) => [styles.swerveBtn, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Icon name="gear" size={18} color={t.c.ink2} />
                <Txt variant="secondary" color={t.c.ink2} style={{ flexShrink: 1 }}>{tr("swerve.open")}</Txt>
              </Pressable>
            )}
          </View>
        </View>}

        {loading && (
          <View style={{ alignItems: "center", gap: 10, marginTop: 40 }}>
            <ActivityIndicator color={t.c.accent} />
            <Txt variant="secondary" color={t.c.ink2}>{loadingMessageFor(round, lang)}</Txt>
          </View>
        )}

        {limited && !loading && (
          <View style={{ marginTop: 20 }}>
            <LimitSheet belt={beltProgress(progress).belt} onUnlocked={loadExercise} />
          </View>
        )}

        {gated && !loading && (
          <View style={{ marginTop: 20, gap: 12 }}>
            <ActivationBanner />
            <Txt variant="secondary" color={t.c.ink3} style={{ textAlign: "center" }}>
              {tr("activate.lockedMsg")}
            </Txt>
            <Button label={tr("action.tryAgain")} variant="ghost" onPress={loadExercise} />
          </View>
        )}

        {loadError && !gated && !loading && (
          <View style={{ gap: 12, marginTop: 20 }}>
            <Txt variant="bodyStrong" accessibilityRole="alert" style={{ textAlign: "center" }}>
              {tr("err.exercise.title")}
            </Txt>
            <Button label={tr("action.tryAgain")} variant="ghost" onPress={loadExercise} />
          </View>
        )}

        {showScroll && (
          <View style={{ marginTop: 16, gap: 20 }}>
            <View style={{ gap: 10 }}>
              <Txt variant="screenTitle">{tr("summary.title")}</Txt>
              <Txt variant="body" color={t.c.ink2}>
                {tr("summary.stats", { correct: sessionCorrect, total: solved })}
              </Txt>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
                <Txt variant="bodyStrong" color={t.c.gold}>
                  {tr("summary.xp", { n: sessionXp })}
                </Txt>
                {sessionKoku !== null && sessionKoku > 0 && <Txt variant="bodyStrong" color={t.c.gold}>{copy.koku(sessionKoku)}</Txt>}
              </View>
              {sessionUnaided !== sessionCorrect && <Txt variant="secondary" color={t.c.ink2}>{copy.unassisted(sessionUnaided, solved)}</Txt>}
            </View>
            {dojoSave && (
              <View style={{ gap: 8 }}>
                <Txt variant="secondary" color={t.c.ink2}>
                  {dojoSave === "saved" ? copy.roomSaved : dojoSave === "saving" ? copy.roomSaving : dojoSave === "expired" ? copy.roomExpired : copy.roomPending}
                </Txt>
                {dojoSave === "pending" && <Button label={copy.retry} variant="ghost" onPress={saveDojoDay} />}
              </View>
            )}
            {newPiece && (
              <View style={{ gap: 16 }}>
                <EarnedDojoPiece key={newPiece.id} itemId={newPiece.item_id} lang={lang} />
                <Button label={copy.openDojo} onPress={() => leaveCompletedLesson(true)} />
              </View>
            )}
            <Button label={copy.doneToday} variant={newPiece ? "ghost" : "primary"} onPress={() => leaveCompletedLesson()} />
            {nextGoal && (() => {
              const nextCopy = copy.goal(nextGoal, nextGoal.topic ? labelFor(nextGoal.topic) : "");
              return (
                <View style={{ gap: 8 }}>
                  <Txt variant="cardTitle">{copy.next}</Txt>
                  <Txt variant="secondary" color={t.c.ink2}>{nextCopy.description}</Txt>
                  {nextGoal.nextReviewAt && nextGoal.kind !== "review" && <Txt variant="secondary" color={t.c.ink2}>{copy.nextReview(new Date(nextGoal.nextReviewAt).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-US"))}</Txt>}
                  <Button label={nextCopy.action} variant="ghost" onPress={() => router.replace(learningGoalRoute(nextGoal))} />
                </View>
              );
            })()}
            {token && <Scroll onDone={() => router.back()} />}
          </View>
        )}

        {exercise && !loading && !showScroll && (
          <Animated.View style={{ transform: [{ translateX: shake }], gap: t.spacing.gap }}>
            <ExerciseCard onHint={markHintUsed} key={round} exercise={exercise} feedback={result ?? undefined}
              locked={checking || submissionLocked || !!result} onChange={onChange} onSkip={() => advance(true)} />
          </Animated.View>
        )}

        {/* `!!exercise.text` skips cards with nothing to read aloud (listen-and-retell has an
            empty text — its content is audio-only, so a read-aloud target would be blank). */}
        {showPronun && exercise && !!exercise.text && !loading && !showScroll && (
          <PronunciationCard target={exercise.text} lang={lang} />
        )}

        {checkError && !result && (
          <Txt variant="secondary" color={t.c.bad} accessibilityRole="alert">{tr(checkErrorKey ?? "err.check")}</Txt>
        )}

        {result && exercise && !showScroll && (
          <ResultPanel
            result={result}
            exercise={exercise}
            levelUp={levelUp}
            explained={explained}
            explainLoading={explainLoading}
            explainError={explainError}
            onExplain={onExplain}
          />
        )}

        {/* Mastery-gate moment: the evidence meter for this unit is full — the checkpoint (зачёт)
            is open. Persistent nudge on every result until the quiz is passed. */}
        {(() => {
          if (!exercise || !result || showScroll || evidence !== "topic") return null;
          const mastered = (progress.course?.mastered ?? []).includes(exercise.topic);
          if (mastered || !RULE_CARDS[exercise.topic]) return null;
          if (!masteryOf(progress.course?.history[exercise.topic]).met) return null;
          return (
            <Card>
              <View style={{ alignItems: "center", gap: 6, paddingVertical: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon name="check" color={t.c.accent} size={20} />
                  <Txt variant="bodyStrong" color={t.c.accent}>{tr("course.ready")}</Txt>
                </View>
                <Txt variant="secondary" color={t.c.ink2} style={{ textAlign: "center" }}>
                  {tr("course.readySub")}
                </Txt>
                <Button
                  label={tr("course.takeCheckpoint")}
                  variant="ghost"
                  onPress={() => router.navigate({ pathname: "/checkpoint", params: { topic: exercise.topic } })}
                />
              </View>
            </Card>
          );
        })()}

      </ScrollView>

      {exercise && (
        <SwerveSheet
          visible={swerveOpen}
          topic={exercise.topic}
          format={exercise.type}
          onApply={applySwerve}
          onClose={() => setSwerveOpen(false)}
        />
      )}

      {/* Rule reference (📖): no train CTA — the learner is already training. */}
      {exercise && <RuleSheet topic={exercise.topic} visible={ruleOpen} onClose={() => setRuleOpen(false)} />}

      {result?.correct && <Confetti />}

      {/* Sticky bottom action */}
      {exercise && !loading && !showScroll && (
        <View style={[styles.footer, { paddingBottom: insets.bottom + 12, backgroundColor: t.c.screen, borderTopColor: t.c.line }]}>
          {result ? (
            // Session complete → the reward scroll is the closing beat; otherwise next card.
            solved >= SESSION_LEN ? (
              <Button
                label={tr("action.finish")}
                onPress={finishSession}
              />
            ) : (
              <Button label={tr("action.next")} onPress={() => advance()} />
            )
          ) : (
            <Button label={tr(checking ? "action.checking" : checkError ? "action.tryAgain" : "action.check")} onPress={onCheck} disabled={!canSubmit} />
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 10 },
  closeBtn: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  content: { paddingHorizontal: 20, paddingTop: 8, gap: 14 },
  footer: { paddingHorizontal: 20, paddingTop: 12, borderTopWidth: 1 },
  swerveBtn: { minHeight: 48, maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 8, paddingHorizontal: 4 },
});

// The reveal is purely visual; only a confirmed completion receipt supplies this item.
function EarnedDojoPiece({ itemId, lang }: { itemId: string; lang: "ru" | "en" }) {
  const t = useTheme();
  const settle = useRef(new Animated.Value(t.reduceMotion ? 0 : 6)).current;
  useEffect(() => {
    if (t.reduceMotion) {
      settle.setValue(0);
      return;
    }
    const animation = Animated.timing(settle, {
      toValue: 0, duration: 240, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [settle, t.reduceMotion]);
  return <Animated.View style={{ alignItems: "center", gap: 8, transform: [{ translateY: settle }] }} accessibilityLiveRegion="polite">
    <DojoItemArtwork itemId={itemId} size={152} />
    <Txt variant="cardTitle" style={{ textAlign: "center" }}>{dojoItemName(itemId, lang)}</Txt>
    <Txt variant="secondary" color={t.c.ink2}>{learningLoopCopy(lang).newPiece}</Txt>
  </Animated.View>;
}
