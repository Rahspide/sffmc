// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Public entry point for `@sffmc/cognition`.
//
// v2 shape: the package ships THREE independent native plugin definitions, one
// per sub-feature, each with its own id:
//   - `sffmc.cognition.max-mode` — prompt/context pipeline (max-mode/src/index.ts)
//   - `sffmc.cognition.compose`   — compose_skill tool (compose/src/index.ts)
//   - `sffmc.cognition.health`    — sffmc_health tool (health/src/index.ts)
//
// They share no config, state or teardown, so each is its own `Plugin.define`
// rather than one merged setup: a failure in one cannot take the other two
// down, and the host can load any subset. There is no package-level default
// export and no v1 `server()` / `mergeHooks()` aggregation.
//
// Consumers importing symbols keep the same namespaced access (`import
// { compose } from "@sffmc/cognition"`); `plugins` lists the three definitions
// for tooling and tests.
//
// @sffmc-shared: excluded — aggregator only: every sub-plugin entry imports
// @sffmc/utilities itself and this file has no runtime code.

export * as maxMode from "./max-mode/src/index.ts"
export * as compose from "./compose/src/index.ts"
export * as health from "./health/src/index.ts"

import { plugin as maxModePlugin } from "./max-mode/src/index.ts"
import { plugin as composePlugin } from "./compose/src/index.ts"
import { plugin as healthPlugin } from "./health/src/index.ts"

/** All three v2 plugin definitions, in load order (health is independent). */
export const plugins = [composePlugin, maxModePlugin, healthPlugin] as const
