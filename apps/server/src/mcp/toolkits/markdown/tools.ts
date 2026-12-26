import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as MarkdownExport from "../../../markdownExport/MarkdownExport.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const InlineMarkdown = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MarkdownExport.MARKDOWN_EXPORT_MAX_MARKDOWN_LENGTH),
).annotate({
  description: "Inline Markdown.",
});

const MarkdownPath = Schema.String.annotate({
  description: "Absolute .md file path.",
});

const OutputPath = Schema.String.annotate({
  description: "Absolute .png output path. Omit to save in T3's export folder.",
});

const MarkdownToImageTool = Tool.make(MarkdownExport.MARKDOWN_EXPORT_TOOL_NAME, {
  description:
    "Render Markdown to a PNG image using T3 Code's Markdown renderer (GFM, tables, code highlighting, math, Mermaid) and save it to disk. Pass exactly one of markdown or path.",
  parameters: Schema.Struct({
    markdown: Schema.optional(InlineMarkdown),
    path: Schema.optional(MarkdownPath),
    outputPath: Schema.optional(OutputPath),
    width: Schema.optional(
      Schema.Int.check(
        Schema.isBetween({
          minimum: MarkdownExport.MARKDOWN_EXPORT_MIN_WIDTH,
          maximum: MarkdownExport.MARKDOWN_EXPORT_MAX_WIDTH,
        }),
      ).annotate({
        description: `CSS pixels, ${MarkdownExport.MARKDOWN_EXPORT_MIN_WIDTH} to ${MarkdownExport.MARKDOWN_EXPORT_MAX_WIDTH}. Default ${MarkdownExport.MARKDOWN_EXPORT_DEFAULT_WIDTH} (use ~460 for mobile).`,
      }),
    ),
    appearance: Schema.optional(
      Schema.Literals(["light", "dark"]).annotate({
        description: "Color mode. Defaults to the environment appearance or light.",
      }),
    ),
    scale: Schema.optional(
      Schema.Int.check(
        Schema.isBetween({
          minimum: MarkdownExport.MARKDOWN_EXPORT_MIN_SCALE,
          maximum: MarkdownExport.MARKDOWN_EXPORT_MAX_SCALE,
        }),
      ).annotate({
        description: `Device scale factor, ${MarkdownExport.MARKDOWN_EXPORT_MIN_SCALE} to ${MarkdownExport.MARKDOWN_EXPORT_MAX_SCALE}. Default ${MarkdownExport.MARKDOWN_EXPORT_DEFAULT_SCALE}.`,
      }),
    ),
    footer: Schema.optional(
      Schema.String.check(
        Schema.isMaxLength(MarkdownExport.MARKDOWN_EXPORT_MAX_FOOTER_LENGTH),
      ).annotate({
        description: "Optional subtle footer note.",
      }),
    ),
  }),
  success: Schema.Struct({
    outputPath: Schema.String,
    width: Schema.Int,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    pixelWidth: Schema.Int,
    pixelHeight: Schema.Int,
    scale: Schema.Int,
    appearance: Schema.Literals(["light", "dark"]),
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    MarkdownExport.MarkdownExport,
  ],
})
  .annotate(Tool.Title, "Export Markdown as image")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const MarkdownToolkit = Toolkit.make(MarkdownToImageTool);
