import type { EnvironmentTheme } from "@t3tools/contracts/server";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";

/** Headless route used by the server to render Markdown into shareable PNG images. */
export const MARKDOWN_EXPORT_PAGE_PATH = "/markdown-export";

export interface MarkdownExportPayload {
  readonly markdown: string;
  readonly appearance: ThemeAppearance;
  readonly themeId?: string | undefined;
  readonly environmentTheme?: EnvironmentTheme | undefined;
  readonly footer?: string | undefined;
  readonly imageBaseDir?: string | undefined;
  readonly hostImageBaseUrl?: string | undefined;
  readonly lineBreaks?: boolean | undefined;
}

declare global {
  interface Window {
    __T3_MARKDOWN_EXPORT_PAYLOAD__?: MarkdownExportPayload;
    __t3MarkdownExportReady?: boolean;
    __t3MarkdownExportReadyPromise?: Promise<boolean>;
  }
}

export function isMarkdownExportPage(): boolean {
  return typeof window !== "undefined" && window.location.pathname === MARKDOWN_EXPORT_PAGE_PATH;
}
