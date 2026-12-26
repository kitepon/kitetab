import {WebSocketServer,WebSocket} from "ws";
import {randomUUID} from "node:crypto";
import {once} from "node:events";

const chromePort=Number(process.env.KITETAB_MCP_CHROME_PORT||32245);
const clientPort=Number(process.env.KITETAB_MCP_HOST_PORT||32246);
const bridges=new Set<WebSocket>(); let lastSeenAt:number|undefined;
const bridgeSessions=new WeakMap<WebSocket,string>();
const pending=new Map<string,{client:WebSocket;clientId:string;chrome:WebSocket;timer:NodeJS.Timeout}>();
// Check the browser-sent Origin before the upgrade so other sites cannot connect to localhost.
function guardedServer(port:number, allowedOrigin:(origin:string|undefined)=>boolean){
  const server=new WebSocketServer({host:"127.0.0.1",port});
  const shouldHandle=server.shouldHandle.bind(server);
  server.shouldHandle=req=>["127.0.0.1","::1"].includes(req.socket.remoteAddress??"")&&
    allowedOrigin(req.headers.origin===undefined?undefined:typeof req.headers.origin==="string"?req.headers.origin:"")&&shouldHandle(req);
  return server;
}
const send=(ws:WebSocket,message:object)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(message))};
const chromeWss=guardedServer(chromePort,origin=>typeof origin==="string"&&/^chrome-extension:\/\/[a-p]{32}$/.test(origin));
const clientWss=guardedServer(clientPort,origin=>origin===undefined);

chromeWss.on("connection",ws=>{
  let authenticated=false;
  const authTimer=setTimeout(()=>{if(!authenticated)ws.close(1008,"hello required")},2000);
  ws.on("message",raw=>{
    let m:any;
    try{m=JSON.parse(raw.toString())}catch{return}
    if(!authenticated){
      if(m.type!=="hello"||m.role!=="chrome-extension"||m.protocol!==1)return ws.close(1008,"invalid hello");
      authenticated=true;
      clearTimeout(authTimer);
      bridges.add(ws);
      bridgeSessions.set(ws,randomUUID());
      lastSeenAt=Date.now();
      return;
    }
    lastSeenAt=Date.now();
    if(m.type!=="response")return;
    const p=pending.get(m.id);
    if(!p||p.chrome!==ws)return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    send(p.client,{...m,id:p.clientId});
  });
  ws.on("error",()=>{}); // "close" follows and settles what was waiting
  ws.on("close",()=>{
    clearTimeout(authTimer);bridges.delete(ws);
    for(const [id,p] of pending){
      if(p.chrome!==ws)continue;
      clearTimeout(p.timer);pending.delete(id);
      send(p.client,{id:p.clientId,type:"response",ok:false,error:"Bridge connection lost; action completion unknown"});
    }
  });
});

clientWss.on("connection",client=>{
  client.on("error",()=>{}); // a dropped client must not take the Host down
  client.on("message",raw=>{
    let m:any;
    try{m=JSON.parse(raw.toString())}catch{return}
    if(m.type!=="request")return;
    const reply=(body:{ok:boolean;result?:unknown;error?:string})=>send(client,{id:m.id,type:"response",...body});
    const active=[...bridges].filter(ws=>ws.readyState===WebSocket.OPEN);
    if(m.method==="host.status")return reply({ok:true,result:{
      host:true,
      connected:active.length===1,
      bridgeCount:active.length,
      ambiguousProfiles:active.length>1,
      bridgeSession:active.length===1?bridgeSessions.get(active[0]):null,
      lastSeenAt:lastSeenAt?new Date(lastSeenAt).toISOString():null,
    }});
    if(active.length!==1)return reply({ok:false,error:active.length===0?"KiteTab MCP extension is not connected to Host":"Multiple KiteTab MCP Bridge profiles are connected; leave the Bridge enabled only in the intended Chrome profile"});
    const chrome=active[0];
    const chromeId=randomUUID();
    const timer=setTimeout(()=>{pending.delete(chromeId);reply({ok:false,error:`Chrome request timed out: ${m.method}`})},15000);
    pending.set(chromeId,{client,clientId:m.id,chrome,timer});
    chrome.send(JSON.stringify({...m,id:chromeId}));
  });
});

await Promise.all([once(chromeWss,"listening"),once(clientWss,"listening")]);
console.error(`KiteTab MCP Host ready: extension ws://127.0.0.1:${chromePort}, MCP clients ws://127.0.0.1:${clientPort}`);
