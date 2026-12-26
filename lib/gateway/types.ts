import type { ChatMessage } from "@/lib/types";

/**
 * Why a request went where it did:
 *   recognised  the classifier named its kind and that kind has a route
 *   named       the caller named the kind (model "tejrouter/<kind>")
 *   default     no kind was recognised, or the kind has no route of its own
 *   pinned      the caller named the target ("openrouter=openai/gpt-4o-mini")
 */
export type RouteReason = "recognised" | "named" | "default" | "pinned";

/** A target that was tried and did not answer. */
export interface FailedAttempt {
  target: string;
  status: number | null;
  /** Without --record, a router's message that seems to repeat part of the prompt is left out. */
  error: string;
  latencyMs: number;
}

/** One request through `tejrouter serve`, as logged. Prompts and replies only with --record. */
export interface TrafficRecord {
  id: string;
  at: number;
  /** The model name the caller sent. */
  asked: string;
  kind: string | null;
  reason: RouteReason;
  /** The target that answered, or null when none did. */
  target: string | null;
  servedModel: string | null;
  ok: boolean;
  /** Status sent to the caller. */
  status: number;
  /** As in `failed`: without --record, a message that seems to repeat part of the prompt is left out. */
  error?: string;
  /** The caller hung up before the reply was complete. */
  cancelled?: boolean;
  stream: boolean;
  latencyMs: number;
  firstTokenMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Null when nobody said: often so for a stream that broke or that the caller stopped, since the cost comes last. */
  costUsd: number | null;
  costSource: "reported" | "estimated" | null;
  failed: FailedAttempt[];
  /** With --record, and only when every message is text. */
  messages?: ChatMessage[];
  reply?: string;
}
