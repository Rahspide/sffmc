// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Max-mode v2 registrations.
//
// v1 shape → v2 registration:
//   `command.execute.before`                  → `ctx.session.hook("prompt")`
//   `experimental.chat.system.transform` +
//   `experimental.chat.messages.transform`    → ONE `ctx.session.hook("context")`
//   `tool.execute.before` (dead placeholder)  → not registered (see below)
//   `client.session.message()`                → `ctx.experimental.generate.text`
//
// Why `prompt` and not `ctx.command.transform`: /max does not own or replace a
// host command — it observes an admitted prompt, generates candidates and
// stashes the winner for the next request's context. `command.transform` only
// reaches commands the plugin itself defines, so the prompt hook is the
// faithful v2 equivalent. Limitation: a `/max` that the host resolves as a
// slash command (never admitted as prompt text) does not reach this hook.
//
// Why one `context` callback: the v1 pair of transforms raced to consume the
// same one-shot winner, so the winner landed as a system part in one run and
// an assistant message in the next. The v2 `context` event carries both
// `system` and `messages`; max-mode now injects deterministically as a system
// part (the stated intent of the v1 comment) and never duplicates it.

import { MAX_COMMAND, createLogger } from "@sffmc/utilities"
import type { SffmcPlugin } from "@sffmc/utilities"
import { generateCandidates } from "./candidates"
import { judgeCandidates } from "./judge"
import { resetRestoreState } from "./restore"
import type { PluginState } from "./max-mode-config"
import { buildWinnerMessage, consumeWinnerResult } from "./max-mode-winner"

const log = createLogger("max-mode")

/** v2 setup context — the exact SDK type, so the registrations cannot drift. */
export type MaxModeContext = Parameters<SffmcPlugin["setup"]>[0]

type Registration = { dispose: () => Promise<void> }

/**
 * Register max-mode's two session hooks. Returns a teardown that disposes them
 * in reverse order. The prompt hook is registered first so a `/max` admitted
 * before the first context event can still be picked up by it.
 */
export async function registerMaxMode(
  ctx: MaxModeContext,
  state: PluginState,
): Promise<() => Promise<void>> {
  const config = state.config
  const registrations: Registration[] = []

  async function cleanup(): Promise<void> {
    for (let i = registrations.length - 1; i >= 0; i--) {
      try {
        await registrations[i].dispose()
      } catch {
        // Disposal is best-effort; continue with the rest.
      }
    }
    registrations.length = 0
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        const text = event.prompt.text.trim()
        if (!text.startsWith(MAX_COMMAND)) return

        const sessionID = String(event.sessionID)
        const isDryRun = text.includes("--dry-run")
        const isExecute = text.includes("execute")

        if (isExecute) {
          // /max execute — clear schema-only mode and re-arm this session.
          // resetRestoreState is a no-op (state is per-instance), kept as the
          // documented re-arm checkpoint.
          resetRestoreState()
          state.maxUsedSessions.delete(sessionID)
          return
        }

        // Prevent re-entry for this session only.
        if (state.maxUsedSessions.has(sessionID)) return
        state.maxUsedSessions.add(sessionID)

        // The v1 hook received the command's own `prompt` field; the v2 prompt
        // hook sees the whole admitted text, so strip the leading `/max`.
        const prompt =
          text.slice(MAX_COMMAND.length).trim() ||
          "Solve the current problem with maximum quality."

        if (isDryRun || config.dry_run) {
          log.warn(`DRY RUN: would generate ${config.n_candidates} candidates using model ${config.candidate_models[0] || "default"} at temperature ${config.candidate_temperature}`)
          log.warn(`Estimated cost: ~${config.n_candidates}x single call (budget cap: ${config.budget_cap_multiplier}x)`)
          return
        }

        log.warn(`Generating ${config.n_candidates} candidates (budget cap: ${config.budget_cap_multiplier}x)...`)

        try {
          const candidates = await generateCandidates(
            prompt,
            {
              n: config.n_candidates,
              models: config.candidate_models,
              temperature: config.candidate_temperature,
              // max-mode checkpoint integration —  release migration. Safety cap on parallel
              // candidates. candidates.ts enforces
              // `Math.min(config.n, config.maxCandidates ?? 10)`.
              maxCandidates: config.maxCandidates,
            },
            ctx,
          )

          log.warn(`Generated ${candidates.length} candidates (v2 generate.text reports no token usage)`)

          const verdict = await judgeCandidates(
            candidates,
            config.judge_model,
            ctx,
            // max-mode chokidar migration —  release migration. Max chars of each draft sent
            // to the judge. judge.ts truncates each draft before it enters
            // the judge prompt.
            config.judgeDraftMaxChars,
            // max-mode dream integration —  release migration. Confidence stamped on fallback
            // verdicts (parse failure / empty response). Distinct from
            // judge-reported confidence.
            config.fallbackConfidence,
          )

          const winner = candidates[verdict.winner]
          const message = buildWinnerMessage(winner, verdict)

          log.warn(`Winner: Candidate #${verdict.winner + 1}, confidence: ${(verdict.confidence * 100).toFixed(0)}%`)

          state.pendingResults.set(sessionID, { winner, verdict, message })
        } catch (err) {
          log.warn(`Error: ${String(err)}`)
          state.maxUsedSessions.delete(sessionID)
        }
      }),
    )

    registrations.push(
      await ctx.session.hook("context", async (event) => {
        const message = consumeWinnerResult(state, String(event.sessionID))
        if (message === undefined) return
        event.system.push({ type: "text", text: message })
      }),
    )
  } catch (error) {
    await cleanup()
    throw error
  }

  return cleanup
}
