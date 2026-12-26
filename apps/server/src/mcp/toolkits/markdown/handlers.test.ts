import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThread, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as MarkdownExport from "../../../markdownExport/MarkdownExport.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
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

const now = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
const approvalThreadId = ThreadId.make("markdown-mcp-approval-thread");
const fullAccessThreadId = ThreadId.make("markdown-mcp-full-access-thread");

const decodeAppThread = Schema.decodeSync(OrchestrationV2AppThread);
const decodeRun = Schema.decodeSync(OrchestrationV2Run);

const makeThread = (id: ThreadId, runtimeMode: "approval-required" | "full-access") =>
  decodeAppThread({
    id,
    projectId: "markdown-mcp-project",
    title: `Thread ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });

const makeActiveRun = (id: ThreadId) =>
  decodeRun({
    id: `run:${id}`,
    threadId: id,
    ordinal: 1,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: `message:${id}`,
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });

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
) => {
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "markdown-mcp-handlers" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );
  const layerSeedThreads = Layer.effectDiscard(
    Effect.gen(function* () {
      const eventSink = yield* EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("markdown-mcp-create-approval"),
            type: "thread.created",
            threadId: approvalThreadId,
            occurredAt: now,
            payload: makeThread(approvalThreadId, "approval-required"),
          },
          {
            id: EventId.make("markdown-mcp-run-approval"),
            type: "run.created",
            threadId: approvalThreadId,
            occurredAt: now,
            payload: makeActiveRun(approvalThreadId),
          },
          {
            id: EventId.make("markdown-mcp-create-full-access"),
            type: "thread.created",
            threadId: fullAccessThreadId,
            occurredAt: now,
            payload: makeThread(fullAccessThreadId, "full-access"),
          },
          {
            id: EventId.make("markdown-mcp-run-full-access"),
            type: "run.created",
            threadId: fullAccessThreadId,
            occurredAt: now,
            payload: makeActiveRun(fullAccessThreadId),
          },
        ],
      });
    }),
  ).pipe(Layer.provide(layerRuntime));

  const layerThreads = ThreadManagement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRuntime,
        layerSeedThreads,
        CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ServerSettings.layerTest({}),
      ),
    ),
  );

  return McpHttpServer.toolkitRegistration(MarkdownToolkit, MarkdownHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.succeed(
        MarkdownExport.MarkdownExport,
        MarkdownExport.MarkdownExport.of({ exportImage }),
      ),
    ),
    Layer.provide(layerThreads),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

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
