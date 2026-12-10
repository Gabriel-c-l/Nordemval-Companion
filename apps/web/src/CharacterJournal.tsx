import { useEffect, useState, type FormEvent } from "react";
import { campaignSocket } from "./realtime";

type Visibility = "private" | "master";
type JournalEntry = {
  id: string;
  campaignId: string;
  playerId: string;
  playerName: string;
  title: string;
  content: string;
  entryDate: string;
  visibility: Visibility;
  createdAt: string;
  updatedAt: string;
};
type ApiError = { error?: string };
type Props = { campaignId: string; campaignName: string; isMaster: boolean };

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

function today(): string {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return year + "-" + month + "-" + day;
}

function displayDate(value: string): string {
  const [year, month, day] = value.split("-");
  return day + "/" + month + "/" + year;
}

function displayUpdatedAt(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

export function CharacterJournal({ campaignId, campaignName, isMaster }: Props) {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [entryDate, setEntryDate] = useState(today);
  const [content, setContent] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");

  async function loadEntries() {
    const result = await request<{ entries: JournalEntry[] }>("/api/campaigns/" + campaignId + "/journal");
    setEntries(result.entries);
  }

  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = await request<{ entries: JournalEntry[] }>("/api/campaigns/" + campaignId + "/journal");
      if (active) setEntries(result.entries);
    };
    setLoading(true);
    load()
      .catch((error: unknown) => {
        if (active) setMessage(error instanceof Error ? error.message : "Não foi possível carregar o diário.");
      })
      .finally(() => { if (active) setLoading(false); });

    const handleJournalUpdate = (payload: { campaignId: string; playerId: string; entryId: string }) => {
      if (payload?.campaignId !== campaignId) return;
      void load().then(() => {
        if (active) setMessage(isMaster ? "Um diário compartilhado foi atualizado." : "Diário atualizado em outro dispositivo.");
      }).catch(() => undefined);
    };
    campaignSocket.on("campaign:journal:update", handleJournalUpdate);
    return () => { active = false; campaignSocket.off("campaign:journal:update", handleJournalUpdate); };
  }, [campaignId, isMaster]);

  useEffect(() => {
    if (selectedId && !entries.some((entry) => entry.id === selectedId)) {
      setSelectedId(null);
      setTitle("");
      setContent("");
      setVisibility("private");
      setEntryDate(today());
    }
  }, [entries, selectedId]);

  function startNewEntry() {
    setSelectedId(null);
    setTitle("");
    setEntryDate(today());
    setContent("");
    setVisibility("private");
    setMessage("");
  }

  function editEntry(entry: JournalEntry) {
    setSelectedId(entry.id);
    setTitle(entry.title);
    setEntryDate(entry.entryDate);
    setContent(entry.content);
    setVisibility(entry.visibility);
    setMessage("");
  }

  async function saveEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || !content.trim() || !entryDate) {
      setMessage("Preencha o título, a data e o texto da entrada.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const payload = { title: title.trim(), entryDate, content: content.trim(), visibility };
      if (selectedId) {
        await request("/api/campaigns/" + campaignId + "/journal/" + selectedId, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        setMessage("Entrada atualizada.");
      } else {
        await request("/api/campaigns/" + campaignId + "/journal", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        setMessage("Entrada registrada no diário.");
        startNewEntry();
      }
      await loadEntries();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar a entrada.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteEntry(entry: JournalEntry) {
    if (!window.confirm("Excluir a entrada \"" + entry.title + "\"? Essa ação não pode ser desfeita.")) return;
    setBusy(true);
    setMessage("");
    try {
      await request("/api/campaigns/" + campaignId + "/journal/" + entry.id, { method: "DELETE" });
      if (selectedId === entry.id) startNewEntry();
      await loadEntries();
      setMessage("Entrada excluída.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível excluir a entrada.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel journal-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">CHARACTER JOURNAL</p>
          <h2>Diário do personagem</h2>
          <p className="notes-subtitle">
            {campaignName} · {isMaster
              ? "Entradas que os jogadores decidiram compartilhar com você."
              : "Registre lembranças, acontecimentos, suspeitas e pensamentos do seu personagem."}
          </p>
        </div>
        {!isMaster && <span className="count-badge">{entries.length}</span>}
      </div>

      {message && <p className="operation-message journal-message" role="status">{message}</p>}

      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando diário…</p></div>
      ) : isMaster ? (
        entries.length === 0 ? (
          <div className="empty-state compact-empty">
            <strong>Nenhum diário compartilhado</strong>
            <p>Os jogadores podem escolher compartilhar entradas específicas com você. Entradas privadas não aparecem nesta área.</p>
          </div>
        ) : (
          <div className="journal-shared-list">
            {entries.map((entry) => (
              <article className="journal-shared-card" key={entry.id} id={"source-journal-" + entry.id}>
                <div className="journal-entry-meta">
                  <span>{entry.playerName}</span>
                  <time>{displayDate(entry.entryDate)}</time>
                </div>
                <h3>{entry.title}</h3>
                <p>{entry.content}</p>
                <small>Atualizado em {displayUpdatedAt(entry.updatedAt)}</small>
              </article>
            ))}
          </div>
        )
      ) : (
        <div className="journal-player-layout">
          <aside className="journal-sidebar">
            <div className="journal-sidebar-heading">
              <strong>Minhas entradas</strong>
              <button className="primary-button compact-button" type="button" onClick={startNewEntry} disabled={busy}>Nova entrada</button>
            </div>
            {entries.length === 0 ? (
              <div className="journal-empty-list">
                <span>Seu diário ainda está em branco.</span>
                <small>Registre o que seu personagem viveu durante a aventura.</small>
              </div>
            ) : (
              <div className="journal-entry-list">
                {entries.map((entry) => (
                  <button
                    className={selectedId === entry.id ? "journal-entry-choice active" : "journal-entry-choice"}
                    type="button"
                    key={entry.id}
                    id={"source-journal-" + entry.id}
                    onClick={() => editEntry(entry)}
                  >
                    <span>{displayDate(entry.entryDate)}</span>
                    <strong>{entry.title}</strong>
                    <small>{entry.visibility === "master" ? "Compartilhado com o Mestre" : "Privado"}</small>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <form className="journal-editor" onSubmit={saveEntry}>
            <div className="journal-editor-heading">
              <div>
                <p className="eyebrow">{selectedId ? "EDIT JOURNAL ENTRY" : "NEW JOURNAL ENTRY"}</p>
                <h3>{selectedId ? "Editar registro" : "Nova lembrança"}</h3>
              </div>
              {selectedId && (
                <button className="danger-button" type="button" onClick={() => {
                  const entry = entries.find((item) => item.id === selectedId);
                  if (entry) void deleteEntry(entry);
                }} disabled={busy}>Excluir</button>
              )}
            </div>
            <label>Título
              <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} placeholder="Ex.: A noite em que encontramos a torre" required />
            </label>
            <label>Data do acontecimento
              <input type="date" value={entryDate} onChange={(event) => setEntryDate(event.target.value)} required />
            </label>
            <label>Relato
              <textarea value={content} onChange={(event) => setContent(event.target.value)} maxLength={30000} rows={12} placeholder="O que aconteceu? O que seu personagem percebeu, sentiu ou decidiu?..." required />
            </label>
            <label>Visibilidade
              <select value={visibility} onChange={(event) => setVisibility(event.target.value as Visibility)}>
                <option value="private">Privado — somente eu</option>
                <option value="master">Compartilhar com o Mestre</option>
              </select>
            </label>
            <p className="journal-privacy-note">
              Entradas privadas ficam visíveis apenas para você. O Mestre só consegue ler as entradas que você compartilhar.
            </p>
            <div className="journal-editor-footer">
              <span>{content.length.toLocaleString("pt-BR")} / 30.000 caracteres</span>
              <button className="primary-button" type="submit" disabled={busy || !title.trim() || !content.trim()}>
                {busy ? "Salvando…" : selectedId ? "Salvar alterações" : "Registrar no diário"}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
