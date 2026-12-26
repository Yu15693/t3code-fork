import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as MarkdownExport from "../../../markdownExport/MarkdownExport.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { MarkdownToolkit } from "./tools.ts";

const INVALID_REQUEST_ERRORS = new Set([
  "MarkdownExportFileError",
  "MarkdownExportFileTooLargeError",
  "MarkdownExportOutputPathError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: INVALID_REQUEST_ERRORS.has(error._tag) ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const markdownSource = Effect.fn("MarkdownToolkit.markdownSource")(function* (input: {
  readonly markdown?: string | undefined;
  readonly path?: string | undefined;
  readonly outputPath?: string | undefined;
}) {
  const hasMarkdown = input.markdown !== undefined;
  const hasPath = input.path !== undefined;
  if (hasMarkdown === hasPath) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of markdown or path.",
    });
  }
  if (hasPath || input.outputPath !== undefined) {
    const { limits } = yield* loadCaller();
    if (limits.runtimeMode !== "full-access") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: hasPath
          ? "Pass markdown instead of path: only full-access threads may pass a path."
          : "Omit outputPath: only full-access threads may choose an arbitrary outputPath.",
      });
    }
  }
  return input.path !== undefined
    ? ({ path: input.path } satisfies MarkdownExport.MarkdownExportSource)
    : ({ markdown: input.markdown! } satisfies MarkdownExport.MarkdownExportSource);
});

const handlers = {
  markdown_to_image: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const markdownExport = yield* MarkdownExport.MarkdownExport;
      const source = yield* markdownSource(input);
      return yield* markdownExport
        .exportImage({
          ...source,
          outputPath: input.outputPath,
          width: input.width,
          appearance: input.appearance,
          scale: input.scale,
          footer: input.footer,
        })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MarkdownToolkit.tools>;

export const layer = McpToolAccess.toLayer(MarkdownToolkit, handlers);
