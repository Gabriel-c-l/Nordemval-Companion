import { useEffect, useState, type FormEvent } from "react";
import { io } from "socket.io-client";

type AccessLevel = "private" | "all" | "selected";
type LibraryFolder = { id: string; name: string; createdAt: string };
type LibraryPlayer = { id: string; name: string };
type LibraryFile = {
  id: string;
  folderId: string | null;
  folderName: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  description: string;
  accessLevel: AccessLevel;
  uploadedByName: string;
  createdAt: string;
  updatedAt: string;
  accessPlayerIds: string[];
};
type LibraryData = { folders: LibraryFolder[]; files: LibraryFile[]; players: LibraryPlayer[] };
type ApiError = { error?: string };

type FileAccessDraft = {
  folderName: string;
  description: string;
  accessLevel: AccessLevel;
  playerIds: string[];
};

const emptyLibrary = (): LibraryData => ({ folders: [], files: [], players: [] });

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

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " KB";
  return (bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " MB";
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function isPreviewable(mimeType: string): boolean {
  return mimeType === "application/pdf" || mimeType.startsWith("image/") ||
    mimeType === "text/plain" || mimeType === "text/markdown";
}

function downloadPath(campaignId: string, fileId: string, inline = false): string {
  return "/api/campaigns/" + encodeURIComponent(campaignId) + "/library/" + encodeURIComponent(fileId) +
    "/download" + (inline ? "?inline=1" : "");
}

type MasterFileCardProps = {
  campaignId: string;
  file: LibraryFile;
  folders: LibraryFolder[];
  players: LibraryPlayer[];
  busy: boolean;
  onSave: (fileId: string, draft: FileAccessDraft) => Promise<void>;
  onDelete: (file: LibraryFile) => void;
};

function MasterFileCard({ campaignId, file, folders, players, busy, onSave, onDelete }: MasterFileCardProps) {
  const [folderName, setFolderName] = useState(file.folderName);
  const [description, setDescription] = useState(file.description);
  const [accessLevel, setAccessLevel] = useState<AccessLevel>(file.accessLevel);
  const [playerIds, setPlayerIds] = useState<string[]>(file.accessPlayerIds);

  useEffect(() => {
    setFolderName(file.folderName);
    setDescription(file.description);
    setAccessLevel(file.accessLevel);
    setPlayerIds(file.accessPlayerIds);
  }, [file]);

  function togglePlayer(playerId: string) {
    setPlayerIds((current) => current.includes(playerId)
      ? current.filter((id) => id !== playerId)
      : [...current, playerId]);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void onSave(file.id, { folderName, description, accessLevel, playerIds });
  }

  const accessLabel = file.accessLevel === "all" ? "Todos os jogadores" :
    file.accessLevel === "selected" ? file.accessPlayerIds.length + " jogador(es)" : "Somente Mestre";

  return (
    <article className="library-file-card" id={"source-library-" + file.id}>
      <div className="library-file-main">
        {file.mimeType.startsWith("image/") ? <img className="library-image-thumb" src={downloadPath(campaignId, file.id, true)} alt={file.name} /> :
        <span className="library-file-icon" aria-hidden="true">▤</span>
        }
        <div className="library-file-info">
          <strong>{file.name}</strong>
          <span>{file.folderName} · {formatSize(file.sizeBytes)} · {formatDate(file.createdAt)}</span>
          <small>{accessLabel} · Adicionado por {file.uploadedByName}</small>
          {file.description && <p>{file.description}</p>}
        </div>
        <div className="library-file-actions">
          {isPreviewable(file.mimeType) && <a href={downloadPath(campaignId, file.id, true)} target="_blank" rel="noreferrer">Visualizar</a>}
          <a href={downloadPath(campaignId, file.id)}>Baixar</a>
          <button className="danger-button" type="button" onClick={() => onDelete(file)} disabled={busy}>Excluir</button>
        </div>
      </div>
      <details className="library-file-settings">
        <summary>Organizar e compartilhar</summary>
        <form className="library-file-settings-form" onSubmit={submit}>
          <label>Pasta
            <select value={folderName} onChange={(event) => setFolderName(event.target.value)}>
              {folders.map((folder) => <option key={folder.id} value={folder.name}>{folder.name}</option>)}
            </select>
          </label>
          <label>Descrição
            <textarea rows={2} maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
          <label>Quem pode acessar?
            <select value={accessLevel} onChange={(event) => setAccessLevel(event.target.value as AccessLevel)}>
              <option value="private">Somente eu (Mestre)</option>
              <option value="all">Todos os jogadores</option>
              <option value="selected">Jogadores específicos</option>
            </select>
          </label>
          {accessLevel === "selected" && (
            <div className="library-recipient-list">
              {players.length === 0 ? <p className="help-text">Não há jogadores nesta campanha.</p> :
                players.map((player) => (
                  <label key={player.id} className="library-recipient-option">
                    <input type="checkbox" checked={playerIds.includes(player.id)} onChange={() => togglePlayer(player.id)} />
                    <span>{player.name}</span>
                  </label>
                ))}
            </div>
          )}
          <button className="primary-button" type="submit" disabled={busy || (accessLevel === "selected" && playerIds.length === 0)}>
            Salvar alterações
          </button>
        </form>
      </details>
    </article>
  );
}

type Props = { campaignId: string; campaignName: string; isMaster: boolean };

export function CampaignLibrary({ campaignId, campaignName, isMaster }: Props) {
  const [data, setData] = useState<LibraryData>(emptyLibrary);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [filterFolder, setFilterFolder] = useState("all");
  const [search, setSearch] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [uploadFolder, setUploadFolder] = useState("Geral");
  const [uploadDescription, setUploadDescription] = useState("");
  const [uploadAccess, setUploadAccess] = useState<AccessLevel>("private");
  const [uploadPlayerIds, setUploadPlayerIds] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  async function refresh() {
    const response = await request<LibraryData>("/api/campaigns/" + campaignId + "/library");
    setData(response);
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    const load = async () => {
      const response = await request<LibraryData>("/api/campaigns/" + campaignId + "/library");
      if (active) setData(response);
    };
    load()
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : "Não foi possível abrir a biblioteca."))
      .finally(() => { if (active) setLoading(false); });

    const socket = io({ autoConnect: false });
    socket.on("campaign:library:update", (payload: { campaignId: string; fileId: string; fileName: string }) => {
      if (payload?.campaignId !== campaignId) return;
      void load().then(() => {
        if (active && !isMaster && payload.fileName) {
          setMessage("Novo conteúdo compartilhado: " + payload.fileName);
        } else if (active && isMaster && payload.fileName) {
          setMessage("Biblioteca atualizada.");
        }
      }).catch(() => undefined);
    });
    socket.connect();
    return () => { active = false; socket.disconnect(); };
  }, [campaignId, isMaster]);

  useEffect(() => {
    if (data.folders.length > 0 && !data.folders.some((folder) => folder.name === uploadFolder)) {
      setUploadFolder(data.folders[0].name);
    }
  }, [data.folders, uploadFolder]);

  function toggleUploadPlayer(playerId: string) {
    setUploadPlayerIds((current) => current.includes(playerId)
      ? current.filter((id) => id !== playerId)
      : [...current, playerId]);
  }

  async function createFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await request<{ folder: LibraryFolder }>("/api/campaigns/" + campaignId + "/library/folders", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      await refresh();
      setUploadFolder(response.folder.name);
      setFilterFolder(response.folder.name);
      setNewFolderName("");
      setMessage("Pasta criada.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível criar a pasta.");
    } finally {
      setBusy(false);
    }
  }

  async function uploadFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFile) {
      setMessage("Selecione um arquivo para enviar.");
      return;
    }
    if (selectedFile.size <= 0 || selectedFile.size > 20 * 1024 * 1024) {
      setMessage("O arquivo deve ter até 20 MB e não pode estar vazio.");
      return;
    }
    if (uploadAccess === "selected" && uploadPlayerIds.length === 0) {
      setMessage("Selecione ao menos um jogador para compartilhar.");
      return;
    }
    setBusy(true);
    setMessage("");
    const query = new URLSearchParams({
      name: selectedFile.name,
      folder: uploadFolder,
      description: uploadDescription,
      accessLevel: uploadAccess,
      playerIds: JSON.stringify(uploadPlayerIds),
      mimeType: selectedFile.type || "application/octet-stream",
    });
    try {
      const response = await fetch("/api/campaigns/" + campaignId + "/library/upload?" + query.toString(), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/octet-stream" },
        body: selectedFile,
      });
      const payload = await response.json().catch(() => ({})) as ApiError;
      if (!response.ok) throw new Error(payload.error || "Não foi possível enviar o arquivo.");
      await refresh();
      setSelectedFile(null);
      setUploadDescription("");
      setUploadAccess("private");
      setUploadPlayerIds([]);
      const input = document.getElementById("library-file-upload") as HTMLInputElement | null;
      if (input) input.value = "";
      setMessage("Arquivo adicionado à biblioteca.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível enviar o arquivo.");
    } finally {
      setBusy(false);
    }
  }

  async function saveFile(fileId: string, draft: FileAccessDraft) {
    setBusy(true);
    setMessage("");
    try {
      await request("/api/campaigns/" + campaignId + "/library/" + fileId, {
        method: "PATCH",
        body: JSON.stringify(draft),
      });
      await refresh();
      setMessage("Pasta e permissões atualizadas.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível atualizar o arquivo.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile(file: LibraryFile) {
    if (!window.confirm("Excluir definitivamente " + file.name + " da biblioteca?")) return;
    setBusy(true);
    setMessage("");
    try {
      await request("/api/campaigns/" + campaignId + "/library/" + file.id, { method: "DELETE" });
      await refresh();
      setMessage("Arquivo excluído da biblioteca.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível excluir o arquivo.");
    } finally {
      setBusy(false);
    }
  }

  const visibleFiles = data.files.filter((file) => {
    const folderMatches = filterFolder === "all" || file.folderName === filterFolder;
    const searchMatches = !search.trim() ||
      (file.name + " " + file.description + " " + file.folderName).toLocaleLowerCase("pt-BR").includes(search.trim().toLocaleLowerCase("pt-BR"));
    return folderMatches && searchMatches;
  });

  return (
    <section className="panel library-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">CAMPAIGN LIBRARY</p>
          <h2>Biblioteca da campanha</h2>
          <p className="notes-subtitle">{campaignName} · {isMaster ? "Organize arquivos e escolha quem pode acessá-los." : "Documentos, mapas e materiais compartilhados pelo Mestre."}</p>
        </div>
        <span className="count-badge">{data.files.length}</span>
      </div>

      {message && <p className="operation-message library-message" role="status">{message}</p>}

      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando biblioteca…</p></div>
      ) : (
        <>
          {isMaster && (
            <>
              <section className="library-section">
                <div className="character-section-heading">
                  <div><h3>Pastas</h3><p>Separe o material por NPCs, locais, mapas, missões, documentos ou segredos.</p></div>
                </div>
                <div className="library-folder-toolbar">
                  <div className="library-folder-chips">
                    <button type="button" className={filterFolder === "all" ? "library-folder-chip active" : "library-folder-chip"} onClick={() => setFilterFolder("all")}>Todas</button>
                    {data.folders.map((folder) => (
                      <button type="button" key={folder.id} className={filterFolder === folder.name ? "library-folder-chip active" : "library-folder-chip"} onClick={() => setFilterFolder(folder.name)}>
                        {folder.name}
                      </button>
                    ))}
                  </div>
                  <form className="library-new-folder" onSubmit={createFolder}>
                    <input aria-label="Nome da nova pasta" value={newFolderName} onChange={(event) => setNewFolderName(event.target.value)} placeholder="Nova pasta…" maxLength={60} required />
                    <button className="secondary-button" type="submit" disabled={busy}>Criar pasta</button>
                  </form>
                </div>
              </section>

              <section className="library-section">
                <div className="character-section-heading"><div><h3>Adicionar conteúdo</h3><p>PDFs, imagens, textos e outros arquivos de até 20 MB.</p></div></div>
                <form className="library-upload-form" onSubmit={uploadFile}>
                  <label>Arquivo
                    <input id="library-file-upload" type="file" onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)} />
                  </label>
                  <label>Pasta
                    <select value={uploadFolder} onChange={(event) => setUploadFolder(event.target.value)}>
                      {data.folders.length === 0 ? <option value="Geral">Geral</option> : data.folders.map((folder) => <option key={folder.id} value={folder.name}>{folder.name}</option>)}
                    </select>
                  </label>
                  <label>Quem pode acessar?
                    <select value={uploadAccess} onChange={(event) => setUploadAccess(event.target.value as AccessLevel)}>
                      <option value="private">Somente eu (Mestre)</option>
                      <option value="all">Todos os jogadores</option>
                      <option value="selected">Jogadores específicos</option>
                    </select>
                  </label>
                  {uploadAccess === "selected" && (
                    <div className="library-recipient-list upload-recipients">
                      {data.players.length === 0 ? <p className="help-text">Não há jogadores nesta campanha.</p> :
                        data.players.map((player) => (
                          <label className="library-recipient-option" key={player.id}>
                            <input type="checkbox" checked={uploadPlayerIds.includes(player.id)} onChange={() => toggleUploadPlayer(player.id)} />
                            <span>{player.name}</span>
                          </label>
                        ))}
                    </div>
                  )}
                  <label>Descrição (opcional)
                    <textarea rows={2} value={uploadDescription} onChange={(event) => setUploadDescription(event.target.value)} maxLength={1000} placeholder="Contexto ou observações para quem receber o arquivo" />
                  </label>
                  {selectedFile && <p className="library-selected-file">Selecionado: {selectedFile.name} · {formatSize(selectedFile.size)}</p>}
                  <button className="primary-button" type="submit" disabled={busy || !selectedFile || (uploadAccess === "selected" && uploadPlayerIds.length === 0)}>
                    {busy ? "Enviando…" : "Adicionar à biblioteca"}
                  </button>
                </form>
              </section>
            </>
          )}

          <section className="library-section">
            <div className="character-section-heading">
              <div><h3>{isMaster ? "Conteúdo armazenado" : "Conteúdo compartilhado"}</h3><p>{isMaster ? "Arquivos privados ficam visíveis somente para você até serem compartilhados." : "Você só verá arquivos que o Mestre liberou para todos ou para sua conta."}</p></div>
            </div>
            <div className="library-search-toolbar">
              <input aria-label="Buscar arquivos" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar por nome, descrição ou pasta…" />
              {!isMaster && <select aria-label="Filtrar por pasta" value={filterFolder} onChange={(event) => setFilterFolder(event.target.value)}>
                <option value="all">Todas as pastas</option>
                {data.folders.map((folder) => <option key={folder.id} value={folder.name}>{folder.name}</option>)}
              </select>}
            </div>
            {visibleFiles.length === 0 ? (
              <div className="empty-state compact-empty">
                <strong>{isMaster ? "Nenhum arquivo nesta seleção" : "Nenhum conteúdo compartilhado ainda"}</strong>
                <p>{isMaster ? "Adicione arquivos à biblioteca ou escolha outra pasta." : "Quando o Mestre compartilhar mapas, cartas ou documentos, eles aparecerão aqui."}</p>
              </div>
            ) : isMaster ? (
              <div className="library-file-list">
                {visibleFiles.map((file) => (
                  <MasterFileCard
                    key={file.id}
                    campaignId={campaignId}
                    file={file}
                    folders={data.folders}
                    players={data.players}
                    busy={busy}
                    onSave={saveFile}
                    onDelete={(item) => void deleteFile(item)}
                  />
                ))}
              </div>
            ) : (
              <div className="library-file-list">
                {visibleFiles.map((file) => (
                  <article className="library-file-card" key={file.id} id={"source-library-" + file.id}>
                    <div className="library-file-main">
                      {file.mimeType.startsWith("image/") ? <img className="library-image-thumb" src={downloadPath(campaignId, file.id, true)} alt={file.name} /> :
                        <span className="library-file-icon" aria-hidden="true">▤</span>}
                      <div className="library-file-info">
                        <strong>{file.name}</strong>
                        <span>{file.folderName} · {formatSize(file.sizeBytes)} · Compartilhado em {formatDate(file.updatedAt)}</span>
                        {file.description && <p>{file.description}</p>}
                      </div>
                      <div className="library-file-actions">
                        {isPreviewable(file.mimeType) && <a href={downloadPath(campaignId, file.id, true)} target="_blank" rel="noreferrer">Visualizar</a>}
                        <a href={downloadPath(campaignId, file.id)}>Baixar</a>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}
