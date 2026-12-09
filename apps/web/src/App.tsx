import { useEffect, useMemo, useState, type FormEvent } from "react";
import { io, type Socket } from "socket.io-client";

type AccountRole = "master" | "player";
type PresenceStatus = "online" | "reconnecting";
type Activity = "idle" | "reading" | "investigating" | "editing-character" | "managing-inventory" | "browsing-content";
type Account = {
  id: string;
  name: string;
  characterName: string | null;
  role: AccountRole;
  createdAt: string;
};
type Participant = Account & {
  activity: Activity;
  status: PresenceStatus;
  connectedAt: string;
  lastActivityAt: string;
  campaignIds: string[];
  pendingCampaignIds: string[];
};
type Campaign = { id: string; name: string; createdAt: string; ownerName: string };
type Invitation = { id: string; campaignId: string; campaignName: string; invitedByName: string; createdAt: string };
type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
  "campaign:invitation": (invitation: Invitation) => void;
};
type ClientToServerEvents = { "activity:update": (activity: Activity) => void };
type ApiError = { error?: string };

const activityLabels: Record<Activity, string> = {
  idle: "Disponível",
  reading: "Lendo conteúdo",
  investigating: "Investigando",
  "editing-character": "Editando personagem",
  "managing-inventory": "Organizando inventário",
  "browsing-content": "Explorando arquivos",
};
const activityOptions = Object.entries(activityLabels) as [Activity, string][];

async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(url, {
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

export default function App() {
  const socket = useMemo<Socket<ServerToClientEvents, ClientToServerEvents>>(
    () => io({ autoConnect: false }) as Socket<ServerToClientEvents, ClientToServerEvents>,
    [],
  );

  const [booting, setBooting] = useState(true);
  const [hasMaster, setHasMaster] = useState(false);
  const [account, setAccount] = useState<Account | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("register");
  const [name, setName] = useState("");
  const [characterName, setCharacterName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<AccountRole>("master");
  const [authError, setAuthError] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [connected, setConnected] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [campaignName, setCampaignName] = useState("");
  const [selectedCampaignByPlayer, setSelectedCampaignByPlayer] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<Activity>("idle");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      apiRequest<{ hasMaster: boolean; registrationRole: AccountRole }>("/api/setup"),
      apiRequest<{ account: Account }>("/api/auth/me").catch(() => null),
    ])
      .then(([setup, auth]) => {
        setHasMaster(setup.hasMaster);
        setRole(setup.registrationRole);
        if (auth) setAccount(auth.account);
      })
      .catch((error: unknown) => {
        setOperationMessage(error instanceof Error ? error.message : "Não foi possível conectar ao servidor.");
      })
      .finally(() => setBooting(false));
  }, []);

  useEffect(() => {
    if (!account) {
      socket.disconnect();
      setConnected(false);
      setParticipants([]);
      return;
    }

    socket.on("connect", () => setConnected(true));
    socket.on("disconnect", () => setConnected(false));
    socket.on("connect_error", () => setConnected(false));
    socket.on("presence:update", (nextParticipants: Participant[]) => setParticipants(nextParticipants));
    socket.on("campaign:invitation", (invitation: Invitation) => {
      setInvitations((current) => current.some((item) => item.id === invitation.id)
        ? current
        : [invitation, ...current]);
    });

    socket.connect();
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [account?.id, socket]);

  useEffect(() => {
    if (!account) {
      setCampaigns([]);
      setInvitations([]);
      return;
    }

    let cancelled = false;
    Promise.all([
      apiRequest<{ campaigns: Campaign[] }>("/api/campaigns"),
      apiRequest<{ invitations: Invitation[] }>("/api/invitations"),
    ])
      .then(([campaignResponse, invitationResponse]) => {
        if (cancelled) return;
        setCampaigns(campaignResponse.campaigns);
        setInvitations(invitationResponse.invitations);
      })
      .catch((error: unknown) => {
        if (!cancelled) setOperationMessage(error instanceof Error ? error.message : "Não foi possível carregar seus dados.");
      });

    return () => { cancelled = true; };
  }, [account?.id]);

  async function submitAuthentication(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setAuthError("");
    setOperationMessage("");

    try {
      if (authMode === "register") {
        const response = await apiRequest<{ account: Account }>("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ name, characterName, password, role }),
        });
        setAccount(response.account);
        setHasMaster(true);
        setRole("player");
      } else {
        const response = await apiRequest<{ account: Account }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ name, password }),
        });
        setAccount(response.account);
      }
      setPassword("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Não foi possível autenticar.");
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    try {
      await apiRequest<{ ok: true }>("/api/auth/logout", { method: "POST" });
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível sair.");
    } finally {
      socket.disconnect();
      setAccount(null);
      setPassword("");
      setBusy(false);
    }
  }

  async function createCampaign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setOperationMessage("Escolha a pasta de destino na janela do Windows.");
    try {
      const response = await apiRequest<{ campaign: Campaign; storage: string }>("/api/campaigns", {
        method: "POST",
        body: JSON.stringify({ name: campaignName }),
      });
      setCampaigns((current) => [response.campaign, ...current]);
      setCampaignName("");
      setOperationMessage("Campanha criada em: " + response.storage);
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível criar a campanha.");
    } finally {
      setBusy(false);
    }
  }

  async function invitePlayer(player: Participant) {
    const campaignId = selectedCampaignByPlayer[player.id] || campaigns[0]?.id;
    if (!campaignId) {
      setOperationMessage("Crie uma campanha antes de convidar jogadores.");
      return;
    }
    setOperationMessage("");
    try {
      await apiRequest("/api/campaigns/" + campaignId + "/invitations", {
        method: "POST",
        body: JSON.stringify({ userId: player.id }),
      });
      setOperationMessage("Convite enviado para " + player.name + ".");
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível enviar o convite.");
    }
  }

  async function respondToInvitation(invitation: Invitation, accept: boolean) {
    setOperationMessage("");
    try {
      await apiRequest("/api/invitations/" + invitation.id + "/respond", {
        method: "POST",
        body: JSON.stringify({ accept }),
      });
      setInvitations((current) => current.filter((item) => item.id !== invitation.id));
      if (accept) {
        const response = await apiRequest<{ campaigns: Campaign[] }>("/api/campaigns");
        setCampaigns(response.campaigns);
        setOperationMessage("Você entrou na campanha " + invitation.campaignName + ".");
      }
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível responder ao convite.");
    }
  }

  function updateActivity(nextActivity: Activity) {
    setActivity(nextActivity);
    socket.emit("activity:update", nextActivity);
  }

  if (booting) {
    return <main className="dev-shell"><section className="auth-panel"><p className="eyebrow">NORDEMVAL COMPANION</p><h1>Iniciando servidor local…</h1></section></main>;
  }

  if (!account) {
    return (
      <main className="dev-shell auth-shell">
        <header className="topbar">
          <div>
            <p className="eyebrow">LOCAL CAMPAIGN SERVER</p>
            <h1>Nordemval Companion</h1>
          </div>
          <span className="connection-pill">{hasMaster ? "Servidor configurado" : "Configuração inicial"}</span>
        </header>

        <section className="auth-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">{authMode === "register" ? "CRIAR CONTA" : "ACESSAR CONTA"}</p>
              <h2>{authMode === "register" ? (hasMaster ? "Criar conta de jogador" : "Configurar conta do Mestre") : "Entrar no Nordemval"}</h2>
            </div>
          </div>

          <div className="auth-tabs">
            <button type="button" className={authMode === "register" ? "tab-button active" : "tab-button"} onClick={() => { setAuthMode("register"); setAuthError(""); }}>Criar conta</button>
            <button type="button" className={authMode === "login" ? "tab-button active" : "tab-button"} onClick={() => { setAuthMode("login"); setAuthError(""); }}>Entrar</button>
          </div>

          <form className="join-form" onSubmit={submitAuthentication}>
            <label htmlFor="account-name">Nome da conta</label>
            <input id="account-name" autoComplete="username" value={name} onChange={(event) => setName(event.target.value)} placeholder="Como você será identificado" minLength={2} maxLength={32} required />

            {authMode === "register" && (
              <>
                <label htmlFor="character-name">Nome do personagem {hasMaster ? "" : "(opcional para Mestre)"}</label>
                <input id="character-name" value={characterName} onChange={(event) => setCharacterName(event.target.value)} placeholder="Nome do personagem" maxLength={40} required={hasMaster} />

                <label htmlFor="account-role">Tipo de usuário</label>
                <select id="account-role" value={role} disabled>
                  <option value="master">Mestre — conta principal deste servidor</option>
                  <option value="player">Jogador</option>
                </select>
                <p className="help-text">
                  {hasMaster
                    ? "Este servidor já possui um Mestre. Novos cadastros são de jogadores."
                    : "A primeira conta será a administradora local do servidor."}
                </p>
              </>
            )}

            <label htmlFor="account-password">Senha</label>
            <input id="account-password" type="password" autoComplete={authMode === "register" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} minLength={authMode === "register" ? 8 : 1} maxLength={128} placeholder={authMode === "register" ? "Mínimo de 8 caracteres" : "Sua senha"} required />

            {authError && <p className="error-message">{authError}</p>}
            <button className="primary-button" type="submit" disabled={busy}>
              {busy ? "Aguarde…" : authMode === "register" ? "Criar conta" : "Entrar"}
            </button>
          </form>

          <p className="help-text auth-note">As contas e campanhas ficam salvas somente no computador que hospeda este servidor. Não é necessário e-mail.</p>
        </section>
        {operationMessage && <p className="operation-message">{operationMessage}</p>}
      </main>
    );
  }

  const onlinePlayers = participants.filter((participant) => participant.role === "player");
  const isMaster = account.role === "master";

  return (
    <main className="dev-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">LOCAL CAMPAIGN SERVER</p>
          <h1>Nordemval Companion</h1>
          <p className="account-subtitle">{account.name}{account.characterName ? " · " + account.characterName : ""} · {isMaster ? "Mestre" : "Jogador"}</p>
        </div>
        <div className="header-actions">
          <span className={connected ? "connection-pill is-online" : "connection-pill is-reconnecting"}>
            {connected ? "Servidor conectado" : "Reconectando servidor…"}
          </span>
          <button className="secondary-button compact-button" type="button" onClick={logout} disabled={busy}>Sair da conta</button>
        </div>
      </header>

      <section className="dev-banner">
        <strong>Servidor local</strong>
        <span>Contas, convites e campanhas são armazenados no computador que hospeda o Nordemval.</span>
      </section>

      {operationMessage && <p className="operation-message">{operationMessage}</p>}

      <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">YOUR CAMPAIGNS</p>
              <h2>{isMaster ? "Campanhas administradas" : "Minhas campanhas"}</h2>
            </div>
            <span className="count-badge">{campaigns.length}</span>
          </div>

          {isMaster && (
            <form className="inline-create-form" onSubmit={createCampaign}>
              <label htmlFor="campaign-name">Criar campanha</label>
              <div className="inline-fields">
                <input id="campaign-name" value={campaignName} onChange={(event) => setCampaignName(event.target.value)} placeholder="Nome da nova campanha" minLength={2} maxLength={80} required />
                <button className="primary-button" type="submit" disabled={busy}>Criar</button>
              </div>
            </form>
          )}

          {campaigns.length === 0 ? (
            <div className="empty-state compact-empty">
              <strong>{isMaster ? "Nenhuma campanha criada" : "Você ainda não participa de uma campanha"}</strong>
              <p>{isMaster ? "Crie uma campanha. O servidor preparará uma pasta própria para guardar seus dados e arquivos." : "Quando um Mestre convidar você, a campanha aparecerá aqui."}</p>
            </div>
          ) : (
            <ul className="record-list">
              {campaigns.map((campaign) => (
                <li className="record-row" key={campaign.id}>
                  <span className="record-icon">▣</span>
                  <div className="record-info">
                    <strong>{campaign.name}</strong>
                    <span>{isMaster ? "Criada por você" : "Mestre: " + campaign.ownerName} · {formatDate(campaign.createdAt)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {isMaster ? (
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">LOCAL NETWORK / PLAYERS</p>
                <h2>Jogadores online</h2>
              </div>
              <span className="count-badge">{onlinePlayers.length}</span>
            </div>

            {onlinePlayers.length === 0 ? (
              <div className="empty-state compact-empty">
                <strong>Nenhum jogador conectado</strong>
                <p>Quando um jogador fizer login pelo endereço deste servidor, ele aparecerá aqui para receber convites.</p>
              </div>
            ) : (
              <ul className="record-list">
                {onlinePlayers.map((player) => (
                  <li className="record-row player-record" key={player.id}>
                    <span className="avatar">{player.name.slice(0, 1).toUpperCase()}</span>
                    <div className="record-info">
                      <strong>{player.name}</strong>
                      <span>
                        {player.characterName || "Personagem não definido"} · {player.status === "online" ? "Online" : "Reconectando…"}
                      </span>
                    </div>
                    <div className="invite-control">
                      <select
                        aria-label={"Campanha para convidar " + player.name}
                        value={selectedCampaignByPlayer[player.id] || campaigns[0]?.id || ""}
                        onChange={(event) => setSelectedCampaignByPlayer((current) => ({ ...current, [player.id]: event.target.value }))}
                        disabled={campaigns.length === 0}
                      >
                        {campaigns.map((campaign) => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}
                      </select>
                      {(() => {
                        const selectedCampaignId = selectedCampaignByPlayer[player.id] || campaigns[0]?.id || "";
                        const isMember = player.campaignIds.includes(selectedCampaignId);
                        const hasPendingInvite = player.pendingCampaignIds.includes(selectedCampaignId);
                        return (
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={() => invitePlayer(player)}
                            disabled={campaigns.length === 0 || player.status !== "online" || isMember || hasPendingInvite}
                          >
                            {isMember ? "Já participa" : hasPendingInvite ? "Convite pendente" : "Convidar"}
                          </button>
                        );
                      })()}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">CAMPAIGN INVITATIONS</p>
                <h2>Convites recebidos</h2>
              </div>
              <span className="count-badge">{invitations.length}</span>
            </div>

            {invitations.length === 0 ? (
              <div className="empty-state compact-empty">
                <strong>Nenhum convite pendente</strong>
                <p>Quando o Mestre convidar sua conta, o convite aparecerá aqui.</p>
              </div>
            ) : (
              <ul className="record-list">
                {invitations.map((invitation) => (
                  <li className="record-row invitation-row" key={invitation.id}>
                    <span className="record-icon">✉</span>
                    <div className="record-info">
                      <strong>{invitation.campaignName}</strong>
                      <span>Convite de {invitation.invitedByName} · {formatDate(invitation.createdAt)}</span>
                    </div>
                    <div className="invitation-actions">
                      <button className="primary-button" type="button" onClick={() => respondToInvitation(invitation, true)}>Aceitar</button>
                      <button className="secondary-button" type="button" onClick={() => respondToInvitation(invitation, false)}>Recusar</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <section className="panel activity-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">PRESENCE</p>
            <h2>Usuários conectados a este servidor</h2>
          </div>
          <span className="count-badge">{participants.length}</span>
        </div>
        <div className="presence-layout">
          <ul className="record-list">
            {participants.map((participant) => (
              <li className="record-row" key={participant.id}>
                <span className="avatar">{participant.name.slice(0, 1).toUpperCase()}</span>
                <div className="record-info">
                  <strong>{participant.name}{participant.id === account.id ? " (você)" : ""}</strong>
                  <span>{participant.role === "master" ? "Mestre" : "Jogador"}{participant.characterName ? " · " + participant.characterName : ""}</span>
                </div>
                <span className={participant.status === "online" ? "presence-status online" : "presence-status reconnecting"}>
                  {participant.status === "online" ? activityLabels[participant.activity] : "Reconectando…"}
                </span>
              </li>
            ))}
          </ul>
          <div className="activity-control">
            <label htmlFor="activity-select">Atividade de teste</label>
            <select id="activity-select" value={activity} onChange={(event) => updateActivity(event.target.value as Activity)}>
              {activityOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
        </div>
      </section>

      <footer className="dev-footer">
        <span>Nordemval Companion · Local prototype</span>
        <span>Local accounts · SQLite storage · Campaign folders</span>
      </footer>
    </main>
  );
}
