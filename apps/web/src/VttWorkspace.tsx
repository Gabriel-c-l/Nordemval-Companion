import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { Socket } from "socket.io-client";
import { campaignSocket } from "./realtime";
import "./VttWorkspace.css";

type VttMap = {
  id: string;
  campaignId: string;
  name: string;
  width: number;
  height: number;
  backgroundAssetId: string | null;
  state: Record<string, unknown>;
  published: boolean;
  createdAt: string;
  updatedAt: string;
};

type VttEvents = {
  "campaign:vtt:update": (payload: { campaignId: string; mapId: string }) => void;
};

type Props = {
  campaignId: string;
  campaignName: string;
  isMaster: boolean;
};

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

export function VttWorkspace({ campaignId, campaignName, isMaster }: Props) {
  const [maps, setMaps] = useState<VttMap[]>([]);
  const [selectedMapId, setSelectedMapId] = useState<string | null>(null);
  const [newMapName, setNewMapName] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showGrid, setShowGrid] = useState(false);
  const [error, setError] = useState("");

  const loadMaps = useCallback(async () => {
    try {
      const result = await request<{ maps: VttMap[] }>(
        "/api/campaigns/" + campaignId + "/vtt/maps",
      );
      setMaps(result.maps);
      setSelectedMapId((current) =>
        current && result.maps.some((map) => map.id === current)
          ? current
          : result.maps.find((map) => map.published)?.id ?? result.maps[0]?.id ?? null,
      );
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar os mapas.");
    } finally {
      setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    void loadMaps();
    const socket = campaignSocket as unknown as Socket<VttEvents>;
    const handleUpdate = (payload: { campaignId: string }) => {
      if (payload.campaignId === campaignId) void loadMaps();
    };
    socket.on("campaign:vtt:update", handleUpdate);
    return () => {
      socket.off("campaign:vtt:update", handleUpdate);
    };
  }, [campaignId, loadMaps]);

  const selectedMap = maps.find((map) => map.id === selectedMapId) ?? null;

  async function createMap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newMapName.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ map: VttMap }>(
        "/api/campaigns/" + campaignId + "/vtt/maps",
        {
          method: "POST",
          body: JSON.stringify({ name: newMapName.trim() }),
        },
      );
      setNewMapName("");
      setSelectedMapId(result.map.id);
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível criar o mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function togglePublished(map: VttMap) {
    setBusy(true);
    setError("");
    try {
      await request<{ map: VttMap }>(
        "/api/campaigns/" + campaignId + "/vtt/maps/" + map.id,
        {
          method: "PATCH",
          body: JSON.stringify({ published: !map.published }),
        },
      );
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível publicar o mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteMap(map: VttMap) {
    if (!window.confirm('Excluir o mapa "' + map.name + '"? Essa ação não pode ser desfeita.')) return;
    setBusy(true);
    setError("");
    try {
      await request<{ ok: true }>(
        "/api/campaigns/" + campaignId + "/vtt/maps/" + map.id,
        { method: "DELETE" },
      );
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível excluir o mapa.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="vtt-workspace">
      <header className="vtt-heading">
        <div>
          <p className="eyebrow">MESA VIRTUAL · {campaignName}</p>
          <h1>Mapas da campanha</h1>
          <p>Prepare os cenários e escolha quando eles serão revelados à companhia.</p>
        </div>
        <span className="vtt-status">ESTADO PERSISTENTE</span>
      </header>

      {error && <p className="vtt-error" role="alert">{error}</p>}

      {isMaster && (
        <form className="vtt-create-map" onSubmit={createMap}>
          <label htmlFor="vtt-map-name">Novo mapa</label>
          <input
            id="vtt-map-name"
            value={newMapName}
            onChange={(event) => setNewMapName(event.target.value)}
            placeholder="Ex.: Floresta de Eryndor"
            minLength={2}
            maxLength={80}
            required
          />
          <button className="primary-button" type="submit" disabled={busy}>Criar mapa</button>
        </form>
      )}

      <div className="vtt-layout">
        <aside className="vtt-map-list">
          <div className="vtt-list-heading">
            <strong>Mapas</strong>
            <span>{maps.length}</span>
          </div>
          {loading ? <p className="help-text">Carregando mapas…</p> :
            maps.length === 0 ? <p className="help-text">Ainda não há mapas publicados nesta campanha.</p> :
              maps.map((map) => (
                <button
                  type="button"
                  key={map.id}
                  className={"vtt-map-entry" + (selectedMapId === map.id ? " selected" : "")}
                  onClick={() => setSelectedMapId(map.id)}
                >
                  <span className="vtt-map-entry-name">{map.name}</span>
                  <span className={map.published ? "vtt-map-state published" : "vtt-map-state"}>
                    {map.published ? "Visível aos jogadores" : "Preparação privada"}
                  </span>
                </button>
              ))}
        </aside>

        <section className="vtt-stage-panel">
          {selectedMap ? (
            <>
              <div className="vtt-stage-toolbar">
                <div>
                  <h2>{selectedMap.name}</h2>
                  <span>{selectedMap.width} × {selectedMap.height} · {selectedMap.published ? "Publicado" : "Não publicado"}</span>
                </div>
                <div className="vtt-stage-actions">
                  <button type="button" className="secondary-button compact-button" onClick={() => setShowGrid((value) => !value)}>
                    {showGrid ? "Ocultar grade" : "Mostrar grade"}
                  </button>
                  {isMaster && (
                    <>
                      <button type="button" className="primary-button compact-button" disabled={busy} onClick={() => void togglePublished(selectedMap)}>
                        {selectedMap.published ? "Retirar dos jogadores" : "Publicar mapa"}
                      </button>
                      <button type="button" className="secondary-button compact-button" disabled={busy} onClick={() => void deleteMap(selectedMap)}>
                        Excluir
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className={"vtt-map-stage" + (showGrid ? " with-grid" : "")}>
                <div className="vtt-stage-placeholder">
                  <span className="vtt-stage-mark">✧</span>
                  <strong>{selectedMap.name}</strong>
                  <p>O espaço do cenário está pronto para receber a imagem do mapa, tokens, paredes e objetos.</p>
                  <small>PRÓXIMA ETAPA: IMPORTAÇÃO DE MAPAS E EDIÇÃO DO CENÁRIO</small>
                </div>
              </div>
            </>
          ) : (
            <div className="vtt-empty-stage">
              <span>✧</span>
              <h2>{isMaster ? "Prepare o primeiro cenário" : "Aguardando o mestre"}</h2>
              <p>{isMaster ? "Crie um mapa para começar a montar a mesa virtual desta campanha." : "O mestre ainda não publicou um mapa para esta campanha."}</p>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
