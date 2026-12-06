import type { Candidate } from "./candidates";
import { createLogger } from "@sffmc/utilities";
import * as v from "valibot";
import { parseModelRef, type TextInput } from "./model-ref.ts";

const log = createLogger("max-mode:judge");

/** System instruction the v1 judge call sent as its own message. v2
 *  `experimental.generate.text` takes one prompt, so it is prepended. */
const JUDGE_SYSTEM = "You are a judge. Output only the requested JSON object.";

/** The slice of the v2 plugin context the judge needs. Structural so tests can
 *  pass a minimal object; `{}` still falls back to the heuristic verdict. */
export interface JudgeContext {
  readonly experimental?: {
    readonly generate?: {
      text: (input: TextInput) => Promise<{ text: string }>;
    };
  };
}

export interface Verdict {
  winner: number;
  reasoning: string;
  confidence: number;
}

/** Valibot schema for the parsed LLM verdict JSON. Field validation
 *  (range, length) is encoded in the schema so `parseVerdict` can
 *  dispatch on the parse result instead of `typeof` checks. */
const VerdictSchema = v.object({
  winner: v.pipe(v.number(), v.minValue(0)),
  reasoning: v.pipe(v.string(), v.minLength(1)),
  confidence: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
});

/**
 * Build the judge prompt from a list of candidates.
 *
 * max-mode chokidar migration —  release migration. The per-candidate draft
 * truncation length was a hardcoded `c.draft.slice(0, 8000)` literal; it
 * is now `judgeDraftMaxChars` (default 8000, matches the prior literal).
 * Configurable via `MaxModeConfig.judgeDraftMaxChars` in
 * `~/.config/SFFMC/max-mode.yaml`. See
 * the v0.14.x hardcode migration plan (file not in git; see CHANGELOG.md v0.14.5) §2.6.
 */
export function buildJudgePrompt(
  candidates: Candidate[],
  judgeDraftMaxChars: number = 8000,
): string {
  const drafts = candidates
    .map(
      (c, i) =>
        `### Candidate ${i}\n\`\`\`\n${c.draft.slice(0, judgeDraftMaxChars)}\n\`\`\`\n${c.toolCalls.length > 0 ? `Tool calls suggested: ${c.toolCalls.length}` : "No tool calls"}`,
    )
    .join("\n\n");

  return [
    "You are a judge selecting the best of N candidate responses.",
    "Evaluate each candidate on: correctness, completeness, clarity, practicality.",
    "",
    drafts,
    "",
    "Output ONLY a JSON object with:",
    '  "winner": <index of best candidate (0-based)>',
    '  "reasoning": "<brief explanation of why this candidate won>"',
    '  "confidence": <number 0-1, how confident you are in this verdict>',
    "",
    "Reply with just the JSON object, no other text.",
  ].join("\n");
}

export function parseVerdict(raw: string, candidateCount: number): Verdict | null {
  try {
    const trimmed = raw.trim();
    const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed = v.parse(VerdictSchema, JSON.parse(jsonMatch[0]));

    // candidateCount is a runtime bound the schema cannot express
    // (the field is a number but the upper limit is data-driven).
    if (parsed.winner >= candidateCount) {
      return null;
    }

    return {
      winner: parsed.winner,
      reasoning: parsed.reasoning,
      confidence: parsed.confidence,
    };
  } catch (e) {
    log.debug({ err: e }, "max-mode-judge: parseVerdict failed (returning null)");
    return null;
  }
}

function fallbackVerdict(candidates: Candidate[], fallbackConfidence: number = 0.3): Verdict {
  // Pick the candidate with the longest draft as a heuristic
  let best = 0;
  let maxLen = 0;
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i].draft.length > maxLen) {
      maxLen = candidates[i].draft.length;
      best = i;
    }
  }
  return {
    winner: best,
    reasoning: "Fallback: selected candidate with most detailed output",
    confidence: fallbackConfidence,
  };
}

export async function judgeCandidates(
  candidates: Candidate[],
  judgeModel: string,
  ctx: JudgeContext,
  // max-mode chokidar migration —  release migration. Optional 4th arg so existing callers
  // (3-arg signature used in agentic/test/max-mode.test.ts) keep working
  // without modification. Default 8000 matches the prior literal.
  judgeDraftMaxChars: number = 8000,
  // max-mode dream integration —  release migration. Optional 5th arg for fallback confidence.
  // Default 0.3 matches the prior literal. Configurable via
  // MaxModeConfig.fallbackConfidence in ~/.config/SFFMC/max-mode.yaml.
  fallbackConfidence: number = 0.3,
): Promise<Verdict> {
  const generate = ctx.experimental?.generate?.text;
  if (!generate) {
    return fallbackVerdict(candidates, fallbackConfidence);
  }

  const model = parseModelRef(judgeModel);

  try {
    const input: TextInput = {
      prompt: `${JUDGE_SYSTEM}\n\n${buildJudgePrompt(candidates, judgeDraftMaxChars)}`,
    };
    if (model) input.model = model;
    const { text } = await generate(input);

    const verdict = parseVerdict(text, candidates.length);
    return verdict ?? fallbackVerdict(candidates, fallbackConfidence);
  } catch (e) {
    log.warn({ err: e, judgeModel, candidateCount: candidates.length }, "max-mode-judge: judgeCandidates failed — falling back to heuristic");
    return fallbackVerdict(candidates, fallbackConfidence);
  }
}
