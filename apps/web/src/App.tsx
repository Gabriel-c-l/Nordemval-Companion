import { useEffect, useMemo, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";

type ParticipantRole = "master" | "player";
type PresenceStatus = "online" | "reconnecting";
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
  status: PresenceStatus;
  connectedAt: string;
  lastActivityAt: string;
};

type StoredSession = {
  name: string;
  role: ParticipantRole;
  resumeToken: string;
};

type JoinResponse =
  | { ok: true; participant: Participant; resumeToken: string }
  | { ok: false; error: string };

type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
};

type ClientToServerEvents = {
  "session:join": (
    payload: { name: string; role: ParticipantRole; resumeToken?: string },
    acknowledge: (response: JoinResponse) => void,
  ) => void;
  "session:leave": (acknowledge: (response: { ok: true }) => void) => void;
  "activity:update": (activity: Activity) => void;
};

const SESSION_STORAGE_KEY = "nordemval-companion-session-v1";

function readStoredSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;

    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("name" in value) ||
      !("role" in value) ||
      !("resumeToken" in value) ||
      typeof value.name !== "string" ||
      (value.role !== "master" && value.role !== "player") ||
      typeof value.resumeToken !== "string"
    ) {
      return null;
    }

    return {
      name: value.name,
      role: value.role,
      resumeToken: value.resumeToken,
    };
  } catch {
    return null;
  }
}

function saveStoredSession(session: StoredSession): void {
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // The session can still be used until this page is closed.
  }
}

function clearStoredSession(): void {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions; the socket can still be disconnected.
  }
}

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
  const [name, setName] = useState(() => readStoredSession()?.name ?? "");
  const [role, setRole] = useState<ParticipantRole>(() => readStoredSession()?.role ?? "player");
  const [self, setSelf] = useState<Participant | null>(null);
  const [activity, setActivity] = useState<Activity>("idle");
  const [error, setError] = useState("");
  const [restoringSession, setRestoringSession] = useState(() => Boolean(readStoredSession()));
  const [serverStatus, setServerStatus] = useState<"checking" | "online" | "offline">("checking");

  useEffect(() => {
    fetch("/api/health")
      .then((response) => {
        if (!response.ok) throw new Error("API unavailable");
        return response.json();
      })
      .then(() => setServerStatus("online"))
      .catch(() => setServerStatus("offline"));

    function restoreSavedSession() {
      const savedSession = readStoredSession();
      if (!savedSession) {
        setRestoringSession(false);
        return;
      }

      setRestoringSession(true);
      socket.emit(
        "session:join",
        {
          name: savedSession.name,
          role: savedSession.role,
          resumeToken: savedSession.resumeToken,
        },
        (response: JoinResponse) => {
          setRestoringSession(false);

          if (!response.ok) {
            clearStoredSession();
            setSelf(null);
            setError(response.error);
            return;
          }

          saveStoredSession({
            ...savedSession,
            resumeToken: response.resumeToken,
          });
          setName(savedSession.name);
          setRole(savedSession.role);
          setSelf(response.participant);
          setActivity(response.participant.activity);
          setError("");
        },
      );
    }

    socket.on("connect", () => {
      setConnected(true);
      restoreSavedSession();
    });
    socket.on("disconnect", () => {
      setConnected(false);
      // Keep the participant identity while Socket.IO reconnects automatically.
    });
    socket.on("connect_error", () => {
      setConnected(false);
    });
    socket.on("presence:update", (nextParticipants: Participant[]) => {
      setParticipants(nextParticipants);
    });

    if (readStoredSession()) {
      socket.connect();
    }

    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [socket]);

  function joinSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const submittedName = name.trim();

    const submitJoin = () => {
      const storedSession = readStoredSession();
      socket.emit(
        "session:join",
        {
          name: submittedName,
          role,
          resumeToken: storedSession?.resumeToken,
        },
        (response: JoinResponse) => {
          if (!response.ok) {
            setError(response.error);
            return;
          }

          saveStoredSession({
            name: submittedName,
            role,
            resumeToken: response.resumeToken,
          });
          setName(submittedName);
          setSelf(response.participant);
          setActivity(response.participant.activity);
          setRestoringSession(false);
        },
      );
    };

    if (socket.connected) {
      submitJoin();
    } else {
      socket.once("connect", submitJoin);
      socket.connect();
    }
  }

  function updateActivity(nextActivity: Activity) {
    setActivity(nextActivity);
    socket.emit("activity:update", nextActivity);
  }

  function leaveSession() {
    clearStoredSession();
    setSelf(null);
    setName("");
    setParticipants([]);
    setRestoringSession(false);

    if (socket.connected) {
      socket.emit("session:leave", () => socket.disconnect());
    } else {
      socket.disconnect();
    }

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
            <span className={`connection-pill ${connected && self ? "is-online" : self ? "is-reconnecting" : ""}`}>
              {self ? (connected ? "Conectado" : "Reconectando…") : "Fora da sessão"}
            </span>
          </div>

          {!self ? (
            restoringSession ? (
              <div className="restore-state">
                <strong>Recuperando sua sessão…</strong>
                <p>Reconectando ao Nordemval automaticamente.</p>
                <button className="secondary-button" type="button" onClick={() => {
                  clearStoredSession();
                  setRestoringSession(false);
                  setName("");
                  setError("");
                  socket.disconnect();
                  setConnected(false);
                }}>
                  Entrar com outro perfil
                </button>
              </div>
            ) : (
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
            )
          ) : (
            <div className="joined-state">
              <div className="joined-summary">
                <span className="avatar">{self.name.slice(0, 1).toUpperCase()}</span>
                <div>
                  <strong>{self.name}</strong>
                  <span>{self.role === "master" ? "Mestre" : "Jogador"} · {connected ? "conectado" : "reconectando conexão"}</span>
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
                  <span className={`activity-label ${participant.status === "reconnecting" ? "is-reconnecting" : ""}`}>
                    {participant.status === "reconnecting" ? "Reconectando…" : activityLabels[participant.activity]}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <footer className="dev-footer">
        <span>Nordemval Companion · Local prototype</span>
        <span>Automatic resume · 2-minute reconnect grace period</span>
      </footer>
    </main>
  );
}
