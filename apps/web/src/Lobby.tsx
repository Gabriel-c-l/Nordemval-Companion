import { useEffect, useRef } from "react";
import { campaignSocket as socket } from "./realtime";
import "./lobby.css";

type Props = { campaignId:string; master:boolean; paused:boolean; go:(section:string)=>void; exit:()=>void };
const destinations = new Set(["character","inventory","economy","quests","investigation","npcs","notes","journal","library","vtt","world"]);

export function Lobby(props:Props) {
  const frame=useRef<HTMLIFrameElement>(null);
  const live=useRef(props);
  live.current=props;
  const {campaignId,master,paused}=props;
  useEffect(()=>{
    const post=(type:string,data?:unknown)=>frame.current?.contentWindow?.postMessage({type,data},location.origin);
    let ready=false;
    const join=()=>{ if(ready && socket.connected) socket.emit("lobby:join",campaignId); };
    const state=(data:{campaignId:string})=>{
      if(data.campaignId===campaignId) post("state",{...data,master,paused:live.current.paused});
    };
    const skin=(value:string)=>post("skin",value);
    const lost=()=>post("lost");
    const pose=(data:unknown)=>post("pose",data);
    const left=(id:string)=>post("left",id);
    const config=(data:unknown)=>post("config",data);
    const error=(message:string)=>post("error",message);
    function receive(e:MessageEvent) {
      if(e.origin!==location.origin || e.source!==frame.current?.contentWindow) return;
      const {type,data}=e.data||{};
      if(type==="ready"){ready=true;join();}
      if(type==="exit") live.current.exit();
      if(type==="menu" && destinations.has(data)) live.current.go(data);
      if(type==="move" && socket.connected) socket.volatile.emit("lobby:move",data);
      if(type==="save" && master) {
        if(!socket.connected) return error("Sem conexão. Tente salvar ao reconectar.");
        if(new Blob([JSON.stringify(data)]).size>700000) return error("Mapa muito grande.");
        socket.emit("lobby:save",data);
      }
    }
    function escape(e:KeyboardEvent) {
      if(e.key==="Escape" && !e.defaultPrevented && live.current.paused && !document.querySelector('dialog[open],[aria-modal="true"]')) live.current.go("home");
    }
    window.addEventListener("message",receive);
    window.addEventListener("keydown",escape);
    socket.on("lobby:skin",skin).on("connect",join).on("disconnect",lost).on("lobby:state",state).on("lobby:pose",pose)
      .on("lobby:left",left).on("lobby:config",config).on("lobby:error",error);
    post("ping");
    return ()=>{
      window.removeEventListener("message",receive);
      window.removeEventListener("keydown",escape);
      socket.off("lobby:skin",skin).off("connect",join).off("disconnect",lost).off("lobby:state",state).off("lobby:pose",pose)
        .off("lobby:left",left).off("lobby:config",config).off("lobby:error",error);
      if(socket.connected) socket.emit("lobby:leave");
    };
  },[campaignId,master]);
  useEffect(()=>{
    frame.current?.contentWindow?.postMessage({type:"paused",data:paused},location.origin);
    if(!paused) frame.current?.focus();
  },[paused]);
  return <iframe className="lobby-scene" ref={frame} title="Lobby de Véspera" src="/lobby/index.html?v=assigned" inert={paused}/>;
}
