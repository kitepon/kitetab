// macOS: the Swift helper drives chrome://extensions through the Accessibility API.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { OsAdapter } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));

export const macos: OsAdapter = {
  name: "macos",
  reportsLoadedId: false,
  usesManagementTab: true,
  startBrowser: null,
  helper: (operation, value, pageToken) => ({
    command: resolve(here, "../../helper/macos/.build/release/kitetab-mcp-helper"),
    args: [operation, value, ...(pageToken ? [pageToken] : [])],
  }),
};
