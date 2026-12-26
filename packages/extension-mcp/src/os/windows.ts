// Windows: the PowerShell 7 helper drives chrome://extensions through UI Automation.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { pwshProgram } from "../../scripts/lib/windows-programs.mjs";
import type { OsAdapter } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));

export const windows: OsAdapter = {
  name: "windows",
  // The Windows helper cannot read the new id; the server takes the one new development extension instead.
  reportsLoadedId: false,
  usesManagementTab: true,
  startBrowser: null,
  helper: (operation, value, pageToken) => ({
    command: pwshProgram(),
    args: ["-NoProfile","-ExecutionPolicy","Bypass","-File",resolve(here, "../../helper/windows/kitetab-mcp-helper.ps1"),
      "-Operation",operation,"-PageToken",pageToken ?? "", ...(operation === "load" ? ["-Path", value] : ["-ExtensionId", value])],
  }),
};
