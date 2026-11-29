import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as MarkdownExport from "../../../markdownExport/MarkdownExport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as MarkdownHandlers from "./handlers.ts";
import { MarkdownToolkit } from "./tools.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test-client", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const approvalThreadId = ThreadId.make("markdown-mcp-approval-thread");
const fullAccessThreadId = ThreadId.make("markdown-mcp-full-access-thread");

const makeScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-markdown-test"),
  requestNamespace: "markdown-test-session",
  thread: {
    threadId,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const makeLayer = (
  exportImage: MarkdownExport.MarkdownExport["Service"]["exportImage"] = (input) =>
    Effect.succeed({
      outputPath: input.outputPath ?? "/tmp/markdown-export-default.png",
      width: input.width ?? 728,
      contentHeight: 900,
      capturedHeight: 900,
      pixelWidth: (input.width ?? 728) * (input.scale ?? 2),
      pixelHeight: 900 * (input.scale ?? 2),
      scale: input.scale ?? 2,
      appearance: input.appearance ?? "light",
      truncated: false,
    }),
) =>
  McpHttpServer.toolkitRegistration(MarkdownToolkit, MarkdownHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.succeed(
        MarkdownExport.MarkdownExport,
        MarkdownExport.MarkdownExport.of({ exportImage }),
      ),
    ),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed({
            id,
            deletedAt: null,
            archivedAt: null,
            activeRunId: RunId.make("markdown-mcp-run"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: id === fullAccessThreadId ? "full-access" : "approval-required",
            interactionMode: "default",
          } as OrchestrationV2ThreadShell),
      }),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("markdown_to_image MCP tool", () => {
  it.effect("validates source exclusivity and parameter bounds", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (args: Record<string, unknown>, threadId = fullAccessThreadId) =>
        server
          .callTool({ name: "markdown_to_image", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(threadId)),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const neither = yield* call({});
      expect(neither.isError).toBe(true);
      expect(JSON.stringify(neither.content)).toContain("Pass exactly one of markdown or path");

      const both = yield* call({ markdown: "# Hi", path: "/tmp/doc.md" });
      expect(both.isError).toBe(true);
      expect(JSON.stringify(both.content)).toContain("Pass exactly one of markdown or path");

      const badWidth = yield* call({ markdown: "# Hi", width: 100 }).pipe(Effect.flip);
      expect(badWidth).toBeInstanceOf(McpSchema.InvalidParams);

      const badScale = yield* call({ markdown: "# Hi", scale: 5 }).pipe(Effect.flip);
      expect(badScale).toBeInstanceOf(McpSchema.InvalidParams);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "enforces full-access permission for path and outputPath while allowing inline markdown",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const call = (args: Record<string, unknown>, threadId: ThreadId) =>
          server
            .callTool({ name: "markdown_to_image", arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(threadId)),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const deniedPath = yield* call({ path: "/tmp/note.md" }, approvalThreadId);
        expect(deniedPath.isError).toBe(true);
        expect(JSON.stringify(deniedPath.content)).toContain("only full-access threads");

        const deniedOutput = yield* call(
          { markdown: "# Hello", outputPath: "/tmp/custom.png" },
          approvalThreadId,
        );
        expect(deniedOutput.isError).toBe(true);
        expect(JSON.stringify(deniedOutput.content)).toContain("only full-access threads");

        const allowedInline = yield* call(
          { markdown: "# Hello", width: 460, appearance: "dark", scale: 2, footer: "Note" },
          approvalThreadId,
        );
        expect(allowedInline.isError).toBe(false);
        expect(allowedInline.structuredContent).toEqual({
          outputPath: "/tmp/markdown-export-default.png",
          width: 460,
          contentHeight: 900,
          capturedHeight: 900,
          pixelWidth: 920,
          pixelHeight: 1800,
          scale: 2,
          appearance: "dark",
          truncated: false,
        });

        const allowedFullAccess = yield* call(
          { path: "/tmp/note.md", outputPath: "/tmp/custom.png" },
          fullAccessThreadId,
        );
        expect(allowedFullAccess.isError).toBe(false);
        expect(allowedFullAccess.structuredContent).toMatchObject({
          outputPath: "/tmp/custom.png",
          width: 728,
          scale: 2,
        });
      }).pipe(Effect.provide(makeLayer())),
  );
});
