import assert from "node:assert/strict";
import test from "node:test";

import { classifyError, CompanionError } from "../../src/errors.js";

test("error classification trusts typed boundary errors instead of incidental message words", () => {
  assert.equal(classifyError(new CompanionError("CODEX_UNAUTHENTICATED", "session expired")).code, "CODEX_UNAUTHENTICATED");
  assert.equal(classifyError(new Error("failed to parse login banner cache")).code, "INTERNAL_ERROR");
  assert.equal(classifyError(new Error("upload metrics collector failed")).code, "INTERNAL_ERROR");
  assert.equal(classifyError(new Error("transcript formatter crashed")).code, "INTERNAL_ERROR");
});
