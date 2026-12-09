import { useEffect, useMemo, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";

type ParticipantRole = "master" | "player";
type Activity =
  | "idle"
  | "reading"
  | "investigating"
  | "editing-character"
  | "managing-inventory"
  | "browsing-content";

type Participant = {
  id: string;
  name: string;
  role: ParticipantRole;
  activity: Activity;
  connectedAt: string;
  lastActivityAt: string;
};

type JoinResponse =
  | { ok: true; participant: Participant }
  | { ok: false; error: string };

type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
};

type ClientToServerEvents = {
  "session:join": (payload: { name: string; role: ParticipantRole }, acknowledge: (response: JoinResponse) => void) => void;
  "activity:update": (activity: Activity) => void;
};

const activityLabels: Record<Activity, string> = {
  idle: "Disponível",
  reading: "Lendo conteúdo",
  investigating: "Investigando",
  "editing-character": "Editando personagem",
  "managing-inventory": "Organizando inventário",
  "browsing-content": "Explorando arquivos",
};

const activityOptions = Object.entries(activityLabels) as [Activity, string][];

export default function App() {
  const socket = useMemo<Socket<ServerToClientEvents, ClientToServerEvents>>(
    () => io({ autoConnect: false }) as Socket<ServerToClientEvents, ClientToServerEvents>,
    [],
  );
  const [connected, setConnected] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [name, setName] = useState("");
  const [role, setRole] = useState<ParticipantRole>("player");
  const [self, setSelf] = useState<Participant | null>(null);
  const [activity, setActivity] = useState<Activity>("idle");
  const [error, setError] = useState("");
  const [serverStatus, setServerStatus] = useState<"checking" | "online" | "offline">("checking");

  useEffect(() => {
    fetch("/api/health")
      .then((response) => {
        if (!response.ok) throw new Error("API unavailable");
        return response.json();
      })
      .then(() => setServerStatus("online"))
      .catch(() => setServerStatus("offline"));

    socket.on("connect", () => setConnected(true));
    socket.on("disconnect", () => {
      setConnected(false);
      setSelf(null);
      setParticipants([]);
    });
    socket.on("connect_error", () => {
      setConnected(false);
      setServerStatus("offline");
    });
    socket.on("presence:update", (nextParticipants: Participant[]) => {
      setParticipants(nextParticipants);
    });

    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [socket]);

  function joinSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    socket.connect();

    const submitJoin = () => {
      socket.emit("session:join", { name, role }, (response: JoinResponse) => {
        if (!response.ok) {
          setError(response.error);
          return;
        }

        setSelf(response.participant);
        setActivity("idle");
      });
    };

    if (socket.connected) {
      submitJoin();
    } else {
      socket.once("connect", submitJoin);
    }
  }

  function updateActivity(nextActivity: Activity) {
    setActivity(nextActivity);
    socket.emit("activity:update", nextActivity);
  }

  function leaveSession() {
    socket.disconnect();
    setSelf(null);
    setParticipants([]);
    setConnected(false);
  }

  return (
    <main className="dev-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">LOCAL DEVELOPMENT BUILD</p>
          <h1>Nordemval Companion</h1>
        </div>
        <div className="system-status">
          <span className={`status-dot ${serverStatus}`} />
          <span>API {serverStatus === "online" ? "online" : serverStatus === "offline" ? "offline" : "verificando"}</span>
          <span className="status-divider">/</span>
          <span className={`status-dot ${connected ? "online" : "offline"}`} />
          <span>Socket {connected ? "conectado" : "desconectado"}</span>
        </div>
      </header>

      <section className="dev-banner">
        <strong>Ambiente de teste</strong>
        <span>Interface temporária para validar funcionalidades. O visual será substituído pelo layout do Figma.</span>
      </section>

      <div className="workspace">
        <section className="panel session-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">SESSION / 001</p>
              <h2>Sessão de campanha</h2>
            </div>
            <span className={`connection-pill ${connected ? "is-online" : ""}`}>
              {connected ? "Conectado" : "Fora da sessão"}
            </span>
          </div>

          {!self ? (
            <form className="join-form" onSubmit={joinSession}>
              <label htmlFor="participant-name">Seu nome de exibição</label>
              <input
                id="participant-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Ex.: Mestre, Felipe, Eric"
                minLength={2}
                maxLength={32}
                required
              />

              <label htmlFor="participant-role">Perfil</label>
              <select
                id="participant-role"
                value={role}
                onChange={(event) => setRole(event.target.value as ParticipantRole)}
              >
                <option value="master">Mestre</option>
                <option value="player">Jogador</option>
              </select>

              {error && <p className="error-message">{error}</p>}
              <button className="primary-button" type="submit" disabled={serverStatus !== "online"}>
                Entrar na sessão
              </button>
              {serverStatus === "offline" && (
                <p className="help-text">O servidor não respondeu. Verifique se o ambiente está rodando.</p>
              )}
            </form>
          ) : (
            <div className="joined-state">
              <div className="joined-summary">
                <span className="avatar">{self.name.slice(0, 1).toUpperCase()}</span>
                <div>
                  <strong>{self.name}</strong>
                  <span>{self.role === "master" ? "Mestre" : "Jogador"} · conectado agora</span>
                </div>
              </div>

              <label htmlFor="activity-select">Simular atividade atual</label>
              <select
                id="activity-select"
                value={activity}
                onChange={(event) => updateActivity(event.target.value as Activity)}
              >
                {activityOptions.map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>

              <button className="secondary-button" type="button" onClick={leaveSession}>
                Sair da sessão
              </button>
            </div>
          )}
        </section>

        <section className="panel presence-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">REAL-TIME / PRESENCE</p>
              <h2>Participantes conectados</h2>
            </div>
            <span className="count-badge">{participants.length}</span>
          </div>

          {participants.length === 0 ? (
            <div className="empty-state">
              <div className="empty-mark">—</div>
              <strong>Ninguém conectado ainda</strong>
              <p>Abra este endereço em outro dispositivo na mesma rede e entre na sessão para testar a atualização ao vivo.</p>
            </div>
          ) : (
            <ul className="participant-list">
              {participants.map((participant) => (
                <li className="participant-row" key={participant.id}>
                  <span className="avatar">{participant.name.slice(0, 1).toUpperCase()}</span>
                  <div className="participant-info">
                    <strong>{participant.name}{participant.id === self?.id ? " (você)" : ""}</strong>
                    <span>{participant.role === "master" ? "Mestre" : "Jogador"}</span>
                  </div>
                  <span className="activity-label">{activityLabels[participant.activity]}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <footer className="dev-footer">
        <span>Nordemval Companion · Local prototype</span>
        <span>WebSocket presence test · No persistence yet</span>
      </footer>
    </main>
  );
}
