// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// v0.14.1 regression test for Bug 1: watchdog "loaded" log line reported
// `model=` (empty) instead of the configured fallback model.
//
// Native v2 update: the module-level loaded-log singleton is gone. Each
// registerWatchdog() call owns its flag, so every registration logs exactly
// once — tested with two separate registrations from one module instance.

import { describe, it, expect, jest, beforeAll, afterAll } from "bun:test";
import * as v from "valibot";
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";

const testConfigDir = resolve(homedir(), ".config/SFFMC");
const testConfigPath = resolve(testConfigDir, "watchdog.yaml");

async function registerWatchdogOnce(): Promise<void> {
  const { createFakeV2Context } = await import("../_fake-v2-ctx.ts");
  const { registerWatchdog } = await import("../../src/watchdog/index.ts");
  const fake = createFakeV2Context({ directory: "/tmp/test-project" });
  try {
    await registerWatchdog(fake.ctx, fake.signal);
  } finally {
    fake.abort();
  }
}

function writeConfig(promoteModel: string | null, logFailures = true): void {
  mkdirSync(testConfigDir, { recursive: true });
  writeFileSync(
    testConfigPath,
    [
      "threshold: 3",
      "rolling_window: 10",
      `promote_model: ${promoteModel === null ? "null" : JSON.stringify(promoteModel)}`,
      "error_class_filter:",
      '  - "fetch_429"',
      `log_failures: ${logFailures}`,
    ].join("\n"),
  );
}

describe("Bug 1 fix — watchdog 'loaded' log shows configured model", () => {
  let warnSpy: ReturnType<typeof jest.spyOn>;
  const collectedWarnings: string[] = [];

  beforeAll(() => {
    mkdirSync(testConfigDir, { recursive: true });
    if (existsSync(testConfigPath)) unlinkSync(testConfigPath);
    warnSpy = jest.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      collectedWarnings.push(args.map(a => (v.is(v.string(), a) ? a : "")).join(" "));
    });
  });

  afterAll(() => {
    if (warnSpy) warnSpy.mockRestore();
    if (existsSync(testConfigPath)) unlinkSync(testConfigPath);
  });

  function loadedLogs(): string[] {
    return collectedWarnings.filter(
      (w) => w.includes("[watchdog]") && w.includes("loaded, threshold="),
    );
  }

  it("logs the configured promote_model value (not empty)", async () => {
    collectedWarnings.length = 0;
    writeConfig("gpt-5-mini");

    await registerWatchdogOnce();

    const logs = loadedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("threshold=3");
    expect(logs[0]).not.toMatch(/model=$/);
    expect(logs[0]).toContain("model=gpt-5-mini");
  });

  it("logs '(default)' when no model is configured", async () => {
    collectedWarnings.length = 0;
    writeConfig(null);

    await registerWatchdogOnce();

    const logs = loadedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toMatch(/model=$/);
    expect(logs[0]).toContain("model=(default)");
  });

  it("logs once per registration, not once per module instance", async () => {
    collectedWarnings.length = 0;
    writeConfig(null);

    await registerWatchdogOnce();
    await registerWatchdogOnce();

    expect(loadedLogs()).toHaveLength(2);
  });

  it("does not log when log_failures is false", async () => {
    collectedWarnings.length = 0;
    writeConfig(null, false);

    await registerWatchdogOnce();

    expect(loadedLogs()).toHaveLength(0);
  });
});
