import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});
describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("use your native tool when the child uses your provider"));
    NodeAssert.ok(
      orchestration.includes("continue one with `t3_thread_send` to its `childThreadId`"),
    );
    NodeAssert.ok(
      orchestration.includes(
        "Code changes, including fixes for review findings, go to the child that wrote the code.",
      ),
    );
    NodeAssert.ok(orchestration.includes("Keep a reviewer reviewing."));
    NodeAssert.ok(orchestration.includes("eyes free of earlier rounds"));
  });

  it("omits all preview_* instructions when browser access is disabled", () => {
    const joined = Object.values(
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser: false, device: false }),
    )
      .map((entry) => entry.value)
      .join("\n");

    NodeAssert.ok(!joined.includes("## T3 Code browser"));
    NodeAssert.ok(!joined.includes("preview_*"));
  });
});
