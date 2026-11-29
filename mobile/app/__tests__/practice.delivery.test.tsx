import type { ReactElement } from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import type { ExerciseProps } from "../../components/types";
import Button from "../../components/ui/Button";
import type { Exercise } from "../../services/api";
import type { FetchParams } from "../../services/exerciseQueue";
import type { PracticePreparation } from "../../services/practicePreparation";
import { captureAccountScope } from "../../store/accountScope";
import type { Mistake } from "../../store/mistakes";
import { DEFAULT_PROGRESS, type Progress } from "../../store/progress";
import { ThemeProvider } from "../../theme/theme";
import PracticeScreen from "../practice";

const mockFetch = jest.fn<Promise<Exercise>, [FetchParams, AbortSignal?]>();
const mockFollowing = jest.fn<void, [Exercise, FetchParams, AbortSignal?]>();
const mockRecordGraded = jest.fn();
const mockLoadMistakes = jest.fn<Promise<Mistake[]>, []>();
const mockCheck = jest.fn();
const mockClaim = jest.fn<PracticePreparation | null, []>();
let mockProgress: Progress;
let mockTopic: string;
let mockTicket: string | undefined;
let mockCard: ExerciseProps;

jest.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ topic: mockTopic, prepared: mockTicket }),
  useRouter: () => ({ back: jest.fn(), navigate: jest.fn(), replace: jest.fn() }),
}));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock("../../store/auth", () => ({ useAuth: () => ({ token: null }) }));
jest.mock("../../store/voiceConsent", () => ({ useVoiceConsent: () => ({ granted: false }) }));
jest.mock("../../store/i18n", () => ({ useI18n: () => ({ lang: "en", t: (key: string) => key }) }));
jest.mock("../../store/dojoRoom", () => ({ useDojoRoom: () => ({ snapshot: null }) }));
jest.mock("../../store/progress", () => ({
  ...jest.requireActual("../../store/progress"),
  useProgress: () => ({ progress: mockProgress, setSteering: jest.fn(), updateProfile: jest.fn() }),
}));
jest.mock("../../store/adaptive", () => ({
  ...jest.requireActual("../../store/adaptive"),
  selectNext: (progress: Progress, topic: string) => ({
    topic, cefr: progress.skill[topic] === 2.25 ? "B1" : "A2", type: "build-the-sentence",
  }),
}));
jest.mock("../../store/mistakes", () => ({
  ...jest.requireActual("../../store/mistakes"),
  loadMistakes: () => mockLoadMistakes(),
  mistakeHintsForTopic: (list: Mistake[], topic: string) =>
    list.filter((mistake) => mistake.topic === topic).map((mistake) => mistake.exercise.text),
}));
jest.mock("../../services/learningSession", () => ({
  createLearningSessionTracker: () => ({
    fetch: mockFetch,
    fetchFollowing: (previous: Exercise, params: FetchParams, signal?: AbortSignal) => {
      mockFollowing(previous, params, signal);
      return mockFetch(params, signal);
    },
    recordGraded: mockRecordGraded, dispose: jest.fn(),
  }),
}));
jest.mock("../../services/practicePreparation", () => ({
  ...jest.requireActual("../../services/practicePreparation"),
  claimPracticePreparation: () => mockClaim(),
}));
jest.mock("../../services/analytics", () => ({ track: jest.fn(), trackExerciseAnswered: jest.fn() }));
jest.mock("../../store/useExerciseCheck", () => {
  const React = require("react");
  return { useExerciseCheck: () => {
    const [result, setResult] = React.useState(null);
    const reset = React.useCallback(() => setResult(null), []);
    const beginAttempt = React.useCallback(() => {}, []);
    return { checking: false, result, reset, beginAttempt, check: async () => {
      const grade = await mockCheck();
      setResult(grade);
      return grade;
    } };
  } };
});
jest.mock("../../components/ExerciseCard", () => (props: ExerciseProps) => { mockCard = props; return null; });
jest.mock("../../components/ResultPanel", () => () => null);
jest.mock("../../components/ui/Confetti", () => () => null);
jest.mock("../../components/ui/RuleSheet", () => () => null);
jest.mock("../../components/ui/SwerveSheet", () => () => null);
jest.mock("../../components/ui/PronunciationCard", () => () => null);

function card(params: FetchParams, number: number): Exercise {
  return {
    type: params.type as Exercise["type"], topic: params.topic, level: params.level, text: `Card ${number}`,
    options: ["first", "second"], prompt: "", tiles: [], tokens: [], left: [], right: [],
    blankOptions: [], token: `card-${number}`,
  };
}

type UpdatingRenderer = ReactTestRenderer & { update(element: ReactElement): void };
let screen: UpdatingRenderer | undefined;
const tree = () => <ThemeProvider><PracticeScreen /></ThemeProvider>;
const button = (label: string) => screen!.root.findAll((node) => node.type === Button && node.props.label === label)[0];

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset();
  mockLoadMistakes.mockReset();
  mockCheck.mockReset();
  mockClaim.mockReset();
  mockTopic = "word order";
  mockTicket = undefined;
  mockProgress = DEFAULT_PROGRESS;
  mockLoadMistakes.mockResolvedValue([]);
  mockFetch.mockImplementation(async (params) => card(params, mockFetch.mock.calls.length));
  mockCheck.mockResolvedValue({ correct: false });
});
afterEach(async () => {
  if (screen) await act(async () => { screen?.unmount(); });
  screen = undefined;
});

async function render() {
  await act(async () => { screen = TestRenderer.create(tree()) as UpdatingRenderer; });
}

async function answer() {
  act(() => mockCard.onChange("first", "first"));
  await act(async () => { await button("action.check").props.onPress(); });
}

it("waits for the already requested first card and grades it on the same tracker", async () => {
  const params: FetchParams = { topic: mockTopic, level: "A2", type: "multiple-choice", practice_index: 0, context: "" };
  const first = card(params, 0);
  let resolveFirst!: (value: Awaited<PracticePreparation["result"]>) => void;
  const cancel = jest.fn();
  const tracker = {
    fetch: jest.fn(),
    fetchFollowing: jest.fn(async (previous: Exercise, next: FetchParams) => card(next, 1)),
    recordGraded: jest.fn(), dispose: jest.fn(), hasBoundSession: jest.fn(), complete: jest.fn(),
  };
  mockTicket = "ticket";
  mockClaim.mockReturnValue({
    scope: captureAccountScope(), topic: mockTopic, tracker, draws: { topic: 0, format: 0 },
    result: new Promise((resolve) => { resolveFirst = resolve; }), cancel,
  });
  await render();
  expect(mockClaim).toHaveBeenCalledTimes(1);
  expect(tracker.fetch).not.toHaveBeenCalled();
  expect(mockFetch).not.toHaveBeenCalled();
  await act(async () => { resolveFirst({ exercise: first, params, journeyGoal: null }); });
  expect(mockCard.exercise).toBe(first);
  expect(tracker.fetchFollowing).toHaveBeenCalledWith(first, expect.objectContaining({ practice_index: 1 }), expect.anything());
  await answer();
  expect(tracker.recordGraded).toHaveBeenCalledWith(first);
  expect(tracker.fetch).not.toHaveBeenCalled();
  await act(async () => { screen?.unmount(); });
  screen = undefined;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(tracker.dispose).not.toHaveBeenCalled();
});

it("refreshes the first card on the same tracker if the learner's level changed", async () => {
  const params: FetchParams = { topic: mockTopic, level: "A2", type: "multiple-choice", practice_index: 0, context: "" };
  const tracker = {
    fetch: jest.fn(async (selected: FetchParams) => card(selected, 1)),
    fetchFollowing: jest.fn(async (previous: Exercise, next: FetchParams) => card(next, 2)),
    recordGraded: jest.fn(), dispose: jest.fn(), hasBoundSession: jest.fn(), complete: jest.fn(),
  };
  mockProgress = { ...DEFAULT_PROGRESS, skill: { [mockTopic]: 2.25 } };
  mockTicket = "ticket";
  mockClaim.mockReturnValue({
    scope: captureAccountScope(), topic: mockTopic, tracker, draws: { topic: 0, format: 0 },
    result: Promise.resolve({ exercise: card(params, 0), params, journeyGoal: null }), cancel: jest.fn(),
  });
  await render();
  expect(tracker.fetch).toHaveBeenCalledWith(expect.objectContaining({ level: "B1", practice_index: 0 }), expect.anything());
  expect(mockCard.exercise.level).toBe("B1");
  expect(mockFetch).not.toHaveBeenCalled();
});

it("prepares one next card before any answer and reuses it across grading and repeated Next", async () => {
  let resolveNext!: (exercise: Exercise) => void;
  mockFetch.mockImplementationOnce(async (params) => card(params, 1));
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
  await render();
  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(mockFetch.mock.calls[0][0]).toMatchObject({ topic: "word order", level: "A2", type: "multiple-choice", practice_start: true });
  const missed = mockCard.exercise;
  const next = mockFetch.mock.calls[1][0];
  expect(mockFollowing.mock.calls[0][0]).toEqual(missed);
  expect(mockCheck).not.toHaveBeenCalled();
  expect(next).toMatchObject({ type: "build-the-sentence", practice_index: 1, mistakes: [] });
  expect(next).toHaveProperty("practice_start", false);
  mockLoadMistakes.mockResolvedValue([{ id: "miss", exercise: missed, topic: missed.topic, missedAt: "", misses: 1 }]);
  mockCheck.mockImplementationOnce(async () => {
    mockProgress = { ...mockProgress, topics: { "word order": { attempts: 1, correct: 0 } } };
    return { correct: false, progressAfter: mockProgress };
  });
  await answer();
  expect(mockRecordGraded).toHaveBeenCalledWith(missed);
  expect(mockRecordGraded.mock.invocationCallOrder[0]).toBeGreaterThan(mockFetch.mock.invocationCallOrder[1]);
  expect(mockCard.exercise).toEqual(missed);

  const advance = button("action.next").props.onPress;
  await act(async () => { advance(); advance(); });
  expect(mockFetch).toHaveBeenCalledTimes(2);
  await act(async () => { resolveNext(card(next, 2)); });
  expect(mockCard.exercise.text).toBe("Card 2");
  expect(mockFetch).toHaveBeenCalledTimes(3);
  expect(mockFetch.mock.calls[2][0]).toMatchObject({ practice_index: 2, mistakes: [missed.text] });
});

it("respects opted-out card formats at start and cancels an old topic's pending preparation", async () => {
  mockProgress = { ...DEFAULT_PROGRESS, steering: { ...DEFAULT_PROGRESS.steering, formatPrefs: { "multiple-choice": false } } };
  let resolveOld!: (exercise: Exercise) => void;
  mockFetch.mockImplementationOnce(async (params) => card(params, 1));
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
  await render();
  expect(mockFetch.mock.calls[0][0]).toMatchObject({ type: "build-the-sentence", practice_start: true });
  const [old, signal] = mockFetch.mock.calls[1];
  mockTopic = "articles";
  await act(async () => { screen?.update(tree()); });
  expect(signal?.aborted).toBe(true);
  expect(mockCard.exercise.topic).toBe("articles");
  await act(async () => { resolveOld(card(old, 2)); });
  expect(mockCard.exercise.topic).toBe("articles");
});

it("drops the prepared card if grading changes the selected level", async () => {
  mockFetch.mockImplementationOnce(async (params) => card(params, 1));
  mockFetch.mockImplementationOnce(() => new Promise(() => {}));
  await render();
  const [, signal] = mockFetch.mock.calls[1];
  mockCheck.mockImplementationOnce(async () => {
    mockProgress = { ...mockProgress, skill: { "word order": 2.25 } };
    return { correct: true, progressAfter: mockProgress };
  });
  await answer();
  expect(signal?.aborted).toBe(true);
  expect(mockFetch.mock.calls[2][0].level).toBe("B1");
  await act(async () => { button("action.next").props.onPress(); });
  expect(mockCard.exercise.level).toBe("B1");
});

it("skips the current slot without using the prepared following card", async () => {
  mockFetch.mockImplementationOnce(async (params) => card(params, 1));
  mockFetch.mockImplementationOnce(() => new Promise(() => {}));
  await render();
  const [, signal] = mockFetch.mock.calls[1];
  await act(async () => { mockCard.onSkip?.(); });
  expect(signal?.aborted).toBe(true);
  expect(mockRecordGraded).not.toHaveBeenCalled();
  expect(mockCard.exercise.text).toBe("Card 3");
  expect(mockFollowing.mock.calls.map(([previous]) => previous.text)).toEqual(["Card 1", "Card 3"]);
});

it("does not prepare any extra card after the last grade", async () => {
  await render();
  for (let round = 1; round <= 10; round++) {
    await answer();
    if (round < 10) await act(async () => { button("action.next").props.onPress(); });
  }
  expect(button("action.finish")).toBeDefined();
  expect(mockRecordGraded).toHaveBeenCalledTimes(10);
  expect(mockFetch).toHaveBeenCalledTimes(10);
});
