import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ChromeBridgeClient } from "./bridge.js";
import { helper } from "./helper.js";
import { currentOs } from "./os/index.js";

const bridge = new ChromeBridgeClient();
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
const server = new McpServer({ name: "kitetab-mcp", version });
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
const proxy = (name: string, description: string, schema: Record<string, z.ZodTypeAny>, method = name) =>
  server.tool(name, description, schema, async args => text(await bridge.call(method, args)));
const bridgeSession=async()=>{
  let status=await bridge.call("host.status");
  // On Linux the Bridge lives in KiteTab MCP's own development Chrome; start it when it is closed.
  const start=currentOs().startBrowser;
  if(start&&status&&typeof status==="object"&&"bridgeCount" in status&&status.bridgeCount===0){
    start();
    for(let i=0;i<150&&(status as {bridgeCount?:number}).bridgeCount===0;i++){
      await new Promise(resolve=>setTimeout(resolve,200));
      status=await bridge.call("host.status");
    }
  }
  if(!status||typeof status!=="object"||!("connected" in status)||status.connected!==true||
     !("bridgeSession" in status)||typeof status.bridgeSession!=="string"){
    throw new Error("A unique KiteTab MCP Bridge profile is required for developer operations");
  }
  return status.bridgeSession;
};
// macOS and Windows helpers act on a management tab that the Bridge opens and focuses first.
const preparedPage=async(session:string)=>{
  if(!currentOs().usesManagementTab) return undefined;
  const prepared=await bridge.call("extensions.preparePage");
  if(!prepared||typeof prepared!=="object"||!("token" in prepared)||
     typeof prepared.token!=="string"||!("tabId" in prepared)||typeof prepared.tabId!=="number"){
    throw new Error("Chrome did not return a prepared extension management tab");
  }
  if(await bridgeSession()!==session) throw new Error("KiteTab MCP Bridge profile changed before the developer operation");
  return prepared.token;
};
const developerOperation=async(operation:"reload"|"errors"|"remove",id:string)=>{
  const session=await bridgeSession();
  const token=await preparedPage(session);
  const action=await helper(operation,id,token);
  if(await bridgeSession()!==session) throw new Error("KiteTab MCP Bridge profile changed during the developer operation");
  return {action,session};
};

server.tool("chrome_status", "Check whether KiteTab MCP Host and the Chrome extension are connected.", {}, async () => text(await bridge.status()));
proxy("tabs_list", "List Chrome tabs and their ids, URLs, titles and active state.", {}, "tabs.list");
proxy("tab_activate", "Activate a Chrome tab by id.", { tabId: z.number().int() }, "tabs.activate");
proxy("tab_open", "Open a new HTTP(S) or about:blank tab in the connected Chrome profile (background by default).", { url: z.string().min(1), active: z.boolean().optional() }, "tabs.open");
proxy("tab_close", "Close an HTTP(S) or about:blank Chrome tab by id.", { tabId: z.number().int() }, "tabs.close");
proxy("page_navigate", "Navigate an existing HTTP(S) or about:blank tab to an HTTP(S) URL via CDP. Returns loadState: complete, timeout (after 5 s; the page may be partial) or not-waited.", { tabId: z.number().int(), url: z.string().url(), waitUntilComplete: z.boolean().optional() }, "page.navigate");
proxy("page_snapshot", "Read a structured DOM/interactive snapshot of an HTTP(S) tab in an isolated world (password values redacted).", { tabId: z.number().int(), maxTextLength: z.number().int().min(200).max(50000).optional(), maxInteractive: z.number().int().min(1).max(200).optional() }, "page.snapshot");
proxy("page_interact", "Perform trusted CDP click, type, press, or scroll actions on an HTTP(S) tab. press accepts Backspace, Tab, Enter, Escape, Space, PageUp, PageDown, End, Home, arrow keys, Insert, Delete, F1-F12 or one printable character; no modifiers.", {
  tabId: z.number().int(),
  action: z.enum(["click", "type", "press", "scroll"]),
  selector: z.string().min(1).optional(),
  text: z.string().optional(),
  key: z.string().min(1).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  clear: z.boolean().optional(),
}, "page.interact");
server.tool("page_screenshot", "Capture a JPEG, PNG, or WebP screenshot of an HTTP(S) tab via CDP.", {
  tabId: z.number().int(),
  format: z.enum(["jpeg", "png", "webp"]).optional(),
  quality: z.number().int().min(1).max(100).optional(),
  fullPage: z.boolean().optional(),
}, async args => {
  const shot = await bridge.call("page.screenshot", args) as { tabId?: number; mime?: string; base64?: unknown };
  if (typeof shot?.base64 !== "string" || !shot.base64 || !shot.mime) throw new Error("Chrome returned no screenshot image");
  return { content: [{ type: "image" as const, data: shot.base64, mimeType: shot.mime }, ...text({ tabId: shot.tabId }).content] };
});
proxy("devtools_attach", "Attach Chrome DevTools Protocol to a tab and start collecting Console, Log and Network events.", { tabId: z.number().int() }, "devtools.attach");
proxy("devtools_detach", "Detach Chrome DevTools Protocol from a tab.", { tabId: z.number().int() }, "devtools.detach");
// Optional paging shared by the record-reading tools.
const page = { after: z.string().min(1).optional(), limit: z.number().int().min(1).max(2000).optional() };
const PAGED = " Returns every entry as an array when it fits in 4 MiB and nothing was lost. Otherwise, and with after and/or limit, returns an oldest-first page {entries, next, gap}: pass next as after to continue; gap:true means some entries were lost before they were read. An entry too large on its own is shortened and marked truncated:true.";
proxy("console_read", "Read captured console/log entries for a tab. Each tab keeps the latest 2,000 entries." + PAGED + " clear cannot be combined with after or limit; if a clear:true reply is a page, call clear:true again for the rest.", { tabId: z.number().int(), clear: z.boolean().optional(), ...page }, "devtools.consoleRead");
proxy("network_read", "Read captured HTTP/WebSocket/EventSource activity. Cookie, authorization, and cookie-value fields are redacted before leaving Chrome. limit returns the most recent N raw events. Each tab keeps the latest 2,000 events.", { tabId: z.number().int(), clear: z.boolean().optional(), limit: z.number().int().min(1).max(1000).optional() }, "devtools.networkRead");
proxy("network_requests", "List HTTP requests observed since DevTools attach, summarized by request id, URL, method, status and failure state. data: URLs are shortened." + PAGED + " A request is returned again when its status or failure arrives.", { tabId:z.number().int(), ...page }, "network.requests");
proxy("network_failures", "List only failed HTTP requests or responses with status >= 400." + PAGED, { tabId:z.number().int(), failuresOnly:z.literal(true).default(true), ...page }, "network.requests");
proxy("network_response_body", "Get the response body for a captured request id. Use network_requests first to identify the request.", { tabId:z.number().int(), requestId:z.string() }, "network.responseBody");
proxy("websocket_messages", "Read captured WebSocket lifecycle and frame events for a tab. They share a 2,000-event per-tab buffer with HTTP and EventSource." + PAGED, { tabId:z.number().int(), ...page }, "network.webSocket");
proxy("eventsource_messages", "Read captured Server-Sent Events (EventSource) messages for a tab. They share a 2,000-event per-tab buffer with HTTP and WebSocket." + PAGED, { tabId:z.number().int(), ...page }, "network.eventSource");
proxy("runtime_evaluate", "Evaluate JavaScript in the inspected tab using Chrome DevTools Protocol Runtime.evaluate.", { tabId: z.number().int(), expression: z.string(), awaitPromise: z.boolean().optional(), returnByValue: z.boolean().optional() }, "devtools.evaluate");
proxy("page_reload", "Reload an inspected tab through Chrome DevTools Protocol so subsequent network activity can be captured.", { tabId: z.number().int(), ignoreCache: z.boolean().optional() }, "devtools.reload");
proxy("extensions_list", "List installed Chrome extensions/apps including enabled and install type.", {}, "extensions.list");
proxy("extension_get", "Get metadata for one installed extension, including install type and enabled state.", { id:z.string() }, "extensions.get");
proxy("extension_set_enabled", "Enable or disable an installed extension. Chrome may require a user gesture/confirmation.", { id: z.string(), enabled: z.boolean() }, "extensions.setEnabled");
proxy("extension_uninstall", "Request uninstall of another extension. Chrome always presents confirmation for another extension.", { id: z.string() }, "extensions.uninstall");
server.tool("extension_dev_load", "Load an unpacked Chrome extension directory through the restricted native helper. The directory must contain manifest.json.", { path:z.string().min(1) }, async ({path})=>{
  const directory=await realpath(path);
  if(!(await stat(directory)).isDirectory()||!(await stat(join(directory,"manifest.json"))).isFile()){
    throw new Error("Load path must be a directory containing manifest.json");
  }
  const inventory=async()=>{
    const result=await bridge.call("extensions.list");
    if(!Array.isArray(result)) throw new Error("Chrome extension inventory is unavailable");
    return result as {id?:string;installType?:string}[];
  };
  const originalSession=await bridgeSession();
  const before=new Set((await inventory()).map(entry=>entry?.id).filter((id):id is string=>typeof id==="string"));
  const token=await preparedPage(originalSession);
  const action=await helper("load",directory,token);
  if(!action||typeof action!=="object"||!("data" in action)||!action.data||typeof action.data!=="object"){
    throw new Error("Native helper did not report the Load unpacked result");
  }
  // Some helpers read the new id from the page; otherwise it is the one new development extension.
  const reported="extensionId" in action.data&&typeof action.data.extensionId==="string"?action.data.extensionId:null;
  if(currentOs().reportsLoadedId&&!reported) throw new Error("Native helper did not identify the newly loaded extension");
  if(reported&&before.has(reported)) throw new Error(`Chrome reported an existing extension ${reported} as a new load`);
  for(let i=0;i<20;i++){
    const added=(await inventory()).filter(entry=>typeof entry?.id==="string"&&!before.has(entry.id));
    if(!reported&&added.length>1) throw new Error("More than one extension appeared during Load unpacked");
    const found=reported?added.find(entry=>entry.id===reported):added[0];
    const id=found?.id;
    if(found){
      if(await bridgeSession()!==originalSession) throw new Error("KiteTab MCP Bridge profile changed during Load unpacked");
      if(found.installType!=="development") throw new Error(`Loaded extension ${id} is not an unpacked development extension`);
      return text({...action,verifiedLoaded:true,extensionId:id});
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error(reported?`Chrome management did not report the loaded extension ${reported}`:"Chrome management did not report a newly loaded extension");
});
server.tool("extension_dev_reload", "Reload an installed unpacked extension by exact extension id through Chrome's extension-management UI.", { id:z.string().regex(/^[a-p]{32}$/) }, async ({id})=>text((await developerOperation("reload",id)).action));
server.tool("extension_dev_errors", "Open the Errors view for an unpacked extension by exact extension id.", { id:z.string().regex(/^[a-p]{32}$/) }, async ({id})=>text((await developerOperation("errors",id)).action));
server.tool("extension_dev_remove", "Remove an unpacked extension by exact extension id and verify it disappeared from chrome.management.", { id:z.string().regex(/^[a-p]{32}$/) }, async ({id})=>{
  const operation=await developerOperation("remove",id);
  const action=operation.action; let removed=false;
  for(let i=0;i<20;i++){
    await new Promise(r=>setTimeout(r,100));
    if(await bridgeSession()!==operation.session) throw new Error("KiteTab MCP Bridge profile changed before remove verification");
    const inventory=await bridge.call("extensions.list");
    if(!Array.isArray(inventory)) throw new Error("Chrome extension inventory is unavailable after remove confirmation");
    if(await bridgeSession()!==operation.session) throw new Error("KiteTab MCP Bridge profile changed during remove verification");
    if(!inventory.some(entry=>entry && typeof entry==="object" && entry.id===id)){removed=true;break}
  }
  if(!removed) throw new Error(`Chrome still reports extension ${id} after remove confirmation`);
  return text({action,verifiedRemoved:true});
});
proxy("content_setting_get", "Get an effective per-site Chrome content setting.", { kind: z.enum(["cookies","images","javascript","popups","notifications","microphone","camera","automaticDownloads","clipboard"]), primaryUrl: z.string().url() }, "settings.contentGet");
proxy("content_setting_set", "Set a per-site Chrome content setting using the extension API.", { kind: z.enum(["cookies","images","javascript","popups","notifications","microphone","camera","automaticDownloads","clipboard"]), primaryPattern: z.string(), setting: z.enum(["allow","block","ask","session_only"]) }, "settings.contentSet");

// Last line of defence: one message over 10 MiB closes the MCP connection, so an oversized tool result becomes a tool error.
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const transport = new StdioServerTransport();
const send = transport.send.bind(transport);
transport.send = message => {
  if ("result" in message) {
    const bytes = Buffer.byteLength(JSON.stringify(message.result));
    if (bytes > MAX_RESULT_BYTES) {
      return send({ ...message, result: { isError: true, content: [{ type: "text", text: `The reply is ${bytes} bytes, over the ${MAX_RESULT_BYTES}-byte limit. Ask for less: for page_screenshot use format jpeg, a lower quality or no fullPage; for runtime_evaluate return a smaller value.` }] } });
    }
  }
  return send(message);
};
await server.connect(transport);
