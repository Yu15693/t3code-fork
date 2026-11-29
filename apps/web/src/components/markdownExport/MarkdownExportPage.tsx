import { useEffect, useLayoutEffect, useRef, useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { HostImageUrlContext } from "../chat/hostImageUrl";
import { updateClientSettings } from "../../hooks/useSettings";
import { setAppearanceMode, setTheme } from "../../hooks/useTheme";
import type { MarkdownExportPayload } from "../../markdownExportPage";
import { applyThemeColorPreview, publishedThemeDefinitions } from "../../themePalette";

const IMAGE_SETTLE_TIMEOUT_MS = 5_000;
const MERMAID_SETTLE_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 50;

function readPayload(): MarkdownExportPayload {
  const payload = typeof window === "undefined" ? undefined : window.__T3_MARKDOWN_EXPORT_PAYLOAD__;
  if (payload && typeof payload.markdown === "string") {
    return payload;
  }
  return {
    markdown: "",
    appearance: "light",
  };
}

function applyExportTheme(payload: MarkdownExportPayload): void {
  const { appearance, themeId, environmentTheme } = payload;
  if (environmentTheme) {
    const definition = publishedThemeDefinitions([environmentTheme])[0];
    if (definition) {
      const colors =
        definition.appearance === appearance
          ? definition.colors
          : (definition.variants?.[appearance] ?? definition.colors);
      applyThemeColorPreview(colors, appearance, definition.syntax, definition.css);
      return;
    }
  }
  setTheme(themeId && themeId.trim().length > 0 ? themeId : appearance);
  setAppearanceMode(appearance);
}

function makeHostImageUrl(
  hostImageBaseUrl: string | undefined,
): ((filePath: string) => string) | null {
  if (!hostImageBaseUrl) return null;
  return (filePath: string) => `${hostImageBaseUrl}?path=${encodeURIComponent(filePath)}`;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

function hasPendingSuspenseFallback(container: HTMLElement): boolean {
  return container.querySelector('pre.invisible[aria-hidden="true"]') !== null;
}

function hasPendingMermaid(container: HTMLElement): boolean {
  for (const node of container.querySelectorAll<HTMLElement>("[data-markdown-mermaid]")) {
    const hasSvg = node.querySelector("svg") !== null;
    const hasError = node.querySelector("p.text-destructive") !== null;
    if (!hasSvg && !hasError) return true;
  }
  return false;
}

function promoteLazyImages(container: HTMLElement): void {
  for (const image of container.querySelectorAll<HTMLImageElement>("img")) {
    if (image.loading === "lazy") {
      image.loading = "eager";
    }
  }
}

async function waitForImages(container: HTMLElement): Promise<void> {
  promoteLazyImages(container);
  const images = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
  if (images.length === 0) return;

  await Promise.all(
    images.map(
      (image) =>
        new Promise<void>((resolve) => {
          if (image.complete) {
            resolve();
            return;
          }
          const done = () => {
            window.clearTimeout(timer);
            image.removeEventListener("load", done);
            image.removeEventListener("error", done);
            resolve();
          };
          const timer = window.setTimeout(done, IMAGE_SETTLE_TIMEOUT_MS);
          image.addEventListener("load", done, { once: true });
          image.addEventListener("error", done, { once: true });
        }),
    ),
  );
}

async function waitForRenderReady(container: HTMLElement, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + MERMAID_SETTLE_TIMEOUT_MS;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      window.clearInterval(interval);
      resolve();
    };
    const check = () => {
      if (signal.aborted) {
        finish();
        return;
      }
      promoteLazyImages(container);
      const pendingSuspense = hasPendingSuspenseFallback(container);
      const pendingMermaid = hasPendingMermaid(container);
      if ((!pendingSuspense && !pendingMermaid) || Date.now() >= deadline) {
        finish();
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(container, { childList: true, subtree: true, attributes: true });
    const interval = window.setInterval(check, POLL_INTERVAL_MS);
    check();
  });

  if (signal.aborted) return;
  await waitForImages(container);
  if (signal.aborted) return;
  await document.fonts.ready;
  if (signal.aborted) return;
  await nextAnimationFrame();
  await nextAnimationFrame();
}

export function MarkdownExportPage() {
  const [payload] = useState(readPayload);
  const [configured, setConfigured] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const hostImageUrl = makeHostImageUrl(payload.hostImageBaseUrl);
  const footer = payload.footer?.trim() ?? "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- headless export route applies document theme, export CSS mode, and client markdown settings before signaling readiness
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.markdownExport = "true";
    applyExportTheme(payload);
    let active = true;
    void updateClientSettings({ mathRenderingEnabled: true, wordWrap: true }).finally(() => {
      if (active) setConfigured(true);
    });
    return () => {
      active = false;
      delete root.dataset.markdownExport;
    };
  }, [payload]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- signals headless Chrome once Shiki, Mermaid, images, and fonts finish rendering
  useEffect(() => {
    if (!configured) return;
    const container = rootRef.current;
    if (!container) return;
    const controller = new AbortController();
    window.__t3MarkdownExportReady = false;
    window.__t3MarkdownExportReadyPromise = waitForRenderReady(container, controller.signal).then(
      () => {
        if (!controller.signal.aborted) {
          window.__t3MarkdownExportReady = true;
        }
        return !controller.signal.aborted;
      },
    );
    return () => {
      controller.abort();
    };
  }, [configured]);

  return (
    <main
      ref={rootRef}
      data-markdown-export-root="true"
      className="min-w-0 w-full bg-background px-5 py-6 text-foreground sm:px-8 sm:py-8"
    >
      <HostImageUrlContext value={hostImageUrl}>
        <ChatMarkdown
          text={payload.markdown}
          cwd={payload.imageBaseDir}
          imageBaseDir={payload.imageBaseDir}
          lineBreaks={payload.lineBreaks ?? false}
          parseRawHtml={true}
        />
      </HostImageUrlContext>
      {footer.length > 0 ? (
        <footer
          data-markdown-export-footer="true"
          className="mt-6 border-t border-border/50 pt-3 text-right text-xs text-muted-foreground"
        >
          {footer}
        </footer>
      ) : null}
    </main>
  );
}
