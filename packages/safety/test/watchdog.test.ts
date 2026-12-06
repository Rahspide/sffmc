import { describe, it, expect, jest } from "bun:test";
import * as v from "valibot";
import type { ToolAfterEvent, ToolErrorLike, ToolResultLike } from "./_fake-v2-ctx.ts";
import { FailureCounter } from "../src/watchdog/counter.ts";
import { buildPromotionFragment } from "../src/watchdog/promote.ts";
import { buildRecoveryVerdict } from "../src/watchdog/verdict.ts";

describe("FailureCounter", () => {
  it("tracks consecutive failures and triggers promotion at threshold", () => {
    const fc = new FailureCounter(3, 10);
    const sid = "s1";

    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);

    fc.recordFailure("bash", "ENOENT", sid);
    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);

    fc.recordFailure("bash", "ENOENT", sid);
    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);

    fc.recordFailure("bash", "ENOENT", sid);
    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(true);
  });

  it("resets counter on success", () => {
    const fc = new FailureCounter(3, 10);
    const sid = "s1";

    fc.recordFailure("bash", "ENOENT", sid);
    fc.recordFailure("bash", "ENOENT", sid);
    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);

    fc.recordSuccess("bash", sid);
    fc.recordFailure("bash", "ENOENT", sid);
    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);
  });

  it("separates counters by session", () => {
    const fc = new FailureCounter(2, 10);

    fc.recordFailure("bash", "ENOENT", "s1");
    fc.recordFailure("bash", "ENOENT", "s1");
    expect(fc.shouldPromote("bash", "ENOENT", "s1")).toBe(true);

    fc.recordFailure("bash", "ENOENT", "s2");
    expect(fc.shouldPromote("bash", "ENOENT", "s2")).toBe(false);
  });

  it("separates counters by error type", () => {
    const fc = new FailureCounter(2, 10);
    const sid = "s1";

    fc.recordFailure("bash", "ENOENT", sid);
    fc.recordFailure("bash", "ENOENT", sid);
    fc.recordFailure("bash", "EACCES", sid);
    fc.recordFailure("bash", "EACCES", sid);

    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(true);
    expect(fc.shouldPromote("bash", "EACCES", sid)).toBe(true);
  });

  it("getRecentFailures returns limited list", () => {
    const fc = new FailureCounter(3, 10);
    const sid = "s1";

    fc.recordFailure("bash", "ENOENT", sid);
    fc.recordFailure("glob", "ERR", sid);
    fc.recordFailure("bash", "EACCES", sid);

    const recent = fc.getRecentFailures(sid, 2);
    expect(recent.length).toBe(2);
    expect(recent[0].tool).toBe("glob");
    expect(recent[1].tool).toBe("bash");
    expect(recent[1].errorType).toBe("EACCES");
  });

  it("resetSession clears all data for session", () => {
    const fc = new FailureCounter(2, 10);
    const sid = "s1";

    fc.recordFailure("bash", "ENOENT", sid);
    fc.recordFailure("bash", "ENOENT", sid);
    fc.resetSession(sid);

    expect(fc.shouldPromote("bash", "ENOENT", sid)).toBe(false);
    expect(fc.getRecentFailures(sid, 10).length).toBe(0);
  });

  it("rolling window trims old entries", () => {
    const fc = new FailureCounter(3, 3);
    const sid = "s1";

    fc.recordFailure("a", "X", sid);
    fc.recordFailure("b", "X", sid);
    fc.recordFailure("c", "X", sid);
    fc.recordFailure("d", "X", sid);

    const recent = fc.getRecentFailures(sid, 10);
    expect(recent.length).toBe(3);
    expect(recent[0].tool).toBe("b");
    expect(recent[2].tool).toBe("d");
  });
});

describe("buildPromotionFragment", () => {
  it("returns stuck detection instruction", () => {
    const result = buildPromotionFragment("bash", "ENOENT", 3, "test-model");
    expect(result).toContain("STUCK DETECTED");
    expect(result).toContain("bash:ENOENT");
    expect(result).toContain("3 consecutive times");
    expect(result).toContain("test-model");
    expect(result).toContain("DETAILED THINKING");
  });

  it("omits model when empty", () => {
    const result = buildPromotionFragment("bash", "ENOENT", 3, "");
    expect(result).toContain("STUCK DETECTED");
    expect(result).not.toContain("(model:");
  });
});

describe("buildRecoveryVerdict", () => {
  it("returns recovery message", () => {
    const result = buildRecoveryVerdict("bash", "ENOENT", 3);
    expect(result).toContain("Recovered");
    expect(result).toContain("3 failed");
    expect(result).toContain("bash:ENOENT");
  });
});


// ---------------------------------------------------------------------------
// Native v2 registration + behavioural contracts
// ---------------------------------------------------------------------------

async function withWatchdog<T>(
  fn: (fake: import("./_fake-v2-ctx.ts").FakeV2Context) => Promise<T>,
): Promise<T> {
  const { registerWatchdog } = await import("../src/watchdog/index.ts");
  const { createFakeV2Context } = await import("./_fake-v2-ctx.ts");
  const fake = createFakeV2Context({ directory: "/tmp/test-project" });
  await registerWatchdog(fake.ctx, fake.signal);
  try {
    return await fn(fake);
  } finally {
    fake.abort();
  }
}

function toolCompleted(result: ToolResultLike, sid = "s1"): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: sid,
    agent: "build",
    messageID: `${sid}-message`,
    id: `${sid}-call`,
    codemode: false,
    input: { command: "run" },
    status: "completed",
    result,
  };
}

function toolFailed(error: ToolErrorLike, sid = "s1"): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: sid,
    agent: "build",
    messageID: `${sid}-message`,
    id: `${sid}-call`,
    codemode: false,
    input: { command: "run" },
    status: "error",
    error,
  };
}

async function runContext(fake: import("./_fake-v2-ctx.ts").FakeV2Context, sid: string) {
  const { makeSessionContext } = await import("./_fake-v2-ctx.ts");
  const context = makeSessionContext(sid);
  await fake.runSessionContext(context);
  return context;
}

describe("Native watchdog registration", () => {
  it("registers execute.after, session.context and session.prompt with no command hook", async () => {
    await withWatchdog(async (fake) => {
      const names = fake.registeredNames();
      expect(names.tool).toContain("execute.after");
      expect(names.session).toContain("context");
      expect(names.session).toContain("prompt");
      expect(fake.subscribeRecords[0]?.types).toContain("session.created");
    });
  });

  it("does NOT flag markdown content containing bare 'error'/'fail' words", async () => {
    await withWatchdog(async (fake) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const markdown =
          "# Test Results\n\n## Summary\n- 0 errors\n- 0 failures\n" +
          "- MUST FAIL: edge case #42\n- error_class_filter: default\nAll tests passed successfully.";
        await fake.runToolAfter(toolCompleted({ content: markdown }));
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("flags a real Error: prefix in completed output", async () => {
    await withWatchdog(async (fake) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await fake.runToolAfter(toolCompleted({ output: "Error: ENOENT: no such file or directory" }));
        const failures = warnSpy.mock.calls.filter(
          (call) => v.is(v.string(), call[1]) && call[1].includes("failure: bash:ERROR:"),
        );
        expect(failures).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("flags long completed output as a likely error dump", async () => {
    await withWatchdog(async (fake) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await fake.runToolAfter(toolCompleted({ output: "x".repeat(5000) }));
        const failures = warnSpy.mock.calls.filter(
          (call) => v.is(v.string(), call[1]) && call[1].includes("failure: bash:UNKNOWN"),
        );
        expect(failures).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("ignores filtered error classes (EAGAIN) instead of counting them", async () => {
    await withWatchdog(async (fake) => {
      const sid = "filtered";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(
          toolFailed({ _tag: "Tool.Error", message: "EAGAIN: resource temporarily unavailable" }, sid),
        );
      }
      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });
});

describe("Native watchdog instruction contract", () => {
  it("adds the stuck instruction exactly once after the threshold", async () => {
    await withWatchdog(async (fake) => {
      const sid = "stuck";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolCompleted({ output: "ENOENT: no such file" }, sid));
      }

      const first = await runContext(fake, sid);
      expect(first.system).toHaveLength(2);
      expect(first.system[1].text).toContain("STUCK DETECTED");
      expect(first.system[1].text).toContain("bash:ENOENT");
      expect(first.system[1].text).toContain("SWITCH TO DETAILED THINKING");

      const second = await runContext(fake, sid);
      expect(second.system).toHaveLength(1);
    });
  });

  it("treats explicit status:error with an unknown message as a failure", async () => {
    await withWatchdog(async (fake) => {
      const sid = "explicit-error";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolFailed({ _tag: "Tool.Error", message: "unknown" }, sid));
      }
      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(2);
      expect(context.system[1].text).toContain("STUCK DETECTED");
    });
  });

  it("recognises completed errors from metadata, output code and content", async () => {
    const cases: Array<[string, ToolResultLike]> = [
      ["metadata", { metadata: { error: true } }],
      ["code", { output: { code: "ENOENT", message: "not found" } }],
      ["content", { content: [{ type: "text", text: "EACCES: permission denied" }] }],
      ["cause", { output: "wrapper failed", metadata: { error: { code: "EACCES" } } }],
    ];

    for (const [name, result] of cases) {
      await withWatchdog(async (fake) => {
        const sid = `completed-${name}`;
        for (let i = 0; i < 3; i++) {
          await fake.runToolAfter(toolCompleted(result, sid));
        }
        const context = await runContext(fake, sid);
        expect(context.system).toHaveLength(2);
        expect(context.system[1].text).toContain("STUCK DETECTED");
      });
    }
  });

  it("keeps a valid code/message when metadata or name is malformed", async () => {
    const cases: Array<[string, ToolResultLike, string]> = [
      [
        "null output metadata",
        { output: { code: "ENOENT", message: "not found", metadata: null } },
        "bash:ENOENT",
      ],
      [
        "numeric name",
        { output: { code: "ENOENT", name: 123 } },
        "bash:ENOENT",
      ],
      [
        "message with null output metadata",
        { output: { message: "EACCES: permission denied", metadata: null } },
        "bash:EACCES",
      ],
    ];

    for (const [name, result, expected] of cases) {
      await withWatchdog(async (fake) => {
        const sid = `malformed-diagnostic-${name}`;
        for (let i = 0; i < 3; i++) {
          await fake.runToolAfter(toolCompleted(result, sid));
        }
        const context = await runContext(fake, sid);
        expect(context.system).toHaveLength(2);
        expect(context.system[1].text).toContain("STUCK DETECTED");
        expect(context.system[1].text).toContain(expected);
      });
    }
  });

  it("recognises a completed 'throw new Error(...)' payload as an error", async () => {
    await withWatchdog(async (fake) => {
      const sid = "completed-throw";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolCompleted({ output: "throw new Error('boom')" }, sid));
      }
      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(2);
      expect(context.system[1].text).toContain("STUCK DETECTED");
    });
  });

  it("recognises object.name as the error type", async () => {
    await withWatchdog(async (fake) => {
      const sid = "completed-name";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolCompleted({ output: { name: "something went wrong" } }, sid));
      }
      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(2);
      expect(context.system[1].text).toContain("bash:something went wrong");
    });
  });

  it("session.created resets counters so below-threshold errors add no instruction", async () => {
    await withWatchdog(async (fake) => {
      const sid = "reset";
      await fake.runToolAfter(toolCompleted({ output: "ENOENT" }, sid));
      await fake.runToolAfter(toolCompleted({ output: "ENOENT" }, sid));
      await fake.emit({
        id: "e1",
        created: 1,
        type: "session.created",
        durable: { aggregateID: sid, seq: 1, version: 1 },
        data: { sessionID: sid, projectID: "p", location: {}, slug: sid, version: "1" },
      });
      await fake.runToolAfter(toolCompleted({ output: "ENOENT" }, sid));

      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });

  it("admits /max through session.prompt, preserves its text and resets state", async () => {
    await withWatchdog(async (fake) => {
      const { makeSessionPrompt } = await import("./_fake-v2-ctx.ts");
      const sid = "max-reset";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolCompleted({ output: "ENOENT" }, sid));
      }

      const prompt = makeSessionPrompt(sid, "/max");
      await fake.runSessionPrompt(prompt);
      expect(prompt.prompt.text).toBe("/max");

      const context = await runContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });

  it("prepends the recovery verdict to the next successful output", async () => {
    await withWatchdog(async (fake) => {
      const sid = "recovery";
      for (let i = 0; i < 3; i++) {
        await fake.runToolAfter(toolCompleted({ output: "ENOENT" }, sid));
      }
      const success = toolCompleted({ output: "all good" }, sid);
      await fake.runToolAfter(success);
      const output = String(success.result.output);
      expect(output).toContain("✓ Recovered");
      expect(output).toContain("all good");
    });
  });
});
