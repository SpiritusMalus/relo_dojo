import type { ReactElement } from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import type { ExerciseProps } from "../../components/types";
import Button from "../../components/ui/Button";
import type { Exercise } from "../../services/api";
import type { FetchParams } from "../../services/exerciseQueue";
import type { Mistake } from "../../store/mistakes";
import { DEFAULT_PROGRESS, type Progress } from "../../store/progress";
import { ThemeProvider } from "../../theme/theme";
import PracticeScreen from "../practice";

const mockFetch = jest.fn<Promise<Exercise>, [FetchParams, AbortSignal?]>();
const mockRecordGraded = jest.fn();
const mockLoadMistakes = jest.fn<Promise<Mistake[]>, []>();
const mockCheck = jest.fn();
let mockProgress: Progress;
let mockTopic: string;
let mockCard: ExerciseProps;

jest.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ topic: mockTopic }),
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
  selectNext: (_progress: Progress, topic: string) => ({ topic, cefr: "A2", type: "build-the-sentence" }),
}));
jest.mock("../../store/mistakes", () => ({
  ...jest.requireActual("../../store/mistakes"),
  loadMistakes: () => mockLoadMistakes(),
  mistakeHintsForTopic: (list: Mistake[], topic: string) =>
    list.filter((mistake) => mistake.topic === topic).map((mistake) => mistake.exercise.text),
}));
jest.mock("../../services/learningSession", () => ({
  createLearningSessionTracker: () => ({
    fetch: mockFetch, recordGraded: mockRecordGraded, dispose: jest.fn(),
  }),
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
  mockTopic = "word order";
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

it("opens with an easy card and reuses a single prepared next request after the grade", async () => {
  await render();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(mockFetch.mock.calls[0][0]).toMatchObject({ topic: "word order", level: "A2", type: "multiple-choice", practice_start: true });
  const missed = mockCard.exercise;
  mockLoadMistakes.mockResolvedValue([{ id: "miss", exercise: missed, topic: missed.topic, missedAt: "", misses: 1 }]);
  mockCheck.mockImplementationOnce(async () => {
    mockProgress = { ...mockProgress, topics: { "word order": { attempts: 1, correct: 0 } } };
    return { correct: false, progressAfter: mockProgress };
  });
  let resolveNext!: (exercise: Exercise) => void;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
  await answer();
  expect(mockRecordGraded).toHaveBeenCalledWith(missed);
  expect(mockRecordGraded.mock.invocationCallOrder[0]).toBeLessThan(mockFetch.mock.invocationCallOrder[1]);
  const next = mockFetch.mock.calls[1][0];
  expect(next).toMatchObject({ type: "build-the-sentence", practice_index: 1, mistakes: [missed.text] });
  expect(next).toHaveProperty("practice_start", false);
  expect(mockCard.exercise).toEqual(missed);

  const advance = button("action.next").props.onPress;
  await act(async () => { advance(); advance(); });
  expect(mockFetch).toHaveBeenCalledTimes(2);
  await act(async () => { resolveNext(card(next, 2)); });
  expect(mockCard.exercise.text).toBe("Card 2");
});

it("respects opted-out card formats at start and cancels an old topic's pending preparation", async () => {
  mockProgress = { ...DEFAULT_PROGRESS, steering: { ...DEFAULT_PROGRESS.steering, formatPrefs: { "multiple-choice": false } } };
  await render();
  expect(mockFetch.mock.calls[0][0]).toMatchObject({ type: "build-the-sentence", practice_start: true });
  let resolveOld!: (exercise: Exercise) => void;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
  await answer();
  const [old, signal] = mockFetch.mock.calls[1];
  mockTopic = "articles";
  await act(async () => { screen?.update(tree()); });
  expect(signal?.aborted).toBe(true);
  expect(mockCard.exercise.topic).toBe("articles");
  await act(async () => { resolveOld(card(old, 2)); });
  expect(mockCard.exercise.topic).toBe("articles");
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
