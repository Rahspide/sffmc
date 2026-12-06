import { RuleTester } from "oxlint/plugins-dev";

import { noArrayFilterMapRule } from "./no-array-filter-map.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const error = { messageId: "arrayFilterMap" };

tester.run("anti-slop/no-array-filter-map", noArrayFilterMapRule, {
  valid: [
    "const result = values.map(transform);",
    "const result = values.filter(isReady);",
    "const result = values.values().filter(isReady).map(transform).toArray();",
    "const result = values.toSorted().filter(isReady).map(transform);",
  ],
  invalid: [
    { code: "const result = [1, 2, 3].filter(isReady).map(transform);", errors: [error] },
    { code: "const result = [1, 2, 3].map(transform).filter(isReady);", errors: [error] },
  ],
});
