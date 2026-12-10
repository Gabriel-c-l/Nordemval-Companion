import { useEffect, useState } from "react";

type BackupType = "manual" | "automatic" | "pre-restore";
type BackupItem = { id: string; createdAt: string; type: BackupType; campaignCount: number };
type BackupList = { backups: BackupItem[]; directory: string; automaticIntervalHours: number };
type ApiError = { error?: string };

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "medium", timeStyle: "short" });
}

function backupTypeLabel(type: BackupType): string {
  if (type === "automatic") return "Automático";
  if (type === "pre-restore") return "Segurança antes da restauração";
  return "Manual";
}

export function BackupManager() {
  const [data, setData] = useState<BackupList | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [message, setMessage] = useState("");

  async function refresh() {
    const result = await request<BackupList>("/api/backups");
    setData(result);
  }

  useEffect(() => {
    let active = true;
    request<BackupList>("/api/backups")
      .then((result) => { if (active) setData(result); })
      .catch((error: unknown) => { if (active) setMessage(error instanceof Error ? error.message : "Não foi possível carregar os backups."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function createBackup() {
    setBusy(true);
    setMessage("");
    try {
      const result = await request<{ backup: BackupItem; message: string }>("/api/backups", { method: "POST", body: "{}" });
      await refresh();
      setMessage("Backup criado em " + formatDate(result.backup.createdAt) + ".");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível criar o backup.");
    } finally {
      setBusy(false);
    }
  }

  async function restoreBackup(backup: BackupItem) {
    const confirmed = window.confirm(
      "Restaurar o backup de " + formatDate(backup.createdAt) + "?\n\nO estado atual será preservado em um backup de segurança antes da restauração. Os dados atuais da campanha serão substituídos e as sessões conectadas serão recarregadas.",
    );
    if (!confirmed) return;
    setRestoringId(backup.id);
    setMessage("");
    try {
      const result = await request<{ ok: true; safetyBackupId: string; campaignCount: number; message: string }>(
        "/api/backups/" + encodeURIComponent(backup.id) + "/restore",
        { method: "POST", body: "{}" },
      );
      setMessage(result.message);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível restaurar o backup.");
    } finally {
      setRestoringId(null);
    }
  }

  return (
    <section className="panel backup-manager-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">SERVER SAFETY</p>
          <h2>Backups e restauração</h2>
          <p className="notes-subtitle">Uma cópia do banco de dados e das pastas de todas as campanhas deste servidor.</p>
        </div>
        <span className="count-badge">{data?.backups.length ?? 0}</span>
      </div>

      <div className="backup-manager-toolbar">
        <div>
          <strong>Backup automático</strong>
          <span>Verificação a cada {data?.automaticIntervalHours ?? 24} hora(s), enquanto o servidor estiver ligado.</span>
        </div>
        <button className="primary-button" type="button" onClick={() => void createBackup()} disabled={busy || loading || Boolean(restoringId)}>
          {busy ? "Criando backup…" : "Criar backup agora"}
        </button>
      </div>

      {data?.directory && <p className="backup-storage-path"><strong>Local dos backups:</strong> <code>{data.directory}</code></p>}
      {message && <p className="operation-message" role="status">{message}</p>}

      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando backups…</p></div>
      ) : !data?.backups.length ? (
        <div className="empty-state compact-empty">
          <strong>Nenhum backup encontrado</strong>
          <p>Crie o primeiro backup. Uma cópia automática também será criada pelo servidor.</p>
        </div>
      ) : (
        <div className="backup-list">
          {data.backups.map((backup) => (
            <article className="backup-row" key={backup.id}>
              <div className="backup-row-info">
                <strong>{formatDate(backup.createdAt)}</strong>
                <span>{backupTypeLabel(backup.type)} · {backup.campaignCount} campanha(s)</span>
                <small>{backup.id}</small>
              </div>
              <button
                className="secondary-button compact-button"
                type="button"
                onClick={() => void restoreBackup(backup)}
                disabled={Boolean(restoringId) || busy}
              >
                {restoringId === backup.id ? "Restaurando…" : "Restaurar"}
              </button>
            </article>
          ))}
        </div>
      )}
      <p className="help-text backup-manager-note">Os backups ficam neste computador. Copie periodicamente a pasta indicada para outro disco ou local seguro. A restauração cria uma cópia de segurança do estado atual antes de substituir os dados.</p>
    </section>
  );
}
