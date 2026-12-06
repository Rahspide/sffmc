// SPDX-License-Identifier: MIT
// @sffmc/extra — shared LLM entry point
//
// Every LLM path in this package goes through `ctx.experimental.generate.text`
// (stateless: prompt in, text out). There is no session admission here and no
// `temperature` field on the API, so sampling knobs from the v1 calls are
// intentionally omitted.
//
// Model policy: a well-formed `provider/model` string is split on the FIRST
// slash. An empty string omits the optional model field (the endpoint contract
// permits that; it is not a documented guarantee that the host picks a
// default). A non-empty name without a provider is a controlled error — never
// guess a provider.

import type { MemoryContext } from "./checkpoint/types.ts";

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** Request passed to the stateless text endpoint. */
interface TextRequest {
  prompt: string;
  model?: ModelRef;
}

export type ParsedModel =
  | { ok: true; model?: ModelRef }
  | { ok: false; error: string };

export function parseModelRef(raw: string | undefined): ParsedModel {
  if (!raw) return { ok: true };
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    return {
      ok: false,
      error: `model must be "provider/model", got "${raw}"`,
    };
  }
  return {
    ok: true,
    model: {
      providerID: raw.slice(0, slash),
      id: raw.slice(slash + 1),
    },
  };
}

/** Join the existing system/user strings into one prompt without changing
 *  either body. */
export function joinPrompt(system: string, user: string): string {
  return [system.trim(), user.trim()].filter(Boolean).join("\n\n");
}

export async function generateText(
  ctx: MemoryContext,
  system: string,
  user: string,
  model: string | undefined,
): Promise<string> {
  const parsed = parseModelRef(model);
  if (!parsed.ok) throw new Error(parsed.error);

  const input: TextRequest = {
    prompt: joinPrompt(system, user),
  };
  if (parsed.model) input.model = parsed.model;

  const { text } = await ctx.experimental.generate.text(input);
  return text;
}
