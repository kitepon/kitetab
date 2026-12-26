import WebSocket from "ws";
import { randomUUID } from "node:crypto";

export class ChromeBridgeClient {
  private socket?: WebSocket;
  private pending=new Map<string,{resolve(v:unknown):void;reject(e:Error):void;timer:NodeJS.Timeout;socket:WebSocket}>();
  private opening?: WebSocket;
  private connecting?: Promise<void>;
  constructor(private url=`ws://127.0.0.1:${process.env.KITETAB_MCP_HOST_PORT||32246}`){}
  // Calls arriving before the socket is open share one attempt.
  connect(timeoutMs=5000){
    if(this.socket?.readyState===WebSocket.OPEN)return Promise.resolve();
    if(!this.connecting){
      const attempt:Promise<void>=this.open(timeoutMs).finally(()=>{if(this.connecting===attempt)this.connecting=undefined});
      this.connecting=attempt;
    }
    return this.connecting;
  }
  private open(timeoutMs:number){
    return new Promise<void>((resolve,reject)=>{
      const ws=new WebSocket(this.url); this.opening=ws;
      const t=setTimeout(()=>{reject(new Error("KiteTab MCP Host connection timed out"));ws.terminate()},timeoutMs);
      ws.on("error",e=>{clearTimeout(t);reject(e)});
      ws.once("open",()=>{clearTimeout(t);this.socket=ws;ws.on("message",raw=>this.onMessage(raw.toString()));resolve()});
      ws.once("close",()=>{
        if(this.socket===ws)this.socket=undefined;
        for(const [id,p] of this.pending){
          if(p.socket!==ws)continue;
          clearTimeout(p.timer);this.pending.delete(id);p.reject(new Error("KiteTab MCP Host connection lost; action completion unknown"));
        }
      });
    });
  }
  connected(){return this.socket?.readyState===WebSocket.OPEN}
  close(){
    for(const pending of this.pending.values()){
      clearTimeout(pending.timer); pending.reject(new Error("KiteTab MCP client closed"));
    }
    this.pending.clear(); this.opening?.terminate(); this.opening=undefined; this.connecting=undefined; this.socket=undefined;
  }
  async status(){try{await this.connect();return await this.call("host.status")}catch{return{connected:false,host:false}}}
  async call(method:string,params?:unknown,timeoutMs=15000):Promise<unknown>{
    await this.connect(); const id=randomUUID(), socket=this.socket;
    if(socket?.readyState!==WebSocket.OPEN)throw new Error("KiteTab MCP Host connection lost before the request was sent");
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`Host request timed out: ${method}`))},timeoutMs);this.pending.set(id,{resolve,reject,timer,socket});socket.send(JSON.stringify({id,type:"request",method,params}))});
  }
  private onMessage(raw:string){let m:any;try{m=JSON.parse(raw)}catch{return}if(m.type!=="response")return;const p=this.pending.get(m.id);if(!p)return;clearTimeout(p.timer);this.pending.delete(m.id);m.ok?p.resolve(m.result):p.reject(new Error(m.error??"Host operation failed"))}
}
