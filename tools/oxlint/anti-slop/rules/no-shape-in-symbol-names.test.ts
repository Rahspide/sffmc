import { RuleTester } from "oxlint/plugins-dev";

import { noForbiddenTermInSymbolNamesRule } from "./no-shape-in-symbol-names.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const error = { messageId: "forbiddenSymbolName" };

tester.run("anti-slop/no-shape-in-symbol-names", noForbiddenTermInSymbolNamesRule, {
  valid: [
    "const value = obj.shape;",
    "const value = props.shape;",
    "const value = namespace.shape;",
  ],
  invalid: [
    { code: "const shape = 1;", errors: [error] },
    { code: "function readShape() { return null; }", errors: [error] },
  ],
});
