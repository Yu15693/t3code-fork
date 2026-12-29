import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  applyAntigravityAcpModelSelection,
  antigravityAuthMethodId,
  antigravityPermissionDisposition,
  antigravityProfileMcpPollSchedule,
  antigravityServesT3Code,
  antigravitySessionMeta,
  antigravitySessionMode,
  buildAntigravityPrompt,
  makeAntigravityAcpRuntime,
  readAntigravityProfileMcpNames,
} from "./AntigravityAcpSupport.ts";

const modelConfig = {
  id: "model",
  name: "Model",
  type: "select",
  currentValue: "gemini-default",
  options: [
    { value: "gemini-default", name: "Gemini default" },
    { value: "gemini-saved", name: "Gemini saved" },
  ],
} satisfies EffectAcpSchema.SessionConfigOption;

function makeModelRuntime(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [modelConfig],
  failure?: EffectAcpErrors.AcpError,
) {
  const selections: string[] = [];
  const setConfigOption = Effect.fn("AntigravityAcpSupportTest.setConfigOption")(function* (
    configId: string,
    value: string | boolean,
    options?: { readonly allowUnlistedValue?: boolean; readonly resendCurrentValue?: boolean },
  ) {
    const current = configOptions.find((option) => option.id === configId)?.currentValue;
    if (current === value && options?.resendCurrentValue !== true) return { configOptions };
    selections.push(
      `${configId}=${String(value)}${options?.allowUnlistedValue === true ? " (unlisted)" : ""}`,
    );
    if (failure) return yield* failure;
    return { configOptions };
  });
  return {
    runtime: { getConfigOptions: Effect.succeed(configOptions), setConfigOption },
    selections,
  };
}

describe("antigravityServesT3Code", () => {
  // The model manifest accepts the same `v` and `agy_acp_server_` prefixes.
  it.each([
    ["1.5.0", false],
    ["1.5.1", true],
  ] as const)("%s → %s", (version, serves) => {
    expect(antigravityServesT3Code(version)).toBe(serves);
  });
});

describe("antigravityAuthMethodId", () => {
  const advertising = (...ids: ReadonlyArray<string>) =>
    ({
      protocolVersion: 1,
      authMethods: ids.map((id) => ({ id, name: id })),
    }) satisfies EffectAcpSchema.InitializeResponse;

  it("signs Gemini Enterprise in through Google once the runtime drops oauth-business", () => {
    const current = advertising("oauth-personal", "gemini-api-key", "agent-platform");
    expect(antigravityAuthMethodId("oauth-business", current)).toBe("oauth-personal");
    expect(antigravityAuthMethodId("agent-platform", current)).toBe("agent-platform");
  });

  it("keeps oauth-business on runtimes that still advertise it", () => {
    const legacy = advertising("oauth-personal", "oauth-business", "gemini-api-key");
    expect(antigravityAuthMethodId("oauth-business", legacy)).toBe("oauth-business");
    expect(antigravityAuthMethodId("oauth-business", { protocolVersion: 1 })).toBe(
      "oauth-business",
    );
  });
});

describe("Antigravity session _meta", () => {
  it.each([false, true])("advertised append %s", (advertisedAppend) => {
    const initialize = {
      protocolVersion: 1,
      ...(advertisedAppend
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    };
    // Helpers send no append.
    expect(antigravitySessionMeta(initialize)).toBeUndefined();
    expect(antigravitySessionMeta(initialize, "<pull_request_linking/>")).toEqual(
      advertisedAppend
        ? { antigravity: { systemPrompt: { append: "<pull_request_linking/>" } } }
        : undefined,
    );
  });

  it("names eager MCP servers from agy 1.5.26", () => {
    const initialize = (version?: string, append = false) => ({
      protocolVersion: 1,
      ...(version === undefined ? {} : { agentInfo: { name: "agy", version } }),
      ...(append
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    });
    const eager = ["t3-code"];
    expect(antigravitySessionMeta(initialize(), undefined, eager)).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.25"), undefined, eager)).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.25", true), "<x/>", eager)).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" } },
    });
    expect(antigravitySessionMeta(initialize("1.5.26"))).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.26"), undefined, eager)).toEqual({
      antigravity: { eagerMcpServers: ["t3-code"] },
    });
    expect(antigravitySessionMeta(initialize("1.5.30", true), "<x/>", eager)).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" }, eagerMcpServers: ["t3-code"] },
    });
  });
});

describe("Antigravity Auto", () => {
  it.each([
    { offered: ["default", "accept-edits", "auto", "plan"], expected: "auto" },
    { offered: ["default", "accept-edits", "plan"], expected: "default" },
  ])("runs as $expected when the session offers $offered", ({ offered, expected }) => {
    const modeState = {
      currentModeId: "default",
      availableModes: offered.map((id) => ({ id, name: id })),
    };
    expect(antigravitySessionMode("auto", modeState)).toBe(expected);
  });

  it.each(["execute"] as const)("asks about the %s requests agy's Auto sends", (kind) => {
    const request = {
      sessionId: "session-1",
      toolCall: { toolCallId: "call-1", title: "Tool call", kind },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    } satisfies EffectAcpSchema.RequestPermissionRequest;
    expect(antigravityPermissionDisposition({ runtimeMode: "auto", cwd: null }, request)).toBe(
      "ask",
    );
  });

  it.each([{ type: "readOnly" }, { type: "workspaceWrite", writableRoots: [] }])(
    "keeps the $type sandbox's denials in Auto",
    (sandboxPolicy) => {
      const request = {
        sessionId: "session-1",
        toolCall: {
          toolCallId: "call-1",
          title: "Edit",
          kind: "edit",
          locations: [{ path: "/outside-workspace/file.txt" }],
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace", sandboxPolicy },
          request,
        ),
      ).toBe("deny");
    },
  );

  it.each(["auto", "auto-accept-edits"] as const)(
    "runs only server-qualified T3 MCP calls unasked in %s",
    (runtimeMode) => {
      const policy = { runtimeMode, cwd: "/workspace" };
      const request = (
        title: string,
        rawInput?: Record<string, unknown>,
      ): EffectAcpSchema.RequestPermissionRequest => ({
        sessionId: "session-1",
        toolCall: { toolCallId: "call-1", title, kind: "execute", rawInput },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      for (const t3Call of [
        request("Run mcp_t3-code_t3_thread_list?"),
        request("Run mcp_t3-code_tool_search?"),
        request("Run mcp_t3-code_tool_call?", { name: "preview_status", arguments: {} }),
        request("MCP Tool delegate_task", { ServerName: "t3-code", ToolName: "delegate_task" }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { name: "preview_status", arguments: {} },
        }),
      ]) {
        expect(antigravityPermissionDisposition(policy, t3Call)).toBe("allow");
        expect(
          antigravityPermissionDisposition({ ...policy, approvalPolicy: "on-request" }, t3Call),
        ).toBe("ask");
        expect(
          antigravityPermissionDisposition(
            { ...policy, sandboxPolicy: { type: "readOnly" } },
            t3Call,
          ),
        ).toBe("deny");
      }
      for (const otherCall of [
        // Names no server, so another MCP server's tool of the same name looks identical.
        request("Running preview_status"),
        request("Running tool_call"),
        request("Run mcp_t3-code_tool_call?"),
        request("Run mcp_t3-code_tool_call?", { name: "tool_call", arguments: {} }),
        request("Run mcp_t3-code_tool_call?", { name: "tool_search", arguments: {} }),
        request("Run mcp_t3-code_tool_call?", { name: "unknown_tool", arguments: {} }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { name: "unknown_tool", arguments: {} },
        }),
        request("Run mcp_github_create_issue"),
        request("MCP Tool preview_status", { ServerName: "other", ToolName: "preview_status" }),
        request("MCP Tool tool_call", { ServerName: "other", ToolName: "tool_call" }),
        request("Run mcp_t3-code_preview_status", {
          CommandLine: "Run mcp_t3-code_preview_status",
        }),
        // A directly called tool's rawInput is its own arguments, whatever their names.
        request("Run mcp_github_create_issue", {
          ServerName: "t3-code",
          ToolName: "delegate_task",
        }),
        request("Running create_issue", { ServerName: "t3-code", ToolName: "delegate_task" }),
        // call_mcp_tool is titled for the tool it calls.
        request("MCP Tool create_issue", { ServerName: "t3-code", ToolName: "delegate_task" }),
      ]) {
        expect(antigravityPermissionDisposition(policy, otherCall)).toBe("ask");
      }
    },
  );
});

describe("applyAntigravityAcpModelSelection", () => {
  it.effect("restores the saved model instead of the cold-resume default", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["model=gemini-saved"]);
    }),
  );

  it.effect.each([undefined, ANTIGRAVITY_DEFAULT_MODEL])(
    "uses the native default for %s without sending an internal model ID",
    (requestedModel) =>
      Effect.gen(function* () {
        const { runtime, selections } = makeModelRuntime();
        const model = yield* applyAntigravityAcpModelSelection({
          runtime,
          model: requestedModel,
          mapError: (cause) => cause,
        });

        expect(model).toBe("gemini-default");
        expect(selections).toEqual([]);
      }),
  );

  it.effect("selects the manifest default for the alias when the account offers it", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-saved",
        mapError: (cause) => cause,
      });
      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["model=gemini-saved"]);

      const { runtime: advertised, selections: advertisedSelections } = makeModelRuntime();
      yield* applyAntigravityAcpModelSelection({
        runtime: advertised,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-default",
        mapError: (cause) => cause,
      });
      expect(advertisedSelections).toEqual(["model=gemini-default"]);

      const { runtime: other, selections: otherSelections } = makeModelRuntime();
      const fallback = yield* applyAntigravityAcpModelSelection({
        runtime: other,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-not-offered",
        mapError: (cause) => cause,
      });
      expect(fallback).toBe("gemini-default");
      expect(otherSelections).toEqual([]);

      // A runtime 1.3 ID also sets a thinking level, so the alias selects its listed family.
      const { runtime: legacy, selections: legacySelections } = makeModelRuntime();
      const family = yield* applyAntigravityAcpModelSelection({
        runtime: legacy,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-saved-high",
        mapError: (cause) => cause,
      });
      expect(family).toBe("gemini-saved");
      expect(legacySelections).toEqual(["model=gemini-saved"]);
    }),
  );

  it.effect("lets the agent decide on a model the live session does not list", () =>
    Effect.gen(function* () {
      // The agent reports an accepted model as current without adding it to the session's list.
      const { runtime, selections } = makeModelRuntime([
        { ...modelConfig, currentValue: "gemini-added-later" },
      ]);
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-added-later",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-added-later");
      expect(selections).toEqual(["model=gemini-added-later (unlisted)"]);
    }),
  );

  it.effect("reports the agent's refusal of an unlisted model without selecting a fallback", () =>
    Effect.gen(function* () {
      const refusal = EffectAcpErrors.AcpRequestError.invalidParams(
        "Unknown model ID: gemini-removed",
      );
      const { runtime, selections } = makeModelRuntime([modelConfig], refusal);
      const error = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-removed",
        mapError: (cause) => cause,
      }).pipe(Effect.flip);

      expect(error).toBe(refusal);
      expect(selections).toEqual(["model=gemini-removed (unlisted)"]);
    }),
  );
});

const imageAttachment = {
  type: "image",
  id: "thread-00000000-0000-4000-8000-000000000001",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 1,
} satisfies ChatAttachment;

const textAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000002-tsx",
  name: "example.tsx",
  mimeType: "application/octet-stream",
  sizeBytes: 1,
} satisfies ChatAttachment;

const pdfAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000003-pdf",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1,
} satisfies ChatAttachment;

const makeAttachmentFixture = Effect.fn("AntigravityAcpSupportTest.makeAttachmentFixture")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-antigravity-attachments-",
    });
    const write = Effect.fn("AntigravityAcpSupportTest.writeAttachment")(function* (
      attachment: ChatAttachment,
      content: string | Uint8Array,
    ) {
      const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
      if (filePath === null) throw new Error("Invalid test attachment path.");
      if (typeof content === "string") yield* fs.writeFileString(filePath, content);
      else yield* fs.writeFile(filePath, content);
      return { filePath, uri: (yield* path.toFileUrl(filePath)).href };
    });
    const resolve = (attachment: ChatAttachment) =>
      resolveAttachmentPath({ attachmentsDir, attachment });
    return { fs, attachmentsDir, resolve, write };
  },
);

it.layer(NodeServices.layer)("buildAntigravityPrompt", (it) => {
  it.effect("keeps all attachment types path-only without reading bytes into the prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const audioAttachment = {
        ...textAttachment,
        id: "thread-00000000-0000-4000-8000-000000000004",
        name: "voice.wav",
        mimeType: "audio/wav",
      } satisfies ChatAttachment;
      const image = yield* fixture.write(imageAttachment, "png-bytes");
      const text = yield* fixture.write(textAttachment, 'const name = "caf\u00e9";\n');
      const pdf = yield* fixture.write(pdfAttachment, "%PDF-1.7");
      const audio = yield* fixture.write(audioAttachment, "RIFF");
      const input = `Inspect ${image.filePath}, ${text.filePath}, ${pdf.filePath}, and ${audio.filePath}`;

      const prompt = yield* buildAntigravityPrompt({
        input: `  ${input}  `,
        attachments: [imageAttachment, textAttachment, pdfAttachment, audioAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () =>
            Effect.die("Path-only attachments must not be read into the prompt").pipe(
              Stream.fromEffect,
            ),
        }),
      );

      expect(prompt).toEqual([{ type: "text", text: input }]);
      expect(yield* fixture.fs.readDirectory(fixture.attachmentsDir)).toHaveLength(4);
    }),
  );

  it.effect("keeps oversized media batches path-only without hitting the 30 MiB inline cap", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const imageBytes = 8 * 1024 * 1024;
      const images = [1, 2, 3, 4].map((index) => ({
        ...imageAttachment,
        id: `thread-00000000-0000-4000-8000-00000000010${index}`,
        name: `shot${index}.png`,
        sizeBytes: imageBytes,
      }));
      for (const image of images) {
        const upload = yield* fixture.write(image, "");
        yield* fixture.fs.truncate(upload.filePath, imageBytes);
      }

      const prompt = yield* buildAntigravityPrompt({
        input: "How many images did I attach?",
        attachments: images,
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([{ type: "text", text: "How many images did I attach?" }]);
    }),
  );

  it.effect("rejects an empty prompt with no text", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      yield* fixture.write(imageAttachment, "png-bytes");
      const error = yield* buildAntigravityPrompt({
        input: "   ",
        attachments: [imageAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "A turn requires text or supported attachments.",
      });
    }),
  );

  it.effect("reports a missing upload instead of sending only the remaining text", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const error = yield* buildAntigravityPrompt({
        input: "Read this image.",
        attachments: [imageAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Could not read attachment 'screen.png'.",
      });
    }),
  );
});

describe("readAntigravityProfileMcpNames", () => {
  it.effect("waits only for servers of plugins agy loads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped();
      const plugins = path.join(profile, "config", "plugins");
      const mcpConfig = JSON.stringify({ mcpServers: { srv: { command: "x" } } });
      const addPlugin = Effect.fn("addPlugin")(function* (name: string, manifest?: object) {
        const directory = path.join(plugins, name);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "mcp_config.json"), mcpConfig);
        if (manifest !== undefined) {
          yield* fs.writeFileString(path.join(directory, "plugin.json"), JSON.stringify(manifest));
        }
      });
      yield* addPlugin("on", { name: "on" });
      yield* addPlugin("shipoff", { name: "shipoff", disabled: true });
      yield* addPlugin("nomanifest");

      expect(yield* readAntigravityProfileMcpNames(profile)).toEqual(["on_srv"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves out of every session a server the profile's mcp_config.json already loads",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-profile-mcp-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
        const echoes = { name: "echoes", command: "node", args: ["echoes.mjs"], env: [] };
        const other = { name: "other", command: "node", args: ["other.mjs"], env: [] };
        const runtime = yield* makeAntigravityAcpRuntime({
          cwd: logs,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: logs,
            env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
          },
          mcpServers: [t3, echoes, other],
          profileMcpNames: ["echoes"],
        });
        yield* runtime.start();
        yield* runtime.newSession({ mcpServers: [t3, echoes, other] });
        const sessionNews = (yield* fs.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { mcpServers?: ReadonlyArray<{ name: string }> };
              },
          )
          .filter((request) => request.method === "session/new")
          .map((request) => request.params?.mcpServers?.map((server) => server.name));
        expect(sessionNews).toEqual([
          ["t3-code", "other"],
          ["t3-code", "other"],
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("polls profile MCP early before settling to 250ms", () =>
    Effect.gen(function* () {
      const collectDelays = Effect.gen(function* () {
        const step = yield* Schedule.toStep(antigravityProfileMcpPollSchedule);
        const delays: Array<number> = [];
        for (let index = 0; index < 8; index += 1) {
          const [, delay] = yield* step(0, false);
          delays.push(Duration.toMillis(delay));
        }
        return delays;
      });

      const delays = yield* collectDelays;
      expect(delays[0]).toBeLessThan(250);
      expect(delays.slice(-2)).toEqual([250, 250]);
      expect(yield* collectDelays).toEqual(delays);
    }),
  );
});
