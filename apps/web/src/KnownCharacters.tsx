import { RegionNames, Possessions, useAtlas } from "./World";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { campaignSocket } from "./realtime";
import { CampaignImageField, campaignImageUrl } from "./CampaignImageField";

type NpcNote = { playerId: string; playerName: string; content: string; updatedAt: string };
type PlayerOption = { id: string; name: string };
type AccessLevel = "all" | "selected" | "private";
type KnownCharacter = {
  id: string;
  name: string;
  description: string;
  imageAssetId: string | null;
  imageUrl: string | null;
  region:string; occupation:string; accessLevel: AccessLevel;
  accessPlayerIds: string[];
  notes: NpcNote[];
};
type ApiError = { error?: string };
type Props = { focusId?:string; campaignId: string; campaignName: string; isMaster: boolean };

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

export function KnownCharacters({ focusId,campaignId, campaignName, isMaster }: Props) {
  const {world,save,status}=useAtlas(campaignId);
  const [region,setRegion]=useState("");
  const [occupation,setOccupation]=useState("");
  const [pending,setPending]=useState(focusId);
  const [characters, setCharacters] = useState<KnownCharacter[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [formOpen,setFormOpen]=useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [imageAssetId, setImageAssetId] = useState<string | null>(null);
  const [accessLevel, setAccessLevel] = useState<AccessLevel>("private");
  const [players, setPlayers] = useState<PlayerOption[]>([]);
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<string[]>([]);
  const dirtyNotes=useRef(new Set<string>());
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  async function refresh() {
    const result = await request<{ npcs: KnownCharacter[]; players: PlayerOption[] }>("/api/campaigns/" + encodeURIComponent(campaignId) + "/npcs");
    setCharacters(result.npcs);
    setPlayers(result.players);
    if (!isMaster) {
      setNoteDrafts(current=>Object.fromEntries(result.npcs.map(npc=>[npc.id,dirtyNotes.current.has(npc.id)?current[npc.id]??"":npc.notes[0]?.content??""])));
    }
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    request<{ npcs: KnownCharacter[]; players: PlayerOption[] }>("/api/campaigns/" + encodeURIComponent(campaignId) + "/npcs")
      .then((result) => {
        if (!active) return;
        setCharacters(result.npcs);
        setPlayers(result.players);
        if (!isMaster) setNoteDrafts(current=>Object.fromEntries(result.npcs.map(npc=>[npc.id,dirtyNotes.current.has(npc.id)?current[npc.id]??"":npc.notes[0]?.content??""])));
      })
      .catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "Não foi possível carregar os personagens."); })
      .finally(() => { if (active) setLoading(false); });
    const handleNpcUpdate = (payload: { campaignId: string }) => {
      if (payload?.campaignId === campaignId) void refresh().catch(() => undefined);
    };
    campaignSocket.on("campaign:npcs:update", handleNpcUpdate);
    return () => { active = false; campaignSocket.off("campaign:npcs:update", handleNpcUpdate); };
  }, [campaignId, isMaster]);

  function resetForm() {
    setFormOpen(false);
    setEditingId(null);
    setName("");
    setDescription("");
    setImageAssetId(null);
    setRegion(""); setOccupation(""); setAccessLevel("private");
    setSelectedPlayerIds([]);
  }

  function edit(character: KnownCharacter) {
    setFormOpen(true);
    requestAnimationFrame(()=>document.getElementById("npc-edit")?.scrollIntoView({block:"start"}));
    setEditingId(character.id);
    setName(character.name);
    setDescription(character.description);
    setImageAssetId(character.imageAssetId);
    setRegion(character.region);setOccupation(character.occupation);
    setAccessLevel(character.accessLevel==="selected"&&!character.accessPlayerIds.length?"private":character.accessLevel);
    setSelectedPlayerIds(character.accessPlayerIds);
    setMessage("");
  }

  useEffect(()=>{
    const npc=characters.find(c=>c.id===pending);
    if(npc && isMaster){edit(npc);setPending("")}
  },[characters,pending,isMaster]);
  async function saveCharacter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const questIds=new FormData(form).getAll("quest");
    setBusy(true);
    setMessage("");
    try {
      await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/npcs" + (editingId ? "/" + encodeURIComponent(editingId) : ""), {
        method: editingId ? "PATCH" : "POST",
        body: JSON.stringify({ name, questIds,region, occupation,description, imageAssetId, accessLevel, playerIds: accessLevel === "selected" ? selectedPlayerIds : [] }),
      });
      await refresh();
      form.reset();
      resetForm();
      setMessage(editingId ? "Personagem atualizado." : "Personagem cadastrado.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar o personagem.");
    } finally {
      setBusy(false);
    }
  }

  function togglePlayer(playerId: string) {
    setSelectedPlayerIds((current) => current.includes(playerId)
      ? current.filter((id) => id !== playerId)
      : [...current, playerId]);
  }

  async function remove(character: KnownCharacter) {
    if (!window.confirm("Excluir " + character.name + " e as anotações dos jogadores?")) return;
    setBusy(true);
    try {
      await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/npcs/" + encodeURIComponent(character.id), { method: "DELETE" });
      await refresh();
      setMessage("Personagem removido.");
      if (editingId === character.id) resetForm();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível remover o personagem.");
    } finally {
      setBusy(false);
    }
  }

  async function saveNote(character: KnownCharacter) {
    setBusy(true);
    setMessage("");
    try {
      await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/npcs/" + encodeURIComponent(character.id) + "/notes", {
        method: "PUT",
        body: JSON.stringify({ content: noteDrafts[character.id] ?? "" }),
      });
      dirtyNotes.current.delete(character.id);
      await refresh();
      setMessage("Anotação salva. Só você e o Mestre podem consultá-la.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar a anotação.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel known-characters-panel">
      <div className="panel-heading">
        <div><p className="eyebrow">HABITANTES</p><h2>Personagens conhecidos</h2>
          <p className="notes-subtitle">{campaignName} · {isMaster ? "Cadastre NPCs para os jogadores registrarem o que descobriram." : "Anote o que seu personagem sabe sobre cada pessoa."}</p>
        </div>
        <span className="count-badge">{characters.length}</span>
      </div>
      {status&&<p role="status">{status}</p>}
      {message && <p className="operation-message" role="status">{message}</p>}
      {isMaster && (
        <details className="foldout" id="npc-edit" open={formOpen} onToggle={e=>setFormOpen(e.currentTarget.open)}><summary>{editingId?"Editar "+name:"Cadastrar NPC"}</summary>
        <form key={editingId||"new"} className="known-character-form" onSubmit={(event) => void saveCharacter(event)}>
          <div className="character-section-heading"><div><h3>{editingId ? "Editar personagem" : "Cadastrar personagem"}</h3><p>Escolha quais jogadores já conhecem este personagem.</p></div></div>
          <label>Nome<input value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required placeholder="Nome do NPC" /></label>
          <RegionNames world={world}/>
          <label>Região<input list="region-names" maxLength={100} value={region} onChange={e=>setRegion(e.target.value)}/></label>
          <label>Função<input maxLength={100} placeholder="Ex. mercador, guia" value={occupation} onChange={e=>setOccupation(e.target.value)}/></label>
          <label>Descrição<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)} maxLength={5000} placeholder="Aparência, função, informações conhecidas por todos…" /></label>
          <CampaignImageField campaignId={campaignId} imageId={imageAssetId} onChange={setImageAssetId} label="Retrato do personagem" />
          <label>Quem pode ver este personagem?
            <select value={accessLevel} onChange={(event) => setAccessLevel(event.target.value as AccessLevel)}>
              <option value="private">Só o Mestre</option>
              <option value="all">Todos os jogadores</option>
              <option value="selected">Somente jogadores selecionados</option>
            </select>
          </label>
          {accessLevel === "selected" && <div className="known-character-player-picker">
            {players.length ? players.map((player) => <label key={player.id}><input type="checkbox" checked={selectedPlayerIds.includes(player.id)} onChange={() => togglePlayer(player.id)} />{player.name}</label>) : <small>Convide jogadores para escolher acessos específicos.</small>}
          </div>}
          <details className="ledger"><summary>Associar missões disponíveis</summary>
            {world.quests.filter(q=>!q.npcId).map(q=><label key={q.id}><input type="checkbox" name="quest" value={q.id}/>{q.name}</label>)}
            <p>Para criar ou reatribuir uma missão, abra Missões. Após salvar, organize os itens em Posses do NPC.</p>
          </details>
          <div className="known-character-form-actions">
            <button className="primary-button" type="submit" disabled={busy || !name.trim()}>{busy ? "Salvando…" : editingId ? "Salvar alterações" : "Cadastrar NPC"}</button>
            {editingId && <button className="secondary-button" type="button" onClick={resetForm}>Cancelar</button>}
          </div>
        </form></details>
      )}
      {loading ? <div className="empty-state compact-empty"><p>Carregando personagens…</p></div> : characters.length === 0 ? (
        <div className="empty-state compact-empty"><strong>Nenhum personagem cadastrado</strong><p>O Mestre ainda não adicionou NPCs para esta campanha.</p></div>
      ) : (
        <div className="known-character-list">
          {characters.map((character) => (
            <article className="known-character-card" key={character.id} id={"source-npc-" + character.id}>
              {campaignImageUrl(campaignId, character.imageAssetId) && <img className="known-character-portrait" src={campaignImageUrl(campaignId, character.imageAssetId) ?? undefined} alt={character.name} />}
              <div className="known-character-main">
                <div className="known-character-heading"><div><h3>{character.name}</h3>
                <p>{[character.occupation,character.region].filter(Boolean).join(" · ")}</p>
                {isMaster&&<>
                  <p>Missões: {world.quests.filter(q=>q.npcId===character.id).map(q=>q.name).join(", ")||"Vincule em Missões"}</p>
                  <Possessions id={character.id} world={world} save={save}/>
                </>}{isMaster && <small className="known-character-access-label">{character.accessLevel === "all" ? "Visível para todos os jogadores" : !character.accessPlayerIds.length ? "Só o Mestre" : "Visível para " + character.accessPlayerIds.length + " jogador(es)"}</small>}{character.description && <p>{character.description}</p>}</div>
                  {isMaster && <div className="known-character-actions"><button type="button" className="secondary-button compact-button" onClick={() => edit(character)}>Editar</button><button type="button" className="danger-button" onClick={() => void remove(character)} disabled={busy}>Excluir</button></div>}
                </div>
                {isMaster ? (
                  <div className="known-character-notes">
                    <strong>O que os jogadores anotaram</strong>
                    {character.notes.length === 0 ? <small>Nenhuma anotação recebida ainda.</small> : character.notes.map((note) => <div className="known-character-note" key={note.playerId}><b>{note.playerName}</b><p>{note.content || "(sem observações)"}</p></div>)}
                  </div>
                ) : (
                  <div className="known-character-player-notes"><label>Sua anotação<textarea rows={3} value={noteDrafts[character.id] ?? ""} onChange={event=>{const text=event.currentTarget.value;dirtyNotes.current.add(character.id);setNoteDrafts(current=>({...current,[character.id]:text}))}} disabled={busy} maxLength={5000} placeholder="Impressões, suspeitas e o que seu personagem descobriu…" /></label><button className="secondary-button compact-button" type="button" onClick={() => void saveNote(character)} disabled={busy}>Salvar anotação</button></div>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
