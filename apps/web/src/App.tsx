import { Sigil } from "./Sigil";
import { Lobby } from "./Lobby";
import { World } from "./World";
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import type { Socket } from "socket.io-client";
import { campaignSocket } from "./realtime";
import { CampaignImageField, campaignImageUrl } from "./CampaignImageField";

const MasterKit = lazy(() => import("./CampaignEconomy").then(module => ({ default: module.MasterKit })));
const CampaignEconomy = lazy(() => import("./CampaignEconomy").then((module) => ({ default: module.CampaignEconomy })));
const CampaignLibrary = lazy(() => import("./CampaignLibrary").then((module) => ({ default: module.CampaignLibrary })));
const VttWorkspace = lazy(() => import("./VttWorkspace").then((module) => ({ default: module.VttWorkspace })));
const CharacterJournal = lazy(() => import("./CharacterJournal").then((module) => ({ default: module.CharacterJournal })));
const Quests = lazy(() => import("./Quests").then((module) => ({ default: module.Quests })));
const InvestigationBoard = lazy(() => import("./InvestigationBoard").then((module) => ({ default: module.InvestigationBoard })));
const KnownCharacters = lazy(() => import("./KnownCharacters").then((module) => ({ default: module.KnownCharacters })));
const CampaignPlanning = lazy(() => import("./CampaignPlanning").then((module) => ({ default: module.CampaignPlanning })));
const BackupManager = lazy(() => import("./BackupManager").then((module) => ({ default: module.BackupManager })));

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
type CampaignNote = { campaignId: string; authorId: string; authorName: string; content: string; updatedAt: string };
type CharacterEntryCategory = "passive" | "ability" | "spell" | "other";
type CharacterEntry = { id: string; name: string; category: CharacterEntryCategory; source: string; notes: string };
type CharacterSheet = {
  name: string;
  portraitImageId: string | null;
  species: string;
  className: string;
  subclass: string;
  background: string;
  level: number;
  experience: number;
  hitPoints: { current: number; maximum: number; temporary: number };
  resource: { name: string; current: number; maximum: number };
  movementRange: number;
  visionRange: number;
  carryingCapacityKg: number;
  abilities: { strength: number; dexterity: number; constitution: number; intelligence: number; wisdom: number; charisma: number };
  entries: CharacterEntry[];
};
type CampaignCharacter = { campaignId: string; playerId: string; playerName: string; character: CharacterSheet | null; updatedAt: string | null; levelUpRequested: boolean };
type CharacterAdminDraft = { level: number; experience: number; currentHitPoints: number; maximumHitPoints: number; temporaryHitPoints: number; currentResource: number; maximumResource: number; movementRange: number; visionRange: number; carryingCapacityKg: number };
type Invitation = { id: string; campaignId: string; campaignName: string; invitedByName: string; createdAt: string };
type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
  "campaign:invitation": (invitation: Invitation) => void;
  "campaign:note:update": (note: CampaignNote) => void;
  "campaign:character:update": (payload: { campaignId: string; playerId: string; playerName: string; character: CharacterSheet; updatedAt: string; levelUpRequested: boolean }) => void;
  "campaign:notes:saved": (payload: { campaignId: string; savedAt: string }) => void;
  "campaign:deleted": (campaignId: string) => void;
  "system:restored": (payload: { restoredAt: string }) => void;
};
type ClientToServerEvents = {
  "activity:update": (activity: Activity) => void;
  "campaign:note:update": (payload: { campaignId: string; content: string }) => void;
};
type ApiError = { error?: string };

const activityLabels: Record<Activity, string> = {
  idle: "Disponível",
  reading: "Lendo conteúdo",
  investigating: "Investigando",
  "editing-character": "Editando personagem",
  "managing-inventory": "Organizando inventário",
  "browsing-content": "Explorando arquivos",
};

const LEVEL_XP_THRESHOLDS = [0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000, 85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000] as const;
function nextLevelRequirement(level: number): { level: number; experience: number } | null {
  const targetLevel = level + 1;
  if (targetLevel > 20) return null;
  return { level: targetLevel, experience: LEVEL_XP_THRESHOLDS[targetLevel - 1] };
}

const entryCategoryLabels: Record<CharacterEntryCategory, string> = {
  passive: "Passiva",
  ability: "Habilidade",
  spell: "Magia",
  other: "Outro",
};
const abilityLabels: Record<keyof CharacterSheet["abilities"], string> = {
  strength: "Força",
  dexterity: "Destreza",
  constitution: "Constituição",
  intelligence: "Inteligência",
  wisdom: "Sabedoria",
  charisma: "Carisma",
};


type NumericInputProps = {
  label: string;
  value: number;
  min?: number;
  max?: number;
  className?: string;
  disabled?: boolean;
  onCommit: (value: number) => void;
};

function NumericInput({ label, value, min = 0, max = 99999999, className = "", disabled = false, onCommit }: NumericInputProps) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  function commit() {
    setFocused(false);
    if (draft.trim() === "" || !/^\d+$/.test(draft)) {
      setDraft(String(value));
      return;
    }
    const parsed = Math.max(min, Math.min(max, Math.trunc(Number(draft))));
    setDraft(String(parsed));
    if (parsed !== value) onCommit(parsed);
  }

  return (
    <label className={className}>
      <span>{label}</span>
      <input
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        value={draft}
        disabled={disabled}
        onFocus={(event) => { setFocused(true); event.currentTarget.select(); }}
        onChange={(event) => {
          const nextValue = event.target.value;
          if (/^\d*$/.test(nextValue)) setDraft(nextValue);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            setDraft(String(value));
            event.currentTarget.blur();
          }
        }}
      />
    </label>
  );
}

function createAdminDraft(character: CharacterSheet): CharacterAdminDraft {
  return {
    level: character.level,
    experience: character.experience,
    currentHitPoints: character.hitPoints.current,
    maximumHitPoints: character.hitPoints.maximum,
    temporaryHitPoints: character.hitPoints.temporary,
    currentResource: character.resource.current,
    maximumResource: character.resource.maximum,
    movementRange: character.movementRange,
    visionRange: character.visionRange,
    carryingCapacityKg: character.carryingCapacityKg,
  };
}

type MasterCharacterCardProps = {
  item: CampaignCharacter;
  onSave: (playerId: string, draft: CharacterAdminDraft) => Promise<boolean>;
  saving: boolean;
};

function LobbySprite({item}:{item:CampaignCharacter}) {
  const [skin,setSkin] = useState("");
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState("");
  const url = "/api/campaigns/"+item.campaignId+"/sprites/"+item.playerId;
  useEffect(() => {
    let active = true;
    apiRequest<{skin:string}>(url).then(result => {
      if (active) setSkin(result.skin);
    }).catch(() => { if (active) setNotice("Não foi possível consultar o sprite."); });
    return () => {active = false};
  }, [url]);
  async function assign(value:string) {
    setSaving(true);
    try {
      const result = await apiRequest<{skin:string}>(url,{method:"PUT",body:JSON.stringify({skin:value})});
      setSkin(result.skin);
      setNotice("Sprite atualizado no lobby.");
    } catch {
      setNotice("Não foi possível salvar. Tente novamente.");
    } finally { setSaving(false); }
  }
  return <div className="sprite-picker">
    {skin && <span className={"sprite-art "+skin} aria-hidden="true"/>}
    <label>Sprite de {item.playerName} no lobby
      <select disabled={saving} value={skin} onChange={e=>void assign(e.currentTarget.value)}>
        {!skin && <option disabled value="">Escolher sprite</option>}
        <option value="nox">Nox</option><option value="eryndor">Eryndor</option><option value="traveler">Viajante</option>
      </select>
    </label>
    <small role="status">{saving ? "Salvando…" : notice || "A escolha vale para esta campanha. O jogador entra direto."}</small>
  </div>;
}

function MasterCharacterCard({ item, onSave, saving }: MasterCharacterCardProps) {
  const character = item.character;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<CharacterAdminDraft>(() => character ? createAdminDraft(character) : {
    level: 1, experience: 0, currentHitPoints: 0, maximumHitPoints: 0,
    temporaryHitPoints: 0, currentResource: 0, maximumResource: 0,
    movementRange: 6, visionRange: 4, carryingCapacityKg: 30,
  });

  useEffect(() => {
    if (character && !editing) setDraft(createAdminDraft(character));
  }, [character, editing]);

  if (!character) {
    return <article className="master-character-card"><strong>{item.playerName}</strong><p className="help-text">O jogador ainda não criou a ficha.</p></article>;
  }

  const hpPercent = Math.max(0, Math.min(100, character.hitPoints.current / Math.max(1, character.hitPoints.maximum) * 100));
  const nextLevel = nextLevelRequirement(character.level);

  function updateDraft(field: keyof CharacterAdminDraft, value: number) {
    setDraft((current) => ({ ...current, [field]: value }));
  }

  return (
    <article className="master-character-card" key={item.playerId} id={"source-character-" + item.playerId}>
      <header className="dossier-heading">
      {character.portraitImageId && <img className="master-character-portrait" src={campaignImageUrl(item.campaignId, character.portraitImageId) ?? undefined} alt={character.name || item.playerName} />}
      <div className="master-character-heading">
        <div>
          <strong>{character.name || item.playerName}</strong>
          <span>{[character.species, character.className, character.subclass].filter(Boolean).join(" · ") || "Classe ainda não definida"}</span>
        </div>
        <span className="character-level">Nv. {character.level}</span>
      </div>
      </header>
      <div className="sheet-metrics">
        <div><small>Antecedente</small><strong>{character.background || "Não informado"}</strong></div>
        <div><small>Deslocamento base</small><strong>{character.movementRange} casas</strong></div>
        <div><small>Visão</small><strong>{character.visionRange} casas</strong></div>
        <div><small>Capacidade</small><strong>{character.carryingCapacityKg.toLocaleString("pt-BR")} kg</strong></div>
      </div>
      <div className="character-live-stats">
        <div className="live-stat">
          <span>Vida</span><strong>{character.hitPoints.current} / {character.hitPoints.maximum}</strong>
          <div className="character-progress"><span className="hp-progress" style={{ width: hpPercent + "%" }} /></div>
          <small>Vida temporária · {character.hitPoints.temporary}</small>
        </div>
        <div className="live-stat"><span>{character.resource.name || "Recurso"}</span><strong>{character.resource.current} / {character.resource.maximum}</strong>
          <div className="character-progress"><span className="resource-progress" style={{ width: Math.max(0, Math.min(100, character.resource.current / Math.max(1, character.resource.maximum) * 100))+"%" }}/></div>
        </div>
        <div className="live-stat"><span>Experiência</span><strong>{character.experience.toLocaleString("pt-BR")} XP</strong><small>{nextLevel ? "Próximo nível · "+nextLevel.experience.toLocaleString("pt-BR")+" XP" : "Nível máximo"}</small></div>
      </div>
      {item.levelUpRequested && nextLevel && (
        <div className="level-up-request-banner">
          <strong>Solicitação de evolução</strong>
          {item.playerName} pediu para avançar ao nível {nextLevel.level}. Converse com o jogador e atualize o nível quando estiver pronto.
        </div>
      )}
      <div className="sheet-abilities">
        {(Object.keys(abilityLabels) as (keyof CharacterSheet["abilities"])[]).map(key => {
          const score = character.abilities[key];
          const modifier = Math.floor((score - 10) / 2);
          return <div key={key}><small>{abilityLabels[key]}</small><strong>{score}</strong><span>{modifier >= 0 ? "+" : ""}{modifier}</span></div>;
        })}
      </div>
      <span className="note-updated-at">{item.updatedAt ? "Ficha atualizada em " + formatDate(item.updatedAt) : ""}</span>
      <div className="master-character-actions">
        <button type="button" className="secondary-button compact-button" onClick={() => document.getElementById("sheet-kit")?.scrollIntoView({block:"start"})}>Ver equipamentos e mochila</button>
        <button className="secondary-button compact-button" type="button" onClick={() => setEditing((value) => !value)}>
          {editing ? "Fechar administração" : "Administrar ficha"}
        </button>
      </div>
      {editing && (
        <div className="master-character-admin">
          <div className="character-admin-grid">
            <NumericInput label="Nível" value={draft.level} max={20} onCommit={(value) => updateDraft("level", value)} />
            <NumericInput label="Experiência (XP)" value={draft.experience} max={99999999} onCommit={(value) => updateDraft("experience", value)} />
            <NumericInput label="Vida atual" value={draft.currentHitPoints} max={9999} onCommit={(value) => updateDraft("currentHitPoints", value)} />
            <NumericInput label="Vida máxima" value={draft.maximumHitPoints} max={9999} onCommit={(value) => updateDraft("maximumHitPoints", value)} />
            <NumericInput label="Vida temporária" value={draft.temporaryHitPoints} max={9999} onCommit={(value) => updateDraft("temporaryHitPoints", value)} />
            <NumericInput label={(character.resource.name || "Recurso")+" atual"} value={draft.currentResource} max={9999} onCommit={(value) => updateDraft("currentResource", value)} />
            <NumericInput label={(character.resource.name || "Recurso")+" · limite"} value={draft.maximumResource} max={9999} onCommit={(value) => updateDraft("maximumResource", value)} />
            <NumericInput label="Deslocamento (casas)" value={draft.movementRange} min={1} max={20} onCommit={(value) => updateDraft("movementRange", value)} />
            <NumericInput label="Alcance de visão (casas)" value={draft.visionRange} min={1} max={20} onCommit={(value) => updateDraft("visionRange", value)} />
            <label className="character-field">Capacidade de carga (kg)
              <input type="number" min="0" max="10000" step="0.5" value={draft.carryingCapacityKg} onChange={(event) => updateDraft("carryingCapacityKg", Math.max(0, Math.min(10000, Number(event.target.value) || 0)))} />
            </label>
          </div>
          <p className="help-text">O recurso usa o nome escolhido na criação da ficha ({character.resource.name || "sem nome"}).</p>
          <div className="master-character-actions">
            <button className="primary-button" type="button" disabled={saving} onClick={async () => {
              const saved = await onSave(item.playerId, draft);
              if (saved) setEditing(false);
            }}>{saving ? "Salvando…" : "Salvar alterações"}</button>
          </div>
        </div>
      )}
      <section className="sheet-entries">
        <h3>Habilidades, magias e talentos · {character.entries.length}</h3>
        {!character.entries.length && <p>Nenhum registro na ficha.</p>}
        {character.entries.map(entry => <div key={entry.id} id={"source-character_entry-"+item.playerId+":"+entry.id}>
          <small>{entryCategoryLabels[entry.category]}{entry.source && " · "+entry.source}</small>
          <strong>{entry.name}</strong>
          {entry.notes && <p>{entry.notes}</p>}
        </div>)}
      </section>
    </article>
  );
}

function serviceFailure(response: Response): Error {
  const status = response.status;
  const code = " (HTTP " + status + ")";
  if (response.redirected || response.type === "opaqueredirect") {
    return new Error("O acesso foi redirecionado. Reabra o link atual da mesa e confirme o e-mail se solicitado.");
  }
  if (status === 401 || status === 403) {
    return new Error("Acesso recusado antes da confirmação pelo jogo. Reabra o link da sessão no navegador e confirme o e-mail." + code);
  }
  if (status === 429) return new Error("Muitas tentativas. Aguarde um pouco antes de tentar novamente." + code);
  if (status >= 500 || status === 404) {
    return new Error("Não foi possível acessar o serviço do jogo. Confira com o mestre se o link ainda está ativo." + code);
  }
  return new Error("Resposta inesperada do servidor. Reabra o link da sessão." + code);
}

async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const authRequest = url.startsWith("/api/auth/") || url === "/api/setup";
  const response = await fetch(url, {
    redirect: authRequest ? "manual" : "follow",
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store",
  }).catch(() => {
    throw new Error("Conexão interrompida. Verifique sua internet e reabra o link atual da mesa.");
  });
  if (response.type === "opaqueredirect" || (authRequest && !response.headers.get("content-type")?.includes("application/json"))) {
    throw serviceFailure(response);
  }
  const payload = await response.json().catch(() => null) as (T & ApiError) | null;
  if (!response.ok) {
    if (typeof payload?.error === "string" && payload.error) throw new Error(payload.error);
    throw serviceFailure(response);
  }
  if (payload === null) throw serviceFailure(response);
  return payload;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function emptyCharacterSheet(name = ""): CharacterSheet {
  return {
    name,
    portraitImageId: null,
    species: "",
    className: "",
    subclass: "",
    background: "",
    level: 1,
    experience: 0,
    hitPoints: { current: 1, maximum: 1, temporary: 0 },
    resource: { name: "", current: 0, maximum: 0 },
    movementRange: 6,
    visionRange: 4,
    carryingCapacityKg: 30,
    abilities: { strength: 10, dexterity: 10, constitution: 10, intelligence: 10, wisdom: 10, charisma: 10 },
    entries: [],
  };
}

export default function App() {
  const socket = campaignSocket as unknown as Socket<ServerToClientEvents, ClientToServerEvents>;

  const [booting, setBooting] = useState(true);
  const [hasMaster, setHasMaster] = useState(false);
  const [account, setAccount] = useState<Account | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("register");
  const [name, setName] = useState("");
  const [characterName, setCharacterName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<AccountRole>("master");
  const [setupError, setSetupError] = useState("");
  const [authError, setAuthError] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [connected, setConnected] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [campaignName, setCampaignName] = useState("");
  const [selectedCampaignByPlayer, setSelectedCampaignByPlayer] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<Activity>("idle");
  const [inLobby,setInLobby]=useState(false);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [focusId,setFocusId]=useState("");
  const [partyMember,setPartyMember]=useState("");
  const [sheetPage,setSheetPage]=useState("sheet");
  const [activeSection, setActiveSection] = useState("home");
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [campaignNotes, setCampaignNotes] = useState<CampaignNote[]>([]);
  const [noteDraft, setNoteDraft] = useState("");
  const [notesReady, setNotesReady] = useState(false);
  const [noteDraftDirty, setNoteDraftDirty] = useState(false);
  const [autosaveIntervalMinutes, setAutosaveIntervalMinutes] = useState<5 | 10 | 20>(10);
  const [notesLastSavedAtByCampaign, setNotesLastSavedAtByCampaign] = useState<Record<string, string | null>>({});
  const [campaignStoragePath, setCampaignStoragePath] = useState<string | null>(null);
  const [notesBusy, setNotesBusy] = useState(false);
  const [characterSheet, setCharacterSheet] = useState<CharacterSheet>(() => emptyCharacterSheet());
  const [characterReady, setCharacterReady] = useState(false);
  const [characterExists, setCharacterExists] = useState(false);
  const [levelUpRequested, setLevelUpRequested] = useState(false);
  const [characterCreateBusy, setCharacterCreateBusy] = useState(false);
  const [savingCharacterPlayerId, setSavingCharacterPlayerId] = useState<string | null>(null);
  const [characterDirty, setCharacterDirty] = useState(false);
  const [characterSaveStatus, setCharacterSaveStatus] = useState<"idle" | "pending" | "saving" | "saved" | "error">("idle");
  const [characterRetry, setCharacterRetry] = useState(0);
  const [campaignCharacters, setCampaignCharacters] = useState<CampaignCharacter[]>([]);
  const [charactersReady, setCharactersReady] = useState(false);
  const [newEntryName, setNewEntryName] = useState("");
  const [newEntryCategory, setNewEntryCategory] = useState<CharacterEntryCategory>("passive");
  const [newEntrySource, setNewEntrySource] = useState("");
  const characterRevisionRef = useRef(0);
  const selectedCampaignRef = useRef<string | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  selectedCampaignRef.current = selectedCampaignId;
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      apiRequest<{ hasMaster: boolean; registrationRole: AccountRole }>("/api/setup"),
      apiRequest<{ account: Account }>("/api/auth/me").catch(() => null),
    ])
      .then(([setup, auth]) => {
        setHasMaster(setup.hasMaster);
        setAuthMode(setup.hasMaster ? "login" : "register");
        setRole(setup.registrationRole);
        if (auth) setAccount(auth.account);
      })
      .catch((error: unknown) => {
        setSetupError(error instanceof Error ? error.message : "Não foi possível conectar ao servidor.");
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

    const handleConnect = () => setConnected(true);
    const handleDisconnect = () => setConnected(false);
    const handleConnectError = () => setConnected(false);
    const handlePresence = (nextParticipants: Participant[]) => setParticipants(nextParticipants);
    const handleInvitation = (invitation: Invitation) => {
      setInvitations((current) => current.some((item) => item.id === invitation.id)
        ? current
        : [invitation, ...current]);
    };
    const handleNoteUpdate = (note: CampaignNote) => {
      setCampaignNotes((current) => [
        ...current.filter((item) => item.authorId !== note.authorId || item.campaignId !== note.campaignId),
        note,
      ].sort((a, b) => a.authorName.localeCompare(b.authorName, "pt-BR")));
    };
    const handleCharacterUpdate = (payload: { campaignId: string; playerId: string; playerName: string; character: CharacterSheet; updatedAt: string; levelUpRequested: boolean }) => {
      setCampaignCharacters((current) => [
        ...current.filter((item) => item.playerId !== payload.playerId || item.campaignId !== payload.campaignId),
        { campaignId: payload.campaignId, playerId: payload.playerId, playerName: payload.playerName, character: payload.character, updatedAt: payload.updatedAt, levelUpRequested: payload.levelUpRequested },
      ].sort((a, b) => a.playerName.localeCompare(b.playerName, "pt-BR")));
      if (account.role === "player" && payload.playerId === account.id && payload.campaignId === selectedCampaignRef.current) {
        characterRevisionRef.current += 1;
        setCharacterSheet(payload.character);
        setCharacterExists(true);
        setLevelUpRequested(payload.levelUpRequested);
        setCharacterDirty(false);
        setCharacterSaveStatus("saved");
      }
    };
    const handleNotesSaved = ({ campaignId, savedAt }: { campaignId: string; savedAt: string }) => {
      setNotesLastSavedAtByCampaign((current) => ({ ...current, [campaignId]: savedAt }));
    };
    const handleCampaignDeleted = (campaignId: string) => {
      setCampaigns((current) => current.filter((item) => item.id !== campaignId));
      setCampaignNotes((current) => current.filter((note) => note.campaignId !== campaignId));
      setInvitations((current) => current.filter((item) => item.campaignId !== campaignId));
      setSelectedCampaignId((current) => {
        if (current === campaignId) {
          setActiveSection("home");
          setCampaignNotes([]);
          setNoteDraft("");
          setNotesReady(false);
          setNoteDraftDirty(false);
          return null;
        }
        return current;
      });
      setOperationMessage("A campanha e sua pasta foram excluídas.");
    };
    const handleServerRestored = () => window.location.reload();

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);
    socket.on("connect_error", handleConnectError);
    socket.on("presence:update", handlePresence);
    socket.on("campaign:invitation", handleInvitation);
    socket.on("campaign:note:update", handleNoteUpdate);
    socket.on("campaign:character:update", handleCharacterUpdate);
    socket.on("campaign:notes:saved", handleNotesSaved);
    socket.on("campaign:deleted", handleCampaignDeleted);
    socket.on("system:restored", handleServerRestored);
    socket.connect();

    return () => {
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
      socket.off("connect_error", handleConnectError);
      socket.off("presence:update", handlePresence);
      socket.off("campaign:invitation", handleInvitation);
      socket.off("campaign:note:update", handleNoteUpdate);
      socket.off("campaign:character:update", handleCharacterUpdate);
      socket.off("campaign:notes:saved", handleNotesSaved);
      socket.off("campaign:deleted", handleCampaignDeleted);
      socket.off("system:restored", handleServerRestored);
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


  useEffect(() => {
    if (!account || !selectedCampaignId) {
      setCampaignNotes([]);
      setNoteDraft("");
      setNotesReady(false);
      setNoteDraftDirty(false);
      return;
    }
    if (activeSection !== "notes") return;

    let cancelled = false;
    setNotesReady(false);
    apiRequest<{
      notes: CampaignNote[];
      autosaveIntervalMinutes: 5 | 10 | 20 | null;
      lastSavedAt: string | null;
      notesFilePath: string | null;
    }>("/api/campaigns/" + selectedCampaignId + "/notes")
      .then((response) => {
        if (cancelled) return;
        setCampaignNotes(response.notes);
        setNoteDraft(response.notes.find((note) => note.authorId === account.id)?.content ?? "");
        setNoteDraftDirty(false);
        if (response.autosaveIntervalMinutes !== null) {
          setAutosaveIntervalMinutes(response.autosaveIntervalMinutes);
        }
        setNotesLastSavedAtByCampaign((current) => ({ ...current, [selectedCampaignId]: response.lastSavedAt }));
        setCampaignStoragePath(response.notesFilePath);
        setNotesReady(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setNotesReady(false);
          setOperationMessage(error instanceof Error ? error.message : "Não foi possível abrir as anotações.");
        }
      });

    return () => { cancelled = true; };
  }, [account?.id, selectedCampaignId, activeSection]);


  useEffect(() => {
    if (!account || !selectedCampaignId) {
      setCharacterReady(false);
      setCharacterExists(false);
      setLevelUpRequested(false);
      setCharactersReady(false);
      setCampaignCharacters([]);
      setCharacterDirty(false);
      return;
    }
    if (activeSection !== "character" && !(account.role === "master" && activeSection === "vtt")) return;

    let cancelled = false;
    setCharacterReady(false);
    setCharactersReady(false);
    apiRequest<{ character: CharacterSheet | null; updatedAt: string | null; levelUpRequested: boolean } | { characters: CampaignCharacter[] }>(
      "/api/campaigns/" + selectedCampaignId + "/characters",
    )
      .then((response) => {
        if (cancelled) return;
        if (account.role === "player" && "character" in response) {
          characterRevisionRef.current += 1;
          setCharacterSheet(response.character ?? emptyCharacterSheet(account.characterName ?? ""));
          setCharacterExists(response.character !== null);
          setLevelUpRequested(response.levelUpRequested);
          setCharacterDirty(false);
          setCharacterSaveStatus(response.character ? "saved" : "idle");
          setCharacterReady(true);
        } else if (account.role === "master" && "characters" in response) {
          setCampaignCharacters(response.characters);
          setCharactersReady(true);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setOperationMessage(error instanceof Error ? error.message : "Não foi possível carregar as fichas.");
          setCharacterReady(false);
          setCharactersReady(false);
        }
      });

    return () => { cancelled = true; };
  }, [account?.id, account?.role, account?.characterName, selectedCampaignId, activeSection]);

  useEffect(() => {
    if (!account || account.role !== "player" || !selectedCampaignId || !characterReady || !characterExists || !characterDirty) return;
    const campaignId = selectedCampaignId;
    const snapshot = characterSheet;
    const revision = characterRevisionRef.current;
    const timeout = window.setTimeout(async () => {
      setCharacterSaveStatus("saving");
      try {
        await apiRequest<{ character: CharacterSheet; updatedAt: string }>(
          "/api/campaigns/" + campaignId + "/character",
          { method: "PUT", body: JSON.stringify(snapshot) },
        );
        if (characterRevisionRef.current === revision) {
          setCharacterDirty(false);
          setCharacterSaveStatus("saved");
        }
      } catch {
        if (characterRevisionRef.current === revision) setCharacterSaveStatus("error");
      }
    }, 650);
    return () => window.clearTimeout(timeout);
  }, [account?.id, account?.role, selectedCampaignId, characterReady, characterExists, characterDirty, characterSheet, characterRetry]);

  useEffect(() => {
    if (!account || account.role !== "player" || !selectedCampaignId || !notesReady || !noteDraftDirty) return;
    const campaignId = selectedCampaignId;
    const timeout = window.setTimeout(() => {
      socket.emit("campaign:note:update", { campaignId, content: noteDraft });
      setNoteDraftDirty(false);
    }, 250);
    return () => window.clearTimeout(timeout);
  }, [account?.id, account?.role, selectedCampaignId, noteDraft, notesReady, noteDraftDirty, socket]);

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
        playMagicChime();
      } else {
        const response = await apiRequest<{ account: Account }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ name, password }),
        });
        setAccount(response.account);
        playMagicChime();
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
      playMagicChime();
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível criar a campanha.");
    } finally {
      setBusy(false);
    }
  }


  async function deleteCampaign(campaign: Campaign) {
    const confirmed = window.confirm(
      "Excluir a campanha “" + campaign.name + "”?\n\nA pasta da campanha e todos os arquivos dentro dela serão apagados permanentemente. Esta ação não pode ser desfeita.",
    );
    if (!confirmed) return;

    setBusy(true);
    setOperationMessage("");
    try {
      await apiRequest<{ ok: true }>("/api/campaigns/" + campaign.id, { method: "DELETE" });
      setCampaigns((current) => current.filter((item) => item.id !== campaign.id));
      setCampaignNotes((current) => current.filter((note) => note.campaignId !== campaign.id));
      if (selectedCampaignId === campaign.id) {
        setSelectedCampaignId(null);
        setActiveSection("home");
      }
      setOperationMessage("Campanha e pasta excluídas com sucesso.");
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível excluir a campanha.");
    } finally {
      setBusy(false);
    }
  }

  async function saveCampaignNotes() {
    if (!selectedCampaignId) return;
    setNotesBusy(true);
    try {
      const response = await apiRequest<{ savedAt: string | null; message: string }>(
        "/api/campaigns/" + selectedCampaignId + "/notes/save",
        { method: "POST" },
      );
      setNotesLastSavedAtByCampaign((current) => ({ ...current, [selectedCampaignId]: response.savedAt }));
      setOperationMessage(response.message);
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível salvar as anotações.");
    } finally {
      setNotesBusy(false);
    }
  }

  async function changeAutosaveInterval(value: string) {
    if (!selectedCampaignId) return;
    const nextInterval = Number(value) as 5 | 10 | 20;
    const previousInterval = autosaveIntervalMinutes;
    setAutosaveIntervalMinutes(nextInterval);
    try {
      await apiRequest<{ intervalMinutes: number }>(
        "/api/campaigns/" + selectedCampaignId + "/notes/autosave",
        {
          method: "PUT",
          body: JSON.stringify({ intervalMinutes: nextInterval }),
        },
      );
      setOperationMessage("Salvamento automático configurado para cada " + nextInterval + " minutos.");
    } catch (error) {
      setAutosaveIntervalMinutes(previousInterval);
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível alterar o intervalo.");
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
        playMagicChime();
      }
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível responder ao convite.");
    }
  }

  function updateActivity(nextActivity: Activity) {
    setActivity(nextActivity);
    socket.emit("activity:update", nextActivity);
  }

  function navigateSection(section: string, id = "") {
    setOperationMessage("");
    setFocusId(id);
    const openingPack = section === "inventory";
    setSheetPage(openingPack ? "pack" : "sheet");
    if(section==="inventory") section="character";
    setActiveSection(section);
    document.querySelector("main.lobby-panel")?.scrollTo(0,0);
    window.scrollTo({ top: 0, behavior: "instant" });
    const nextActivity: Activity = openingPack ? "managing-inventory" : section === "character" ? "editing-character" : section === "economy" ? "managing-inventory" : section === "investigation" ? "investigating" : section === "home" ? "idle" : "reading";
    updateActivity(nextActivity);
    playMagicChime();
  }

  function playMagicChime() {
    if (!soundEnabled || typeof window === "undefined" || !("AudioContext" in window)) return;
    const context = audioContextRef.current ?? new AudioContext();
    audioContextRef.current = context;
    void context.resume();
    [523.25, 659.25, 783.99].forEach((frequency, index) => {
      const tone = context.createOscillator();
      const volume = context.createGain();
      const start = context.currentTime + index * 0.055;
      const duration = index === 2 ? 0.62 : 0.48;
      tone.type = index === 2 ? "triangle" : "sine";
      tone.frequency.setValueAtTime(frequency, start);
      tone.frequency.exponentialRampToValueAtTime(frequency * 1.012, start + duration * 0.55);
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.exponentialRampToValueAtTime(index === 2 ? 0.021 : 0.016, start + 0.035);
      volume.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      tone.connect(volume);
      volume.connect(context.destination);
      tone.start(start);
      tone.stop(start + duration + 0.02);
    });
  }

  function updateCharacter(patch: Partial<CharacterSheet>) {
    characterRevisionRef.current += 1;
    setCharacterSheet((current) => ({ ...current, ...patch }));
    setCharacterDirty(true);
    setCharacterSaveStatus("pending");
  }

  function updateCharacterAbility(field: keyof CharacterSheet["abilities"], value: number) {
    updateCharacter({ abilities: { ...characterSheet.abilities, [field]: value } });
  }

  function addCharacterEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entryName = newEntryName.trim();
    if (!entryName) return;
    updateCharacter({
      entries: [...characterSheet.entries, {
        id: "entry-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
        name: entryName,
        category: newEntryCategory,
        source: newEntrySource.trim(),
        notes: "",
      }],
    });
    setNewEntryName("");
    setNewEntrySource("");
  }

  function removeCharacterEntry(entryId: string) {
    updateCharacter({ entries: characterSheet.entries.filter((entry) => entry.id !== entryId) });
  }


  async function createCharacter() {
    if (!selectedCampaignId || !characterSheet.name.trim()) return;
    setCharacterCreateBusy(true);
    try {
      const response = await apiRequest<{ character: CharacterSheet; levelUpRequested: boolean }>(
        "/api/campaigns/" + selectedCampaignId + "/character",
        { method: "POST", body: JSON.stringify(characterSheet) },
      );
      characterRevisionRef.current += 1;
      setCharacterSheet(response.character);
      setCharacterExists(true);
      setLevelUpRequested(response.levelUpRequested);
      setCharacterDirty(false);
      setCharacterSaveStatus("saved");
      setOperationMessage("Ficha criada! Vida, XP e recursos iniciais serão configurados pelo Mestre.");
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível criar a ficha.");
    } finally {
      setCharacterCreateBusy(false);
    }
  }

  async function requestCharacterLevelUp() {
    if (!selectedCampaignId) return;
    const nextLevel = nextLevelRequirement(characterSheet.level);
    if (!nextLevel || characterSheet.experience < nextLevel.experience) return;
    try {
      await apiRequest<{ ok: true; eligibleLevel: number }>(
        "/api/campaigns/" + selectedCampaignId + "/character/level-up-request",
        { method: "POST" },
      );
      setLevelUpRequested(true);
      setOperationMessage("Parabéns! Você atingiu o XP necessário para o nível " + nextLevel.level + ". Converse com seu Mestre para revisar e concluir sua evolução.");
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível enviar o pedido de evolução.");
    }
  }

  async function saveMasterCharacter(playerId: string, draft: CharacterAdminDraft): Promise<boolean> {
    if (!selectedCampaignId) return false;
    setSavingCharacterPlayerId(playerId);
    try {
      await apiRequest(
        "/api/campaigns/" + selectedCampaignId + "/characters/" + playerId + "/admin",
        { method: "PUT", body: JSON.stringify(draft) },
      );
      setOperationMessage("Ficha atualizada. O jogador recebeu as alterações em tempo real.");
      return true;
    } catch (error) {
      setOperationMessage(error instanceof Error ? error.message : "Não foi possível atualizar a ficha.");
      return false;
    } finally {
      setSavingCharacterPlayerId(null);
    }
  }

  if (booting) {
    return <main className="dev-shell"><section className="auth-panel"><p className="eyebrow">NORDEMVAL COMPANION</p><h1>Iniciando servidor local…</h1></section></main>;
  }

  if (setupError && !account) {
    return <main className="dev-shell"><section className="auth-panel">
      <h1>Conexão com a mesa</h1>
      <p role="alert">{setupError}</p>
      <button className="primary-button" onClick={()=>window.location.reload()}>Reconectar</button>
    </section></main>;
  }

  if (!account) {
    return (
      <main className="dev-shell auth-shell auth-journey">
        <header className="topbar">
          <div>
            <p className="eyebrow">GRIMÓRIO DA COMPANHIA</p>
            <h1>Nordemval</h1>
          </div>
          <button className="sound-toggle" type="button" aria-pressed={soundEnabled} onClick={() => setSoundEnabled((enabled) => !enabled)}>{soundEnabled ? "♫ Som ativo" : "♪ Ativar sons"}</button>
          <span className="connection-pill">{hasMaster ? "Servidor configurado" : "Configuração inicial"}</span>
        </header>

        <section className="auth-hero">
          <p className="eyebrow">UM GRIMÓRIO PARA CADA CRÔNICA</p>
          <h2>Crônicas de Nordemval</h2>
          <p>Reúna sua mesa, consulte o mapa e registre a história da companhia.</p>
          <div className="auth-emblem" aria-hidden="true"><svg viewBox="0 0 120 96" className="magical-book"><path className="book-glow" d="M60 12 65 31 83 24 74 42 94 47 75 54 83 73 64 64 58 84 53 63 32 70 43 52 24 44 45 39 38 19 55 30Z"/><path className="book-pages" d="M13 36Q36 29 59 43V84Q36 70 13 77Z"/><path className="book-pages" d="M107 36Q84 29 61 43V84Q84 70 107 77Z"/><path className="book-cover" d="M9 31Q35 25 60 40V89Q35 73 9 80Z"/><path className="book-cover" d="M111 31Q85 25 60 40V89Q85 73 111 80Z"/><path className="book-rune" d="M27 44Q40 41 51 49M27 53Q40 50 51 58M93 44Q80 41 69 49M93 53Q80 50 69 58M60 43V84"/><circle className="book-spark" cx="16" cy="17" r="2"/><circle className="book-spark" cx="101" cy="19" r="2.5"/><circle className="book-spark" cx="105" cy="92" r="1.8"/></svg></div>

        </section>
        <section className="auth-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">{authMode === "register" ? "CRIAR CONTA" : "ACESSAR CONTA"}</p>
              <h2>{authMode === "register" ? (hasMaster ? "Criar conta de jogador" : "Criar conta de Mestre") : "Entrar em Nordemval"}</h2>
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

            {authError && <p role="alert" className="error-message">{authError}</p>}
            <button className="primary-button" type="submit" disabled={busy}>
              {busy ? "Preparando…" : authMode === "register" ? "Criar minha conta" : "Entrar"}
            </button>
          </form>

          <p className="help-text auth-note">As contas e campanhas ficam salvas somente no computador que hospeda este servidor. O PIN do convite online é separado da senha do jogo.</p>
        </section>
      {operationMessage && <p className="operation-message">{operationMessage}</p>}
      </main>
    );
  }

  const onlinePlayers = participants.filter((participant) => participant.role === "player");
  const isMaster = account.role === "master";
  const destinations = [
    ["Mesa", "vtt", "Mapa e tokens", "Abrir a mesa virtual"],
    ["Mesa", "character", "Ficha e inventário", "Vida, recursos, carga e equipamentos"],
    ["Aventura","world","Regiões",isMaster?"Organizar lugares, segredos e vínculos":"Locais revelados pelo Mestre"],
    ...(isMaster?[["Aventura","catalog","Acervo de itens","Criar itens e definir atributos"]]:[]),
    ["Mesa", "economy", "Lojas", "Comércio por região e vendedor"],
    ["Aventura", "quests", "Missões", "Objetivos e recompensas"],
    ["Aventura", "investigation", "Investigação", "Relacionar pistas no mural"],
    ["Aventura", "npcs", "NPCs", "Contatos, missões e observações"],
    ["Registros", "library", "Biblioteca", "Arquivos e ilustrações"],
    ["Registros", "notes", "Caderno", "Diário, notas da sessão e pistas"],
    ...(isMaster ? [["Registros", "planning", "Ideias e sessões", "Planejamento privado do Mestre"]] : []),
  ];
  const partySheets=campaignCharacters.filter(item=>item.campaignId===selectedCampaignId);
  const currentSheet=partySheets.find(item=>item.playerId===partyMember)??partySheets[0];
  const lobby = selectedCampaignId && (inLobby || !isMaster);
  const campaignTitle = campaigns.find(c => c.id === selectedCampaignId)?.name;
  const selectedCampaignNotes = campaignNotes.filter((note) => note.campaignId === selectedCampaignId);

  return (
    <>
    {lobby && selectedCampaignId && <Lobby key={selectedCampaignId} campaignId={selectedCampaignId} master={isMaster} paused={activeSection!=="home"} go={navigateSection}
      exit={()=>{setInLobby(false); if(!isMaster) setSelectedCampaignId(null); navigateSection("home");}}/>}
    <main className={"dev-shell app-shell atlas"+(lobby?" lobby-panel":"")} data-campaign={!!selectedCampaignId} data-section={activeSection}>
      {lobby && activeSection!=="home" && <div className="lobby-return">
        <div><small>{campaignTitle} · {isMaster?"Mestre":account.characterName || account.name}</small><h1>{activeSection==="journal"?"Diário":destinations.find(d=>d[1]===activeSection)?.[2]}</h1></div>
        <button type="button" title="Voltar ao lobby (Esc)" onClick={()=>navigateSection("home")}>Voltar ao lobby <Sigil name="close" size={16}/></button>
      </div>}
      <header className="topbar">
        <div>
          <p className="eyebrow">{campaignTitle || "Companhia"}</p>
          <h1>{destinations.find(d => d[1] === (activeSection==="journal"?"notes":activeSection))?.[2] || "Nordemval"}</h1>
          <p className="account-subtitle">{account.name}{account.characterName ? " · " + account.characterName : ""} · {isMaster ? "Mestre" : "Jogador"}</p>
        </div>
        <div className="header-actions">
          <span className={connected ? "connection-pill is-online" : "connection-pill is-reconnecting"}>
            {connected ? "Servidor conectado" : "Reconectando servidor…"}
          </span>
          <button className="sound-toggle" type="button" aria-pressed={soundEnabled} onClick={() => setSoundEnabled((enabled) => !enabled)}>{soundEnabled ? "♫ Som ativo" : "♪ Som desligado"}</button>
          <button className="secondary-button compact-button" type="button" onClick={logout} disabled={busy}>Sair da conta</button>
        </div>
      </header>

      {selectedCampaignId && <>
        <nav className="atlas-nav" aria-label="Campanha">
          <div className="atlas-crest"><Sigil name="home" size={42}/><strong>Nordemval</strong></div>
          {lobby ? <button type="button" onClick={()=>navigateSection("home")}>← Voltar ao lobby</button> : <>
            <button type="button" onClick={() => {setSelectedCampaignId(null); navigateSection("home");}}>← Campanhas</button>
            <button type="button" aria-current={activeSection === "home" ? "page" : undefined} onClick={() => navigateSection("home")}><Sigil name="home"/>Visão geral</button>
          </>}
          {["Mesa", "Aventura", "Registros"].map(group => <div key={group}>
            <small>{group}</small>
            {destinations.filter(d => d[0] === group).map(([,id,label]) =>
              <button type="button" key={id} aria-current={(activeSection === id || (activeSection==="journal"&&id==="notes")) ? "page" : undefined} onClick={() => navigateSection(id)}><Sigil name={id}/>{label}</button>)}
          </div>)}
        </nav>
        <div className="atlas-switch">
          <button type="button" onClick={() => {if(!lobby)setSelectedCampaignId(null); navigateSection("home");}}>{lobby?"← Lobby":"← Campanhas"}</button>
          <select aria-label="Navegar na campanha" value={activeSection==="journal"?"notes":activeSection} onChange={e => navigateSection(e.target.value)}>
            <option value="home">{lobby?"Lobby":"Visão geral"}</option>
            {destinations.map(([,id,label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
      </>}

      {operationMessage && <p className="operation-message">{operationMessage}</p>}

        {selectedCampaignId && activeSection==="world" && <World key={selectedCampaignId} campaignId={selectedCampaignId} isMaster={isMaster} go={navigateSection}/>}
      {selectedCampaignId && ["journal","notes"].includes(activeSection) && <div className="ledger-line sheet-tabs">
        <button className={activeSection==="notes"?"primary-button":"secondary-button"} onClick={()=>navigateSection("notes")}>Notas da sessão</button>
        <button className={activeSection==="journal"?"primary-button":"secondary-button"} onClick={()=>navigateSection("journal")}>Diário</button>
        <button className="secondary-button" onClick={()=>navigateSection("investigation")}>Investigação →</button>
      </div>}
      {selectedCampaignId && activeSection==="character" && <div className="ledger-line sheet-tabs">
        <button className={sheetPage==="sheet"?"primary-button":"secondary-button"} onClick={()=>{setSheetPage("sheet");updateActivity("editing-character")}}><Sigil name="character"/> {isMaster?"Fichas da companhia":"Minha ficha"}</button>
        <button className={sheetPage==="pack"?"primary-button":"secondary-button"} onClick={()=>{setSheetPage("pack");updateActivity("managing-inventory")}}><Sigil name="inventory"/> Inventário e moedas</button>
      </div>}
      {activeSection === "home" && <div data-screen="home">
        <section className="atlas-horizon">
          <p className="eyebrow">{selectedCampaignId ? "Campanha atual" : "Nordemval"}</p>
          <h2>{campaignTitle || "Suas campanhas"}</h2>
          {selectedCampaignId && isMaster && <button className="primary-button" onClick={()=>setInLobby(true)}>Entrar no lobby · Editar mapa</button>}
          {selectedCampaignId && <button type="button" className="secondary-button" onClick={() => navigateSection("vtt")}>Abrir mesa virtual →</button>}
        </section>
        {selectedCampaignId && <div className="session-guide">
          {(isMaster?[
            ["Preparar a sessão", "world", "Organizar regiões", "Vincule mapas, NPCs, lojas e itens. Escolha o que a companhia já conhece."],
            ["Conduzir a mesa", "character", "Ver fichas e inventários", "Confira vida, carga, deslocamento e moedas. No mapa, use Jogo para atualizar tokens."],
            ["Revelar uma pista", "library", "Compartilhar arquivos", "Escolha entre guardar para você, mostrar ao grupo ou enviar a jogadores específicos."],
          ]:[
            ["Meu personagem","character","Ficha e inventário","Consulte vida e recursos, equipe seus itens e confira o peso da mochila."],
            ["Descobertas","investigation","Organizar pistas","Crie uma investigação pessoal ou use o quadro compartilhado com a companhia."],
            ["Durante a sessão","notes","Abrir caderno","Escreva para o Mestre ou use o diário para registrar suas memórias."],
          ]).map(([title,id,action,hint])=><button key={id} onClick={()=>navigateSection(id)}>
            <span className="eyebrow">{title}</span><strong>{action} →</strong><small>{hint}</small></button>)}
        </div>}
      {!selectedCampaignId && <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">CRÔNICAS DO REINO</p>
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
            <ul className={selectedCampaignId ? "record-list campaign-book-list" : "record-list campaign-book-list"}>
              {campaigns.map((campaign) => (
                <li className="campaign-book-place" key={campaign.id}>
                  <button className="campaign-book-select" type="button" onClick={() => { setPartyMember(""); setInLobby(false); setSelectedCampaignId(campaign.id); navigateSection("home"); }}>
                    <span className="campaign-book-object" aria-hidden="true"><i /><b>✧</b><strong>{campaign.name}</strong><small>✦ NORDEMVAL ✦</small></span>
                    <span className="record-info">
                      <strong>{campaign.name}</strong>
                      <span>{isMaster ? "Criada por você" : "Mestre: " + campaign.ownerName} · {formatDate(campaign.createdAt)}</span>
                    </span>
                    <span className="campaign-open-hint">{isMaster?"Abrir campanha":"Entrar no lobby"} →</span>
                  </button>
                  {isMaster && (
                    <button className="danger-button" type="button" onClick={() => deleteCampaign(campaign)} disabled={busy}>
                      Excluir
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {isMaster ? (
          <section className="panel">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">SALA DA COMPANHIA</p>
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
                <p className="eyebrow">CONVITES SELADOS</p>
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
      </div>}
      <section className="panel activity-panel" data-screen="home">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">PRESENÇA NO REINO</p>
            <h2>Presença no servidor</h2>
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
          <div className="activity-control"><strong>Sua presença</strong><span className="presence-status online">{activityLabels[activity]}</span><p>O app atualiza esta atividade conforme você navega entre as áreas.</p></div>
        </div>
      </section>
      {isMaster && !selectedCampaignId && (
        <Suspense fallback={<section className="panel"><p>Carregando backups…</p></section>}>
          <BackupManager />
        </Suspense>
      )}
      </div>}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "character" && sheetPage==="sheet" && (
        isMaster ? (
          <section className="panel character-panel" data-screen="character">
            <div className="panel-heading">
              <div>
                <p className="eyebrow">Companhia</p>
                <h2>Personagens da campanha</h2>
                <p className="notes-subtitle">Você controla XP, nível, vida e recursos. As alterações chegam ao jogador em tempo real.</p>
              </div>
              <span className="count-badge">{campaignCharacters.filter((item) => item.campaignId === selectedCampaignId).length}</span>
            </div>
            {!charactersReady ? (
              <div className="empty-state compact-empty"><p>Carregando fichas…</p></div>
            ) : (
              <div className="party-sheets">
                <div className="party-strip">{partySheets.map(item=><button type="button" key={item.playerId} onClick={()=>setPartyMember(item.playerId)} aria-pressed={item.playerId===currentSheet?.playerId}>
                  <span className="crest-letter">{item.playerName.charAt(0)}</span><span><strong>{item.playerName}</strong><small>{item.character ? (item.character.name||"Ficha")+" · Nível "+item.character.level : "Sem ficha"}</small></span>
                </button>)}</div>
                {currentSheet && <LobbySprite key={selectedCampaignId+":"+currentSheet.playerId} item={currentSheet}/>}
                {partySheets.map((item) => (
                  <div hidden={item.playerId!==currentSheet?.playerId} key={item.playerId}>
                  <MasterCharacterCard
                    key={item.playerId}
                    item={item}
                    onSave={saveMasterCharacter}
                    saving={savingCharacterPlayerId === item.playerId}
                  /></div>
                ))}
                {currentSheet && <div id="sheet-kit" style={{scrollMarginTop:100}}><Suspense fallback={<p>Carregando equipamentos…</p>}>
                  <MasterKit key={selectedCampaignId} campaignId={selectedCampaignId} playerId={currentSheet.playerId}
                    onManage={() => { setPartyMember(currentSheet.playerId); navigateSection("inventory"); }} />
                </Suspense></div>}
                {campaignCharacters.filter((item) => item.campaignId === selectedCampaignId).length === 0 && (
                  <div className="empty-state compact-empty">
                    <strong>Nenhum jogador nesta campanha</strong>
                    <p>As fichas aparecerão aqui quando os jogadores criarem seus personagens.</p>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : (
          <section className="panel character-panel" id={"source-character-" + account?.id} data-screen="character" style={{ display: activeSection === "character" ? undefined : "none" }}>
            <div className="panel-heading">
              <div>
                <p className="eyebrow">MY CHARACTER</p>
                <h2>Ficha do personagem</h2>
                <p className="notes-subtitle">
                  {characterExists
                    ? "Identidade, nível e recursos são administrados pelo Mestre. Você pode atualizar atributos e registrar seus poderes."
                    : "Preencha a identidade e as escolhas iniciais. Depois de criar a ficha, alguns dados ficarão bloqueados."}
                </p>
              </div>
              <div className={"character-save-state " + characterSaveStatus}>
                {!characterExists ? "Ficha não criada" :
                  characterSaveStatus === "saving" ? "Salvando…" :
                  characterSaveStatus === "saved" ? "Salvo" :
                  characterSaveStatus === "error" ? "Falha ao salvar" :
                  characterSaveStatus === "pending" ? "Alterações pendentes" : "Salvo"}
              </div>
            </div>

            {!characterReady ? (
              <div className="empty-state compact-empty"><p>Carregando sua ficha…</p></div>
            ) : (
              <>
                {characterSaveStatus === "error" && characterExists && (
                  <div className="character-save-error">
                    <span>Não foi possível salvar as alterações. Verifique a conexão e tente novamente.</span>
                    <button className="secondary-button compact-button" type="button" onClick={() => { setCharacterSaveStatus("pending"); setCharacterRetry((value) => value + 1); }}>Tentar novamente</button>
                  </div>
                )}

                <section className="character-section">
                  <div className="character-section-heading">
                    <div><h3>Identidade</h3><p>{characterExists ? "Esses dados não podem mais ser alterados pelo jogador." : "Preencha com as informações do seu personagem."}</p></div>
                  </div>
                  <CampaignImageField campaignId={selectedCampaignId || ""} imageId={characterSheet.portraitImageId} onChange={(portraitImageId) => updateCharacter({ portraitImageId })} label="Retrato do personagem" />
                  {characterExists ? (
                    <div className="character-readonly-grid">
                      <div><span>Nome</span><strong>{characterSheet.name || "—"}</strong></div>
                      <div><span>Raça / espécie</span><strong>{characterSheet.species || "—"}</strong></div>
                      <div><span>Classe</span><strong>{characterSheet.className || "—"}</strong></div>
                      <div><span>Subclasse</span><strong>{characterSheet.subclass || "—"}</strong></div>
                      <div><span>Antecedente</span><strong>{characterSheet.background || "—"}</strong></div>
                      <div><span>Nível atual</span><strong>{characterSheet.level}</strong></div>
                    </div>
                  ) : (
                    <div className="character-field-grid">
                      <label className="character-field character-field-wide">Nome
                        <input value={characterSheet.name} onChange={(event) => updateCharacter({ name: event.target.value })} placeholder="Nome do personagem" maxLength={60} />
                      </label>
                      <label className="character-field">Raça / espécie
                        <input value={characterSheet.species} onChange={(event) => updateCharacter({ species: event.target.value })} placeholder="Ex.: Elfo" maxLength={80} />
                      </label>
                      <label className="character-field">Classe
                        <input value={characterSheet.className} onChange={(event) => updateCharacter({ className: event.target.value })} placeholder="Ex.: Mago" maxLength={80} />
                      </label>
                      <label className="character-field">Subclasse
                        <input value={characterSheet.subclass} onChange={(event) => updateCharacter({ subclass: event.target.value })} placeholder="Preencha quando escolher" maxLength={80} />
                      </label>
                      <label className="character-field">Antecedente
                        <input value={characterSheet.background} onChange={(event) => updateCharacter({ background: event.target.value })} placeholder="Ex.: Artesão de Guilda" maxLength={100} />
                      </label>
                      <label className="character-field">Nome do recurso
                        <input value={characterSheet.resource.name} onChange={(event) => updateCharacter({ resource: { ...characterSheet.resource, name: event.target.value } })} placeholder="Ex.: Mana, Ki, Fúria" maxLength={40} />
                      </label>
                    </div>
                  )}
                </section>

                <section className="character-section">
                  <div className="character-section-heading">
                    <div><h3>Progressão</h3><p>XP e nível são controlados pelo Mestre.</p></div>
                  </div>
                  <div className="character-progress-summary">
                    <div><span>Nível</span><strong>{characterSheet.level}</strong></div>
                    <div><span>Experiência</span><strong>{characterSheet.experience.toLocaleString("pt-BR")} XP</strong></div>
                    {(() => {
                      const nextLevel = nextLevelRequirement(characterSheet.level);
                      return nextLevel ? <div><span>Próximo nível</span><strong>{nextLevel.experience.toLocaleString("pt-BR")} XP</strong></div> : <div><span>Progressão</span><strong>Nível máximo</strong></div>;
                    })()}
                  </div>
                  {!characterExists && <p className="character-footer-hint">O personagem começa no nível 1 e com 0 XP. O Mestre configura os valores iniciais de vida e recursos depois da criação.</p>}
                  {characterExists && (() => {
                    const nextLevel = nextLevelRequirement(characterSheet.level);
                    const eligible = nextLevel !== null && characterSheet.experience >= nextLevel.experience;
                    if (levelUpRequested) {
                      return <div className="level-up-request-banner">
                        <strong>Pedido de evolução enviado</strong>
                        <span>Parabéns! Você alcançou os requisitos de XP. Converse com seu Mestre para revisar e concluir a evolução.</span>
                      </div>;
                    }
                    if (eligible && nextLevel) {
                      return <div className="level-up-ready">
                        <div><strong>Você já pode avançar para o nível {nextLevel.level}!</strong><span>Ao solicitar, o Mestre será avisado e atualizará sua ficha depois de revisar a evolução.</span></div>
                        <button className="primary-button" type="button" onClick={() => void requestCharacterLevelUp()}>Upar de nível</button>
                      </div>;
                    }
                    return null;
                  })()}
                </section>

                <section className="character-section">
                  <div className="character-section-heading">
                    <div><h3>Movimento e percepção</h3><p>Limites definidos pelo Mestre para a exploração no mapa.</p></div>
                  </div>
                  <div className="character-progress-summary">
                    <div><span>Deslocamento por movimento</span><strong>{characterSheet.movementRange} casas</strong></div>
                    <div><span>Alcance de visão</span><strong>{characterSheet.visionRange} casas</strong></div>
                    <div><span>Capacidade de carga</span><strong>{characterSheet.carryingCapacityKg.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} kg</strong></div>
                  </div>
                </section>

                <section className="character-section">
                  <div className="character-section-heading">
                    <div><h3>Vida e recursos</h3><p>Esses valores são alterados somente pelo Mestre.</p></div>
                  </div>
                  <div className="character-vitals-grid">
                    <div className="character-vital-card">
                      <div className="character-vital-title"><strong>Pontos de vida</strong><span>{characterSheet.hitPoints.current} / {characterSheet.hitPoints.maximum}</span></div>
                      <div className="character-progress"><span className="hp-progress" style={{ width: Math.max(0, Math.min(100, characterSheet.hitPoints.current / Math.max(1, characterSheet.hitPoints.maximum) * 100)) + "%" }} /></div>
                      <div className="character-readonly-inline">
                        <span>Vida temporária: <strong>{characterSheet.hitPoints.temporary}</strong></span>
                      </div>
                    </div>
                    <div className="character-vital-card">
                      <div className="character-vital-title"><strong>{characterSheet.resource.name || "Recurso"}</strong><span>{characterSheet.resource.current} / {characterSheet.resource.maximum}</span></div>
                      <div className="character-progress"><span className="resource-progress" style={{ width: Math.max(0, Math.min(100, characterSheet.resource.current / Math.max(1, characterSheet.resource.maximum) * 100)) + "%" }} /></div>
                      <p className="character-vital-caption">Atual e máximo configurados pelo Mestre.</p>
                    </div>
                  </div>
                </section>

                <section className="character-section">
                  <div className="character-section-heading"><div><h3>Atributos</h3><p>Registre os valores da sua ficha. Podem ser atualizados depois da criação.</p></div></div>
                  <div className="character-abilities-grid">
                    {(Object.keys(abilityLabels) as (keyof CharacterSheet["abilities"])[]).map((ability) => (
                      <NumericInput
                        key={ability}
                        className="character-ability"
                        label={abilityLabels[ability]}
                        value={characterSheet.abilities[ability]}
                        max={99}
                        onCommit={(value) => updateCharacterAbility(ability, value)}
                      />
                    ))}
                  </div>
                </section>

                <section className="character-section">
                  <div className="character-section-heading">
                    <div><h3>Magias, habilidades e passivas</h3><p>Cadastre apenas o nome e a origem. Consulte o livro para as regras completas.</p></div>
                    <span className="count-badge">{characterSheet.entries.length}</span>
                  </div>
                  <form className="character-entry-form" onSubmit={addCharacterEntry}>
                    <label>Nome<input value={newEntryName} onChange={(event) => setNewEntryName(event.target.value)} placeholder="Nome conforme o livro" maxLength={100} required /></label>
                    <label>Categoria<select value={newEntryCategory} onChange={(event) => setNewEntryCategory(event.target.value as CharacterEntryCategory)}>
                      <option value="passive">Passiva</option><option value="ability">Habilidade</option><option value="spell">Magia</option><option value="other">Outro</option>
                    </select></label>
                    <label>Origem (opcional)<input value={newEntrySource} onChange={(event) => setNewEntrySource(event.target.value)} placeholder="Classe, subclasse, espécie…" maxLength={120} /></label>
                    <button className="primary-button" type="submit">Adicionar</button>
                  </form>
                  {characterSheet.entries.length === 0 ? (
                    <div className="empty-state compact-empty character-entry-empty"><strong>Nenhuma habilidade cadastrada</strong><p>Adicione as magias, passivas e habilidades que seu personagem possui.</p></div>
                  ) : (
                    <div className="character-entry-list">{characterSheet.entries.map((entry) => (
                      <article className="character-entry-card" key={entry.id} id={"source-character_entry-" + account?.id + ":" + entry.id}>
                        <div><span className={"entry-category " + entry.category}>{entryCategoryLabels[entry.category]}</span><strong>{entry.name}</strong>{entry.source && <span className="entry-source">{entry.source}</span>}</div>
                        <button className="danger-button" type="button" onClick={() => removeCharacterEntry(entry.id)}>Remover</button>
                      </article>
                    ))}</div>
                  )}
                </section>

                {!characterExists ? (
                  <div className="character-create-footer">
                    <p>Ao criar a ficha, nome, raça, classe, subclasse e antecedente ficam bloqueados para edição. Atributos e poderes podem ser ajustados depois.</p>
                    <button className="primary-button" type="button" disabled={!characterSheet.name.trim() || characterCreateBusy} onClick={() => void createCharacter()}>
                      {characterCreateBusy ? "Criando ficha…" : "Criar ficha"}
                    </button>
                  </div>
                ) : (
                  <p className="character-footer-hint">A ficha é salva automaticamente. O Mestre administra XP, nível, pontos de vida e recursos; você administra seus atributos e sua lista de poderes.</p>
                )}
              </>
            )}
          </section>
        )
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "vtt" && (
        <Suspense fallback={<section className="panel"><p>Carregando mesa virtual…</p></section>}>
          <VttWorkspace renderSheet={playerId => {
            const item = partySheets.find(p => p.playerId === playerId);
            if (!charactersReady) return <p>Carregando ficha…</p>;
            if (!item) return <p>Ficha indisponível nesta campanha.</p>;
            return <div className="party-sheets">
              <MasterCharacterCard item={item} onSave={saveMasterCharacter} saving={savingCharacterPlayerId === playerId}/>
              <div id="sheet-kit" style={{scrollMarginTop:72}}>
                <Suspense fallback={<p>Carregando mochila…</p>}>
                  <MasterKit campaignId={item.campaignId} playerId={item.playerId}/>
                </Suspense>
              </div>
            </div>;
          }} initialMap={focusId} campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} currentUserId={account?.id ?? ""} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "library" && (
        <Suspense fallback={<section className="panel"><p>Carregando biblioteca…</p></section>}>
          <CampaignLibrary campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} soundEnabled={soundEnabled} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && (activeSection === "economy" || activeSection==="catalog" || (activeSection==="character" && sheetPage==="pack")) && (
        <Suspense fallback={<section className="panel"><p>Carregando economia…</p></section>}>
          <CampaignEconomy selectedPlayerId={partyMember} setSelectedPlayerId={setPartyMember} key={activeSection} focusId={focusId} view={activeSection} campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "investigation" && (
        <Suspense fallback={<section className="panel"><p>Carregando investigação…</p></section>}>
          <InvestigationBoard campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} onNavigate={navigateSection} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "quests" && (
        <Suspense fallback={<section className="panel"><p>Carregando missões…</p></section>}>
          <Quests campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "npcs" && (
        <Suspense fallback={<section className="panel"><p>Carregando personagens…</p></section>}>
          <KnownCharacters focusId={focusId} campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "journal" && (
        <Suspense fallback={<section className="panel"><p>Carregando diário…</p></section>}>
          <CharacterJournal campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} isMaster={isMaster} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && isMaster && activeSection === "planning" && (
        <Suspense fallback={<section className="panel"><p>Carregando planejamento…</p></section>}>
          <CampaignPlanning campaignId={selectedCampaignId} campaignName={campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name ?? "Campanha"} />
        </Suspense>
      )}

      {selectedCampaignId && campaigns.some((campaign) => campaign.id === selectedCampaignId) && activeSection === "notes" && (
        <section className="panel notes-panel" data-screen="notes">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">CAMPAIGN NOTES</p>
              <h2>{campaigns.find((campaign) => campaign.id === selectedCampaignId)?.name}</h2>
              <p className="notes-subtitle">{isMaster ? "Anotações dos jogadores, atualizadas em tempo real." : "Suas anotações para esta campanha."}</p>
            </div>
            <button className="secondary-button compact-button" type="button" onClick={() => { setSelectedCampaignId(null); navigateSection("home"); }}>
              Fechar
            </button>
          </div>

          {!notesReady ? (
            <div className="empty-state compact-empty"><p>Carregando anotações…</p></div>
          ) : isMaster ? (
            <>
              <div className="notes-toolbar">
                <div className="autosave-setting">
                  <label htmlFor="notes-autosave-interval">Salvamento automático</label>
                  <select
                    id="notes-autosave-interval"
                    value={autosaveIntervalMinutes}
                    onChange={(event) => void changeAutosaveInterval(event.target.value)}
                  >
                    <option value={5}>A cada 5 minutos</option>
                    <option value={10}>A cada 10 minutos</option>
                    <option value={20}>A cada 20 minutos</option>
                  </select>
                </div>
                <button className="primary-button" type="button" onClick={() => void saveCampaignNotes()} disabled={notesBusy}>
                  {notesBusy ? "Salvando…" : "Salvar agora"}
                </button>
              </div>
              <p className="notes-storage-path">
                <strong>Arquivo de anotações no computador do Mestre:</strong>
                <code>{campaignStoragePath || "Caminho não informado"}</code>
              </p>
              <p className="notes-save-status">
                {notesLastSavedAtByCampaign[selectedCampaignId] ? "Último salvamento: " + formatDate(notesLastSavedAtByCampaign[selectedCampaignId] as string) : "As anotações ainda não foram salvas em arquivo."}
                {" · "}O salvamento automático atualiza o mesmo arquivo notes.md.
              </p>
              {selectedCampaignNotes.length === 0 ? (
                <div className="empty-state compact-empty">
                  <strong>Nenhuma anotação recebida</strong>
                  <p>Quando os jogadores escreverem nesta campanha, as anotações aparecerão aqui em tempo real.</p>
                </div>
              ) : (
                <div className="campaign-notes-list">
                  {selectedCampaignNotes.map((note) => {
                    const online = participants.some((participant) =>
                      participant.id === note.authorId && participant.status === "online" &&
                      participant.campaignIds.includes(selectedCampaignId),
                    );
                    return (
                      <article className="campaign-note-card" key={note.authorId} id={"source-campaign_note-" + note.authorId}>
                        <div className="campaign-note-heading">
                          <strong>{note.authorName}</strong>
                          <span className={online ? "note-presence is-online" : "note-presence"}>
                            {online ? "Online · ao vivo" : "Última anotação"}
                          </span>
                        </div>
                        <textarea className="campaign-note-text" value={note.content} readOnly rows={5} />
                        <span className="note-updated-at">Atualizado em {formatDate(note.updatedAt)}</span>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="player-note-editor" id={"source-campaign_note-" + account?.id}>
              <label htmlFor="player-campaign-note">Sua anotação</label>
              <textarea
                id="player-campaign-note"
                className="campaign-note-text player-note-text"
                value={noteDraft}
                onChange={(event) => { setNoteDraft(event.target.value); setNoteDraftDirty(true); }}
                onBlur={() => {
                  if (noteDraftDirty) socket.emit("campaign:note:update", { campaignId: selectedCampaignId, content: noteDraft });
                  setNoteDraftDirty(false);
                }}
                placeholder="Escreva aqui uma observação, pista, resumo ou qualquer anotação da sessão…"
                maxLength={100000}
                rows={10}
              />
              <p className="notes-save-status">Seu rascunho é atualizado para o Mestre enquanto você escreve. O salvamento em arquivo é controlado pelo Mestre.</p>
            </div>
          )}
        </section>
      )}


    </main></>
  );
}
