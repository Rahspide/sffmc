import { RuleTester } from "oxlint/plugins-dev";

import { noReduceAccumulatorCopyRule } from "./no-reduce-accumulator-copy.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const error = { messageId: "accumulatorCopy" };

tester.run("anti-slop/no-reduce-accumulator-copy", noReduceAccumulatorCopyRule, {
  valid: [
    "const result = entries.reduce((acc, entry) => ({ ...acc, [entry]: true }), {});",
    "const result = entries.reduce((acc, entry) => { acc.push(entry); return acc; }, []);",
    "const copy = values.slice();",
    "const result = groups.reduce((outer, group) => group.reduce((inner, item) => outer.slice(), []), []);",
    // Spread-based growth is oxc/no-accumulating-spread's job; this rule covers non-spread copies.
    "const result = entries.reduce((acc, entry) => [...acc, entry], []);",
  ],
  invalid: [
    {
      code: "const merged = entries.reduce((acc, entry) => Object.assign({}, acc, entry), {});",
      errors: [error],
    },
    { code: "const result = entries.reduce((acc, entry) => acc.slice(), []);", errors: [error] },
    { code: "const result = entries.reduce((acc, entry) => Array.from(acc), []);", errors: [error] },
    { code: "const result = entries.reduceRight((acc, entry) => acc.slice(), []);", errors: [error] },
  ],
});
