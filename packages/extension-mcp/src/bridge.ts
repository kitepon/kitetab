import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isNonce, newNonce, parseMessage, proof, PROTOCOL, readKey, sameProof } from "./auth.js";

const clientMachine = JSON.parse(readFileSync(new URL("./mcp-client.machine.json", import.meta.url), "utf8"));
const nextClientState = (state: string, event: string): string => clientMachine.states[state]?.on?.[event]?.target ?? state;

export class ChromeBridgeClient {
  private socket?: WebSocket;
  private pending=new Map<string,{resolve(v:unknown):void;reject(e:Error):void;timer:NodeJS.Timeout;socket:WebSocket}>();
  private opening?: WebSocket;
  private connecting?: Promise<void>;
  private state: string = clientMachine.initial;
  constructor(private url=`ws://127.0.0.1:${process.env.KITETAB_MCP_HOST_PORT||32246}`){}
  // Calls arriving before the socket is open share one attempt.
  connect(timeoutMs=5000){
    if(this.connected())return Promise.resolve();
    if(!this.connecting){
      if(this.state==="open"){this.socket=undefined;this.state=nextClientState(this.state,"LOST");}
      this.state=nextClientState(this.state,"CONNECT");
      const attempt:Promise<void>=this.open(timeoutMs).finally(()=>{if(this.connecting===attempt)this.connecting=undefined});
      this.connecting=attempt;
    }
    return this.connecting;
  }
  private open(timeoutMs:number){
    return new Promise<void>((resolve,reject)=>{
      const ws=new WebSocket(this.url); this.opening=ws;
      const fail=()=>{if(this.opening===ws){this.opening=undefined;this.state=nextClientState(this.state,"FAILED")}};
      const t=setTimeout(()=>{fail();reject(new Error("KiteTab MCP Host connection timed out"));ws.terminate()},timeoutMs);
      ws.on("error",e=>{clearTimeout(t);fail();reject(e)});
      // Nothing is sent on a socket until the listener has proven it is the Host.
      const nonce=newNonce();
      ws.once("open",()=>ws.send(JSON.stringify({type:"hello",role:"mcp-client",protocol:PROTOCOL,nonce})));
      ws.once("message",raw=>{
        clearTimeout(t);
        if(this.opening!==ws){ws.terminate();return;}
        try{
          const m=parseMessage(raw.toString()), key=readKey();
          if(m?.type!=="challenge"||!isNonce(m.nonce)||!sameProof(m.proof,proof(key,"host","mcp-client",nonce,m.nonce)))throw new Error("The listener on the KiteTab MCP Host port did not prove it is your Host");
          ws.send(JSON.stringify({type:"auth",proof:proof(key,"peer","mcp-client",nonce,m.nonce)}));
        }catch(error){fail();reject(error as Error);ws.terminate();return}
        this.opening=undefined;this.socket=ws;this.state=nextClientState(this.state,"VERIFIED");
        ws.on("message",data=>this.onMessage(data.toString()));resolve();
      });
      ws.once("close",()=>{
        clearTimeout(t);fail();reject(new Error("KiteTab MCP Host closed the connection before it was verified"));
        if(this.socket===ws){this.socket=undefined;this.state=nextClientState(this.state,"LOST")}
        for(const [id,p] of this.pending){
          if(p.socket!==ws)continue;
          clearTimeout(p.timer);this.pending.delete(id);p.reject(new Error("KiteTab MCP Host connection lost; action completion unknown"));
        }
      });
    });
  }
  connected(){return this.state==="open"&&this.socket?.readyState===WebSocket.OPEN}
  close(){
    for(const pending of this.pending.values()){
      clearTimeout(pending.timer); pending.reject(new Error("KiteTab MCP client closed"));
    }
    this.pending.clear(); this.opening?.terminate(); this.opening=undefined; this.socket?.terminate(); this.connecting=undefined; this.socket=undefined;
    this.state=nextClientState(this.state,"CLOSE");
  }
  async status(){try{await this.connect();return await this.call("host.status")}catch{return{connected:false,host:false}}}
  async call(method:string,params?:unknown,timeoutMs=15000):Promise<unknown>{
    await this.connect(); const id=randomUUID(), socket=this.socket;
    if(socket?.readyState!==WebSocket.OPEN)throw new Error("KiteTab MCP Host connection lost before the request was sent");
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`Host request timed out: ${method}`))},timeoutMs);this.pending.set(id,{resolve,reject,timer,socket});socket.send(JSON.stringify({id,type:"request",method,params}))});
  }
  private onMessage(raw:string){const m=parseMessage(raw);if(m?.type!=="response")return;const p=this.pending.get(m.id);if(!p)return;clearTimeout(p.timer);this.pending.delete(m.id);m.ok?p.resolve(m.result):p.reject(new Error(m.error??"Host operation failed"))}
}
