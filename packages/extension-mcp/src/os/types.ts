// Contract that each OS adapter fills for the MCP server. Everything else in src/ is shared by all OSes.
export type DeveloperOperation = "load"|"reload"|"errors"|"remove";

export interface HelperInvocation { command: string; args: string[] }

export interface OsAdapter {
  name: "macos"|"windows"|"linux";
  /** True only when the helper always returns the loaded id. Otherwise an id it omits is found through chrome.management. */
  reportsLoadedId: boolean;
  /** True when the helper drives a chrome://extensions tab that the Bridge must prepare first. */
  usesManagementTab: boolean;
  helper(operation: DeveloperOperation, value: string, pageToken?: string): HelperInvocation;
  /** Starts the Chrome that carries the Bridge when KiteTab MCP owns it (Linux); null when the user runs Chrome. */
  startBrowser: (() => void)|null;
}
