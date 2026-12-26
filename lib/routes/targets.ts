import { getProviderSpec, PROVIDERS } from "@/lib/providers/registry";
import type { RouteTarget } from "./types";

/** A routes file or a target that cannot be used. The message is written for the person who wrote it. */
export class RoutesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutesError";
  }
}

/** "openrouter=openai/gpt-4o-mini" is a router with a pinned model; "openrouter" lets the router choose. */
export function parseTarget(text: string): RouteTarget {
  const entry = text.trim();
  if (!entry) throw new RoutesError('A router or model is missing. Write a router id, such as "openrouter", or a router and a model, such as "openrouter=openai/gpt-4o-mini".');
  const eq = entry.indexOf("=");
  const providerId = (eq < 0 ? entry : entry.slice(0, eq)).trim();
  const model = eq < 0 ? "" : entry.slice(eq + 1).trim();
  if (!getProviderSpec(providerId)) {
    const hint = eq < 0 && entry.includes("/") ? ` To pin a model, name its router first, such as "openrouter=${entry}".` : "";
    throw new RoutesError(`Unknown router "${providerId}" in "${entry}".${hint} Routers: ${PROVIDERS.map((p) => p.id).join(", ")}.`);
  }
  if (eq >= 0 && !model) throw new RoutesError(`"${entry}" names no model. Write "${providerId}=<model>", or "${providerId}" for the router's own choice.`);
  return { providerId, ...(model ? { model } : {}) };
}

export function formatTarget(t: { providerId: string; model?: string }): string {
  const model = t.model?.trim();
  return model ? `${t.providerId}=${model}` : t.providerId;
}
