import { useEffect, useState, type FormEvent } from "react";

type StoryLink = { type: "quest" | "npc" | "library" | "investigation"; id: string; title: string; label: string };
type Arc = { id: string; title: string; description: string; status: string; privateNotes: string; links: StoryLink[]; createdAt: string; updatedAt: string };
type Session = { id: string; arcId: string | null; title: string; scheduledAt: string | null; agenda: string; privateNotes: string; summary: string; nextSteps: string; createdAt: string; updatedAt: string };
type Source = { id: string; type: StoryLink["type"]; title: string };
type Data = { arcs: Arc[]; sessions: Session[]; sources: Source[] };
type Props = { campaignId: string; campaignName: string };
type ApiError = { error?: string };
const emptyData = (): Data => ({ arcs: [], sessions: [], sources: [] });
const statuses = [["idea", "Ideia"], ["preparing", "Preparando"], ["active", "Em andamento"], ["paused", "Pausado"], ["completed", "Concluído"]];

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "include", headers: { "Content-Type": "application/json", ...init.headers } });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível salvar o planejamento.");
  return payload;
}

function makeArc(): Arc { return { id: "", title: "", description: "", status: "idea", privateNotes: "", links: [], createdAt: "", updatedAt: "" }; }
function makeSession(): Session { return { id: "", arcId: null, title: "", scheduledAt: "", agenda: "", privateNotes: "", summary: "", nextSteps: "", createdAt: "", updatedAt: "" }; }

export function CampaignPlanning({ campaignId, campaignName }: Props) {
  const [data, setData] = useState<Data>(emptyData);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [tab, setTab] = useState<"arcs" | "sessions">("arcs");
  const [arcDraft, setArcDraft] = useState<Arc>(makeArc);
  const [sessionDraft, setSessionDraft] = useState<Session>(makeSession);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const next = await request<Data>("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning");
    setData(next);
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    request<Data>("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning")
      .then((next) => { if (active) setData(next); })
      .catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "Não foi possível abrir o planejamento."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [campaignId]);

  function editArc(arc: Arc) { setArcDraft({ ...arc, links: [...arc.links] }); setTab("arcs"); setMessage(""); }
  function toggleLink(source: Source) {
    setArcDraft((current) => {
      const found = current.links.some((link) => link.type === source.type && link.id === source.id);
      return { ...current, links: found ? current.links.filter((link) => !(link.type === source.type && link.id === source.id)) : [...current.links, { ...source, label: source.type === "quest" ? "Missão" : source.type === "npc" ? "Personagem" : source.type === "library" ? "Arquivo" : "Pista" }] };
    });
  }

  async function saveArc(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try {
      const result = await request<{ id: string }>("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning/arcs", { method: "POST", body: JSON.stringify(arcDraft) });
      await refresh(); setArcDraft(makeArc()); setMessage("Arco salvo. Suas notas continuam privadas para o Mestre.");
      void result;
    } catch (error) { setMessage(error instanceof Error ? error.message : "Não foi possível salvar o arco."); }
    finally { setBusy(false); }
  }

  async function deleteArc(arc: Arc) {
    if (!window.confirm("Excluir o arco “" + arc.title + "”? As sessões associadas serão mantidas.")) return;
    setBusy(true);
    try { await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning/arcs/" + encodeURIComponent(arc.id), { method: "DELETE" }); await refresh(); if (arcDraft.id === arc.id) setArcDraft(makeArc()); setMessage("Arco removido."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Não foi possível remover o arco."); }
    finally { setBusy(false); }
  }

  async function saveSession(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try { await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning/sessions", { method: "POST", body: JSON.stringify(sessionDraft) }); await refresh(); setSessionDraft(makeSession()); setMessage("Preparação da sessão salva."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Não foi possível salvar a sessão."); }
    finally { setBusy(false); }
  }

  async function deleteSession(session: Session) {
    if (!window.confirm("Excluir a preparação “" + session.title + "”?")) return;
    try { await request("/api/campaigns/" + encodeURIComponent(campaignId) + "/planning/sessions/" + encodeURIComponent(session.id), { method: "DELETE" }); await refresh(); if (sessionDraft.id === session.id) setSessionDraft(makeSession()); setMessage("Preparação removida."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Não foi possível remover a sessão."); }
  }

  return <section className="panel planning-panel">
    <div className="panel-heading">
      <div><p className="eyebrow">MESTRE · PREPARAÇÃO PRIVADA</p><h2>Arcos e sessões</h2><p className="notes-subtitle">Organize {campaignName} sem automatizar revelações ou decisões da história.</p></div>
      <span className="count-badge">{data.arcs.length} arcos · {data.sessions.length} sessões</span>
    </div>
    <div className="planning-tabs" role="tablist" aria-label="Planejamento da campanha">
      <button type="button" role="tab" aria-selected={tab === "arcs"} className={tab === "arcs" ? "active" : ""} onClick={() => setTab("arcs")}>Arcos e conexões</button>
      <button type="button" role="tab" aria-selected={tab === "sessions"} className={tab === "sessions" ? "active" : ""} onClick={() => setTab("sessions")}>Preparar sessões</button>
    </div>
    {message && <p className="operation-message" role="status">{message}</p>}
    {loading ? <div className="empty-state"><p>Reunindo os cadernos da campanha…</p></div> : tab === "arcs" ? <div className="planning-layout">
      <div className="planning-records">
        <div className="planning-subheading"><div><p className="eyebrow">LINHAS DA HISTÓRIA</p><h3>Arcos da campanha</h3></div><button type="button" className="secondary-button compact-button" onClick={() => setArcDraft(makeArc())}>Novo arco</button></div>
        {data.arcs.length === 0 ? <div className="empty-state compact-empty"><strong>Seu mapa da história começa aqui</strong><p>Crie um arco para reunir missões, NPCs, arquivos e pistas já cadastradas.</p></div> : data.arcs.map((arc) => <article className={arcDraft.id === arc.id ? "planning-arc-card selected" : "planning-arc-card"} key={arc.id}>
          <button type="button" className="planning-arc-open" onClick={() => editArc(arc)}><span className="planning-status">{statuses.find(([value]) => value === arc.status)?.[1] ?? "Ideia"}</span><strong>{arc.title}</strong><span>{arc.description || "Sem resumo"}</span></button>
          <div className="planning-link-chips">{arc.links.map((link) => <span key={link.type + link.id}>{link.label}: {link.title}</span>)}</div>
          <div className="planning-card-actions"><button className="secondary-button compact-button" type="button" onClick={() => editArc(arc)}>Editar</button><button className="danger-button" type="button" disabled={busy} onClick={() => void deleteArc(arc)}>Excluir</button></div>
        </article>)}
      </div>
      <form className="planning-editor" onSubmit={(event) => void saveArc(event)}>
        <p className="eyebrow">CADERNO DO MESTRE</p><h3>{arcDraft.id ? "Editar arco" : "Novo arco narrativo"}</h3>
        <label>Título<input value={arcDraft.title} onChange={(event) => setArcDraft({ ...arcDraft, title: event.target.value })} minLength={2} maxLength={120} placeholder="Ex.: As cinzas de Valedouro" required /></label>
        <label>Etapa<select value={arcDraft.status} onChange={(event) => setArcDraft({ ...arcDraft, status: event.target.value })}>{statuses.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Resumo para orientar sua preparação<textarea rows={3} value={arcDraft.description} onChange={(event) => setArcDraft({ ...arcDraft, description: event.target.value })} maxLength={10000} placeholder="Qual é o conflito ou a pergunta central deste arco?" /></label>
        <div className="planning-source-picker"><strong>Conectar conteúdo da campanha</strong><p>Os vínculos apontam para os registros originais e acompanham as alterações.</p>{data.sources.length === 0 ? <span>Cadastre missões, NPCs, arquivos ou pistas para reuni-los aqui.</span> : <div className="planning-source-list">{data.sources.map((source) => { const selected = arcDraft.links.some((link) => link.type === source.type && link.id === source.id); return <label key={source.type + source.id} className={selected ? "planning-source selected" : "planning-source"}><input type="checkbox" checked={selected} onChange={() => toggleLink(source)} /><span>{source.type === "quest" ? "Missão" : source.type === "npc" ? "Personagem" : source.type === "library" ? "Arquivo" : "Pista"}</span><strong>{source.title}</strong></label>; })}</div>}</div>
        <label className="planning-private-field">Notas secretas do Mestre<textarea rows={5} value={arcDraft.privateNotes} onChange={(event) => setArcDraft({ ...arcDraft, privateNotes: event.target.value })} maxLength={50000} placeholder="Possibilidades, segredos, alternativas e lembretes. Só você acessa estas notas." /></label>
        <div className="planning-form-actions"><button className="primary-button" type="submit" disabled={busy}>{busy ? "Salvando…" : "Salvar arco"}</button>{arcDraft.id && <button className="secondary-button" type="button" onClick={() => setArcDraft(makeArc())}>Cancelar edição</button>}</div>
      </form>
    </div> : <div className="planning-layout">
      <div className="planning-records">
        <div className="planning-subheading"><div><p className="eyebrow">AGENDA E MEMÓRIA</p><h3>Sessões planejadas</h3></div><button type="button" className="secondary-button compact-button" onClick={() => setSessionDraft(makeSession())}>Nova sessão</button></div>
        {data.sessions.length === 0 ? <div className="empty-state compact-empty"><strong>Nenhuma sessão preparada</strong><p>Monte uma pauta agora e registre depois o que aconteceu e os próximos passos.</p></div> : data.sessions.map((session) => <article className="planning-session-card" key={session.id}><div className="planning-session-date">{session.scheduledAt ? new Date(session.scheduledAt + (session.scheduledAt.length === 10 ? "T12:00:00" : "")).toLocaleDateString("pt-BR", { dateStyle: "long" }) : "Data a definir"}</div><h3>{session.title}</h3><span>{data.arcs.find((arc) => arc.id === session.arcId)?.title || "Sem arco associado"}</span>{session.summary && <p><strong>O que aconteceu:</strong> {session.summary}</p>}{session.nextSteps && <p><strong>Próximos passos:</strong> {session.nextSteps}</p>}<div className="planning-card-actions"><button className="secondary-button compact-button" type="button" onClick={() => { setSessionDraft({ ...session }); setMessage(""); }}>Abrir preparação</button><button className="danger-button" type="button" onClick={() => void deleteSession(session)}>Excluir</button></div></article>)}
      </div>
      <form className="planning-editor" onSubmit={(event) => void saveSession(event)}>
        <p className="eyebrow">MESA DO MESTRE</p><h3>{sessionDraft.id ? "Editar sessão" : "Preparar próxima sessão"}</h3>
        <label>Título<input value={sessionDraft.title} onChange={(event) => setSessionDraft({ ...sessionDraft, title: event.target.value })} minLength={2} maxLength={120} required placeholder="Ex.: A travessia da mata" /></label>
        <div className="planning-inline-fields"><label>Data planejada<input type="date" value={sessionDraft.scheduledAt?.slice(0, 10) ?? ""} onChange={(event) => setSessionDraft({ ...sessionDraft, scheduledAt: event.target.value || null })} /></label><label>Arco relacionado<select value={sessionDraft.arcId ?? ""} onChange={(event) => setSessionDraft({ ...sessionDraft, arcId: event.target.value || null })}><option value="">Sem arco</option>{data.arcs.map((arc) => <option key={arc.id} value={arc.id}>{arc.title}</option>)}</select></label></div>
        <label>Pauta e lembretes<textarea rows={4} value={sessionDraft.agenda} onChange={(event) => setSessionDraft({ ...sessionDraft, agenda: event.target.value })} maxLength={30000} placeholder="Cenas possíveis, perguntas para a mesa, locais a preparar…" /></label>
        <label className="planning-private-field">Segredos e notas privadas<textarea rows={3} value={sessionDraft.privateNotes} onChange={(event) => setSessionDraft({ ...sessionDraft, privateNotes: event.target.value })} maxLength={30000} placeholder="Detalhes que você quer ter à mão como Mestre." /></label>
        <label>Resumo depois da sessão<textarea rows={3} value={sessionDraft.summary} onChange={(event) => setSessionDraft({ ...sessionDraft, summary: event.target.value })} maxLength={30000} placeholder="Registre o que de fato aconteceu na mesa." /></label>
        <label>Próximos passos<textarea rows={3} value={sessionDraft.nextSteps} onChange={(event) => setSessionDraft({ ...sessionDraft, nextSteps: event.target.value })} maxLength={30000} placeholder="O que ficou para retomar na próxima preparação?" /></label>
        <div className="planning-form-actions"><button className="primary-button" type="submit" disabled={busy}>{busy ? "Salvando…" : "Salvar sessão"}</button>{sessionDraft.id && <button className="secondary-button" type="button" onClick={() => setSessionDraft(makeSession())}>Cancelar edição</button>}</div>
      </form>
    </div>}
  </section>;
}
