// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// v2 model reference. `experimental.generate.text` takes a structured
// `{ providerID, id }` instead of the v1 free-form model string. A
// well-formed `provider/model` is split on the FIRST slash; anything else is
// dropped with a one-time warning so the host falls back to its default model.
// Never guess a provider — inventing one would be worse than letting the host
// decide.

import { createLogger } from "@sffmc/utilities"

const log = createLogger("max-mode")

/** Model reference accepted by `experimental.generate.text`. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

/** Request shape accepted by `experimental.generate.text`. */
export interface TextInput {
  readonly prompt: string
  readonly model?: ModelRef
}

/** Terminal inputs seen as malformed, so one bad YAML value logs once. */
const warned = new Set<string>()

export function parseModelRef(raw: string | undefined): ModelRef | undefined {
  if (!raw) return undefined
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) {
    if (!warned.has(raw)) {
      warned.add(raw)
      log.warn(`model "${raw}" is not "provider/id"; using the host default model`)
    }
    return undefined
  }
  return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) }
}

/** Test helper — clear the once-per-model warning cache. */
export function __resetModelWarnings(): void {
  warned.clear()
}
