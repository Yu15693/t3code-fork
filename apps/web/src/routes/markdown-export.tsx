import { createFileRoute } from "@tanstack/react-router";

import { MarkdownExportPage } from "../components/markdownExport/MarkdownExportPage";

export const Route = createFileRoute("/markdown-export")({
  component: MarkdownExportPage,
});
