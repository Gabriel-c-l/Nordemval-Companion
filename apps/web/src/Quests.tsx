import { useEffect, useState, type FormEvent } from "react";
import { io } from "socket.io-client";

type QuestStatus = "draft" | "active" | "completed" | "archived";
type AccessLevel = "all" | "selected";
type ObjectiveStatus = "pending" | "in_progress" | "completed";
type Player = { id: string; name: string };
type Objective = {
  id: string;
  title: string;
  description: string;
  assignedPlayerId: string | null;
  assignedPlayerName: string | null;
  status: ObjectiveStatus;
};
type Quest = {
  id: string;
  title: string;
  description: string;
  status: QuestStatus;
  accessLevel: AccessLevel;
  accessPlayerIds: string[];
  objectives: Objective[];
  updatedAt: string;
};
type QuestData = { quests: Quest[]; players: Player[]; currentPlayerId: string | null };
type QuestDraft = { title: string; description: string; status: QuestStatus; accessLevel: AccessLevel; playerIds: string[] };
type ObjectiveDraft = { title: string; description: string; assignedPlayerId: string | null; status: ObjectiveStatus };
type ApiError = { error?: string };

const emptyData = (): QuestData => ({ quests: [], players: [], currentPlayerId: null });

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

const questStatusLabels: Record<QuestStatus, string> = {
  draft: "Rascunho",
  active: "Ativa",
  completed: "Concluída",
  archived: "Arquivada",
};
const objectiveStatusLabels: Record<ObjectiveStatus, string> = {
  pending: "Pendente",
  in_progress: "Em andamento",
  completed: "Concluído",
};
const statusOptions: ObjectiveStatus[] = ["pending", "in_progress", "completed"];

type ObjectiveCardProps = {
  objective: Objective;
  players: Player[];
  isMaster: boolean;
  canUpdate: boolean;
  busy: boolean;
  onMasterSave: (draft: ObjectiveDraft) => Promise<void>;
  onProgressSave: (status: ObjectiveStatus) => Promise<void>;
  onDelete: () => void;
};

function ObjectiveCard({ objective, players, isMaster, canUpdate, busy, onMasterSave, onProgressSave, onDelete }: ObjectiveCardProps) {
  const [title, setTitle] = useState(objective.title);
  const [description, setDescription] = useState(objective.description);
  const [assignedPlayerId, setAssignedPlayerId] = useState(objective.assignedPlayerId ?? "");
  const [status, setStatus] = useState<ObjectiveStatus>(objective.status);

  useEffect(() => {
    setTitle(objective.title);
    setDescription(objective.description);
    setAssignedPlayerId(objective.assignedPlayerId ?? "");
    setStatus(objective.status);
  }, [objective]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim()) return;
    await onMasterSave({ title: title.trim(), description: description.trim(), assignedPlayerId: assignedPlayerId || null, status });
  }

  return (
    <article className="quest-objective">
      <div className="quest-objective-symbol" aria-hidden="true">{objective.status === "completed" ? "✓" : "○"}</div>
      {isMaster ? (
        <form className="quest-objective-edit" onSubmit={submit}>
          <div className="quest-objective-fields">
            <label>Objetivo
              <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={140} required />
            </label>
            <label>Responsável
              <select value={assignedPlayerId} onChange={(event) => setAssignedPlayerId(event.target.value)}>
                <option value="">Sem responsável</option>
                {players.map((player) => <option value={player.id} key={player.id}>{player.name}</option>)}
              </select>
            </label>
            <label className="quest-objective-description">Detalhes
              <input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1500} placeholder="Detalhes opcionais" />
            </label>
            <label>Andamento
              <select value={status} onChange={(event) => setStatus(event.target.value as ObjectiveStatus)}>
                {statusOptions.map((option) => <option value={option} key={option}>{objectiveStatusLabels[option]}</option>)}
              </select>
            </label>
          </div>
          <div className="quest-objective-actions">
            <button className="secondary-button compact-button" type="submit" disabled={busy || !title.trim()}>Salvar objetivo</button>
            <button className="danger-button" type="button" onClick={onDelete} disabled={busy}>Excluir</button>
          </div>
        </form>
      ) : (
        <div className="quest-objective-player">
          <div className="quest-objective-copy">
            <strong>{objective.title}</strong>
            {objective.description && <p>{objective.description}</p>}
            <small>{objective.assignedPlayerName ? "Responsável: " + objective.assignedPlayerName : "Sem responsável definido"}</small>
          </div>
          {canUpdate ? (
            <label className="quest-progress-control">Seu andamento
              <select value={status} onChange={(event) => {
                const next = event.target.value as ObjectiveStatus;
                setStatus(next);
                void onProgressSave(next);
              }} disabled={busy}>
                {statusOptions.map((option) => <option value={option} key={option}>{objectiveStatusLabels[option]}</option>)}
              </select>
            </label>
          ) : (
            <span className={"quest-status-pill objective-" + objective.status}>{objectiveStatusLabels[objective.status]}</span>
          )}
        </div>
      )}
    </article>
  );
}

type MasterQuestCardProps = {
  quest: Quest;
  players: Player[];
  busy: boolean;
  onSave: (draft: QuestDraft) => Promise<void>;
  onDelete: () => void;
  onAddObjective: (draft: Omit<ObjectiveDraft, "status">) => Promise<void>;
  onSaveObjective: (objectiveId: string, draft: ObjectiveDraft) => Promise<void>;
  onDeleteObjective: (objective: Objective) => void;
};

function MasterQuestCard({ quest, players, busy, onSave, onDelete, onAddObjective, onSaveObjective, onDeleteObjective }: MasterQuestCardProps) {
  const [title, setTitle] = useState(quest.title);
  const [description, setDescription] = useState(quest.description);
  const [status, setStatus] = useState<QuestStatus>(quest.status);
  const [accessLevel, setAccessLevel] = useState<AccessLevel>(quest.accessLevel);
  const [playerIds, setPlayerIds] = useState<string[]>(quest.accessPlayerIds);
  const [objectiveTitle, setObjectiveTitle] = useState("");
  const [objectiveDescription, setObjectiveDescription] = useState("");
  const [objectivePlayerId, setObjectivePlayerId] = useState("");

  useEffect(() => {
    setTitle(quest.title);
    setDescription(quest.description);
    setStatus(quest.status);
    setAccessLevel(quest.accessLevel);
    setPlayerIds(quest.accessPlayerIds);
  }, [quest]);

  function togglePlayer(playerId: string) {
    setPlayerIds((current) => current.includes(playerId)
      ? current.filter((id) => id !== playerId)
      : [...current, playerId]);
  }

  async function saveQuest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await onSave({ title: title.trim(), description: description.trim(), status, accessLevel, playerIds });
  }

  async function createObjective(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!objectiveTitle.trim()) return;
    await onAddObjective({
      title: objectiveTitle.trim(),
      description: objectiveDescription.trim(),
      assignedPlayerId: objectivePlayerId || null,
    });
    setObjectiveTitle("");
    setObjectiveDescription("");
    setObjectivePlayerId("");
  }

  const completedCount = quest.objectives.filter((objective) => objective.status === "completed").length;
  const totalCount = quest.objectives.length;

  return (
    <article className="quest-master-card">
      <div className="quest-card-heading">
        <div>
          <span className={"quest-status-pill quest-" + quest.status}>{questStatusLabels[quest.status]}</span>
          <small>{accessLevel === "all" ? "Visível para todos os jogadores" : "Visível para " + playerIds.length + " jogador(es)"}</small>
        </div>
        <button className="danger-button" type="button" onClick={onDelete} disabled={busy}>Excluir missão</button>
      </div>
      <form className="quest-master-form" onSubmit={saveQuest}>
        <label>Título da missão
          <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} required />
        </label>
        <label>Descrição
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={5000} rows={3} placeholder="Contexto, pistas, recompensas ou informações conhecidas..." />
        </label>
        <div className="quest-settings-row">
          <label>Situação
            <select value={status} onChange={(event) => setStatus(event.target.value as QuestStatus)}>
              {(["draft", "active", "completed", "archived"] as QuestStatus[]).map((option) => (
                <option value={option} key={option}>{questStatusLabels[option]}</option>
              ))}
            </select>
          </label>
          <label>Visibilidade
            <select value={accessLevel} onChange={(event) => setAccessLevel(event.target.value as AccessLevel)}>
              <option value="all">Todos os jogadores</option>
              <option value="selected">Jogadores selecionados</option>
            </select>
          </label>
        </div>
        {accessLevel === "selected" && (
          <div className="quest-recipient-list">
            {players.map((player) => (
              <label className="quest-recipient-option" key={player.id}>
                <input type="checkbox" checked={playerIds.includes(player.id)} onChange={() => togglePlayer(player.id)} />
                {player.name}
              </label>
            ))}
            {players.length === 0 && <small>Não há jogadores nesta campanha.</small>}
          </div>
        )}
        <div className="quest-save-row">
          <span>{completedCount}/{totalCount} objetivos concluídos</span>
          <button className="primary-button compact-button" type="submit" disabled={busy || title.trim().length < 2 || (accessLevel === "selected" && playerIds.length === 0)}>
            Salvar missão
          </button>
        </div>
      </form>

      <div className="quest-objectives-section">
        <div className="quest-section-heading"><strong>Objetivos</strong><span>{totalCount}</span></div>
        {quest.objectives.length === 0 ? (
          <div className="quest-inline-empty">Esta missão ainda não possui objetivos.</div>
        ) : (
          <div className="quest-objectives-list">
            {quest.objectives.map((objective) => (
              <ObjectiveCard
                key={objective.id}
                objective={objective}
                players={players}
                isMaster
                canUpdate={false}
                busy={busy}
                onMasterSave={(draft) => onSaveObjective(objective.id, draft)}
                onProgressSave={async () => undefined}
                onDelete={() => onDeleteObjective(objective)}
              />
            ))}
          </div>
        )}
        <form className="quest-add-objective" onSubmit={createObjective}>
          <strong>Adicionar objetivo</strong>
          <label>Título
            <input value={objectiveTitle} onChange={(event) => setObjectiveTitle(event.target.value)} maxLength={140} placeholder="Ex.: Encontrar a entrada das ruínas" required />
          </label>
          <div className="quest-add-objective-row">
            <label>Detalhes
              <input value={objectiveDescription} onChange={(event) => setObjectiveDescription(event.target.value)} maxLength={1500} placeholder="Instruções opcionais" />
            </label>
            <label>Responsável
              <select value={objectivePlayerId} onChange={(event) => setObjectivePlayerId(event.target.value)}>
                <option value="">Sem responsável</option>
                {players.map((player) => <option key={player.id} value={player.id}>{player.name}</option>)}
              </select>
            </label>
          </div>
          <button className="secondary-button compact-button" type="submit" disabled={busy || !objectiveTitle.trim()}>Adicionar objetivo</button>
        </form>
      </div>
    </article>
  );
}

type PlayerQuestCardProps = {
  quest: Quest;
  playerId: string;
  busy: boolean;
  onProgressSave: (objectiveId: string, status: ObjectiveStatus) => Promise<void>;
};

function PlayerQuestCard({ quest, playerId, busy, onProgressSave }: PlayerQuestCardProps) {
  const completed = quest.objectives.filter((objective) => objective.status === "completed").length;
  const total = quest.objectives.length;
  const percent = total === 0 ? 0 : Math.round(completed / total * 100);
  return (
    <article className="quest-player-card">
      <div className="quest-card-heading">
        <div>
          <span className={"quest-status-pill quest-" + quest.status}>{questStatusLabels[quest.status]}</span>
        </div>
        {total > 0 && <strong className="quest-progress-count">{completed}/{total}</strong>}
      </div>
      <h3>{quest.title}</h3>
      {quest.description && <p className="quest-player-description">{quest.description}</p>}
      {total > 0 && (
        <div className="quest-progress-track" role="progressbar" aria-label="Objetivos concluídos" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span style={{ width: percent + "%" }} />
        </div>
      )}
      {quest.objectives.length === 0 ? (
        <div className="quest-inline-empty">O Mestre ainda não adicionou objetivos.</div>
      ) : (
        <div className="quest-player-objectives">
          {quest.objectives.map((objective) => {
            const canUpdate = quest.status === "active" && objective.assignedPlayerId === playerId;
            return (
              <ObjectiveCard
                key={objective.id}
                objective={objective}
                players={[]}
                isMaster={false}
                canUpdate={canUpdate}
                busy={busy}
                onMasterSave={async () => undefined}
                onProgressSave={(status) => onProgressSave(objective.id, status)}
                onDelete={() => undefined}
              />
            );
          })}
        </div>
      )}
    </article>
  );
}

type Props = { campaignId: string; campaignName: string; isMaster: boolean };

export function Quests({ campaignId, campaignName, isMaster }: Props) {
  const [data, setData] = useState<QuestData>(emptyData);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newStatus, setNewStatus] = useState<QuestStatus>("draft");
  const [newAccessLevel, setNewAccessLevel] = useState<AccessLevel>("all");
  const [newPlayerIds, setNewPlayerIds] = useState<string[]>([]);

  async function refresh() {
    const result = await request<QuestData>("/api/campaigns/" + encodeURIComponent(campaignId) + "/quests");
    setData(result);
  }

  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = await request<QuestData>("/api/campaigns/" + encodeURIComponent(campaignId) + "/quests");
      if (active) setData(result);
    };
    setLoading(true);
    load()
      .catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "Não foi possível carregar as missões."); })
      .finally(() => { if (active) setLoading(false); });

    const socket = io({ autoConnect: false });
    socket.on("campaign:quests:update", (payload: { campaignId: string }) => {
      if (payload?.campaignId !== campaignId) return;
      void load().then(() => { if (active) setMessage("Missões e objetivos atualizados."); }).catch(() => undefined);
    });
    socket.connect();
    return () => { active = false; socket.disconnect(); };
  }, [campaignId, isMaster]);

  async function perform(action: () => Promise<void>, successMessage: string) {
    setBusy(true);
    setMessage("");
    try {
      await action();
      await refresh();
      setMessage(successMessage);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar as alterações.");
    } finally {
      setBusy(false);
    }
  }

  async function createQuest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const draft: QuestDraft = {
      title: newTitle.trim(),
      description: newDescription.trim(),
      status: newStatus,
      accessLevel: newAccessLevel,
      playerIds: newAccessLevel === "selected" ? newPlayerIds : [],
    };
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests", { method: "POST", body: JSON.stringify(draft) });
      setNewTitle("");
      setNewDescription("");
      setNewStatus("draft");
      setNewAccessLevel("all");
      setNewPlayerIds([]);
    }, "Missão criada.");
  }

  async function updateQuest(questId: string, draft: QuestDraft) {
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + questId, { method: "PATCH", body: JSON.stringify(draft) });
    }, "Missão atualizada.");
  }

  async function deleteQuest(quest: Quest) {
    if (!window.confirm("Excluir a missão \"" + quest.title + "\" e todos os seus objetivos?")) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + quest.id, { method: "DELETE" });
    }, "Missão excluída.");
  }

  async function addObjective(questId: string, draft: Omit<ObjectiveDraft, "status">) {
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + questId + "/objectives", { method: "POST", body: JSON.stringify(draft) });
    }, "Objetivo adicionado.");
  }

  async function updateObjective(questId: string, objectiveId: string, draft: ObjectiveDraft) {
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + questId + "/objectives/" + objectiveId, {
        method: "PATCH",
        body: JSON.stringify(draft),
      });
    }, "Objetivo atualizado.");
  }

  async function updateProgress(questId: string, objectiveId: string, status: ObjectiveStatus) {
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + questId + "/objectives/" + objectiveId, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
    }, "Andamento atualizado.");
  }

  async function deleteObjective(questId: string, objective: Objective) {
    if (!window.confirm("Excluir o objetivo \"" + objective.title + "\"?")) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/quests/" + questId + "/objectives/" + objective.id, { method: "DELETE" });
    }, "Objetivo excluído.");
  }

  function toggleNewPlayer(playerId: string) {
    setNewPlayerIds((current) => current.includes(playerId)
      ? current.filter((id) => id !== playerId)
      : [...current, playerId]);
  }

  return (
    <section className="panel quests-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">QUEST LOG</p>
          <h2>Missões e objetivos</h2>
          <p className="notes-subtitle">
            {campaignName} · {isMaster
              ? "Crie missões, distribua objetivos e acompanhe o progresso do grupo."
              : "Acompanhe as missões disponíveis e atualize os objetivos sob sua responsabilidade."}
          </p>
        </div>
        <span className="count-badge">{data.quests.length}</span>
      </div>

      {message && <p className="operation-message quests-message" role="status">{message}</p>}

      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando missões…</p></div>
      ) : isMaster ? (
        <>
          <form className="quest-create-form" onSubmit={createQuest}>
            <div className="quest-create-heading">
              <div><p className="eyebrow">NEW QUEST</p><h3>Nova missão</h3></div>
              <span>O rascunho fica visível apenas para você.</span>
            </div>
            <label>Título
              <input value={newTitle} onChange={(event) => setNewTitle(event.target.value)} maxLength={120} placeholder="Ex.: O segredo sob a cidade" required />
            </label>
            <label>Descrição
              <textarea value={newDescription} onChange={(event) => setNewDescription(event.target.value)} maxLength={5000} rows={3} placeholder="Apresente o contexto e o que os personagens sabem..." />
            </label>
            <div className="quest-settings-row">
              <label>Situação inicial
                <select value={newStatus} onChange={(event) => setNewStatus(event.target.value as QuestStatus)}>
                  {(["draft", "active", "completed", "archived"] as QuestStatus[]).map((option) => (
                    <option value={option} key={option}>{questStatusLabels[option]}</option>
                  ))}
                </select>
              </label>
              <label>Visibilidade
                <select value={newAccessLevel} onChange={(event) => setNewAccessLevel(event.target.value as AccessLevel)}>
                  <option value="all">Todos os jogadores</option>
                  <option value="selected">Jogadores selecionados</option>
                </select>
              </label>
            </div>
            {newAccessLevel === "selected" && (
              <div className="quest-recipient-list">
                {data.players.map((player) => (
                  <label className="quest-recipient-option" key={player.id}>
                    <input type="checkbox" checked={newPlayerIds.includes(player.id)} onChange={() => toggleNewPlayer(player.id)} />
                    {player.name}
                  </label>
                ))}
                {data.players.length === 0 && <small>Convide jogadores para a campanha antes de criar uma missão selecionada.</small>}
              </div>
            )}
            <button className="primary-button compact-button" type="submit" disabled={busy || newTitle.trim().length < 2 || (newAccessLevel === "selected" && newPlayerIds.length === 0)}>
              Criar missão
            </button>
          </form>

          <div className="quest-list-heading"><strong>Missões da campanha</strong><span>{data.quests.length} no total</span></div>
          {data.quests.length === 0 ? (
            <div className="empty-state compact-empty"><strong>Nenhuma missão criada</strong><p>Crie uma missão acima. Enquanto estiver em rascunho, somente você poderá vê-la.</p></div>
          ) : (
            <div className="quest-master-list">
              {data.quests.map((quest) => (
                <MasterQuestCard
                  key={quest.id}
                  quest={quest}
                  players={data.players}
                  busy={busy}
                  onSave={(draft) => updateQuest(quest.id, draft)}
                  onDelete={() => void deleteQuest(quest)}
                  onAddObjective={(draft) => addObjective(quest.id, draft)}
                  onSaveObjective={(objectiveId, draft) => updateObjective(quest.id, objectiveId, draft)}
                  onDeleteObjective={(objective) => void deleteObjective(quest.id, objective)}
                />
              ))}
            </div>
          )}
        </>
      ) : data.quests.length === 0 ? (
        <div className="empty-state compact-empty"><strong>Nenhuma missão disponível</strong><p>Quando o Mestre compartilhar uma missão com você, ela aparecerá aqui.</p></div>
      ) : (
        <div className="quest-player-list">
          {data.quests.map((quest) => (
            <PlayerQuestCard
              key={quest.id}
              quest={quest}
              playerId={data.currentPlayerId ?? ""}
              busy={busy}
              onProgressSave={(objectiveId, status) => updateProgress(quest.id, objectiveId, status)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
