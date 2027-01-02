import {WebSocketServer,WebSocket} from "ws";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFileSync} from "node:fs";
import {ensureKey,isNonce,newNonce,parseMessage,proof,PROTOCOL,readKey,sameProof,type Role} from "./auth.js";

const chromePort=Number(process.env.KITETAB_MCP_CHROME_PORT||32245);
const clientPort=Number(process.env.KITETAB_MCP_HOST_PORT||32246);
const bridges=new Set<WebSocket>(); let lastSeenAt:number|undefined;
const bridgeMachine=JSON.parse(readFileSync(new URL("./host-bridges.machine.json",import.meta.url),"utf8"));
const nextBridgeState=(state:string,event:string):string=>bridgeMachine.states[state]?.on?.[event]?.target??state;
let bridgeState:string=bridgeMachine.initial;
function syncBridgeState(){
  const active:WebSocket[]=[];
  for(const ws of [...bridges]){
    if(ws.readyState===WebSocket.OPEN)active.push(ws);
    else bridges.delete(ws);
  }
  if(active.length===0&&bridgeState!=="none")bridgeState=nextBridgeState(bridgeState,"BRIDGE_CLOSED_NONE");
  else if(active.length===1&&bridgeState==="several")bridgeState=nextBridgeState(bridgeState,"BRIDGE_CLOSED_ONE");
  return active;
}
const bridgeSessions=new WeakMap<WebSocket,string>();
const pending=new Map<string,{client:WebSocket;clientId:string;chrome:WebSocket;timer:NodeJS.Timeout}>();
// A reply can carry a full-page screenshot; anything before the proof is tiny.
const MAX_MESSAGE=64*1024*1024, MAX_PREAUTH=4096;
// Check the browser-sent Origin before the upgrade so other sites cannot connect to localhost.
function guardedServer(port:number, allowedOrigin:(origin:string|undefined)=>boolean){
  const server=new WebSocketServer({host:"127.0.0.1",port,maxPayload:MAX_MESSAGE});
  const shouldHandle=server.shouldHandle.bind(server);
  server.shouldHandle=req=>{
    req.socket.on("error",()=>{}); // a refused peer that resets must not take the Host down
    return ["127.0.0.1","::1"].includes(req.socket.remoteAddress??"")&&
      allowedOrigin(req.headers.origin===undefined?undefined:typeof req.headers.origin==="string"?req.headers.origin:"")&&shouldHandle(req) as boolean;
  };
  return server;
}
const send=(ws:WebSocket,message:object)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(message))};
// Nothing but the handshake is read from a socket until it has proven the Host key.
function authenticate(ws:WebSocket, role:Role, onProven:()=>void, onMessage:(m:Record<string,any>)=>void){
  let expected:string|undefined, proven=false;
  const timer=setTimeout(()=>{if(!proven)ws.close(1008,"handshake required")},2000);
  ws.on("error",()=>{}); // "close" follows and settles what was waiting
  ws.on("close",()=>clearTimeout(timer));
  ws.on("message",(raw:Buffer)=>{
    if(ws.readyState!==WebSocket.OPEN)return;
    if(!proven&&raw.length>MAX_PREAUTH)return ws.close(1009,"handshake too large");
    const m=parseMessage(raw.toString());
    if(!m)return;
    if(proven)return onMessage(m);
    if(!expected&&m.type==="hello"&&m.role===role&&m.protocol===PROTOCOL&&isNonce(m.nonce)){
      let key:string;
      try{key=readKey()}catch(error){console.error(String(error));return ws.close(1011,"no Host key")}
      const nonce=newNonce();
      expected=proof(key,"peer",role,m.nonce,nonce);
      return send(ws,{type:"challenge",nonce,proof:proof(key,"host",role,m.nonce,nonce)});
    }
    if(expected&&m.type==="auth"&&sameProof(m.proof,expected)){proven=true;clearTimeout(timer);return onProven()}
    ws.close(1008,"authentication failed");
  });
}
const chromeWss=guardedServer(chromePort,origin=>typeof origin==="string"&&/^chrome-extension:\/\/[a-p]{32}$/.test(origin));
const clientWss=guardedServer(clientPort,origin=>origin===undefined);

chromeWss.on("connection",ws=>{
  authenticate(ws,"chrome-extension",()=>{
    syncBridgeState();
    bridges.add(ws);
    bridgeState=nextBridgeState(bridgeState,"BRIDGE_AUTHENTICATED");
    bridgeSessions.set(ws,randomUUID());
    lastSeenAt=Date.now();
  },m=>{
    lastSeenAt=Date.now();
    if(m.type!=="response")return;
    const p=pending.get(m.id);
    if(!p||p.chrome!==ws)return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    send(p.client,{...m,id:p.clientId});
  });
  ws.on("close",()=>{
    bridges.delete(ws);
    syncBridgeState();
    for(const [id,p] of pending){
      if(p.chrome!==ws)continue;
      clearTimeout(p.timer);pending.delete(id);
      send(p.client,{id:p.clientId,type:"response",ok:false,error:"Bridge connection lost; action completion unknown"});
    }
  });
});

clientWss.on("connection",client=>{
  authenticate(client,"mcp-client",()=>{},m=>{
    if(m.type!=="request")return;
    const reply=(body:{ok:boolean;result?:unknown;error?:string})=>send(client,{id:m.id,type:"response",...body});
    const active=syncBridgeState();
    if(m.method==="host.status")return reply({ok:true,result:{
      host:true,
      connected:bridgeState==="one",
      bridgeCount:active.length,
      ambiguousProfiles:bridgeState==="several",
      bridgeSession:bridgeState==="one"?bridgeSessions.get(active[0]):null,
      lastSeenAt:lastSeenAt?new Date(lastSeenAt).toISOString():null,
    }});
    if(bridgeState!=="one")return reply({ok:false,error:bridgeState==="none"?"KiteTab MCP extension is not connected to Host":"Multiple KiteTab MCP Bridge profiles are connected; leave the Bridge enabled only in the intended Chrome profile"});
    const chrome=active[0];
    const chromeId=randomUUID();
    const timer=setTimeout(()=>{pending.delete(chromeId);reply({ok:false,error:`Chrome request timed out: ${m.method}`})},15000);
    pending.set(chromeId,{client,clientId:m.id,chrome,timer});
    chrome.send(JSON.stringify({...m,id:chromeId}));
  });
});

ensureKey();
await Promise.all([once(chromeWss,"listening"),once(clientWss,"listening")]);
console.error(`KiteTab MCP Host ready: extension ws://127.0.0.1:${chromePort}, MCP clients ws://127.0.0.1:${clientPort}`);
