import type { ProviderId } from "@/lib/types";

/**
 * Routes say where each request goes. `tejrouter learn` writes them from a benchmark run,
 * `tejrouter serve` follows them, and the file is plain JSON so they can be edited by hand.
 */

export const ROUTES_FILE = "tejrouter.routes.json";

/** Fewer tasks than this, sent to every router, cannot be learned from. Here so that the dashboard can say so without loading `learn`. */
export const MIN_TASKS = 10;

/** A router from the registry, with a pinned model or (without one) its own choice. */
export interface RouteTarget {
  providerId: ProviderId;
  model?: string;
}

/** What the benchmark measured for one target on one kind of task (or on all of them). */
export interface Evidence {
  tasks: number;
  /** Share answered correctly, failed calls counted as wrong. */
  accuracy: number;
  costUsd: number | null;
  latencyMs: number | null;
}

export interface Route {
  /** Where the request goes, written like --routers: "openrouter=openai/gpt-4o-mini", or "openrouter" for its own choice. */
  to: string;
  /** Tried in order when `to` fails. */
  fallbacks: string[];
  evidence?: Evidence;
}

/** Accuracy, cost and time of one way of routing, over the same tasks. */
export interface StrategyResult {
  accuracy: number;
  costUsd: number | null;
  latencyMs: number | null;
}

export type Prefer = "cost" | "speed" | "accuracy";

/** Where learned routes came from and how they did. */
export interface LearnedFrom {
  runId: string;
  runName: string;
  tasks: number;
  prefer: Prefer;
  /** Accuracy given up for a cheaper or faster target, at most (0.02 = 2 points). */
  maxLoss: number;
  /** "by-kind" when splitting by kind of task paid off on held-out tasks, else "single". */
  strategy: "by-kind" | "single";
  /** How the chosen strategy did: on tasks held out while learning for "by-kind", on the whole run for "single". */
  heldOut: StrategyResult;
  /** The most accurate single target in the run, for comparison. */
  best: { to: string } & StrategyResult;
}

/** A nearest-centroid text classifier over weighted words, small enough to read in the file. */
export interface ClassifierModel {
  /** Below this similarity, or without this lead over the runner-up, a prompt goes to the default route. */
  minScore: number;
  minLead: number;
  /** Weight of each feature: rarer in the benchmark means heavier. */
  weights: Record<string, number>;
  /** Kind to its features. */
  kinds: Record<string, Record<string, number>>;
}

export interface RoutesFile {
  version: 1;
  createdAt: string;
  /** For requests whose kind is not recognised or has no route of its own. */
  default: Route;
  routes: Record<string, Route>;
  learned?: LearnedFrom;
  classifier?: ClassifierModel;
}
