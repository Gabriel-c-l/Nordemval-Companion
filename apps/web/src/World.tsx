import { useCallback, useEffect, useState } from "react";
import { CampaignImageField } from "./CampaignImageField";
import { campaignSocket } from "./realtime";

type Link = {id:string;name:string;region?:string;mapId?:string;npcId?:string;occupation?:string;art?:string;quantity?:number;purpose?:string;enabled?:number;visible?:number};
type Region = {name:string;summary:string;secrets?:string;visible:number};
type Atlas = {regions:Region[]; maps:Link[]; npcs:Link[]; items:Link[]; stores:Link[]; quests:Link[]; stock:Link[]; players:Link[]};
const empty:Atlas={regions:[],maps:[],npcs:[],items:[],stores:[],quests:[],stock:[],players:[]};
export function useAtlas(campaignId:string){
  const [world,setWorld]=useState(empty);
  const [status,setStatus]=useState("");
  const path="/api/campaigns/"+campaignId+"/atlas";
  const refresh=useCallback(async()=>{
    const r=await fetch(path);
    if(!r.ok) throw Error("Falha ao consultar a campanha.");
    setWorld({...empty,...await r.json()});
  },[path]);
  useEffect(()=>{
    const sync=()=>void refresh().catch(()=>setStatus("Não foi possível atualizar a região."));
    const update=(event:{campaignId:string})=>{if(event.campaignId===campaignId)sync()};
    const events=["campaign:atlas:update","campaign:npcs:update","campaign:quests:update","campaign:economy:update"];
    sync();
    campaignSocket.on("connect",sync);
    events.forEach(e=>campaignSocket.on(e,update));
    return ()=>{campaignSocket.off("connect",sync);events.forEach(e=>campaignSocket.off(e,update))};
  },[refresh,campaignId]);
  async function save(data:Record<string,unknown>){
    setStatus("Salvando…");
    try {
      const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
      if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||"Não foi possível salvar.");
      await refresh();
      setStatus(data.action==="offer"?"Oferta criada. Ative o item em Lojas.":"Alteração salva.");
      return true;
    }catch(e){setStatus(e instanceof Error?e.message:"Falha ao salvar.");return false}
  }
  return {world,status,save,refresh};
}
export function RegionNames({world}:{world:Atlas}){
  return <datalist id="region-names">{world.regions.map(r=><option key={r.name} value={r.name}/>)}</datalist>
}
function options(rows:Link[]){return rows.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
type Save = ReturnType<typeof useAtlas>["save"];
export function Possessions({id,world,save}:{id:string;world:Atlas;save:Save}){
  const [player,setPlayer]=useState("");
  const [shop,setShop]=useState("");
  const stock=world.stock.filter(i=>i.npcId===id);
  const shops=world.stores.filter(i=>i.npcId===id);
  return <details className="ledger">
    <summary>Posses do NPC · {stock.length} · Só o Mestre</summary>
    <p>Entregar transfere uma unidade após o presente ou furto. Venda usa o valor do acervo e transfere o lote para uma oferta inativa.</p>
    <form onSubmit={e=>{
      e.preventDefault();const d=new FormData(e.currentTarget);
      void save({action:"assign",id:d.get("item"),npcId:id,purpose:d.get("purpose"),quantity:Number(d.get("qty"))})
    }}>
      <label>Item do acervo<select name="item" required><option value="">Escolha um item</option>{options(world.items)}</select></label>
      <label>Destino<select name="purpose"><option>Bolso</option><option>Presente</option><option>Venda</option></select></label>
      <label>Quantidade<input type="number" name="qty" min="1" max="999" defaultValue="1" required/></label>
      <button className="secondary-button">Adicionar</button>
    </form>
    {!!stock.length&&<label>Entregar a<select value={player} onChange={e=>setPlayer(e.target.value)}><option value="">Selecione o jogador</option>{options(world.players)}</select></label>}
    {stock.some(i=>i.purpose==="Venda")&&<label>Loja deste NPC<select value={shop} onChange={e=>setShop(e.target.value)}><option value="">Selecione a loja vinculada em Regiões</option>{options(shops)}</select></label>}
    {stock.map(i=><div className="ledger-line" key={i.id}><strong>{i.name} × {i.quantity} · {i.purpose}</strong>
      {i.purpose==="Venda"?<button type="button" className="secondary-button" disabled={!shop} onClick={()=>void save({action:"offer",id:i.id,storeId:shop})}>Transferir estoque para a loja</button>:
      <button type="button" className="secondary-button" disabled={!player} onClick={()=>void save({action:"deliver",id:i.id,playerId:player})}>Entregar 1</button>}
      <button className="secondary-button" type="button" onClick={()=>void save({action:"remove",id:i.id})}>Desvincular</button></div>)}
  </details>
}
export function World({campaignId,isMaster,go}:{campaignId:string;isMaster:boolean;go:(section:string,id?:string)=>void}){
  const {world:w,save,status}=useAtlas(campaignId);
  const [active,pick]=useState("");
  const [editing,setEditing]=useState(false);
  const [filter,setFilter]=useState("");
  const [art,setArt]=useState<string|null>(null);
  const [key,choose]=useState("");
  const region=w.regions.find(r=>r.name===active);
  const areas=[...new Set([...w.regions.map(r=>r.name),...[...w.npcs,...w.stores,...w.items,...w.maps].map(r=>r.region||"").filter(Boolean)])].sort();
  const groups=[["map","Mapas","vtt",w.maps],["npc","Personagens","npcs",w.npcs],["item","Itens","catalog",w.items],["store","Lojas","economy",w.stores]] as const;
  const current=groups.flatMap(([type,,section,rows])=>rows.map(row=>({type,section,row}))).find(x=>x.row.id===key);
  const row=current?.row;
  const type=current?.type;
  function select(name:string){pick(name);choose("");setEditing(false);setFilter("")}
  return <section className="world">
    <aside><p className="eyebrow">Atlas da campanha</p>
      <button className={!active?"chosen":""} onClick={()=>select("")}>Todas as regiões</button>
      {areas.map(name=><button key={name} className={active===name?"chosen":""} onClick={()=>select(name)}>{name}</button>)}
      {isMaster&&<button onClick={()=>{select("");setEditing(true)}}>+ Nova região</button>}
    </aside>
    <div className="world-page">
      <RegionNames world={w}/>
      <header className="atlas-horizon"><p className="eyebrow">{isMaster?(region?.visible?"Descrição pública":"Preparação do Mestre"):"Exploração"}</p>
        <h2>{active||"Regiões"}</h2>
        {isMaster&&active&&<button className="secondary-button" onClick={()=>setEditing(true)}>Editar região e visibilidade</button>}
      </header>
      {status&&<p role="status">{status}</p>}
      {editing&&isMaster?<form className="ledger" onSubmit={async e=>{
        e.preventDefault();const d=new FormData(e.currentTarget);const name=String(d.get("name")).trim();
        if(!active&&areas.includes(name))return window.alert("Essa região já existe. Selecione-a para editar.");
        if(await save({action:"region",region:name,summary:d.get("summary"),secrets:d.get("secrets"),visible:d.has("visible")}))select(name);
      }}>
        <label>Nome<input name="name" defaultValue={active} readOnly={!!active} required minLength={2} maxLength={100}/></label>
        <label>Descrição para os jogadores<textarea name="summary" defaultValue={region?.summary} maxLength={5000}/></label>
        <label>Ideias, encontros e segredos · só o Mestre<textarea rows={5} name="secrets" defaultValue={region?.secrets} maxLength={15000}/></label>
        <label><input type="checkbox" name="visible" defaultChecked={!!region?.visible}/> Mostrar a descrição ao grupo</label>
        <p>Mapas, NPCs e lojas têm controles de acesso próprios.</p>
        <button className="primary-button">Salvar região</button> <button type="button" className="secondary-button" onClick={()=>setEditing(false)}>Cancelar</button>
      </form>:<>
      {region&&<p className="world-text">{region.summary}</p>}
      {region?.secrets&&<details className="ledger"><summary>Ideias privadas do Mestre</summary><p className="world-text">{region.secrets}</p></details>}
      {!isMaster&&!active&&<p>{areas.length?"Selecione uma região para ler o que a companhia descobriu.":"O Mestre ainda não revelou nenhuma região."}</p>}
      {isMaster&&<>
        <p>Selecione um registro para definir onde ele aparece. Para mover algo de outra região, abra Todas as regiões.</p>
        <input type="search" placeholder="Buscar mapa, personagem, item ou loja" aria-label="Buscar no atlas" value={filter} onChange={e=>setFilter(e.target.value)}/>
        {row&&current&&<div className="ledger" key={row.id}>
          <div className="ledger-line"><h3>{row.name}</h3><button className="secondary-button" onClick={()=>choose("")}>Fechar</button></div>
          {type==="npc"?<>
            <p>{row.occupation} · {row.region||"Sem região"}</p>
            <p>Missões vinculadas: {w.quests.filter(q=>q.npcId===row.id).map(q=>q.name).join(", ")||"Nenhuma"}</p>
            <Possessions id={row.id} world={w} save={save}/>
          </>:<form onSubmit={async e=>{e.preventDefault();const d=new FormData(e.currentTarget);
            if(await save({action:type,id:row.id,region:d.get("region"),mapId:d.get("mapId"),npcId:d.get("npcId"),art:type==="store"?art:null}))choose("");
          }}>
            <label>Região<input list="region-names" name="region" defaultValue={row.region||active} maxLength={100} required={type==="store"}/></label>
            {type!=="map"&&<label>Mapa<select name="mapId" defaultValue={row.mapId||""}><option value="">Sem mapa</option>{options(w.maps)}</select></label>}
            {type==="store"&&<>
              <label>Responsável<select name="npcId" defaultValue={row.npcId||""}><option value="">Sem responsável</option>{options(w.npcs)}</select></label>
              <CampaignImageField campaignId={campaignId} label="Fachada da loja" imageId={art} onChange={setArt}/>
              <p>O retrato e o nome só aparecem para quem já conhece o NPC.</p>
            </>}
            <button className="primary-button">Salvar vínculos</button>
          </form>}
          <button className="secondary-button" onClick={()=>go(current.section,row.id)}>{type==="map"?"Abrir mapa":type==="npc"?"Editar NPC":type==="store"?"Gerenciar estoque e abertura":"Editar item"}</button>
        </div>}
        <div className="world-groups">{groups.map(([kind,title,section,rows])=>{
          const results=rows.filter(r=>(!active||r.region===active)&&r.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
          return <section key={kind}><div className="ledger-line"><h3>{title} · {results.length}</h3><button className="secondary-button" onClick={()=>go(section)}>Gerenciar →</button></div>
          {results.map(r=><button className="world-entry" key={r.id} onClick={()=>{choose(r.id);setArt(r.art||null); document.querySelector(".world-page")?.scrollIntoView()}}>
            <strong>{r.name}</strong><small>{[r.region||"Sem região",r.occupation,w.maps.find(m=>m.id===r.mapId)?.name,w.npcs.find(n=>n.id===r.npcId)?.name,kind==="store"?(r.enabled?"Aberta":"Fechada"):kind==="map"?(r.visible?"Publicado":"Privado"):""].filter(Boolean).join(" · ")}</small>
          </button>)}</section>
        })}</div>
      </>}
      </>}
    </div>
  </section>
}
