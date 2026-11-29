import { captureAccountScope, setAccountToken } from "../../store/accountScope";
import { loadJourney } from "../../store/journey";
import { loadMistakes } from "../../store/mistakes";
import { DEFAULT_PROGRESS } from "../../store/progress";
import type { Exercise } from "../api";
import type { FetchParams } from "../exerciseQueue";
import { createLearningSessionTracker } from "../learningSession";
import {
  claimPracticePreparation,
  prepareOrdinaryPractice,
  selectOrdinaryPracticeParams,
  transferPracticePreparation,
} from "../practicePreparation";

jest.mock("../../store/journey", () => ({
  ...jest.requireActual("../../store/journey"),
  loadJourney: jest.fn(),
}));
jest.mock("../../store/mistakes", () => ({
  ...jest.requireActual("../../store/mistakes"),
  loadMistakes: jest.fn(),
}));
jest.mock("../learningSession", () => ({ createLearningSessionTracker: jest.fn() }));

const topic = "word order";
const exercise: Exercise = {
  topic, type: "multiple-choice", level: "A2", text: "When ___ visit your friends?",
  prompt: "", options: ["do you", "you do"], tiles: [], tokens: [],
  left: [], right: [], blankOptions: [], token: "first-card",
};
const fetch = jest.fn<Promise<Exercise>, [FetchParams, AbortSignal?]>();
const dispose = jest.fn<Promise<void>, []>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(loadJourney).mockResolvedValue(null);
  jest.mocked(loadMistakes).mockResolvedValue([]);
  jest.mocked(createLearningSessionTracker).mockReturnValue({
    fetch,
    dispose,
    fetchFollowing: jest.fn(),
    recordGraded: jest.fn(),
    hasBoundSession: jest.fn(),
    complete: jest.fn(),
  });
  fetch.mockResolvedValue(exercise);
  dispose.mockResolvedValue(undefined);
});

afterEach(() => {
  setAccountToken(null);
  jest.useRealTimers();
});

test("starts the first card while opening the topic and transfers the ready card and tracker once", async () => {
  const scope = captureAccountScope();
  jest.mocked(loadJourney).mockResolvedValue({ sessions: 2, stage: "arrived" });
  jest.mocked(loadMistakes).mockResolvedValue([
    { id: "mistake", exercise, topic, missedAt: "2026-11-29", misses: 2 },
  ]);
  const entry = prepareOrdinaryPractice(scope, true, topic, DEFAULT_PROGRESS);
  expect(loadMistakes).toHaveBeenCalledWith(scope);
  expect(loadJourney).toHaveBeenCalledWith(scope);
  expect(createLearningSessionTracker).toHaveBeenCalledWith(scope, true);

  const result = await entry.result;
  expect(result).toEqual({
    exercise,
    params: expect.objectContaining({ topic, practice_index: 0, mistakes: [exercise.text] }),
    journeyGoal: "relocation_life",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(result?.params, expect.any(AbortSignal));
  const ticket = transferPracticePreparation(entry)!;
  expect(transferPracticePreparation(entry)).toBeUndefined();
  expect(claimPracticePreparation("unknown", scope, topic)).toBeNull();
  expect(claimPracticePreparation(ticket, scope, topic)).toBe(entry);
  expect(claimPracticePreparation(ticket, scope, topic)).toBeNull();
  expect(dispose).not.toHaveBeenCalled();
  entry.cancel();
});

test("the practice route can claim and await the same request while it is still pending", async () => {
  const scope = captureAccountScope();
  const response = deferred<Exercise>();
  fetch.mockReturnValueOnce(response.promise);
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);
  const claimed = claimPracticePreparation(transferPracticePreparation(entry)!, scope, topic);
  expect(claimed?.tracker).toBe(entry.tracker);
  expect(claimed?.result).toBe(entry.result);
  response.resolve(exercise);
  await expect(claimed?.result).resolves.toMatchObject({ exercise, journeyGoal: "interviews" });
  expect(fetch).toHaveBeenCalledTimes(1);
  entry.cancel();
});

test("closing the topic before local inputs finish stops the speculative request", async () => {
  const scope = captureAccountScope();
  const inputs = deferred<[]>();
  jest.mocked(loadMistakes).mockReturnValueOnce(inputs.promise);
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);

  entry.cancel();
  entry.cancel();
  inputs.resolve([]);
  await expect(entry.result).resolves.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(transferPracticePreparation(entry)).toBeUndefined();
});

test("a ticket cannot be moved to a different topic and aborts an in-flight card", async () => {
  const scope = captureAccountScope();
  const requested = deferred<AbortSignal | undefined>();
  const response = deferred<Exercise>();
  fetch.mockImplementationOnce((_, signal) => {
    requested.resolve(signal);
    return response.promise;
  });
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);
  const signal = await requested.promise;
  const ticket = transferPracticePreparation(entry)!;

  expect(claimPracticePreparation(ticket, scope, "articles")).toBeNull();
  expect(claimPracticePreparation(ticket, scope, topic)).toBeNull();
  expect(signal?.aborted).toBe(true);
  expect(dispose).toHaveBeenCalledTimes(1);
  response.resolve(exercise);
  await expect(entry.result).resolves.toBeNull();
});

test("a failed warmup leaves the claimed tracker available for foreground retry", async () => {
  const scope = captureAccountScope();
  fetch.mockRejectedValueOnce(new Error("Request failed"));
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);
  const claimed = claimPracticePreparation(transferPracticePreparation(entry)!, scope, topic);

  await expect(claimed?.result).resolves.toBeNull();
  expect(dispose).not.toHaveBeenCalled();
  const params = fetch.mock.calls[0][0];
  await expect(claimed?.tracker.fetch(params)).resolves.toBe(exercise);
  expect(fetch).toHaveBeenCalledTimes(2);
  entry.cancel();
});

test("an abandoned transfer expires and disposes its tracker", async () => {
  jest.useFakeTimers();
  const scope = captureAccountScope();
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);
  await entry.result;
  const ticket = transferPracticePreparation(entry)!;

  jest.advanceTimersByTime(15_000);
  expect(claimPracticePreparation(ticket, scope, topic)).toBeNull();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1]?.aborted).toBe(true);
});

test("account change immediately releases a transferred preview", async () => {
  const scope = captureAccountScope();
  const entry = prepareOrdinaryPractice(scope, false, topic, DEFAULT_PROGRESS);
  const ticket = transferPracticePreparation(entry)!;

  setAccountToken("different-account");
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(claimPracticePreparation(ticket, captureAccountScope(), topic)).toBeNull();
  expect(claimPracticePreparation(ticket, scope, topic)).toBeNull();
  await expect(entry.result).resolves.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test("the shared selector keeps first-card scaffolding and rotates after topic evidence", () => {
  const base = {
    progress: DEFAULT_PROGRESS, topic, mistakes: [], journeyGoal: null, draws: { topic: 0, format: 0.9 },
  };
  expect(selectOrdinaryPracticeParams({ ...base, first: true })).toMatchObject({
    topic, type: "multiple-choice", practice_index: 0, practice_start: true,
  });
  expect(selectOrdinaryPracticeParams({ ...base, first: false, after: exercise })).toMatchObject({
    topic, practice_index: 1, practice_start: false,
  });
});
