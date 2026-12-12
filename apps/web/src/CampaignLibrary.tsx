import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { campaignSocket } from "./realtime";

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
    <article className="library-file-card">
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

type Props = { campaignId: string; campaignName: string; isMaster: boolean; soundEnabled: boolean };

export function CampaignLibrary({ campaignId, campaignName, isMaster, soundEnabled }: Props) {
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
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const bookAudioRef = useRef<AudioContext | null>(null);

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

    const handleLibraryUpdate = (payload: { campaignId: string; fileId: string; fileName: string }) => {
      if (payload?.campaignId !== campaignId) return;
      void load().then(() => {
        if (active && !isMaster && payload.fileName) {
          setMessage("Novo conteúdo compartilhado: " + payload.fileName);
        } else if (active && isMaster && payload.fileName) {
          setMessage("Biblioteca atualizada.");
        }
      }).catch(() => undefined);
    };
    campaignSocket.on("campaign:library:update", handleLibraryUpdate);
    return () => { active = false; campaignSocket.off("campaign:library:update", handleLibraryUpdate); };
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
  const selectedBook = data.files.find((file) => file.id === selectedBookId) ?? null;

  function openBook(fileId: string) {
    setSelectedBookId(fileId);
    if (!soundEnabled || !("AudioContext" in window)) return;
    const audio = bookAudioRef.current ?? new AudioContext(); bookAudioRef.current = audio; void audio.resume();
    const buffer = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.32), audio.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) samples[index] = (Math.random() * 2 - 1) * (1 - index / samples.length);
    const pageTurn = audio.createBufferSource(); pageTurn.buffer = buffer;
    const filter = audio.createBiquadFilter(); filter.type = "lowpass"; filter.frequency.value = 1250;
    const volume = audio.createGain(); volume.gain.setValueAtTime(0.0001, audio.currentTime); volume.gain.exponentialRampToValueAtTime(0.035, audio.currentTime + 0.04); volume.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.31);
    pageTurn.connect(filter); filter.connect(volume); volume.connect(audio.destination); pageTurn.start();
  }

  useEffect(() => {
    if (!selectedBook) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setSelectedBookId(null); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedBook]);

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

              <details className="foldout">
                <summary>Adicionar arquivo à biblioteca · até 20 MB</summary>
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
              </details>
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
            {visibleFiles.length > 0 && <div className="enchanted-library-room">
              <div className="library-room-heading"><span className="library-room-glyph">✧</span><div><span>ACERVO DA CAMPANHA</span><strong>Escolha um tomo</strong></div><small>{visibleFiles.length} {visibleFiles.length === 1 ? "volume" : "volumes"}</small></div>
              <div className="library-bookshelf">
                <div className="library-book-row">{visibleFiles.map((file, index) => <button type="button" className={"library-volume spine-" + (index % 6)} key={file.id} id={"source-library-" + file.id} onClick={() => openBook(file.id)} aria-label={"Abrir o livro " + file.name}>
                  <span className="library-volume-edge" />
                  <span className="library-volume-rune">{file.mimeType.startsWith("image/") ? "✧" : file.mimeType === "application/pdf" ? "◈" : "✦"}</span>
                  <strong>{file.name}</strong>
                  <small>{file.folderName}</small>
                  <span className="library-volume-seal">✦</span>
                </button>)}</div>
                <div className="library-shelf-plank" />
                <div className="library-shelf-light" />
              </div>
              <p className="library-room-hint">Toque em um volume para abri-lo e revelar o que guarda.</p>
            </div>}
            {visibleFiles.length === 0 ? (
              <div className="empty-state compact-empty">
                <strong>{isMaster ? "Nenhum arquivo nesta seleção" : "Nenhum conteúdo compartilhado ainda"}</strong>
                <p>{isMaster ? "Adicione arquivos à biblioteca ou escolha outra pasta." : "Quando o Mestre compartilhar mapas, cartas ou documentos, eles aparecerão aqui."}</p>
              </div>
            ) : isMaster ? (
              <details className="library-catalog-details"><summary>Administrar descrições, pastas e permissões</summary><div className="library-file-list">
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
              </div></details>
            ) : (
              <p className="library-room-hint library-player-hint">Os livros compartilhados com você aparecem na estante acima.</p>
            )}
          </section>
        </>
      )}
      {selectedBook && createPortal(<div className="library-book-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedBookId(null); }}>
        <article className="library-book-opening" key={selectedBook.id} role="dialog" aria-modal="true" aria-labelledby="library-book-title">
          <div className="library-book-cover-reveal" aria-hidden="true"><span>✧</span><strong>{selectedBook.name}</strong><small>NORDEMVAL · {selectedBook.folderName}</small><i /></div>
          <header className="library-book-toolbar"><div><span>VOLUME · {selectedBook.folderName.toLocaleUpperCase("pt-BR")}</span><h2 id="library-book-title">{selectedBook.name}</h2></div><div className="library-book-actions">{isPreviewable(selectedBook.mimeType) && <a href={downloadPath(campaignId, selectedBook.id, true)} target="_blank" rel="noreferrer">Abrir original ↗</a>}<a href={downloadPath(campaignId, selectedBook.id)}>Baixar ↓</a><button type="button" disabled={visibleFiles.findIndex((file) => file.id === selectedBook.id) <= 0} onClick={() => { const index = visibleFiles.findIndex((file) => file.id === selectedBook.id); if (index > 0) openBook(visibleFiles[index - 1].id); }} aria-label="Livro anterior">‹</button><button type="button" disabled={visibleFiles.findIndex((file) => file.id === selectedBook.id) < 0 || visibleFiles.findIndex((file) => file.id === selectedBook.id) >= visibleFiles.length - 1} onClick={() => { const index = visibleFiles.findIndex((file) => file.id === selectedBook.id); if (index >= 0 && index < visibleFiles.length - 1) openBook(visibleFiles[index + 1].id); }} aria-label="Próximo livro">›</button><button type="button" onClick={() => setSelectedBookId(null)} aria-label="Fechar livro">✕</button></div></header>
          <div className="library-book-spread">
            <aside className="library-book-left-page"><span className="book-page-mark">✦ NORDEMVAL ✦</span>{selectedBook.mimeType.startsWith("image/") && <img src={downloadPath(campaignId, selectedBook.id, true)} alt={selectedBook.name} />}{selectedBook.description && <p>{selectedBook.description}</p>}<small>{formatSize(selectedBook.sizeBytes)} · Atualizado {formatDate(selectedBook.updatedAt)}</small><span className="book-page-number">✧</span></aside>
            <div className="library-book-right-page">{isPreviewable(selectedBook.mimeType) ? <iframe title={"Conteúdo de " + selectedBook.name} src={downloadPath(campaignId, selectedBook.id, true)} /> : <div className="book-sealed-content"><span>◈</span><strong>Este tomo guarda um arquivo selado</strong><p>Baixe o volume para abrir seu conteúdo.</p><a className="primary-button" href={downloadPath(campaignId, selectedBook.id)}>Deslacrar e baixar</a></div>}<span className="book-page-number">{visibleFiles.findIndex((file) => file.id === selectedBook.id) + 1}</span></div>
          </div>
          <footer className="library-book-footer"><span>Guardado em <strong>{selectedBook.folderName}</strong></span><span>{selectedBook.accessLevel === "all" ? "Compartilhado com a companhia" : selectedBook.accessLevel === "selected" ? "Compartilhado com jogadores escolhidos" : "Arquivo privado do Mestre"}</span></footer>
        </article>
      </div>, document.body)}
    </section>
  );
}
