// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Contract tests for the compose v2 entry:
//   - one `Plugin.define` with a unique id
//   - the v1 `tool:` map becomes one `ctx.tool.transform` registration
//   - `parameters` → `input`, the returned string → `{ content }`
//   - the registration is disposed on teardown

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import compose, { DEFAULT_SKILLS_DIR, id } from "../../src/compose/src/index.ts";
import { createFakeCognitionContext } from "../_fake-v2-ctx.ts";

async function registered() {
  const fake = createFakeCognitionContext();
  const cleanup = await compose.setup(fake.ctx);
  const tool = fake.addedTools[0];
  if (!tool) throw new Error("compose_skill was not registered");
  return { fake, tool, cleanup };
}

describe("sffmc.cognition.compose plugin contract", () => {
  test("id is unique and the default export is the definition", () => {
    expect(id).toBe("sffmc.cognition.compose");
    expect(compose.id).toBe(id);
    expect(compose.setup).toBeFunction();
  });

  test("setup adds one compose_skill tool with a required name input", async () => {
    const { fake, tool } = await registered();
    expect(fake.addedTools).toHaveLength(1);
    expect(tool.name).toBe("compose_skill");
    expect(tool.input.required).toEqual(["name"]);
    expect(tool.input.properties?.name?.type).toBe("string");
    expect(tool.description).toContain("plan");
  });

  test("execute returns the skill markdown as string content", async () => {
    const { tool } = await registered();
    const result = await tool.execute({ name: "plan" });
    const expected = readFileSync(join(DEFAULT_SKILLS_DIR, "plan.md"), "utf-8");
    expect(result.content).toBe(expected);
  });

  test("execute rejects an unknown skill and a missing name", async () => {
    const { tool } = await registered();
    expect((await tool.execute({ name: "nope" })).content).toStartWith('Error: Unknown skill "nope"');
    expect((await tool.execute({})).content).toBe("Error: skill name is required");
  });

  test("teardown disposes the tool registration", async () => {
    const { fake, cleanup } = await registered();
    await cleanup?.();
    expect(fake.disposed).toHaveLength(1);
    expect(fake.toolRegistrations[0]?.disposed).toBe(true);
  });
});
