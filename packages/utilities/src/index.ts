// SPDX-License-Identifier: MIT
// @sffmc/utilities — see ../../LICENSE

export { loadConfig, SAFE_REPETITION_LIMIT, validateSafeRegex } from "./config.ts"
import type { Plugin } from "@opencode/plugin"

/** Native V2 plugin contract, re-exported so SFFMC packages do not repeat the type import. */
export type SffmcPlugin = Plugin.Plugin

export { __listBuiltinRedactionRules, __resetRedactionCache, ensureRedactionRules, isSensitiveFilename, isSensitiveSourcePath, redactSecrets } from "./redact-secrets.ts"
export type { RedactionCategory, RedactionResult } from "./redact-secrets.ts"
export { SESSION_CREATED } from "./event-names.ts"
export { extractErrorType, isToolError, JSON_OBJECT_RE, LONG_OUTPUT_THRESHOLD, NoLLMClientError } from "./errors.ts"
export { on, off, emit, clearAll } from "./events.ts"
export { hasMetadataError } from "./has-metadata-error.ts"
export { createLogger } from "./logger.ts"
export type { Logger } from "./logger.ts"
export { DEFAULT_FAILURE_THRESHOLD, DEFAULT_CANDIDATE_COUNT, MAX_COMMAND, MAX_PATTERN } from "./max-command.ts"
export {
  CHECKPOINT_EXT,
  configHome,
  dataHome,
  DEFAULT_MEMORY_DB_PATH,
  JOURNAL_EXT,
  MEMORY_DB_FILENAME,
} from "./paths.ts"
export { SECONDS_PER_DAY, __resetClock, __setClock, unixNow } from "./time.ts"
export { defaultFsOps, createMockFsOps } from "./fs-ops.ts"
export type { FsOps, MockFsOpsState } from "./fs-ops.ts"
export { isSafeRunID, RUN_ID_REGEX, safeRunID } from "./safe-run-id.ts"
