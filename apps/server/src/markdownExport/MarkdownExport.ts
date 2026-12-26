// oxlint-disable effecttsgo/node-builtin-import -- symlink guard on output paths needs lstat, which Effect's FileSystem does not expose without following links.
import * as NodeFSP from "node:fs/promises";

import type { EnvironmentTheme } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Mime from "effect/http/Mime";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { openMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentThemeModule from "../environmentTheme.ts";
import * as HeadlessChrome from "../htmlRender/headlessChrome.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export const MARKDOWN_EXPORT_TOOL_NAME = "markdown_to_image";
const MARKDOWN_EXPORT_ROUTE_PATH = "/markdown-export";
export const MARKDOWN_EXPORT_DEFAULT_WIDTH = 728;
export const MARKDOWN_EXPORT_MIN_WIDTH = 240;
export const MARKDOWN_EXPORT_MAX_WIDTH = 1_600;
export const MARKDOWN_EXPORT_DEFAULT_SCALE = 2;
export const MARKDOWN_EXPORT_MIN_SCALE = 1;
export const MARKDOWN_EXPORT_MAX_SCALE = 3;
const MARKDOWN_EXPORT_MAX_CAPTURE_HEIGHT = 12_000;
export const MARKDOWN_EXPORT_MAX_MARKDOWN_LENGTH = 512_000;
export const MARKDOWN_EXPORT_MAX_FOOTER_LENGTH = 200;

const MIB = 1024 * 1024;
const MAX_MARKDOWN_FILE_BYTES = 2 * MIB;
const MAX_LOCAL_IMAGE_BYTES = 10 * MIB;
const MAX_TOTAL_LOCAL_IMAGE_BYTES = 25 * MIB;
const MAX_CONCURRENT_BROWSERS = 2;
const MAX_SLUG_LENGTH = 40;
const LOCAL_IMAGE_ROUTE_PATH = "/__t3_local_image";
const MARKDOWN_FILE_EXTENSION = /\.(?:md|markdown)$/i;
const PNG_FILE_EXTENSION = /\.png$/i;
const formatMib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

export class MarkdownExportFileError extends Schema.TaggedError<MarkdownExportFileError>()(
  "MarkdownExportFileError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.path} is not a readable Markdown file. Pass an absolute path to a regular .md file, or pass markdown instead.`;
  }
}

export class MarkdownExportFileTooLargeError extends Schema.TaggedError<MarkdownExportFileTooLargeError>()(
  "MarkdownExportFileTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; a Markdown file must be at most ${formatMib(MAX_MARKDOWN_FILE_BYTES)}.`;
  }
}

export class MarkdownExportOutputPathError extends Schema.TaggedError<MarkdownExportOutputPathError>()(
  "MarkdownExportOutputPathError",
  { path: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Cannot write image to ${this.path}: ${this.reason}`;
  }
}

export class MarkdownExportStaticAppUnavailableError extends Schema.TaggedError<MarkdownExportStaticAppUnavailableError>()(
  "MarkdownExportStaticAppUnavailableError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Markdown image export requires the built web renderer: ${this.detail}`;
  }
}

export class MarkdownExportWriteError extends Schema.TaggedError<MarkdownExportWriteError>()(
  "MarkdownExportWriteError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save the exported PNG to ${this.path}.`;
  }
}

export type MarkdownExportSource = { readonly markdown: string } | { readonly path: string };

export interface MarkdownExportResult {
  readonly outputPath: string;
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly scale: number;
  readonly appearance: ThemeAppearance;
  readonly truncated: boolean;
}

export type MarkdownExportError =
  | MarkdownExportFileError
  | MarkdownExportFileTooLargeError
  | MarkdownExportOutputPathError
  | MarkdownExportStaticAppUnavailableError
  | MarkdownExportWriteError
  | PreviewBrowser.PreviewBrowserInstallError
  | PreviewBrowser.PreviewBrowserInstallingError
  | PreviewBrowser.PreviewBrowserUnsupportedError
  | PreviewBrowserHost.PreviewBrowserHostError
  | HeadlessChrome.HtmlRenderBrowserError;

export class MarkdownExport extends Context.Service<
  MarkdownExport,
  {
    readonly exportImage: (
      input: MarkdownExportSource & {
        readonly outputPath?: string | undefined;
        readonly width?: number | undefined;
        readonly appearance?: ThemeAppearance | undefined;
        readonly scale?: number | undefined;
        readonly footer?: string | undefined;
        readonly maxCaptureHeight?: number | undefined;
      },
    ) => Effect.Effect<MarkdownExportResult, MarkdownExportError>;
  }
>()("t3/markdownExport/MarkdownExport") {}

const IMAGE_MIME_BY_HEADER = (bytes: Uint8Array): string | null => {
  if (bytes.byteLength >= 8) {
    const head = String.fromCharCode(...bytes.subarray(0, 12));
    if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
    if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
    if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
    if (head.startsWith("\0\0\x01\0")) return "image/x-icon";
    if (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") return "image/bmp";
    if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
    if (/^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))) return "image/avif";
  }
  const text = new TextDecoder().decode(bytes.subarray(0, 4096)).trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!doctype[^>]*>\s*)*<svg[\s/>]/i.test(text)) {
    return "image/svg+xml";
  }
  return null;
};

export function readPngDimensions(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

export function deriveMarkdownExportSlug(markdown: string, sourcePath?: string): string {
  const fromPath =
    sourcePath === undefined
      ? undefined
      : sourcePath.split(/[\\/]/).at(-1)?.replace(MARKDOWN_FILE_EXTENSION, "");
  const fromHeading = /^\s*#{1,6}\s+(.+?)\s*#*$/m.exec(markdown)?.[1];
  const candidate = (fromPath ?? fromHeading ?? "markdown")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return candidate || "markdown";
}

const staticContentType = (filePath: string): string => {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  return Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
};

const READY_EXPRESSION = `(() => {
  const deadline = Date.now() + 20_000;
  return new Promise((resolve) => {
    const poll = () => {
      if (window.__t3MarkdownExportReady === true) {
        resolve(true);
        return;
      }
      if (window.__t3MarkdownExportReadyPromise) {
        window.__t3MarkdownExportReadyPromise.then(() => resolve(true), () => resolve(false));
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(poll, 30);
    };
    poll();
  });
})()`;

const MEASURE_EXPRESSION = `(() => {
  const root = document.querySelector('[data-markdown-export-root="true"]') ?? document.documentElement;
  const rect = root.getBoundingClientRect();
  return Math.max(root.scrollHeight, rect.height);
})()`;

interface ExportBootstrapPayload {
  readonly markdown: string;
  readonly appearance: ThemeAppearance;
  readonly themeId?: string | undefined;
  readonly environmentTheme?: EnvironmentTheme | undefined;
  readonly footer?: string | undefined;
  readonly imageBaseDir?: string | undefined;
  readonly hostImageBaseUrl: string;
  readonly lineBreaks: boolean;
}

const buildInitScript = (payload: ExportBootstrapPayload): string => {
  const serialized = JSON.stringify(payload).replaceAll("<", "\\u003c");
  const initialTheme =
    payload.environmentTheme === undefined && payload.themeId
      ? payload.themeId
      : payload.appearance;
  return [
    `window.__T3_MARKDOWN_EXPORT_PAYLOAD__ = ${serialized};`,
    "try {",
    `  window.localStorage.setItem("t3code:theme", ${JSON.stringify(initialTheme)});`,
    `  window.localStorage.setItem("t3code:theme-appearance-mode", ${JSON.stringify(payload.appearance)});`,
    '  window.localStorage.setItem("t3code:theme-follow-system", "false");',
    "} catch {}",
  ].join("\n");
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const random = yield* SecureRandom.SecureRandom;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const environmentThemes = yield* Effect.serviceOption(
    EnvironmentThemeModule.EnvironmentThemeService,
  );
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const browsers = yield* Semaphore.make(MAX_CONCURRENT_BROWSERS);
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);

  const launching = <A>(
    executable: string,
    run: (noSandbox: boolean) => Effect.Effect<A, HeadlessChrome.HtmlRenderBrowserError>,
  ) =>
    browsers.withPermits(1)(
      run(noSandbox).pipe(
        Effect.catchTags({
          HtmlRenderBrowserError: (error) =>
            error.output === undefined
              ? Effect.fail(error)
              : PreviewBrowserHost.diagnoseLaunchFailure({
                  executable,
                  setupCommand,
                  output: error.output,
                }).pipe(
                  Effect.provideContext(services),
                  Effect.flatMap((hostError) => Effect.fail(hostError ?? error)),
                ),
        }),
      ),
    );

  const readMarkdownFile = Effect.fn("MarkdownExport.readMarkdownFile")(function* (
    filePath: string,
  ) {
    const unreadable = new MarkdownExportFileError({ path: filePath });
    if (!path.isAbsolute(filePath) || isNetworkPath(filePath)) return yield* unreadable;
    const realPath = yield* fileSystem
      .realPath(filePath)
      .pipe(Effect.mapError((cause) => new MarkdownExportFileError({ path: filePath, cause })));
    if (!MARKDOWN_FILE_EXTENSION.test(realPath) || (yield* isServerInternalPath(realPath))) {
      return yield* unreadable;
    }
    const markdown = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openMediaFile(realPath).pipe(
          Effect.mapError((cause) => new MarkdownExportFileError({ path: filePath, cause })),
        );
        if (file === null || file.info.nlink !== 1n) return yield* unreadable;
        if (file.info.size > BigInt(MAX_MARKDOWN_FILE_BYTES)) {
          return yield* new MarkdownExportFileTooLargeError({
            path: filePath,
            sizeBytes: Number(file.info.size),
          });
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const buffer = Buffer.alloc(Number(file.info.size));
            let filled = 0;
            while (filled < buffer.length) {
              const { bytesRead } = await file.handle.read(buffer, filled, buffer.length - filled);
              if (bytesRead === 0) break;
              filled += bytesRead;
            }
            return buffer.toString("utf8", 0, filled);
          },
          catch: (cause) => new MarkdownExportFileError({ path: filePath, cause }),
        });
      }),
    );
    return { markdown, imageBaseDir: path.dirname(realPath), sourcePath: realPath };
  });

  const resolveThemeContext = Effect.fn("MarkdownExport.resolveThemeContext")(function* (
    requestedAppearance: ThemeAppearance | undefined,
  ) {
    const settings = Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const defaultAppearance = settings?.defaultAppearance;
    const appearance: ThemeAppearance =
      requestedAppearance ??
      (defaultAppearance === "light" || defaultAppearance === "dark" ? defaultAppearance : "light");
    const rawThemeId = settings?.defaultTheme?.trim();
    const themeId =
      rawThemeId && rawThemeId !== "light" && rawThemeId !== "dark" && rawThemeId !== "system"
        ? rawThemeId
        : undefined;
    const environmentTheme =
      themeId !== undefined && Option.isSome(environmentThemes)
        ? (yield* environmentThemes.value.current.pipe(Effect.orElseSucceed(() => []))).find(
            (candidate) => candidate.id === themeId,
          )
        : undefined;
    return { appearance, themeId, environmentTheme };
  });

  const resolveStaticRoot = Effect.fn("MarkdownExport.resolveStaticRoot")(function* () {
    const staticDir =
      config.staticDir ??
      (yield* ServerConfig.resolveStaticDir().pipe(Effect.provideContext(services)));
    if (!staticDir) {
      return yield* new MarkdownExportStaticAppUnavailableError({
        detail: "no built web directory was found (build apps/web first).",
      });
    }
    const indexPath = path.join(staticDir, "index.html");
    const hasIndex = yield* fileSystem.exists(indexPath).pipe(Effect.orElseSucceed(() => false));
    if (!hasIndex) {
      return yield* new MarkdownExportStaticAppUnavailableError({
        detail: `missing index.html in ${staticDir}.`,
      });
    }
    return path.resolve(staticDir);
  });

  const validateOutputPath = Effect.fn("MarkdownExport.validateOutputPath")(function* (
    rawOutputPath: string,
  ) {
    if (!path.isAbsolute(rawOutputPath) || isNetworkPath(rawOutputPath)) {
      return yield* new MarkdownExportOutputPathError({
        path: rawOutputPath,
        reason: "outputPath must be a local absolute path.",
      });
    }
    if (!PNG_FILE_EXTENSION.test(rawOutputPath)) {
      return yield* new MarkdownExportOutputPathError({
        path: rawOutputPath,
        reason: "outputPath must end with .png.",
      });
    }
    const resolved = path.resolve(rawOutputPath);
    if (yield* isServerInternalPath(resolved)) {
      return yield* new MarkdownExportOutputPathError({
        path: rawOutputPath,
        reason: "outputPath cannot point inside T3 Code internal state.",
      });
    }
    // Walk up to the nearest existing ancestor so symlinked parent directories cannot escape into internal state.
    let probe = path.dirname(resolved);
    for (;;) {
      const exists = yield* fileSystem.exists(probe).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const realAncestor = yield* fileSystem
          .realPath(probe)
          .pipe(Effect.orElseSucceed(() => probe));
        const projected = path.join(realAncestor, path.relative(probe, resolved));
        if (yield* isServerInternalPath(projected)) {
          return yield* new MarkdownExportOutputPathError({
            path: rawOutputPath,
            reason: "outputPath resolves inside T3 Code internal state.",
          });
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const existing = yield* Effect.promise(() =>
      NodeFSP.lstat(resolved).then(
        (stat) => stat,
        () => null,
      ),
    );
    if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
      return yield* new MarkdownExportOutputPathError({
        path: rawOutputPath,
        reason: "existing target must be a regular file, not a directory or symlink.",
      });
    }
    return resolved;
  });

  const resolveDestinationPath = Effect.fn("MarkdownExport.resolveDestinationPath")(function* (
    requestedOutputPath: string | undefined,
    markdown: string,
    sourcePath: string | undefined,
  ) {
    if (requestedOutputPath !== undefined) {
      return yield* validateOutputPath(requestedOutputPath);
    }
    const millis = yield* Clock.currentTimeMillis;
    const unique = (yield* random.uuidV4()).slice(0, 8);
    const slug = deriveMarkdownExportSlug(markdown, sourcePath);
    const fileName = `markdown-export-${slug}-${millis.toString(36)}-${unique}.png`;
    return path.join(config.browserArtifactsDir, fileName);
  });

  const makeRequestHandler = (staticRoot: string): HeadlessChrome.PageRequestHandler => {
    let totalImageBytes = 0;

    const readLocalImage = Effect.fn("MarkdownExport.readLocalImage")(function* (
      requestedPath: string,
    ): Effect.fn.Return<HeadlessChrome.StaticAssetResponse | null> {
      if (!path.isAbsolute(requestedPath) || isNetworkPath(requestedPath)) return null;
      const realPath = yield* fileSystem
        .realPath(requestedPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (realPath === null || (yield* isServerInternalPath(realPath))) return null;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* openMediaFile(realPath).pipe(Effect.orElseSucceed(() => null));
          if (file === null || file.info.nlink !== 1n) return null;
          if (file.info.size <= 0n || file.info.size > BigInt(MAX_LOCAL_IMAGE_BYTES)) return null;
          const size = Number(file.info.size);
          if (totalImageBytes + size > MAX_TOTAL_LOCAL_IMAGE_BYTES) return null;
          const bytes = yield* Effect.tryPromise({
            try: async () => {
              const buffer = Buffer.alloc(size);
              let filled = 0;
              while (filled < buffer.length) {
                const { bytesRead } = await file.handle.read(
                  buffer,
                  filled,
                  buffer.length - filled,
                );
                if (bytesRead === 0) break;
                filled += bytesRead;
              }
              return new Uint8Array(buffer.buffer, buffer.byteOffset, filled);
            },
            catch: () => null,
          }).pipe(Effect.orElseSucceed(() => null));
          if (bytes === null) return null;
          const contentType = IMAGE_MIME_BY_HEADER(bytes);
          if (contentType === null) return null;
          totalImageBytes += bytes.byteLength;
          return {
            statusCode: 200,
            contentType,
            body: bytes,
          } satisfies HeadlessChrome.StaticAssetResponse;
        }),
      );
    });

    const readStaticFile = Effect.fn("MarkdownExport.readStaticFile")(function* (
      pathname: string,
    ): Effect.fn.Return<HeadlessChrome.StaticAssetResponse | null> {
      const requestPath = pathname === "/" ? "/index.html" : pathname;
      const rawRelative = requestPath.replace(/^[/\\]+/, "");
      if (rawRelative.startsWith("..") || rawRelative.includes("\0")) return null;
      const normalized = path.normalize(rawRelative).replace(/^[/\\]+/, "");
      if (normalized.length === 0 || normalized.startsWith("..")) return null;
      let filePath = path.resolve(staticRoot, normalized);
      if (!isWithinRoot(path, filePath, staticRoot)) return null;
      const hasExtension = path.extname(filePath).length > 0;
      if (!hasExtension) {
        filePath = path.resolve(staticRoot, "index.html");
      }
      const exists = yield* fileSystem.stat(filePath).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!exists) {
        if (hasExtension) return null;
        filePath = path.resolve(staticRoot, "index.html");
      }
      const bytes = yield* fileSystem.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
      if (bytes === null) return null;
      return {
        statusCode: 200,
        contentType: staticContentType(filePath),
        body: bytes,
      };
    });

    return (url: URL) =>
      url.pathname === LOCAL_IMAGE_ROUTE_PATH
        ? (() => {
            const requestedPath = url.searchParams.get("path");
            return requestedPath ? readLocalImage(requestedPath) : Effect.succeed(null);
          })()
        : readStaticFile(url.pathname);
  };

  const exportImage = Effect.fn("MarkdownExport.exportImage")(function* (
    input: MarkdownExportSource & {
      readonly outputPath?: string | undefined;
      readonly width?: number | undefined;
      readonly appearance?: ThemeAppearance | undefined;
      readonly scale?: number | undefined;
      readonly footer?: string | undefined;
      readonly maxCaptureHeight?: number | undefined;
    },
  ) {
    const width = Math.min(
      MARKDOWN_EXPORT_MAX_WIDTH,
      Math.max(MARKDOWN_EXPORT_MIN_WIDTH, Math.round(input.width ?? MARKDOWN_EXPORT_DEFAULT_WIDTH)),
    );
    const scale = Math.min(
      MARKDOWN_EXPORT_MAX_SCALE,
      Math.max(MARKDOWN_EXPORT_MIN_SCALE, Math.round(input.scale ?? MARKDOWN_EXPORT_DEFAULT_SCALE)),
    );
    const maxCaptureHeight = Math.max(
      1,
      Math.round(input.maxCaptureHeight ?? MARKDOWN_EXPORT_MAX_CAPTURE_HEIGHT),
    );
    const source =
      "path" in input
        ? yield* readMarkdownFile(input.path)
        : { markdown: input.markdown, imageBaseDir: undefined, sourcePath: undefined };
    const destinationPath = yield* resolveDestinationPath(
      input.outputPath,
      source.markdown,
      source.sourcePath,
    );
    const staticRoot = yield* resolveStaticRoot();
    const { appearance, themeId, environmentTheme } = yield* resolveThemeContext(input.appearance);
    const executable = yield* previewBrowser.executable;
    const footer = input.footer?.trim();
    const initScript = buildInitScript({
      markdown: source.markdown,
      appearance,
      ...(themeId === undefined ? {} : { themeId }),
      ...(environmentTheme === undefined ? {} : { environmentTheme }),
      ...(footer && footer.length > 0 ? { footer } : {}),
      ...(source.imageBaseDir === undefined ? {} : { imageBaseDir: source.imageBaseDir }),
      hostImageBaseUrl: `${HeadlessChrome.PAGE_ORIGIN}${LOCAL_IMAGE_ROUTE_PATH}`,
      lineBreaks: false,
    });

    const screenshot = yield* launching(executable, (noSandbox) =>
      HeadlessChrome.captureStaticAppScreenshot({
        executable,
        noSandbox,
        routePath: MARKDOWN_EXPORT_ROUTE_PATH,
        width,
        appearance,
        deviceScaleFactor: scale,
        maxCaptureHeight,
        initScript,
        readyExpression: READY_EXPRESSION,
        measureExpression: MEASURE_EXPRESSION,
        requestHandler: makeRequestHandler(staticRoot),
      }).pipe(Effect.provideContext(services)),
    );

    const pngBytes = new Uint8Array(Buffer.from(screenshot.png, "base64"));
    const dimensions = readPngDimensions(pngBytes);
    yield* fileSystem.makeDirectory(path.dirname(destinationPath), { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFile(destinationPath, pngBytes)),
      Effect.mapError((cause) => new MarkdownExportWriteError({ path: destinationPath, cause })),
    );

    return {
      outputPath: destinationPath,
      width,
      contentHeight: screenshot.contentHeight,
      capturedHeight: screenshot.capturedHeight,
      pixelWidth: dimensions?.width ?? width * scale,
      pixelHeight: dimensions?.height ?? screenshot.capturedHeight * scale,
      scale,
      appearance,
      truncated: screenshot.contentHeight > maxCaptureHeight,
    } satisfies MarkdownExportResult;
  });

  return MarkdownExport.of({ exportImage });
});

export const layer = Layer.effect(MarkdownExport, make);
