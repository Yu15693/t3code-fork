import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as MarkdownExport from "./MarkdownExport.ts";

const layerMarkdownExport = (options?: {
  readonly executable?: string | undefined;
  readonly staticDir?: string | undefined;
}) =>
  MarkdownExport.layer.pipe(
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable:
            options?.executable === undefined
              ? Effect.die("This test has no preview browser.")
              : Effect.succeed(options.executable),
          installed: Effect.succeed(Option.fromUndefinedOr(options?.executable)),
        }),
      ),
    ),
    Layer.provideMerge(
      options?.staticDir === undefined
        ? ServerConfig.layerTest(process.cwd(), { prefix: "t3-markdown-export-" })
        : Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (current) => ({
              ...current,
              staticDir: options.staticDir,
            })),
          ).pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-markdown-export-" })),
          ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("MarkdownExport", () => {
  it("reads exact PNG dimensions from valid PNG headers and rejects invalid bytes", () => {
    const valid = new Uint8Array(24);
    valid.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    valid.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(valid.buffer);
    view.setUint32(16, 1456, false);
    view.setUint32(20, 2890, false);

    expect(MarkdownExport.readPngDimensions(valid)).toEqual({ width: 1456, height: 2890 });
    expect(MarkdownExport.readPngDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(MarkdownExport.readPngDimensions(new Uint8Array(24))).toBeNull();
  });

  it("derives readable filename slugs from paths and headings", () => {
    expect(MarkdownExport.deriveMarkdownExportSlug("# Hello World", "/tmp/Release Notes.md")).toBe(
      "release-notes",
    );
    expect(MarkdownExport.deriveMarkdownExportSlug("## Weekly Report 2026\nBody")).toBe(
      "weekly-report-2026",
    );
    expect(MarkdownExport.deriveMarkdownExportSlug("# 纯中文标题\n正文")).toBe("markdown");
  });

  it.effect("rejects invalid Markdown input paths, non-.md files, and server internal files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const markdownExport = yield* MarkdownExport.MarkdownExport;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-md-inputs-" });

      const textFile = path.join(directory, "notes.txt");
      yield* fileSystem.writeFileString(textFile, "# Not markdown ext");
      const internalFile = path.join(config.secretsDir, "leak.md");
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(internalFile, "# Secret");

      for (const candidate of [
        "relative/file.md",
        "//network-host/share/file.md",
        path.join(directory, "missing.md"),
        textFile,
        internalFile,
      ]) {
        const error = yield* markdownExport.exportImage({ path: candidate }).pipe(Effect.flip);
        expect(error, candidate).toBeInstanceOf(MarkdownExport.MarkdownExportFileError);
      }

      const oversized = path.join(directory, "huge.md");
      yield* fileSystem.writeFileString(oversized, "a".repeat(2 * 1024 * 1024 + 16));
      const tooLarge = yield* markdownExport.exportImage({ path: oversized }).pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(MarkdownExport.MarkdownExportFileTooLargeError);
    }).pipe(Effect.provide(layerMarkdownExport())),
  );

  it.effect("rejects unsafe outputPath targets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const markdownExport = yield* MarkdownExport.MarkdownExport;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-md-outputs-" });

      const existingDir = path.join(directory, "folder.png");
      yield* fileSystem.makeDirectory(existingDir);

      for (const candidate of [
        "relative/out.png",
        "//network-host/share/out.png",
        path.join(directory, "out.jpg"),
        path.join(config.secretsDir, "out.png"),
        existingDir,
      ]) {
        const error = yield* markdownExport
          .exportImage({ markdown: "# Test", outputPath: candidate })
          .pipe(Effect.flip);
        expect(error, candidate).toBeInstanceOf(MarkdownExport.MarkdownExportOutputPathError);
      }

      if (symlinksSupported) {
        const realTarget = path.join(directory, "real.png");
        const symlinkTarget = path.join(directory, "link.png");
        yield* fileSystem.writeFileString(realTarget, "");
        yield* fileSystem.symlink(realTarget, symlinkTarget);
        const error = yield* markdownExport
          .exportImage({ markdown: "# Test", outputPath: symlinkTarget })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(MarkdownExport.MarkdownExportOutputPathError);
      }
    }).pipe(Effect.provide(layerMarkdownExport())),
  );

  it.effect("fails cleanly when no built static web directory is available", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const emptyStatic = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-empty-static-" });
      const error = yield* Effect.flatMap(MarkdownExport.MarkdownExport, (markdownExport) =>
        markdownExport.exportImage({ markdown: "# Hello" }),
      ).pipe(Effect.flip, Effect.provide(layerMarkdownExport({ staticDir: emptyStatic })));
      expect(error).toBeInstanceOf(MarkdownExport.MarkdownExportStaticAppUnavailableError);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
