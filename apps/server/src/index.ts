import { createInvite } from "./invite.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import express, { type Request, type RequestHandler, type Response } from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Server, type Socket } from "socket.io";
import { createAuthenticationService, registerAuthRoutes, type Account, type AccountRole } from "./modules/auth/auth.js";
import { registerEconomyRoutes } from "./modules/economy/routes.js";
import { registerCampaignRoutes } from "./modules/campaigns/routes.js";
import { registerQuestRoutes } from "./modules/quests/routes.js";
import type { QuestAccessLevel, QuestStatus } from "./modules/quests/types.js";
import { registerJournalRoutes } from "./modules/journal/routes.js";
import { registerNpcRoutes } from "./modules/npcs/routes.js";
import { registerPlanningRoutes } from "./modules/planning/routes.js";
import { registerBackupRoutes } from "./modules/backups/routes.js";
import { registerVttRoutes } from "./modules/vtt/routes.js";

type PresenceStatus = "online" | "reconnecting";
type Activity = "idle" | "reading" | "investigating" | "editing-character" | "managing-inventory" | "browsing-content";
type OnlineParticipant = Account & {
activity: Activity; status: PresenceStatus; connectedAt: string; lastActivityAt: string; socketIds: Set<string>;
  campaignIds: string[]; pendingCampaignIds: string[];
};
type PublicParticipant = Omit<OnlineParticipant, "socketIds">;
type Campaign = { id: string; name: string; createdAt: string; ownerName: string };
type CampaignNote = { campaignId: string; authorId: string; authorName: string; content: string; updatedAt: string };
type CharacterEntryCategory = "passive" | "ability" | "spell" | "other";
type CharacterEntry = { id: string; name: string; category: CharacterEntryCategory; source: string; notes: string };
type CharacterSheetData = {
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
type Invitation = { id: string; campaignId: string; campaignName: string; invitedByName: string; createdAt: string };
const LEVEL_XP_THRESHOLDS = [0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000, 85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000] as const;
function nextEligibleLevel(level: number, experience: number): number | null {
  const nextLevel = level + 1;
  if (nextLevel > 20) return null;
  return experience >= LEVEL_XP_THRESHOLDS[nextLevel - 1] ? nextLevel : null;
}
type ClientToServerEvents = LobbyEvents & {
  "activity:update": (activity: Activity) => void;
  "campaign:note:update": (payload: { campaignId: string; content: string }) => void;
};
type ServerToClientEvents = LobbyUpdates & {
"presence:update": (participants: PublicParticipant[]) => void;
"campaign:invitation": (invitation: Invitation) => void;
  "campaign:note:update": (note: CampaignNote) => void;
  "campaign:character:update": (payload: { campaignId: string; playerId: string; playerName: string; character: CharacterSheetData; updatedAt: string; levelUpRequested: boolean }) => void;
  "campaign:notes:saved": (payload: { campaignId: string; savedAt: string }) => void;
  "campaign:atlas:update": (payload:{campaignId:string})=>void;
  "campaign:economy:update": (payload: { campaignId: string; playerId: string }) => void;
  "campaign:library:update": (payload: { campaignId: string; fileId: string; fileName: string }) => void;
  "campaign:journal:update": (payload: { campaignId: string; playerId: string; entryId: string }) => void;
  "campaign:quests:update": (payload: { campaignId: string }) => void;
  "campaign:investigation:update": (payload: { campaignId: string }) => void;
  "campaign:vtt:update": (payload: { campaignId: string; mapId: string }) => void;
  "campaign:npcs:update": (payload: { campaignId: string }) => void;
  "campaign:deleted": (campaignId: string) => void;
  "system:restored": (payload: { restoredAt: string }) => void;
};
type InterServerEvents = Record<string, never>;
type SocketData = { account: Account };
type SessionSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

const invite = process.argv.includes("--online") && process.argv.includes("--invite") ? createInvite() : null;
const app = express();
const httpServer = createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(httpServer, {
  allowRequest: (request, done) => done(null, !invite || invite.accepts(request.headers.cookie)),
});

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const dataDirectory = resolve(process.env.NORDEMVAL_DATA_DIR ?? join(projectRoot, "data"));
mkdirSync(dataDirectory, { recursive: true });

const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
database.exec("PRAGMA foreign_keys = ON;");
database.exec("PRAGMA journal_mode = WAL;");
database.exec(` 
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  character_name TEXT,
  role TEXT NOT NULL CHECK (role IN ('master', 'player')),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  folder_name TEXT NOT NULL UNIQUE,
  storage_path TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_members (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);
CREATE TABLE IF NOT EXISTS campaign_invitations (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  invited_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_by_user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_notes (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, author_user_id)
);
CREATE TABLE IF NOT EXISTS campaign_characters (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  level_up_requested INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, player_user_id)
);

CREATE TABLE IF NOT EXISTS campaign_wallets (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  balance_cp INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, player_user_id)
);
CREATE TABLE IF NOT EXISTS campaign_inventory_items (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_shop_item_id TEXT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  image_asset_id TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_shop_items (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  image_asset_id TEXT,
  price_cp INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  store_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_stores (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (campaign_id, name, region)
);
CREATE TABLE IF NOT EXISTS campaign_economy_transactions (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  amount_cp INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS campaign_library_folders (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, name)
);
CREATE TABLE IF NOT EXISTS campaign_library_files (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES campaign_library_folders(id) ON DELETE SET NULL,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  access_level TEXT NOT NULL DEFAULT 'private' CHECK (access_level IN ('private', 'all', 'selected')),
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (campaign_id, stored_name)
);
CREATE TABLE IF NOT EXISTS campaign_library_file_access (
  file_id TEXT NOT NULL REFERENCES campaign_library_files(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (file_id, player_user_id)
);
CREATE TABLE IF NOT EXISTS campaign_assets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id),
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, stored_name)
);
CREATE TABLE IF NOT EXISTS campaign_npcs (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  access_level TEXT NOT NULL DEFAULT 'all' CHECK (access_level IN ('all', 'selected')),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_npc_access (
  npc_id TEXT NOT NULL REFERENCES campaign_npcs(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (npc_id, player_user_id)
);
CREATE TABLE IF NOT EXISTS campaign_npc_notes (
  npc_id TEXT NOT NULL REFERENCES campaign_npcs(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (npc_id, player_user_id)
);

CREATE TABLE IF NOT EXISTS campaign_journal_entries (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  entry_date TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'master')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_quests (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  npc_id TEXT REFERENCES campaign_npcs(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'completed', 'archived')),
  access_level TEXT NOT NULL DEFAULT 'all' CHECK (access_level IN ('all', 'selected')),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_quest_access (
  quest_id TEXT NOT NULL REFERENCES campaign_quests(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (quest_id, player_user_id)
);
CREATE TABLE IF NOT EXISTS campaign_quest_objectives (
  id TEXT PRIMARY KEY,
  quest_id TEXT NOT NULL REFERENCES campaign_quests(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  assigned_player_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_investigation_cards (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  board_type TEXT NOT NULL DEFAULT 'general' CHECK (board_type IN ('general', 'personal')),
  owner_player_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  source_type TEXT,
  source_id TEXT,
  kind TEXT NOT NULL DEFAULT 'clue' CHECK (kind IN ('clue', 'theory', 'person', 'place', 'event', 'note')),
  x INTEGER NOT NULL DEFAULT 48,
  y INTEGER NOT NULL DEFAULT 48,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_investigation_connections (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  source_card_id TEXT NOT NULL REFERENCES campaign_investigation_cards(id) ON DELETE CASCADE,
  target_card_id TEXT NOT NULL REFERENCES campaign_investigation_cards(id) ON DELETE CASCADE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, source_card_id, target_card_id),
  CHECK (source_card_id <> target_card_id)
);
CREATE TABLE IF NOT EXISTS campaign_story_arcs (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idea' CHECK (status IN ('idea', 'preparing', 'active', 'paused', 'completed')),
  private_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_story_links (
  arc_id TEXT NOT NULL REFERENCES campaign_story_arcs(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('quest', 'npc', 'library', 'investigation')),
  source_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (arc_id, source_type, source_id)
);
CREATE TABLE IF NOT EXISTS campaign_session_plans (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  arc_id TEXT REFERENCES campaign_story_arcs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  scheduled_at TEXT,
  agenda TEXT NOT NULL DEFAULT '',
  private_notes TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  next_steps TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS campaign_story_arcs_campaign_idx ON campaign_story_arcs(campaign_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS campaign_session_plans_campaign_idx ON campaign_session_plans(campaign_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS campaign_investigation_cards_campaign_idx
  ON campaign_investigation_cards(campaign_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS campaign_investigation_connections_campaign_idx
  ON campaign_investigation_connections(campaign_id, created_at);
CREATE INDEX IF NOT EXISTS campaign_quests_campaign_idx ON campaign_quests(campaign_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS campaign_quest_access_player_idx ON campaign_quest_access(player_user_id, quest_id);
CREATE INDEX IF NOT EXISTS campaign_quest_objectives_quest_idx ON campaign_quest_objectives(quest_id, sort_order, created_at);
CREATE TABLE IF NOT EXISTS campaign_quest_player_states (
  quest_id TEXT NOT NULL REFERENCES campaign_quests(id) ON DELETE CASCADE,
  player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('abandoned', 'completion_requested', 'needs_work', 'completed')),
  review_message TEXT NOT NULL DEFAULT '',
  reward_text TEXT NOT NULL DEFAULT '',
  xp_awarded INTEGER NOT NULL DEFAULT 0 CHECK (xp_awarded >= 0),
  reward_coins_cp INTEGER NOT NULL DEFAULT 0 CHECK (reward_coins_cp >= 0),
  reward_items_json TEXT NOT NULL DEFAULT '[]',
  completion_notice_dismissed INTEGER NOT NULL DEFAULT 0 CHECK (completion_notice_dismissed IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (quest_id, player_user_id)
);
CREATE INDEX IF NOT EXISTS campaign_quest_player_states_player_idx ON campaign_quest_player_states(player_user_id, status);

CREATE INDEX IF NOT EXISTS campaign_journal_player_idx ON campaign_journal_entries(campaign_id, player_user_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS campaign_journal_shared_idx ON campaign_journal_entries(campaign_id, visibility, entry_date DESC);
CREATE INDEX IF NOT EXISTS campaign_library_folder_idx ON campaign_library_folders(campaign_id, name);
CREATE INDEX IF NOT EXISTS campaign_library_file_idx ON campaign_library_files(campaign_id, folder_id, created_at);
CREATE INDEX IF NOT EXISTS campaign_library_access_player_idx ON campaign_library_file_access(player_user_id, file_id);
CREATE INDEX IF NOT EXISTS campaign_wallets_campaign_id_idx ON campaign_wallets(campaign_id);
CREATE INDEX IF NOT EXISTS campaign_inventory_player_idx ON campaign_inventory_items(campaign_id, player_user_id);
CREATE INDEX IF NOT EXISTS campaign_shop_campaign_idx ON campaign_shop_items(campaign_id, enabled);
CREATE INDEX IF NOT EXISTS campaign_economy_player_idx ON campaign_economy_transactions(campaign_id, player_user_id, created_at);
CREATE INDEX IF NOT EXISTS campaign_notes_campaign_id_idx ON campaign_notes(campaign_id);
CREATE INDEX IF NOT EXISTS campaign_characters_campaign_id_idx ON campaign_characters(campaign_id);
CREATE INDEX IF NOT EXISTS auth_sessions_user_id_idx ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS campaign_members_user_id_idx ON campaign_members(user_id);
CREATE INDEX IF NOT EXISTS campaign_invitations_user_id_idx ON campaign_invitations(invited_user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS one_master_account_idx ON users(role) WHERE role = 'master';
`.replace(/^ /gm, ""));

database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(new Date().toISOString());


const characterColumns = database.prepare("PRAGMA table_info(campaign_characters)").all() as Array<{ name: string }>;
if (!characterColumns.some((column) => column.name === "level_up_requested")) {
  database.exec("ALTER TABLE campaign_characters ADD COLUMN level_up_requested INTEGER NOT NULL DEFAULT 0");
}

const campaignColumns = database.prepare("PRAGMA table_info(campaigns)").all() as Array<{ name: string }>;
if (!campaignColumns.some((column) => column.name === "storage_path")) {
  database.exec("ALTER TABLE campaigns ADD COLUMN storage_path TEXT");
}
if (!campaignColumns.some((column) => column.name === "notes_autosave_minutes")) {
  database.exec("ALTER TABLE campaigns ADD COLUMN notes_autosave_minutes INTEGER NOT NULL DEFAULT 10");
}
if (!campaignColumns.some((column) => column.name === "notes_last_saved_at")) {
  database.exec("ALTER TABLE campaigns ADD COLUMN notes_last_saved_at TEXT");
}
if (!campaignColumns.some((column) => column.name === "notes_dirty")) {
  database.exec("ALTER TABLE campaigns ADD COLUMN notes_dirty INTEGER NOT NULL DEFAULT 0");
}

const questPlayerStateColumns = database.prepare("PRAGMA table_info(campaign_quest_player_states)").all() as Array<{ name: string }>;
if (!questPlayerStateColumns.some((column) => column.name === "reward_coins_cp")) {
  database.exec("ALTER TABLE campaign_quest_player_states ADD COLUMN reward_coins_cp INTEGER NOT NULL DEFAULT 0");
}

function ensureColumn(table: string, column: string, definition: string): void {
  const columns = database.prepare("PRAGMA table_info(" + table + ")").all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) {
    database.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
  }
}

ensureColumn("campaign_inventory_items", "image_asset_id", "TEXT");
ensureColumn("campaign_shop_items", "image_asset_id", "TEXT");
ensureColumn("campaign_quests", "image_asset_id", "TEXT");
ensureColumn("campaign_quests", "npc_id", "TEXT REFERENCES campaign_npcs(id) ON DELETE SET NULL");
ensureColumn("campaign_quest_objectives", "image_asset_id", "TEXT");
ensureColumn("campaign_investigation_cards", "notebook", "TEXT NOT NULL DEFAULT ''");
database.exec(`CREATE TABLE IF NOT EXISTS personal_notebooks(
  campaign_id TEXT REFERENCES campaigns(id) ON DELETE CASCADE,
  owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, PRIMARY KEY(campaign_id,owner_id,name))`);
ensureColumn("campaign_investigation_cards", "image_asset_id", "TEXT");
ensureColumn("campaign_investigation_cards", "board_type", "TEXT NOT NULL DEFAULT 'general'");
ensureColumn("campaign_investigation_cards", "owner_player_id", "TEXT REFERENCES users(id) ON DELETE CASCADE");
ensureColumn("campaign_investigation_cards", "source_type", "TEXT");
ensureColumn("campaign_investigation_cards", "source_id", "TEXT");
ensureColumn("campaign_inventory_items", "equipment_slot", "TEXT");
ensureColumn("campaign_shop_items", "store_id", "TEXT");
database.exec("CREATE INDEX IF NOT EXISTS campaign_investigation_board_idx ON campaign_investigation_cards(campaign_id, board_type, owner_player_id, created_at)");
ensureColumn("campaign_npcs", "access_level", "TEXT NOT NULL DEFAULT 'all'");
if (!questPlayerStateColumns.some((column) => column.name === "reward_items_json")) {
  database.exec("ALTER TABLE campaign_quest_player_states ADD COLUMN reward_items_json TEXT NOT NULL DEFAULT '[]'");
}

const RECONNECT_GRACE_PERIOD_MS = 2 * 60 * 1000;
const onlineParticipants = new Map<string, OnlineParticipant>();
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
const participantIdBySocketId = new Map<string, string>();
const campaignAutosaveTimers = new Map<string, ReturnType<typeof setInterval>>();

// Defensive defaults for the documented trusted-LAN HTTP deployment.
// HSTS is intentionally omitted because the local setup currently uses HTTP.
function originMatchesRequestHost(originValue: string, hostValue: string | undefined): boolean {
  if (!hostValue) return false;
  try {
    const origin = new URL(originValue);
    return (origin.protocol === "http:" || origin.protocol === "https:") &&
      origin.host.toLowerCase() === hostValue.toLowerCase();
  } catch {
    return false;
  }
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Same-origin guard for cookie-authenticated mutations. The Vite proxy keeps
// the browser's original Host header so LAN clients can use the same check.
app.disable("x-powered-by");
if (process.argv.includes("--online")) {
  app.use((request, response, next) => {
    const route = request.path;
    if (request.method === "POST" && (route === "/api/auth/register" || route === "/api/auth/login")) {
      const action = route.endsWith("/register") ? "Cadastro" : "Login";
      console.log("[Mesa] " + action + " recebido.");
      response.once("finish", () => console.log("[Mesa] " + action + " HTTP " + response.statusCode));
      response.once("close", () => {
        if (!response.writableFinished) console.warn("[Mesa] " + action + " interrompido antes da resposta.");
      });
    }
    next();
  });
}
app.use((_request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
});
app.use((request, response, next) => {
  if (!STATE_CHANGING_METHODS.has(request.method)) {
    next();
    return;
  }
  const origin = request.get("origin");
  if (origin && !originMatchesRequestHost(origin, request.get("host"))) {
    response.status(403).json({ error: "Origem da requisição não autorizada." });
    return;
  }
  if (!origin && request.get("sec-fetch-site") === "cross-site") {
    response.status(403).json({ error: "Origem da requisição não autorizada." });
    return;
  }
  next();
});
// Authentication and setup responses contain account/session state. Never let
// browsers or intermediate caches retain either successful or failed results.
// Keep this before body parsing so malformed JSON responses receive the policy too.
app.use((request, response, next) => {
  if (request.path === "/api/setup" || request.path === "/api/auth" || request.path.startsWith("/api/auth/")) {
    response.setHeader("Cache-Control", "no-store");
  }
  next();
});

invite?.install(app);
app.use(express.json({ limit: "1mb" }));
app.use((error: unknown, _request: Request, response: Response, next: express.NextFunction) => {
  const type = (error as {type?:string} | null)?.type;
  if (type === "entity.parse.failed" || type === "request.size.invalid") {
    response.status(400).json({ error: "O servidor recebeu dados inválidos ou incompletos. Recarregue a página e tente novamente." });
    return;
  }
  if (type === "entity.too.large") {
    response.status(413).json({ error: "A quantidade de dados enviada excede o limite do servidor." });
    return;
  }
  next(error);
});

const authentication = createAuthenticationService(database);
const { requireAuth, getAccount, findSessionFromCookie } = authentication;

function isActivity(value: unknown): value is Activity {
return value === "idle" || value === "reading" || value === "investigating" ||
  value === "editing-character" || value === "managing-inventory" || value === "browsing-content";
}

function toPublicParticipant(participant: OnlineParticipant): PublicParticipant {
const { socketIds: _socketIds, ...safeParticipant } = participant;
return safeParticipant;
}

function broadcastPresence(): void {
io.emit("presence:update", Array.from(onlineParticipants.values(), toPublicParticipant));
}

function removeOnlineParticipant(accountId: string): void {
const participant = onlineParticipants.get(accountId);
if (!participant) return;
const timer = reconnectTimers.get(accountId);
if (timer) {
  clearTimeout(timer);
  reconnectTimers.delete(accountId);
}
for (const socketId of participant.socketIds) {
  participantIdBySocketId.delete(socketId);
  io.sockets.sockets.get(socketId)?.disconnect(true);
}
onlineParticipants.delete(accountId);
broadcastPresence();
}

function safeCampaignFolderName(name: string, id: string): string {
const slug = name
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLocaleLowerCase("en")
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 48);
return (slug || "campaign") + "-" + id.slice(0, 8);
}

function chooseCampaignParentDirectory(): Promise<string | null> {
if (process.platform !== "win32") {
  return Promise.reject(new Error("A seleção de pasta nativa está disponível no Windows nesta versão."));
}

const script = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$dialog.Description = 'Escolha a pasta onde a campanha será salva'",
  "$dialog.ShowNewFolderButton = $true",
  "$dialog.SelectedPath = [Environment]::GetFolderPath('MyDocuments')",
  "try {",
  "  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {",
  "    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath))",
  "    [Console]::WriteLine('NORDEMVAL_FOLDER=' + $encoded)",
  "  } else { [Console]::WriteLine('NORDEMVAL_CANCELLED') }",
  "} finally { $dialog.Dispose() }"
].join("\n");

return new Promise((resolvePath, reject) => {
  const powershellPath = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershellPath, ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script], {
    windowsHide: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error) => reject(new Error("Não foi possível abrir o seletor de pastas do Windows: " + error.message)));
  child.on("close", (code) => {
    const marker = stdout.split(/\r?\n/).find((line) => line.startsWith("NORDEMVAL_FOLDER="));
    if (marker) {
      try {
        resolvePath(Buffer.from(marker.slice("NORDEMVAL_FOLDER=".length), "base64").toString("utf8"));
      } catch {
        reject(new Error("O Windows retornou um caminho de pasta inválido."));
      }
      return;
    }
    if (stdout.includes("NORDEMVAL_CANCELLED")) {
      resolvePath(null);
      return;
    }
    reject(new Error(stderr.trim() || "O seletor de pastas do Windows foi encerrado sem retornar uma pasta (código " + code + ")."));
  });
});
}

function createCampaignFolder(
  parentDirectory: string,
  campaign: { id: string; name: string; owner: Account; createdAt: string },
): { folderName: string; folderPath: string } {
const folderName = safeCampaignFolderName(campaign.name, campaign.id);
const folderPath = join(parentDirectory, folderName);
mkdirSync(folderPath, { recursive: false });
try {
  for (const child of ["assets", "documents", "exports", "backups"]) {
    mkdirSync(join(folderPath, child), { recursive: true });
  }
  writeFileSync(join(folderPath, "campaign.json"), JSON.stringify({
    schemaVersion: 1,
    id: campaign.id,
    name: campaign.name,
    ownerId: campaign.owner.id,
    ownerName: campaign.owner.name,
    createdAt: campaign.createdAt,
  }, null, 2) + String.fromCharCode(10), "utf8");
  return { folderName, folderPath };
} catch (error) {
  rmSync(folderPath, { recursive: true, force: true });
  throw error;
}
}

function getCampaignIdsForUser(userId: string): string[] {
const rows = database.prepare("SELECT campaign_id FROM campaign_members WHERE user_id = ?").all(userId) as Array<{ campaign_id: string }>;
return rows.map((row) => row.campaign_id);
}

function getPendingCampaignIdsForUser(userId: string): string[] {
const rows = database.prepare("SELECT campaign_id FROM campaign_invitations WHERE invited_user_id = ? AND status = 'pending'").all(userId) as Array<{ campaign_id: string }>;
return rows.map((row) => row.campaign_id);
}

function getCampaignFolderPath(campaign: {
  id: string;
  folder_name: string;
  storage_path: string | null;
}): string {
  const folderPath = campaign.storage_path
    ? resolve(campaign.storage_path)
    : resolve(dataDirectory, "campaigns", campaign.id);

  if (campaign.storage_path && basename(folderPath) !== campaign.folder_name) {
    throw new Error("O caminho armazenado da campanha não corresponde à pasta registrada.");
  }
  if (folderPath === resolve(dirname(folderPath)) || folderPath === resolve(dataDirectory)) {
    throw new Error("O caminho da campanha não é seguro para esta operação.");
  }
  return folderPath;
}

function campaignNoteFromRow(row: {
  campaign_id: string;
  author_user_id: string;
  display_name: string;
  content: string;
  updated_at: string;
}): CampaignNote {
  return {
    campaignId: row.campaign_id,
    authorId: row.author_user_id,
    authorName: row.display_name,
    content: row.content,
    updatedAt: row.updated_at,
  };
}


function normalizeCharacterSheet(value: unknown): CharacterSheetData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const text = (input: unknown, max: number): string =>
    typeof input === "string" ? input.trim().slice(0, max) : "";
  const numeric = (input: unknown, fallback: number, min: number, max: number): number => {
    if (typeof input !== "number" || !Number.isFinite(input)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(input)));
  };
  const decimal = (input: unknown, fallback: number, min: number, max: number): number => {
    if (typeof input !== "number" || !Number.isFinite(input)) return fallback;
    return Math.round(Math.min(max, Math.max(min, input)) * 100) / 100;
  };
  const hitPoints = raw.hitPoints && typeof raw.hitPoints === "object"
    ? raw.hitPoints as Record<string, unknown> : {};
  const resource = raw.resource && typeof raw.resource === "object"
    ? raw.resource as Record<string, unknown> : {};
  const abilities = raw.abilities && typeof raw.abilities === "object"
    ? raw.abilities as Record<string, unknown> : {};
  const categories: CharacterEntryCategory[] = ["passive", "ability", "spell", "other"];
  const entries = Array.isArray(raw.entries)
    ? raw.entries.slice(0, 100).flatMap((entry): CharacterEntry[] => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        const name = text(item.name, 100);
        if (!name) return [];
        const category = categories.includes(item.category as CharacterEntryCategory)
          ? item.category as CharacterEntryCategory : "other";
        return [{
          id: text(item.id, 80) || randomUUID(),
          name,
          category,
          source: text(item.source, 120),
          notes: text(item.notes, 1000),
        }];
      })
    : [];

  return {
    name: text(raw.name, 60),
    portraitImageId: text(raw.portraitImageId, 80) || null,
    species: text(raw.species, 80),
    className: text(raw.className, 80),
    subclass: text(raw.subclass, 80),
    background: text(raw.background, 100),
    level: numeric(raw.level, 1, 1, 20),
    experience: numeric(raw.experience, 0, 0, 99999999),
    hitPoints: {
      current: numeric(hitPoints.current, 0, 0, 9999),
      maximum: numeric(hitPoints.maximum, 0, 0, 9999),
      temporary: numeric(hitPoints.temporary, 0, 0, 9999),
    },
    resource: {
      name: text(resource.name, 40),
      current: numeric(resource.current, 0, 0, 9999),
      maximum: numeric(resource.maximum, 0, 0, 9999),
    },
    movementRange: numeric(raw.movementRange, 6, 1, 20),
    visionRange: numeric(raw.visionRange, 4, 1, 20),
    carryingCapacityKg: decimal(raw.carryingCapacityKg, 30, 0, 10000),
    abilities: {
      strength: numeric(abilities.strength, 10, 0, 99),
      dexterity: numeric(abilities.dexterity, 10, 0, 99),
      constitution: numeric(abilities.constitution, 10, 0, 99),
      intelligence: numeric(abilities.intelligence, 10, 0, 99),
      wisdom: numeric(abilities.wisdom, 10, 0, 99),
      charisma: numeric(abilities.charisma, 10, 0, 99),
    },
    entries,
  };
}

function parseCharacterSheet(value: string | null | undefined): CharacterSheetData | null {
  if (!value) return null;
  try {
    return normalizeCharacterSheet(JSON.parse(value));
  } catch {
    return null;
  }
}

function saveCampaignNotesToDisk(campaignId: string, force: boolean): string | null {
  const campaign = database.prepare(
    "SELECT id, name, owner_user_id, folder_name, storage_path, notes_last_saved_at, notes_dirty FROM campaigns WHERE id = ?",
  ).get(campaignId) as {
    id: string;
    name: string;
    owner_user_id: string;
    folder_name: string;
    storage_path: string | null;
    notes_last_saved_at: string | null;
    notes_dirty: number;
  } | undefined;
  if (!campaign) return null;

  const notes = database.prepare(
    "SELECT n.campaign_id, n.author_user_id, u.display_name, n.content, n.updated_at FROM campaign_notes n " +
    "INNER JOIN users u ON u.id = n.author_user_id WHERE n.campaign_id = ? ORDER BY u.display_name COLLATE NOCASE",
  ).all(campaignId) as Array<{
    author_user_id: string;
    display_name: string;
    content: string;
    updated_at: string;
  }>;

  if (!force && campaign.notes_dirty === 0) {
    return null;
  }

  const folderPath = getCampaignFolderPath(campaign);
  const documentsPath = join(folderPath, "documents");
  mkdirSync(documentsPath, { recursive: true });

  const sections = notes
    .filter((note) => note.content.trim().length > 0)
    .map((note) => {
      const authorName = note.display_name.replace(/[\r\n]+/g, " ");
      return "## " + authorName + "\n\n" + note.content.trim() + "\n";
    });
  const document = "# Anotações — " + campaign.name.replace(/[\r\n]+/g, " ") +
    "\n\n" + (sections.length > 0 ? sections.join("\n") : "_Nenhuma anotação registrada._") + "\n";
  writeFileSync(join(documentsPath, "notes.md"), document, "utf8");

  const savedAt = new Date().toISOString();
  database.prepare("UPDATE campaigns SET notes_last_saved_at = ?, notes_dirty = 0 WHERE id = ?").run(savedAt, campaignId);
  io.to("account:" + campaign.owner_user_id).emit("campaign:notes:saved", { campaignId, savedAt });
  return savedAt;
}

function startCampaignAutosave(campaignId: string, intervalMinutes: number): void {
  const previous = campaignAutosaveTimers.get(campaignId);
  if (previous) clearInterval(previous);
  const timer = setInterval(() => {
    try {
      saveCampaignNotesToDisk(campaignId, false);
    } catch (error) {
      console.error("Falha no autosave da campanha " + campaignId + ":", error);
    }
  }, intervalMinutes * 60 * 1000);
  timer.unref();
  campaignAutosaveTimers.set(campaignId, timer);
}


app.get("/api/health", (_request, response) => {
response.json({ status: "ok", service: "nordemval-local-server", timestamp: new Date().toISOString() });
});

registerAuthRoutes(app, database, io, authentication);

registerBackupRoutes(app, {
  database,
  dataDirectory,
  requireAuth,
  getAccount,
  getCampaignFolderPath,
  afterRestore: () => {
    for (const timer of reconnectTimers.values()) clearTimeout(timer);
    reconnectTimers.clear();
    onlineParticipants.clear();
    participantIdBySocketId.clear();
    for (const timer of campaignAutosaveTimers.values()) clearInterval(timer);
    campaignAutosaveTimers.clear();
    const restoredCampaigns = database.prepare(
      "SELECT id, notes_autosave_minutes FROM campaigns",
    ).all() as Array<{ id: string; notes_autosave_minutes: number }>;
    for (const campaign of restoredCampaigns) {
      startCampaignAutosave(campaign.id, campaign.notes_autosave_minutes);
    }
    broadcastPresence();
    io.emit("system:restored", { restoredAt: new Date().toISOString() });
  },
});

function campaignPlayerExists(campaignId: string, playerId: string): boolean {
  return Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
    "WHERE m.campaign_id = ? AND m.user_id = ? AND u.role = 'player'",
  ).get(campaignId, playerId));
}


function emitEconomyUpdate(campaignId: string, playerId: string, ownerId: string): void {
  const payload = { campaignId, playerId };
  io.to("account:" + playerId).emit("campaign:economy:update", payload);
  io.to("account:" + ownerId).emit("campaign:economy:update", payload);
  emitInvestigationUpdate(campaignId, ownerId);
}

registerEconomyRoutes(app, {
  database,
  io,
  requireAuth,
  getAccount,
  emitInvestigationUpdate,
  emitEconomyUpdate,
  campaignPlayerExists,
  campaignImageUrl,
  campaignImageExists,
});

const LIBRARY_MAX_FILE_SIZE = 20 * 1024 * 1024;
const LIBRARY_INLINE_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/plain",
  "text/markdown",
]);

function normalizeLibraryFolder(value: unknown): string {
  if (typeof value !== "string") return "Geral";
  const cleaned = value.trim().normalize("NFC")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\.{2,}/g, ".")
    .slice(0, 60)
    .trim();
  return cleaned || "Geral";
}

function campaignForLibrary(campaignId: string, account: Account): { id: string; owner_user_id: string; folder_name: string; storage_path: string | null } | null {
  const campaign = database.prepare(
    "SELECT id, owner_user_id, folder_name, storage_path FROM campaigns WHERE id = ?",
  ).get(campaignId) as { id: string; owner_user_id: string; folder_name: string; storage_path: string | null } | undefined;
  if (!campaign) return null;
  if (account.role === "master") return campaign.owner_user_id === account.id ? campaign : null;
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  return membership ? campaign : null;
}

function getCampaignLibraryDirectory(campaign: { id: string; folder_name: string; storage_path: string | null }): string {
  const directory = join(getCampaignFolderPath(campaign), "assets", "library");
  mkdirSync(directory, { recursive: true });
  return directory;
}

type ImageCampaign = { id: string; owner_user_id: string; folder_name: string; storage_path: string | null };

function campaignForImages(campaignId: string, account: Account): ImageCampaign | null {
  const campaign = database.prepare(
    "SELECT id, owner_user_id, folder_name, storage_path FROM campaigns WHERE id = ?",
  ).get(campaignId) as ImageCampaign | undefined;
  if (!campaign) return null;
  if (account.role === "master") return campaign.owner_user_id === account.id ? campaign : null;
  return database.prepare("SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?")
    .get(campaign.id, account.id) ? campaign : null;
}

function campaignImageUrl(campaignId: string, imageId: string | null): string | null {
  return imageId ? "/api/campaigns/" + encodeURIComponent(campaignId) + "/images/" + encodeURIComponent(imageId) : null;
}

function campaignImageExists(campaignId: string, imageId: unknown): imageId is string {
  return typeof imageId === "string" && imageId.length <= 80 && Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_assets WHERE id = ? AND campaign_id = ?",
  ).get(imageId, campaignId));
}

function campaignImageCanAccess(campaignId: string, imageId: unknown, account: Account): imageId is string {
  if (!campaignImageExists(campaignId, imageId)) return false;
  if (account.role === "master") return true;

  const asset = database.prepare(
    "SELECT uploaded_by_user_id FROM campaign_assets WHERE id = ? AND campaign_id = ?",
  ).get(imageId, campaignId) as { uploaded_by_user_id: string } | undefined;
  if (!asset) return false;

  if(database.prepare("SELECT 1 FROM campaign_stores WHERE campaign_id=? AND enabled=1 AND art=?").get(campaignId,imageId)) return true;
  if(database.prepare("SELECT 1 FROM campaign_vtt_maps m, json_each(m.state_json,'$.tokens') t WHERE m.campaign_id=? AND m.is_published=1 AND json_extract(t.json,t.fullkey||'.portraitImageId')=?").get(campaignId,imageId)) return true;
  // A referenced asset inherits the permissions of its owning resource. The uploader
  // does not retain access after the Master attaches it to a resource they cannot see.
  if (database.prepare(
    "SELECT 1 AS found FROM campaign_npcs n WHERE n.campaign_id = ? AND n.image_asset_id = ? " +
    "AND (n.access_level = 'all' OR EXISTS (SELECT 1 FROM campaign_npc_access a WHERE a.npc_id = n.id AND a.player_user_id = ?))",
  ).get(campaignId, imageId, account.id)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_quests q WHERE q.campaign_id = ? AND q.image_asset_id = ? " +
    "AND q.status <> 'draft' AND (q.access_level = 'all' OR EXISTS (" +
    "SELECT 1 FROM campaign_quest_access a WHERE a.quest_id = q.id AND a.player_user_id = ?))",
  ).get(campaignId, imageId, account.id)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_quest_objectives o INNER JOIN campaign_quests q ON q.id = o.quest_id " +
    "WHERE q.campaign_id = ? AND o.image_asset_id = ? AND q.status <> 'draft' " +
    "AND (q.access_level = 'all' OR EXISTS (" +
    "SELECT 1 FROM campaign_quest_access a WHERE a.quest_id = q.id AND a.player_user_id = ?))",
  ).get(campaignId, imageId, account.id)) return true;

  const ownCharacter = database.prepare(
    "SELECT data_json FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaignId, account.id) as { data_json: string } | undefined;
  if (ownCharacter && parseCharacterSheet(ownCharacter.data_json)?.portraitImageId === imageId) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_inventory_items WHERE campaign_id = ? AND image_asset_id = ? AND player_user_id = ?",
  ).get(campaignId, imageId, account.id)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_vtt_ground_items gi " +
    "INNER JOIN campaign_vtt_maps m ON m.id = gi.map_id " +
    "INNER JOIN campaign_item_catalog ci ON ci.id = gi.catalog_item_id " +
    "WHERE gi.campaign_id = ? AND gi.visible_to_players = 1 AND gi.collected_by_player_id IS NULL " +
    "AND m.is_published = 1 AND (ci.inventory_image_asset_id = ? OR ci.map_image_asset_id = ?)",
  ).get(campaignId, imageId, imageId)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_shop_items i WHERE i.campaign_id = ? AND i.image_asset_id = ? AND i.enabled = 1 " +
    "AND (i.store_id IS NULL OR EXISTS (SELECT 1 FROM campaign_stores s WHERE s.id = i.store_id AND s.campaign_id = i.campaign_id AND s.enabled = 1))",
  ).get(campaignId, imageId)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_vtt_maps WHERE campaign_id = ? AND background_asset_id = ? AND is_published = 1",
  ).get(campaignId, imageId)) return true;

  if (database.prepare(
    "SELECT 1 AS found FROM campaign_investigation_cards c WHERE c.campaign_id = ? AND c.image_asset_id = ? AND c.source_type IS NULL " +
    "AND (c.board_type = 'general' OR (c.board_type = 'personal' AND c.owner_player_id = ?))",
  ).get(campaignId, imageId, account.id)) return true;

  // A link does not override the visibility of the underlying record.
  const sharedSources = database.prepare(
    "SELECT source_type, source_id FROM campaign_investigation_cards " +
    "WHERE campaign_id = ? AND board_type = 'general' AND source_type IS NOT NULL AND source_id IS NOT NULL",
  ).all(campaignId) as Array<{ source_type: InvestigationSourceType; source_id: string }>;
  if (sharedSources.some((item) =>
    investigationSourceVisibleToPlayer(campaignId,item.source_type,item.source_id,account.id) && resolveInvestigationSource(campaignId, item.source_type, item.source_id)?.imageAssetId === imageId,
  )) return true;

  // Uploaders may preview their own newly uploaded image until it is attached. Once a
  // resource references it, access is decided only by that resource's visibility.
  const referenced =
    Boolean(database.prepare("SELECT 1 FROM campaign_stores WHERE campaign_id=? AND art=?").get(campaignId,imageId)) ||
    Boolean(database.prepare("SELECT 1 FROM campaign_npcs WHERE campaign_id = ? AND image_asset_id = ?")
      .get(campaignId, imageId)) ||
    Boolean(database.prepare("SELECT 1 FROM campaign_quests WHERE campaign_id = ? AND image_asset_id = ?")
      .get(campaignId, imageId)) ||
    Boolean(database.prepare(
      "SELECT 1 FROM campaign_quest_objectives o INNER JOIN campaign_quests q ON q.id = o.quest_id " +
      "WHERE q.campaign_id = ? AND o.image_asset_id = ?",
    ).get(campaignId, imageId)) ||
    Boolean(database.prepare(
      "SELECT 1 FROM campaign_inventory_items WHERE campaign_id = ? AND image_asset_id = ?",
    ).get(campaignId, imageId)) ||
    Boolean(database.prepare(
      "SELECT 1 FROM campaign_item_catalog WHERE campaign_id = ? AND (inventory_image_asset_id = ? OR map_image_asset_id = ?)",
    ).get(campaignId, imageId, imageId)) ||
    Boolean(database.prepare(
      "SELECT 1 FROM campaign_shop_items WHERE campaign_id = ? AND image_asset_id = ?",
    ).get(campaignId, imageId)) ||
    Boolean(database.prepare(
      "SELECT 1 FROM campaign_investigation_cards WHERE campaign_id = ? AND image_asset_id = ?",
    ).get(campaignId, imageId)) ||
    (database.prepare("SELECT data_json FROM campaign_characters WHERE campaign_id = ?")
      .all(campaignId) as Array<{ data_json: string }>).some((row) =>
        parseCharacterSheet(row.data_json)?.portraitImageId === imageId,
      );
  return !referenced && asset.uploaded_by_user_id === account.id;
}

function sniffImage(buffer: Buffer): { mimeType: string; extension: string } | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { mimeType: "image/png", extension: ".png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg", extension: ".jpg" };
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", extension: ".webp" };
  }
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) {
    return { mimeType: "image/gif", extension: ".gif" };
  }
  return null;
}

app.post(
  "/api/campaigns/:campaignId/images",
  requireAuth,
  express.raw({ type: "application/octet-stream", limit: 8 * 1024 * 1024 }),
  (request, response) => {
    const account = getAccount(request);
    const campaign = campaignForImages(String(request.params.campaignId), account);
    if (!campaign) {
      response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
      return;
    }
    const buffer = Buffer.isBuffer(request.body) ? request.body : null;
    if (!buffer || buffer.length === 0) {
      response.status(400).json({ error: "Selecione uma imagem válida." });
      return;
    }
    if (buffer.length > 8 * 1024 * 1024) {
      response.status(413).json({ error: "Cada imagem pode ter no máximo 8 MB." });
      return;
    }
    const imageType = sniffImage(buffer);
    if (!imageType) {
      response.status(415).json({ error: "Use uma imagem PNG, JPEG, WebP ou GIF." });
      return;
    }
    const id = randomUUID();
    const storedName = id + imageType.extension;
    const originalName = typeof request.query.name === "string"
      ? request.query.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180) : "";
    const now = new Date().toISOString();
    const directory = join(getCampaignFolderPath(campaign), "assets", "images");
    mkdirSync(directory, { recursive: true });
    const filePath = join(directory, storedName);
    try {
      writeFileSync(filePath, buffer, { flag: "wx" });
      database.prepare(
        "INSERT INTO campaign_assets (id, campaign_id, uploaded_by_user_id, original_name, stored_name, mime_type, size_bytes, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, campaign.id, account.id, originalName || "Imagem" + imageType.extension, storedName,
        imageType.mimeType, buffer.length, now);
    } catch (error) {
      rmSync(filePath, { force: true });
      response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível salvar a imagem." });
      return;
    }
    response.status(201).json({ imageId: id, imageUrl: campaignImageUrl(campaign.id, id) });
  },
);

const noStoreImageResponse: RequestHandler = (_request, response, next) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  next();
};

app.get("/api/campaigns/:campaignId/images/:imageId", noStoreImageResponse, requireAuth, (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const account = getAccount(request);
  const campaign = campaignForImages(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Imagem não encontrada ou sem acesso." });
    return;
  }
  const imageId = String(request.params.imageId);
  const image = database.prepare(
    "SELECT stored_name, mime_type FROM campaign_assets WHERE id = ? AND campaign_id = ?",
  ).get(imageId, campaign.id) as { stored_name: string; mime_type: string } | undefined;
  if (!image || !campaignImageCanAccess(campaign.id, imageId, account)) {
    response.status(404).json({ error: "Imagem não encontrada ou sem permissão." });
    return;
  }
  const imagePath = join(getCampaignFolderPath(campaign), "assets", "images", image.stored_name);
  try {
    response.setHeader("Content-Type", image.mime_type);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "private, no-store");
    response.send(readFileSync(imagePath));
  } catch {
    response.status(404).json({ error: "Arquivo de imagem não encontrado no armazenamento." });
  }
});

function emitLibraryChange(campaignId: string, fileId: string, fileName: string, playerIds: string[], ownerId: string): void {
  const payload = { campaignId, fileId, fileName };
  io.to("account:" + ownerId).emit("campaign:library:update", payload);
  for (const playerId of new Set(playerIds)) {
    io.to("account:" + playerId).emit("campaign:library:update", payload);
  }
  emitInvestigationUpdate(campaignId, ownerId);
}

function getCampaignLibraryPlayers(campaignId: string): Array<{ id: string; name: string }> {
  const rows = database.prepare(
    "SELECT u.id, u.display_name FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
    "WHERE m.campaign_id = ? AND u.role = 'player' ORDER BY u.display_name COLLATE NOCASE",
  ).all(campaignId) as Array<{ id: string; display_name: string }>;
  return rows.map((row) => ({ id: row.id, name: row.display_name }));
}

app.get("/api/campaigns/:campaignId/library", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForLibrary(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const isMasterOwner = account.role === "master";
  const folders = isMasterOwner
    ? database.prepare("SELECT id, name, created_at FROM campaign_library_folders WHERE campaign_id = ? ORDER BY name COLLATE NOCASE")
        .all(campaign.id) as Array<{ id: string; name: string; created_at: string }>
    : database.prepare(
        "SELECT DISTINCT f.id, f.name, f.created_at FROM campaign_library_folders f " +
        "INNER JOIN campaign_library_files x ON x.folder_id = f.id " +
        "WHERE f.campaign_id = ? AND (x.access_level = 'all' OR (x.access_level = 'selected' AND EXISTS (" +
        "SELECT 1 FROM campaign_library_file_access a WHERE a.file_id = x.id AND a.player_user_id = ?))) " +
        "ORDER BY f.name COLLATE NOCASE",
      ).all(campaign.id, account.id) as Array<{ id: string; name: string; created_at: string }>;

  const fileRows = isMasterOwner
    ? database.prepare(
        "SELECT x.id, x.folder_id, COALESCE(f.name, 'Sem pasta') AS folder_name, x.original_name, x.mime_type, " +
        "x.size_bytes, x.description, x.access_level, x.uploaded_by_user_id, u.display_name AS uploaded_by_name, x.created_at, x.updated_at " +
        "FROM campaign_library_files x LEFT JOIN campaign_library_folders f ON f.id = x.folder_id " +
        "INNER JOIN users u ON u.id = x.uploaded_by_user_id WHERE x.campaign_id = ? ORDER BY x.created_at DESC",
      ).all(campaign.id) as Array<Record<string, unknown> & { id: string; access_level: string }>
    : database.prepare(
        "SELECT x.id, x.folder_id, COALESCE(f.name, 'Sem pasta') AS folder_name, x.original_name, x.mime_type, " +
        "x.size_bytes, x.description, x.access_level, x.uploaded_by_user_id, u.display_name AS uploaded_by_name, x.created_at, x.updated_at " +
        "FROM campaign_library_files x LEFT JOIN campaign_library_folders f ON f.id = x.folder_id " +
        "INNER JOIN users u ON u.id = x.uploaded_by_user_id WHERE x.campaign_id = ? AND " +
        "(x.access_level = 'all' OR (x.access_level = 'selected' AND EXISTS (" +
        "SELECT 1 FROM campaign_library_file_access a WHERE a.file_id = x.id AND a.player_user_id = ?))) " +
        "ORDER BY x.created_at DESC",
      ).all(campaign.id, account.id) as Array<Record<string, unknown> & { id: string; access_level: string }>;

  const files = fileRows.map((row) => ({
    id: row.id,
    folderId: row.folder_id,
    folderName: row.folder_name,
    name: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    description: row.description,
    accessLevel: row.access_level,
    uploadedByName: row.uploaded_by_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    accessPlayerIds: isMasterOwner
      ? (database.prepare("SELECT player_user_id FROM campaign_library_file_access WHERE file_id = ?")
          .all(String(row.id)) as Array<{ player_user_id: string }>).map((item) => item.player_user_id)
      : [],
  }));
  response.json({
    folders: folders.map((folder) => ({ id: folder.id, name: folder.name, createdAt: folder.created_at })),
    files,
    players: isMasterOwner ? getCampaignLibraryPlayers(campaign.id) : [],
  });
});

app.post("/api/campaigns/:campaignId/library/folders", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode criar pastas na biblioteca." });
    return;
  }
  const campaign = campaignForLibrary(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const name = normalizeLibraryFolder(request.body?.name);
  const existing = database.prepare(
    "SELECT id FROM campaign_library_folders WHERE campaign_id = ? AND name = ? COLLATE NOCASE",
  ).get(campaign.id, name) as { id: string } | undefined;
  if (existing) {
    response.status(409).json({ error: "Já existe uma pasta com esse nome." });
    return;
  }
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_library_folders (id, campaign_id, name, created_at) VALUES (?, ?, ?, ?)",
  ).run(id, campaign.id, name, createdAt);
  io.to("account:" + account.id).emit("campaign:library:update", { campaignId: campaign.id, fileId: "", fileName: "Pastas atualizadas" });
  response.status(201).json({ folder: { id, name, createdAt } });
});

app.post(
  "/api/campaigns/:campaignId/library/upload",
  requireAuth,
  express.raw({ type: "application/octet-stream", limit: LIBRARY_MAX_FILE_SIZE }),
  (request, response) => {
    const account = getAccount(request);
    if (account.role !== "master") {
      response.status(403).json({ error: "Somente o Mestre pode adicionar arquivos à biblioteca." });
      return;
    }
    const campaign = campaignForLibrary(String(request.params.campaignId), account);
    if (!campaign) {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }
    const buffer = Buffer.isBuffer(request.body) ? request.body : null;
    if (!buffer || buffer.length === 0) {
      response.status(400).json({ error: "Selecione um arquivo válido." });
      return;
    }
    if (buffer.length > LIBRARY_MAX_FILE_SIZE) {
      response.status(413).json({ error: "Cada arquivo pode ter no máximo 20 MB." });
      return;
    }
    const rawName = typeof request.query.name === "string" ? request.query.name : "";
    const originalName = rawName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180);
    if (!originalName) {
      response.status(400).json({ error: "O nome do arquivo é inválido." });
      return;
    }
    const folderName = normalizeLibraryFolder(request.query.folder);
    const description = typeof request.query.description === "string"
      ? request.query.description.trim().slice(0, 1000) : "";
    const accessLevel = request.query.accessLevel === "all" || request.query.accessLevel === "selected"
      ? request.query.accessLevel : "private";
    let playerIds: string[] = [];
    if (accessLevel === "selected") {
      try {
        const parsed = JSON.parse(typeof request.query.playerIds === "string" ? request.query.playerIds : "[]");
        if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string")) throw new Error("invalid");
        playerIds = Array.from(new Set(parsed));
      } catch {
        response.status(400).json({ error: "Selecione os jogadores que poderão acessar o arquivo." });
        return;
      }
      if (playerIds.length === 0 || playerIds.some((id) => !campaignPlayerExists(campaign.id, id))) {
        response.status(400).json({ error: "A lista de jogadores autorizados é inválida." });
        return;
      }
    }

    const mimeType = typeof request.query.mimeType === "string" &&
      /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(request.query.mimeType)
      ? request.query.mimeType.toLowerCase() : "application/octet-stream";
    const id = randomUUID();
    const extensionMatch = originalName.match(/\.([a-zA-Z0-9]{1,10})$/);
    const extension = extensionMatch ? "." + extensionMatch[1].toLowerCase() : "";
    const storedName = id + extension;
    const now = new Date().toISOString();
    const folder = database.prepare(
      "SELECT id FROM campaign_library_folders WHERE campaign_id = ? AND name = ? COLLATE NOCASE",
    ).get(campaign.id, folderName) as { id: string } | undefined;
    const folderId = folder?.id ?? randomUUID();
    if (!folder) {
      database.prepare(
        "INSERT INTO campaign_library_folders (id, campaign_id, name, created_at) VALUES (?, ?, ?, ?)",
      ).run(folderId, campaign.id, folderName, now);
    }
    const libraryDirectory = getCampaignLibraryDirectory(campaign);
    const filePath = join(libraryDirectory, storedName);
    try {
      writeFileSync(filePath, buffer, { flag: "wx" });
      database.exec("BEGIN IMMEDIATE");
      database.prepare(
        "INSERT INTO campaign_library_files (id, campaign_id, folder_id, original_name, stored_name, mime_type, size_bytes, description, access_level, uploaded_by_user_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, campaign.id, folderId, originalName, storedName, mimeType, buffer.length, description,
        accessLevel, account.id, now, now);
      const insertAccess = database.prepare(
        "INSERT INTO campaign_library_file_access (file_id, player_user_id) VALUES (?, ?)",
      );
      for (const playerId of playerIds) insertAccess.run(id, playerId);
      database.exec("COMMIT");
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* transaction did not start */ }
      rmSync(filePath, { force: true });
      response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível salvar o arquivo." });
      return;
    }
    const recipients = accessLevel === "all" ? getCampaignLibraryPlayers(campaign.id).map((player) => player.id) : playerIds;
    emitLibraryChange(campaign.id, id, originalName, recipients, account.id);
    response.status(201).json({ file: { id, name: originalName, folderName, sizeBytes: buffer.length, accessLevel } });
  },
);

app.patch("/api/campaigns/:campaignId/library/:fileId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode alterar o conteúdo da biblioteca." });
    return;
  }
  const campaign = campaignForLibrary(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const fileId = String(request.params.fileId);
  const file = database.prepare(
    "SELECT id, original_name FROM campaign_library_files WHERE id = ? AND campaign_id = ?",
  ).get(fileId, campaign.id) as { id: string; original_name: string } | undefined;
  if (!file) {
    response.status(404).json({ error: "Arquivo não encontrado." });
    return;
  }
  const folderName = normalizeLibraryFolder(request.body?.folderName);
  const folder = database.prepare(
    "SELECT id FROM campaign_library_folders WHERE campaign_id = ? AND name = ? COLLATE NOCASE",
  ).get(campaign.id, folderName) as { id: string } | undefined;
  if (!folder) {
    response.status(400).json({ error: "Crie a pasta antes de mover o arquivo." });
    return;
  }
  const description = typeof request.body?.description === "string" ? request.body.description.trim().slice(0, 1000) : "";
  const accessLevel = request.body?.accessLevel === "all" || request.body?.accessLevel === "selected"
    ? request.body.accessLevel : "private";
  const rawPlayerIds = request.body?.playerIds;
  let playerIds: string[] = [];
  if (accessLevel === "selected") {
    if (!Array.isArray(rawPlayerIds) || !rawPlayerIds.every((id: unknown) => typeof id === "string")) {
      response.status(400).json({ error: "Selecione os jogadores autorizados." });
      return;
    }
    playerIds = Array.from(new Set(rawPlayerIds as string[]));
    if (playerIds.length === 0 || playerIds.some((id) => !campaignPlayerExists(campaign.id, id))) {
      response.status(400).json({ error: "A lista de jogadores autorizados é inválida." });
      return;
    }
  }
  const updatedAt = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      "UPDATE campaign_library_files SET folder_id = ?, description = ?, access_level = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
    ).run(folder.id, description, accessLevel, updatedAt, fileId, campaign.id);
    database.prepare("DELETE FROM campaign_library_file_access WHERE file_id = ?").run(fileId);
    const insertAccess = database.prepare(
      "INSERT INTO campaign_library_file_access (file_id, player_user_id) VALUES (?, ?)",
    );
    for (const playerId of playerIds) insertAccess.run(fileId, playerId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível atualizar as permissões." });
    return;
  }
  // Notify every campaign member so clients that just lost access refresh and remove the file from their lists.
  const recipients = getCampaignLibraryPlayers(campaign.id).map((player) => player.id);
  emitLibraryChange(campaign.id, fileId, file.original_name, recipients, account.id);
  response.json({ ok: true });
});

app.delete("/api/campaigns/:campaignId/library/:fileId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode excluir arquivos da biblioteca." });
    return;
  }
  const campaign = campaignForLibrary(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const file = database.prepare(
    "SELECT id, stored_name, original_name FROM campaign_library_files WHERE id = ? AND campaign_id = ?",
  ).get(String(request.params.fileId), campaign.id) as { id: string; stored_name: string; original_name: string } | undefined;
  if (!file) {
    response.status(404).json({ error: "Arquivo não encontrado." });
    return;
  }
  const directory = getCampaignLibraryDirectory(campaign);
  if (file.stored_name !== basename(file.stored_name)) {
    response.status(500).json({ error: "O caminho do arquivo armazenado é inválido." });
    return;
  }
  database.prepare("DELETE FROM campaign_library_files WHERE id = ? AND campaign_id = ?")
    .run(file.id, campaign.id);
  rmSync(join(directory, file.stored_name), { force: true });
  emitLibraryChange(campaign.id, file.id, file.original_name, getCampaignLibraryPlayers(campaign.id).map((player) => player.id), account.id);
  response.json({ ok: true });
});

app.get("/api/campaigns/:campaignId/library/:fileId/download", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForLibrary(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Arquivo não encontrado ou sem permissão." });
    return;
  }
  const file = database.prepare(
    "SELECT id, original_name, stored_name, mime_type, access_level FROM campaign_library_files WHERE id = ? AND campaign_id = ?",
  ).get(String(request.params.fileId), campaign.id) as {
    id: string; original_name: string; stored_name: string; mime_type: string; access_level: string;
  } | undefined;
  if (!file) {
    response.status(404).json({ error: "Arquivo não encontrado ou sem permissão." });
    return;
  }
  if (account.role === "player") {
    const allowed = file.access_level === "all" || (file.access_level === "selected" && Boolean(database.prepare(
      "SELECT 1 AS found FROM campaign_library_file_access WHERE file_id = ? AND player_user_id = ?",
    ).get(file.id, account.id)));
    if (!allowed) {
      response.status(404).json({ error: "Arquivo não encontrado ou sem permissão." });
      return;
    }
  }
  if (file.stored_name !== basename(file.stored_name)) {
    response.status(500).json({ error: "O caminho do arquivo armazenado é inválido." });
    return;
  }
  const directory = getCampaignLibraryDirectory(campaign);
  const filePath = join(directory, file.stored_name);
  let content: Buffer;
  try {
    content = readFileSync(filePath);
  } catch {
    response.status(404).json({ error: "O arquivo não está mais disponível na pasta da campanha." });
    return;
  }
  const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(file.mime_type) ? file.mime_type : "application/octet-stream";
  const inline = request.query.inline === "1" && LIBRARY_INLINE_MIME_TYPES.has(safeMime);
  const encodedName = encodeURIComponent(file.original_name).replace(/['()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase());
  response.setHeader("Content-Type", safeMime);
  response.setHeader("Content-Length", content.length);
  response.setHeader("Content-Disposition", (inline ? "inline" : "attachment") + "; filename*=UTF-8''" + encodedName);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "private, no-store");
  if (inline) response.setHeader("Content-Security-Policy", "sandbox");
  response.send(content);
});



function campaignForQuests(campaignId: string, account: Account): { id: string; owner_user_id: string } | null {
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(campaignId) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) return null;
  if (account.role === "master") return campaign.owner_user_id === account.id ? campaign : null;
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  return membership ? campaign : null;
}

function getCampaignQuestPlayers(campaignId: string): Array<{ id: string; name: string }> {
  const rows = database.prepare(
    "SELECT u.id, u.display_name FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
    "WHERE m.campaign_id = ? AND u.role = 'player' ORDER BY u.display_name COLLATE NOCASE",
  ).all(campaignId) as Array<{ id: string; display_name: string }>;
  return rows.map((row) => ({ id: row.id, name: row.display_name }));
}

function questPlayerIdsAreValid(campaignId: string, playerIds: string[]): boolean {
  const validIds = new Set(getCampaignQuestPlayers(campaignId).map((player) => player.id));
  return playerIds.every((playerId) => validIds.has(playerId));
}

function playerCanAccessNpc(campaignId: string, npcId: string | null, playerId: string): boolean {
  if (!npcId) return false;
  const npc = database.prepare("SELECT access_level FROM campaign_npcs WHERE id = ? AND campaign_id = ?")
    .get(npcId, campaignId) as { access_level: "all" | "selected" } | undefined;
  if (!npc) return false;
  return npc.access_level === "all" || Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_npc_access WHERE npc_id = ? AND player_user_id = ?",
  ).get(npcId, playerId));
}

function emitQuestUpdate(campaignId: string, ownerId: string): void {
  const payload = { campaignId };
  const members = database.prepare(
    "SELECT user_id FROM campaign_members WHERE campaign_id = ?",
  ).all(campaignId) as Array<{ user_id: string }>;
  const recipients = new Set([ownerId, ...members.map((member) => member.user_id)]);
  for (const userId of recipients) {
    io.to("account:" + userId).emit("campaign:quests:update", payload);
  }
  emitInvestigationUpdate(campaignId, ownerId);
}

registerPlanningRoutes(app, {
  database,
  requireAuth,
  getAccount,
});

registerNpcRoutes(app, {
  database,
  requireAuth,
  getAccount,
  campaignForQuests,
  getCampaignQuestPlayers,
  questPlayerIdsAreValid,
  playerCanAccessNpc,
  campaignImageExists,
  campaignImageUrl,
  emitInvestigationUpdate,
  notifyNpcAccount: (userId, payload) => io.to("account:" + userId).emit("campaign:npcs:update", payload),
});

function playerCanAccessQuest(questId: string, accessLevel: QuestAccessLevel, playerId: string): boolean {
  return accessLevel === "all" || Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_quest_access WHERE quest_id = ? AND player_user_id = ?",
  ).get(questId, playerId));
}

registerQuestRoutes(app, {
  database,
  requireAuth,
  getAccount,
  campaignForQuests,
  getCampaignQuestPlayers,
  questPlayerIdsAreValid,
  playerCanAccessNpc,
  playerCanAccessQuest,
  campaignPlayerExists,
  campaignImageExists,
  campaignImageUrl,
  parseCharacterSheet,
  emitQuestUpdate,
  emitInvestigationUpdate,
  emitEconomyUpdate,
  emitCharacterUpdate: (payload) => {
    const socketPayload = {
      campaignId: payload.campaignId,
      playerId: payload.playerId,
      playerName: payload.playerName,
      character: payload.character as CharacterSheetData,
      updatedAt: payload.updatedAt,
      levelUpRequested: payload.levelUpRequested,
    };
    io.to("account:" + payload.playerId).emit("campaign:character:update", socketPayload);
    io.to("account:" + payload.ownerId).emit("campaign:character:update", socketPayload);
  },
});

registerJournalRoutes(app, {
  database,
  requireAuth,
  getAccount,
  emitAccountJournalUpdate: (userId, payload) => {
    io.to("account:" + userId).emit("campaign:journal:update", payload);
  },
  emitInvestigationUpdate,
});

app.get("/api/campaigns/:campaignId/characters", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }

  const isMasterOwner = account.role === "master" && campaign.owner_user_id === account.id;
  if (account.role === "master" && !isMasterOwner) {
    response.status(403).json({ error: "Você não administra esta campanha." });
    return;
  }
  if (account.role === "player") {
    const membership = database.prepare(
      "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
    ).get(campaign.id, account.id);
    if (!membership) {
      response.status(403).json({ error: "Você não participa desta campanha." });
      return;
    }
  }

  if (isMasterOwner) {
    const rows = database.prepare(
      "SELECT u.id AS player_id, u.display_name AS player_name, c.data_json, c.updated_at, c.level_up_requested " +
      "FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
      "LEFT JOIN campaign_characters c ON c.campaign_id = m.campaign_id AND c.player_user_id = m.user_id " +
      "WHERE m.campaign_id = ? AND u.role = 'player' ORDER BY u.display_name COLLATE NOCASE",
    ).all(campaign.id) as Array<{
      player_id: string;
      player_name: string;
      data_json: string | null;
      updated_at: string | null;
      level_up_requested: number | null;
    }>;
    response.json({
      characters: rows.map((row) => ({
        campaignId: campaign.id,
        playerId: row.player_id,
        playerName: row.player_name,
        character: parseCharacterSheet(row.data_json),
        updatedAt: row.updated_at,
        levelUpRequested: row.level_up_requested === 1,
      })),
    });
    return;
  }

  const row = database.prepare(
    "SELECT data_json, updated_at, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaign.id, account.id) as { data_json: string; updated_at: string; level_up_requested: number } | undefined;
  response.json({
    playerId: account.id,
    character: row ? parseCharacterSheet(row.data_json) : null,
    updatedAt: row?.updated_at ?? null,
    levelUpRequested: row?.level_up_requested === 1,
  });
});

app.post("/api/campaigns/:campaignId/character", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem criar a própria ficha." });
    return;
  }
  const campaign = database.prepare(
    "SELECT id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  if (!membership) {
    response.status(403).json({ error: "Você não participa desta campanha." });
    return;
  }

  const character = normalizeCharacterSheet(request.body);
  if (!character || !character.name.trim() || (character.portraitImageId && !campaignImageCanAccess(campaign.id, character.portraitImageId, account))) {
    response.status(400).json({ error: "Informe pelo menos o nome do personagem." });
    return;
  }

  // XP, level and combat resources are initialized by the Master, never by the player.
  character.level = 1;
  character.experience = 0;
  character.hitPoints = { current: 0, maximum: 0, temporary: 0 };
  character.resource = { name: character.resource.name, current: 0, maximum: 0 };
  character.carryingCapacityKg = 30;
  const updatedAt = new Date().toISOString();
  try {
    database.prepare(
      "INSERT INTO campaign_characters (campaign_id, player_user_id, data_json, updated_at, level_up_requested) VALUES (?, ?, ?, ?, 0)",
    ).run(campaign.id, account.id, JSON.stringify(character), updatedAt);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      response.status(409).json({ error: "A ficha deste personagem já foi criada. Peça ao Mestre para alterar os dados bloqueados." });
      return;
    }
    response.status(500).json({ error: "Não foi possível criar a ficha." });
    return;
  }

  const payload = {
    campaignId: campaign.id,
    playerId: account.id,
    playerName: account.name,
    character,
    updatedAt,
    levelUpRequested: false,
  };
  const owner = database.prepare("SELECT owner_user_id FROM campaigns WHERE id = ?").get(campaign.id) as { owner_user_id: string };
  io.to("account:" + owner.owner_user_id).emit("campaign:character:update", payload);
  emitInvestigationUpdate(campaign.id, owner.owner_user_id);
  response.status(201).json({ character, updatedAt, levelUpRequested: false, message: "Ficha criada." });
});

app.put("/api/campaigns/:campaignId/character", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem editar a própria ficha." });
    return;
  }

  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  if (!membership) {
    response.status(403).json({ error: "Você não participa desta campanha." });
    return;
  }

  const existing = database.prepare(
    "SELECT data_json, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaign.id, account.id) as { data_json: string; level_up_requested: number } | undefined;
  if (!existing) {
    response.status(409).json({ error: "Crie sua ficha antes de editar as informações." });
    return;
  }

  const savedCharacter = parseCharacterSheet(existing.data_json);
  const submittedCharacter = normalizeCharacterSheet(request.body);
  if (!savedCharacter || !submittedCharacter) {
    response.status(400).json({ error: "Os dados da ficha são inválidos." });
    return;
  }
  if (submittedCharacter.portraitImageId && !campaignImageCanAccess(campaign.id, submittedCharacter.portraitImageId, account)) {
    response.status(400).json({ error: "A imagem escolhida não pertence a esta campanha." });
    return;
  }

  // Once created, the player may only change ability scores and the manually maintained powers list.
  // Identity, level, XP, hit points and resource values are controlled by the Master.
  const character: CharacterSheetData = {
    ...savedCharacter,
    portraitImageId: submittedCharacter.portraitImageId,
    abilities: submittedCharacter.abilities,
    entries: submittedCharacter.entries,
  };
  const updatedAt = new Date().toISOString();
  database.prepare(
    "UPDATE campaign_characters SET data_json = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
  ).run(JSON.stringify(character), updatedAt, campaign.id, account.id);

  const payload = {
    campaignId: campaign.id,
    playerId: account.id,
    playerName: account.name,
    character,
    updatedAt,
    levelUpRequested: existing.level_up_requested === 1,
  };
  io.to("account:" + campaign.owner_user_id).emit("campaign:character:update", payload);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ character, updatedAt, levelUpRequested: payload.levelUpRequested, message: "Ficha salva." });
});

app.post("/api/campaigns/:campaignId/character/level-up-request", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem solicitar a evolução do próprio personagem." });
    return;
  }
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  if (!membership) {
    response.status(403).json({ error: "Você não participa desta campanha." });
    return;
  }

  const row = database.prepare(
    "SELECT data_json, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaign.id, account.id) as { data_json: string; level_up_requested: number } | undefined;
  const character = row ? parseCharacterSheet(row.data_json) : null;
  if (!character) {
    response.status(404).json({ error: "Ficha não encontrada." });
    return;
  }
  const eligibleLevel = nextEligibleLevel(character.level, character.experience);
  if (!eligibleLevel) {
    response.status(409).json({ error: "Seu personagem ainda não atingiu o XP necessário para o próximo nível." });
    return;
  }
  if (row?.level_up_requested === 1) {
    response.status(409).json({ error: "Sua solicitação de evolução já foi enviada ao Mestre." });
    return;
  }

  const updatedAt = new Date().toISOString();
  database.prepare(
    "UPDATE campaign_characters SET level_up_requested = 1, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
  ).run(updatedAt, campaign.id, account.id);
  io.to("account:" + campaign.owner_user_id).emit("campaign:character:update", {
    campaignId: campaign.id,
    playerId: account.id,
    playerName: account.name,
    character,
    updatedAt,
    levelUpRequested: true,
  });
  response.json({ ok: true, eligibleLevel, updatedAt, message: "Solicitação de evolução enviada ao Mestre." });
});

app.put("/api/campaigns/:campaignId/characters/:playerId/admin", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode administrar XP, vida e recursos." });
    return;
  }
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }

  const playerId = String(request.params.playerId);
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, playerId);
  if (!membership) {
    response.status(404).json({ error: "Jogador não encontrado nesta campanha." });
    return;
  }
  const row = database.prepare(
    "SELECT data_json, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaign.id, playerId) as { data_json: string; level_up_requested: number } | undefined;
  const current = row ? parseCharacterSheet(row.data_json) : null;
  if (!current) {
    response.status(409).json({ error: "O jogador ainda não criou a ficha." });
    return;
  }

  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const readInt = (key: string, fallback: number, min: number, max: number): number => {
    const value = body[key];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Valor inválido para " + key + ".");
    return Math.max(min, Math.min(max, Math.trunc(value)));
  };
  let next: CharacterSheetData;
  try {
    next = {
      ...current,
      level: readInt("level", current.level, 1, 20),
      experience: readInt("experience", current.experience, 0, 99999999),
      hitPoints: {
        current: readInt("currentHitPoints", current.hitPoints.current, 0, 9999),
        maximum: readInt("maximumHitPoints", current.hitPoints.maximum, 0, 9999),
        temporary: readInt("temporaryHitPoints", current.hitPoints.temporary, 0, 9999),
      },
      resource: {
        ...current.resource,
        current: readInt("currentResource", current.resource.current, 0, 9999),
        maximum: readInt("maximumResource", current.resource.maximum, 0, 9999),
      },
      movementRange: readInt("movementRange", current.movementRange, 1, 20),
      visionRange: readInt("visionRange", current.visionRange, 1, 20),
      carryingCapacityKg: (() => {
        const value = body.carryingCapacityKg;
        if (value === undefined) return current.carryingCapacityKg;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10000) {
          throw new Error("A capacidade de carga precisa estar entre 0 e 10000 kg.");
        }
        return Math.round(value * 100) / 100;
      })(),
    };
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : "Os valores enviados são inválidos." });
    return;
  }
  next.hitPoints.current = Math.min(next.hitPoints.current, next.hitPoints.maximum);
  next.resource.current = Math.min(next.resource.current, next.resource.maximum);

  const updatedAt = new Date().toISOString();
  const levelUpRequested = next.level > current.level ? 0 : row?.level_up_requested ?? 0;
  database.prepare(
    "UPDATE campaign_characters SET data_json = ?, updated_at = ?, level_up_requested = ? WHERE campaign_id = ? AND player_user_id = ?",
  ).run(JSON.stringify(next), updatedAt, levelUpRequested, campaign.id, playerId);

  const player = database.prepare("SELECT display_name FROM users WHERE id = ?").get(playerId) as { display_name: string };
  const payload = {
    campaignId: campaign.id,
    playerId,
    playerName: player.display_name,
    character: next,
    updatedAt,
    levelUpRequested: levelUpRequested === 1,
  };
  io.to("account:" + playerId).emit("campaign:character:update", payload);
  io.to("account:" + campaign.owner_user_id).emit("campaign:character:update", payload);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ...payload, message: "Ficha do jogador atualizada." });
});

app.get("/api/campaigns/:campaignId/notes", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = database.prepare(
    "SELECT id, owner_user_id, folder_name, storage_path, notes_autosave_minutes, notes_last_saved_at FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as {
    id: string;
    owner_user_id: string;
    folder_name: string;
    storage_path: string | null;
    notes_autosave_minutes: number;
    notes_last_saved_at: string | null;
  } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }

  const isMasterOwner = account.role === "master" && campaign.owner_user_id === account.id;
  if (account.role === "master" && !isMasterOwner) {
    response.status(403).json({ error: "Você não administra esta campanha." });
    return;
  }
  if (account.role === "player") {
    const membership = database.prepare(
      "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
    ).get(campaign.id, account.id);
    if (!membership) {
      response.status(403).json({ error: "Você não participa desta campanha." });
      return;
    }
  }

  const rows = isMasterOwner
    ? database.prepare(
        "SELECT n.campaign_id, n.author_user_id, u.display_name, n.content, n.updated_at FROM campaign_notes n " +
        "INNER JOIN users u ON u.id = n.author_user_id WHERE n.campaign_id = ? ORDER BY u.display_name COLLATE NOCASE",
      ).all(campaign.id) as Array<{ campaign_id: string; author_user_id: string; display_name: string; content: string; updated_at: string }>
    : database.prepare(
        "SELECT n.campaign_id, n.author_user_id, u.display_name, n.content, n.updated_at FROM campaign_notes n " +
        "INNER JOIN users u ON u.id = n.author_user_id WHERE n.campaign_id = ? AND n.author_user_id = ?",
      ).all(campaign.id, account.id) as Array<{ campaign_id: string; author_user_id: string; display_name: string; content: string; updated_at: string }>;

  response.json({
    notes: rows.map(campaignNoteFromRow),
    autosaveIntervalMinutes: isMasterOwner ? campaign.notes_autosave_minutes : null,
    lastSavedAt: campaign.notes_last_saved_at,
    notesFilePath: isMasterOwner ? join(getCampaignFolderPath(campaign), "documents", "notes.md") : null,
  });
});

app.post("/api/campaigns/:campaignId/notes/save", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode salvar as anotações da campanha." });
    return;
  }
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  try {
    const savedAt = saveCampaignNotesToDisk(campaign.id, true);
    response.json({ savedAt, message: "Anotações salvas no arquivo da campanha." });
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : "Não foi possível salvar as anotações.",
    });
  }
});

app.put("/api/campaigns/:campaignId/notes/autosave", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode configurar o salvamento automático." });
    return;
  }
  const intervalMinutes = request.body?.intervalMinutes;
  if (![5, 10, 20].includes(intervalMinutes)) {
    response.status(400).json({ error: "Escolha um intervalo de 5, 10 ou 20 minutos." });
    return;
  }
  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }

  database.prepare("UPDATE campaigns SET notes_autosave_minutes = ? WHERE id = ?")
    .run(intervalMinutes, campaign.id);
  startCampaignAutosave(campaign.id, intervalMinutes);
  response.json({ intervalMinutes });
});

registerCampaignRoutes(app, {
  database,
  requireAuth,
  getAccount,
  chooseCampaignParentDirectory,
  createCampaignFolder,
  getCampaignFolderPath,
  startCampaignAutosave,
  stopCampaignAutosave: (campaignId) => {
    const timer = campaignAutosaveTimers.get(campaignId);
    if (timer) {
      clearInterval(timer);
      campaignAutosaveTimers.delete(campaignId);
    }
  },
  getOnlineParticipant: (userId) => onlineParticipants.get(userId),
  broadcastPresence,
  emitInvitation: (userId, invitation) => io.to("account:" + userId).emit("campaign:invitation", invitation),
  emitCampaignDeleted: (userId, campaignId) => { lobbies.delete(campaignId); io.in("lobby:"+campaignId).socketsLeave("lobby:"+campaignId); io.to("account:" + userId).emit("campaign:deleted", campaignId); },
});

registerVttRoutes(app, {
  database,
  requireAuth,
  getAccount,
  emitEconomyUpdate,
  emitMapUpdate: (campaignId, mapId) => {
    const members = database.prepare(
      "SELECT user_id FROM campaign_members WHERE campaign_id = ?",
    ).all(campaignId) as Array<{ user_id: string }>;
    for (const member of members) {
      io.to("account:" + member.user_id).emit("campaign:vtt:update", { campaignId, mapId });
    }
  },
});

type InvestigationCardKind = "clue" | "theory" | "person" | "place" | "event" | "note";
// Regions are campaign-scoped. The public projection never includes preparation notes.
database.exec(`CREATE TABLE IF NOT EXISTS campaign_regions (
 campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
 name TEXT NOT NULL, summary TEXT NOT NULL, secrets TEXT NOT NULL, visible INTEGER NOT NULL,
 PRIMARY KEY(campaign_id,name));
 CREATE TABLE IF NOT EXISTS npc_possessions (
 id TEXT PRIMARY KEY, npc_id TEXT NOT NULL REFERENCES campaign_npcs(id) ON DELETE CASCADE,
 item_id TEXT NOT NULL REFERENCES campaign_item_catalog(id) ON DELETE CASCADE,
 purpose TEXT NOT NULL, quantity INTEGER NOT NULL
 )`);
for (const table of ["campaign_npcs","campaign_item_catalog","campaign_vtt_maps"]) ensureColumn(table,"region","TEXT NOT NULL DEFAULT ''");
ensureColumn("campaign_npcs","occupation","TEXT NOT NULL DEFAULT ''");
ensureColumn("campaign_item_catalog","map_id","TEXT REFERENCES campaign_vtt_maps(id) ON DELETE SET NULL");
ensureColumn("campaign_stores","map_id","TEXT REFERENCES campaign_vtt_maps(id) ON DELETE SET NULL");
ensureColumn("campaign_stores","npc_id","TEXT REFERENCES campaign_npcs(id) ON DELETE SET NULL");
ensureColumn("campaign_shop_items","stock","INTEGER");
ensureColumn("campaign_stores","art","TEXT");
for (const table of ["campaign_item_catalog","campaign_inventory_items","campaign_shop_items"]) {
  ensureColumn(table,"sale_cp","INTEGER NOT NULL DEFAULT 0");
  ensureColumn(table,"traits","TEXT NOT NULL DEFAULT ''");
}
const atlasPath = "/api/campaigns/:campaignId/atlas";
app.get(atlasPath,requireAuth,(req,res)=>{
  const user=getAccount(req);
  const c=campaignForQuests(String(req.params.campaignId), user);
  if(!c){res.sendStatus(404);return;}
  const master=c.owner_user_id===user.id;
  const list=(sql:string)=>database.prepare(sql).all(c.id);
  const regions=master ? list("SELECT name,summary,secrets,visible FROM campaign_regions WHERE campaign_id=? ORDER BY name")
    : list("SELECT name,summary,visible FROM campaign_regions WHERE campaign_id=? AND visible=1 ORDER BY name");
  if(!master){res.json({regions});return;}
  res.json({regions,
    maps:list("SELECT id,name,region,is_published AS visible FROM campaign_vtt_maps WHERE campaign_id=? ORDER BY name"),
    npcs:list("SELECT id,name,region,occupation FROM campaign_npcs WHERE campaign_id=? ORDER BY name"),
    items:list("SELECT id,name,region,map_id AS mapId,sale_cp AS saleCp FROM campaign_item_catalog WHERE campaign_id=? ORDER BY name"),
    quests:list("SELECT id,title AS name,npc_id AS npcId FROM campaign_quests WHERE campaign_id=? ORDER BY title"),
    stores:list("SELECT id,name,region,map_id AS mapId,npc_id AS npcId,art,enabled FROM campaign_stores WHERE campaign_id=? ORDER BY name"),
    stock:list("SELECT p.id,p.npc_id AS npcId,p.item_id AS itemId,p.purpose,p.quantity,i.name FROM npc_possessions p JOIN campaign_npcs n ON n.id=p.npc_id JOIN campaign_item_catalog i ON i.id=p.item_id WHERE n.campaign_id=?"),
    players:getCampaignQuestPlayers(c.id)
  });
});
app.post(atlasPath,requireAuth,(req,res)=>{
  const user=getAccount(req);
  const c=campaignForQuests(String(req.params.campaignId),user);
  if(!c || c.owner_user_id!==user.id){res.sendStatus(403);return;}
  const b=req.body??{};
  const str=(key:string,max=100):string=>typeof b[key]==="string"?b[key].trim().slice(0,max):"";
  const id=str("id"), region=str("region"), map=str("mapId")||null,npc=str("npcId")||null,art=str("art")||null;
  const has=(table:string,key:string)=>database.prepare("SELECT 1 FROM "+table+" WHERE campaign_id=? AND id=?").get(c.id,key);
  if ((map&&!has("campaign_vtt_maps",map))||(npc&&!has("campaign_npcs",npc))||(art&&!campaignImageExists(c.id,art))) {res.sendStatus(400);return;}
  const fail=()=>res.status(400).json({error:"Confira os vínculos e a quantidade disponível."});
  if(b.action==="region" && region.length>=2){
    database.prepare("INSERT INTO campaign_regions VALUES(?,?,?,?,?) ON CONFLICT(campaign_id,name) DO UPDATE SET summary=excluded.summary,secrets=excluded.secrets,visible=excluded.visible")
      .run(c.id,region,str("summary",5000),str("secrets",15000),b.visible===true?1:0);
  }else if(b.action==="map" && has("campaign_vtt_maps",id)){
    database.prepare("UPDATE campaign_vtt_maps SET region=? WHERE id=?").run(region,id);
  }else if(b.action==="store" && has("campaign_stores",id) && region.length>=2){
    try{database.prepare("UPDATE campaign_stores SET region=?,map_id=?,npc_id=?,art=? WHERE id=?").run(region,map,npc,art,id);}
    catch{fail();return;}
  }else if(b.action==="item" && has("campaign_item_catalog",id)){
    database.prepare("UPDATE campaign_item_catalog SET region=?,map_id=? WHERE id=?").run(region,map,id);
  }else if(b.action==="assign" && npc && has("campaign_item_catalog",id) && ["Venda","Presente","Bolso"].includes(b.purpose) && Number.isInteger(b.quantity) && b.quantity>0 && b.quantity<=999){
    database.prepare("INSERT INTO npc_possessions VALUES(?,?,?,?,?)").run(randomUUID(),npc,id,b.purpose,b.quantity);
  }else if(b.action==="remove" || b.action==="deliver" || b.action==="offer"){
    const row=database.prepare("SELECT p.item_id,p.quantity,p.npc_id,p.purpose,i.sale_cp FROM npc_possessions p JOIN campaign_item_catalog i ON i.id=p.item_id WHERE p.id=? AND i.campaign_id=?").get(id,c.id) as {item_id:string;quantity:number;npc_id:string;purpose:string;sale_cp:number}|undefined;
    if(!row){fail();return;}
    if(b.action==="remove") database.prepare("DELETE FROM npc_possessions WHERE id=?").run(id);
    else if(b.action==="offer"){
      const shop=str("storeId");
      if(row.purpose!=="Venda" || !row.sale_cp || !database.prepare("SELECT 1 FROM campaign_stores WHERE campaign_id=? AND id=? AND npc_id=?").get(c.id,shop,row.npc_id)){fail();return;}
      const now=new Date().toISOString();
      database.prepare(`INSERT INTO campaign_shop_items(id,campaign_id,name,description,category,image_asset_id,price_cp,weight_kg,enabled,created_by_user_id,store_id,created_at,updated_at,sale_cp,traits,stock)
        SELECT ?,campaign_id,name,description,category,inventory_image_asset_id,sale_cp,weight_kg,0,?,?,?,?,sale_cp,traits,? FROM campaign_item_catalog WHERE id=?`).run(randomUUID(),user.id,shop,now,now,row.quantity,row.item_id);
      database.prepare("DELETE FROM npc_possessions WHERE id=?").run(id);
    }else{
      const player=str("playerId");
      if(!campaignPlayerExists(c.id,player)){fail();return;}
      const now=new Date().toISOString();
      database.exec("BEGIN IMMEDIATE");
      try{
        database.prepare(`INSERT INTO campaign_inventory_items(id,campaign_id,player_user_id,name,description,category,image_asset_id,quantity,weight_kg,effect_type,effect_value,effect_duration_seconds,sale_cp,traits,created_at,updated_at)
          SELECT ?,campaign_id,?,name,description,category,inventory_image_asset_id,1,weight_kg,effect_type,effect_value,effect_duration_seconds,sale_cp,traits,?,? FROM campaign_item_catalog WHERE id=?`).run(randomUUID(),player,now,now,row.item_id);
        if(row.quantity===1) database.prepare("DELETE FROM npc_possessions WHERE id=?").run(id);
        else database.prepare("UPDATE npc_possessions SET quantity=quantity-1 WHERE id=?").run(id);
        database.exec("COMMIT");
      }catch{database.exec("ROLLBACK");fail();return;}
      emitEconomyUpdate(c.id,player,user.id);
    }
  }else{fail();return;}
  for(const member of database.prepare("SELECT user_id FROM campaign_members WHERE campaign_id=?").all(c.id)){
    io.to("account:"+member.user_id).emit("campaign:atlas:update",{campaignId:c.id});
    if(b.action==="store") io.to("account:"+member.user_id).emit("campaign:economy:update",{campaignId:c.id,playerId:String(member.user_id)});
  }
  res.json({ok:true});
});

type InvestigationBoardType = "general" | "personal";
type InvestigationSourceType = "inventory" | "shop" | "quest" | "objective" | "npc" | "journal" | "character" | "character_entry" | "campaign_note" | "library";
type InvestigationSourceDetails = { title: string; content: string; imageAssetId: string | null; label: string };

function resolveInvestigationSource(campaignId: string, sourceType: InvestigationSourceType, sourceId: string, viewerPlayerId?: string): InvestigationSourceDetails | null {
  if (sourceType === "inventory") {
    const row = database.prepare("SELECT i.name, i.description, i.category, i.quantity, i.image_asset_id, u.display_name FROM campaign_inventory_items i INNER JOIN users u ON u.id = i.player_user_id WHERE i.id = ? AND i.campaign_id = ?")
      .get(sourceId, campaignId) as { name: string; description: string; category: string; quantity: number; image_asset_id: string | null; display_name: string } | undefined;
    return row ? { title: row.name, content: [row.description, "Quantidade: " + row.quantity, "Categoria: " + row.category, "Inventário de " + row.display_name].filter(Boolean).join("\n"), imageAssetId: row.image_asset_id, label: "Item do inventário" } : null;
  }
  if (sourceType === "shop") {
    const row = database.prepare("SELECT name, description, category, price_cp, image_asset_id FROM campaign_shop_items WHERE id = ? AND campaign_id = ?")
      .get(sourceId, campaignId) as { name: string; description: string; category: string; price_cp: number; image_asset_id: string | null } | undefined;
    return row ? { title: row.name, content: [row.description, "Categoria: " + row.category, "Preço: " + row.price_cp + " PC"].filter(Boolean).join("\n"), imageAssetId: row.image_asset_id, label: "Item da loja" } : null;
  }
  if (sourceType === "quest") {
    const row = database.prepare("SELECT q.title, q.description, q.status, q.image_asset_id, q.npc_id, n.name AS npc_name, n.access_level AS npc_access_level FROM campaign_quests q LEFT JOIN campaign_npcs n ON n.id = q.npc_id WHERE q.id = ? AND q.campaign_id = ?")
      .get(sourceId, campaignId) as { title: string; description: string; status: string; image_asset_id: string | null; npc_id: string | null; npc_name: string | null; npc_access_level: "all" | "selected" | null } | undefined;
    if (!row) return null;
    const objectives = database.prepare("SELECT title, description, status FROM campaign_quest_objectives WHERE quest_id = ? ORDER BY sort_order, created_at")
      .all(sourceId) as Array<{ title: string; description: string; status: string }>;
    const npcIsVisible = row.npc_id && row.npc_name && (viewerPlayerId
      ? playerCanAccessNpc(campaignId, row.npc_id, viewerPlayerId)
      : row.npc_access_level === "all");
    return { title: row.title, content: [row.description, npcIsVisible ? "NPC associado: " + row.npc_name : "", "Situação: " + row.status, ...objectives.map((item) => "Objetivo · " + item.title + (item.description ? ": " + item.description : "") + " [" + item.status + "]")].filter(Boolean).join("\n"), imageAssetId: row.image_asset_id, label: "Missão" };
  }
  if (sourceType === "objective") {
    const row = database.prepare("SELECT o.title, o.description, o.status, o.image_asset_id, q.title AS quest_title FROM campaign_quest_objectives o INNER JOIN campaign_quests q ON q.id = o.quest_id WHERE o.id = ? AND q.campaign_id = ?")
      .get(sourceId, campaignId) as { title: string; description: string; status: string; image_asset_id: string | null; quest_title: string } | undefined;
    return row ? { title: row.title, content: [row.description, "Missão: " + row.quest_title, "Andamento: " + row.status].filter(Boolean).join("\n"), imageAssetId: row.image_asset_id, label: "Objetivo" } : null;
  }
  if (sourceType === "npc") {
    const row = database.prepare("SELECT name, description, image_asset_id FROM campaign_npcs WHERE id = ? AND campaign_id = ?")
      .get(sourceId, campaignId) as { name: string; description: string; image_asset_id: string | null } | undefined;
    return row ? { title: row.name, content: row.description, imageAssetId: row.image_asset_id, label: "Personagem conhecido" } : null;
  }
  if (sourceType === "journal") {
    const row = database.prepare("SELECT j.title, j.content, j.entry_date, u.display_name FROM campaign_journal_entries j INNER JOIN users u ON u.id = j.player_user_id WHERE j.id = ? AND j.campaign_id = ?")
      .get(sourceId, campaignId) as { title: string; content: string; entry_date: string; display_name: string } | undefined;
    return row ? { title: row.title, content: [row.content, "Diário de " + row.display_name, "Data: " + row.entry_date].filter(Boolean).join("\n"), imageAssetId: null, label: "Anotação do diário" } : null;
  }
  if (sourceType === "character") {
    const row = database.prepare("SELECT c.data_json, u.display_name FROM campaign_characters c INNER JOIN users u ON u.id = c.player_user_id WHERE c.campaign_id = ? AND c.player_user_id = ?")
      .get(campaignId, sourceId) as { data_json: string; display_name: string } | undefined;
    const character = row ? parseCharacterSheet(row.data_json) : null;
    return character && row ? { title: character.name || "Personagem", content: ["Jogador: " + row.display_name, "Espécie: " + character.species, "Classe: " + character.className + (character.subclass ? " / " + character.subclass : ""), "Antecedente: " + character.background, "Nível: " + character.level, "Experiência: " + character.experience + " XP", ...character.entries.map((item) => "Poder · " + item.name + (item.notes ? ": " + item.notes : ""))].filter(Boolean).join("\n"), imageAssetId: character.portraitImageId, label: "Ficha de personagem" } : null;
  }
  if (sourceType === "character_entry") {
    const [playerId, entryId] = sourceId.split(":", 2);
    const row = database.prepare("SELECT data_json, u.display_name FROM campaign_characters c INNER JOIN users u ON u.id = c.player_user_id WHERE c.campaign_id = ? AND c.player_user_id = ?")
      .get(campaignId, playerId) as { data_json: string; display_name: string } | undefined;
    const character = row ? parseCharacterSheet(row.data_json) : null;
    const entry = character?.entries.find((item) => item.id === entryId);
    return entry && character && row ? { title: entry.name, content: ["Personagem: " + character.name + " (" + row.display_name + ")", "Categoria: " + entry.category, entry.source ? "Origem: " + entry.source : "", entry.notes].filter(Boolean).join("\n"), imageAssetId: null, label: "Poder da ficha" } : null;
  }
  if (sourceType === "campaign_note") {
    const row = database.prepare("SELECT n.content, u.display_name FROM campaign_notes n INNER JOIN users u ON u.id = n.author_user_id WHERE n.campaign_id = ? AND n.author_user_id = ?")
      .get(campaignId, sourceId) as { content: string; display_name: string } | undefined;
    return row ? { title: "Anotações · " + row.display_name, content: row.content, imageAssetId: null, label: "Anotações da campanha" } : null;
  }
  const row = database.prepare("SELECT x.original_name, x.description, x.mime_type, x.access_level, COALESCE(f.name, 'Sem pasta') AS folder_name FROM campaign_library_files x LEFT JOIN campaign_library_folders f ON f.id = x.folder_id WHERE x.id = ? AND x.campaign_id = ?")
    .get(sourceId, campaignId) as { original_name: string; description: string; mime_type: string; access_level: string; folder_name: string } | undefined;
  if (!row) return null;
  const filePath = "/api/campaigns/" + encodeURIComponent(campaignId) + "/library/" + encodeURIComponent(sourceId) + "/download";
  return { title: row.original_name, content: [row.description, "Pasta: " + row.folder_name, row.mime_type.startsWith("image/") ? "Imagem da biblioteca: " + filePath + "?inline=1" : "Arquivo da biblioteca: " + filePath].filter(Boolean).join("\n"), imageAssetId: null, label: "Arquivo da biblioteca" };
}

function investigationSourceVisibleToPlayer(campaignId: string, sourceType: InvestigationSourceType, sourceId: string, playerId: string): boolean {
  if (sourceType === "inventory") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_inventory_items WHERE id = ? AND campaign_id = ? AND player_user_id = ?").get(sourceId, campaignId, playerId));
  if (sourceType === "shop") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_shop_items i WHERE id = ? AND campaign_id = ? AND enabled = 1 AND (store_id IS NULL OR EXISTS(SELECT 1 FROM campaign_stores s WHERE s.id=i.store_id AND s.enabled=1 AND s.campaign_id=i.campaign_id))").get(sourceId, campaignId));
  if (sourceType === "quest") {
    const quest = database.prepare("SELECT status, access_level FROM campaign_quests WHERE id = ? AND campaign_id = ?").get(sourceId, campaignId) as { status: QuestStatus; access_level: QuestAccessLevel } | undefined;
    return Boolean(quest && quest.status !== "draft" && playerCanAccessQuest(sourceId, quest.access_level, playerId));
  }
  if (sourceType === "objective") {
    const quest = database.prepare("SELECT q.id, q.status, q.access_level FROM campaign_quest_objectives o INNER JOIN campaign_quests q ON q.id = o.quest_id WHERE o.id = ? AND q.campaign_id = ?").get(sourceId, campaignId) as { id: string; status: QuestStatus; access_level: QuestAccessLevel } | undefined;
    return Boolean(quest && quest.status !== "draft" && playerCanAccessQuest(quest.id, quest.access_level, playerId));
  }
  if (sourceType === "npc") return playerCanAccessNpc(campaignId, sourceId, playerId);
  if (sourceType === "journal") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_journal_entries WHERE id = ? AND campaign_id = ? AND player_user_id = ?").get(sourceId, campaignId, playerId));
  if (sourceType === "character") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?").get(campaignId, sourceId));
  if (sourceType === "character_entry") {
    const [entryOwner, entryId] = sourceId.split(":", 2);
    if (entryOwner !== playerId) return false;
    const row = database.prepare("SELECT data_json FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?").get(campaignId, playerId) as { data_json: string } | undefined;
    return Boolean(row && parseCharacterSheet(row.data_json)?.entries.some((item) => item.id === entryId));
  }
  if (sourceType === "campaign_note") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_notes WHERE campaign_id = ? AND author_user_id = ?").get(campaignId, playerId));
  return Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_library_files x WHERE x.id = ? AND x.campaign_id = ? AND (x.access_level = 'all' OR (x.access_level = 'selected' AND EXISTS (SELECT 1 FROM campaign_library_file_access a WHERE a.file_id = x.id AND a.player_user_id = ?)))",
  ).get(sourceId, campaignId, playerId));
}

function resolveInvestigationBoardContext(
  campaignId: string,
  account: Account,
  boardTypeValue: unknown,
  ownerValue: unknown,
): { boardType: InvestigationBoardType; ownerPlayerId: string | null } | null {
  if (boardTypeValue !== undefined && boardTypeValue !== "general" && boardTypeValue !== "personal") return null;
  const boardType: InvestigationBoardType = boardTypeValue === "personal" ? "personal" : "general";
  if (boardType === "general") return ownerValue == null || ownerValue === "" ? { boardType, ownerPlayerId: null } : null;
  const ownerPlayerId = account.role === "master"
    ? typeof ownerValue === "string" ? ownerValue : ""
    : account.id;
  if (account.role !== "master" && ownerValue != null && ownerValue !== "" && ownerValue !== account.id) return null;
  return ownerPlayerId && campaignPlayerExists(campaignId, ownerPlayerId) ? { boardType, ownerPlayerId } : null;
}

function canManageInvestigationCard(account: Account, card: { board_type: InvestigationBoardType; owner_player_id: string | null; created_by_user_id: string }): boolean {
  if (account.role === "master") return true;
  if (card.board_type === "personal") return card.owner_player_id === account.id;
  return card.created_by_user_id === account.id;
}

function emitInvestigationUpdate(campaignId: string, ownerId: string): void {
  const members = database.prepare(
    "SELECT user_id FROM campaign_members WHERE campaign_id = ?",
  ).all(campaignId) as Array<{ user_id: string }>;
  const recipients = new Set([ownerId, ...members.map((member) => member.user_id)]);
  for (const userId of recipients) {
    io.to("account:" + userId).emit("campaign:investigation:update", { campaignId });
  }
}

function readInvestigationCardInput(body: unknown): {
  title: string;
  content: string;
  kind: InvestigationCardKind;
  imageAssetId: string | null;
  sourceType: InvestigationSourceType | null;
  sourceId: string | null;
} | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const content = typeof value.content === "string" ? value.content.trim() : "";
  const imageAssetId = value.imageAssetId === null || value.imageAssetId === undefined || value.imageAssetId === ""
    ? null : typeof value.imageAssetId === "string" ? value.imageAssetId : "__invalid__";
  const kind = value.kind;
  const sourceTypes: InvestigationSourceType[] = ["inventory", "shop", "quest", "objective", "npc", "journal", "character", "character_entry", "campaign_note", "library"];
  const sourceType = value.sourceType === null || value.sourceType === undefined || value.sourceType === ""
    ? null : sourceTypes.includes(value.sourceType as InvestigationSourceType) ? value.sourceType as InvestigationSourceType : "__invalid__";
  const sourceId = value.sourceId === null || value.sourceId === undefined || value.sourceId === ""
    ? null : typeof value.sourceId === "string" && value.sourceId.length <= 200 ? value.sourceId : "__invalid__";
  if (title.length < 2 || title.length > 120 || content.length > 10000 || imageAssetId === "__invalid__" ||
      sourceType === "__invalid__" || sourceId === "__invalid__" || Boolean(sourceType) !== Boolean(sourceId) ||
      (kind !== "clue" && kind !== "theory" && kind !== "person" &&
       kind !== "place" && kind !== "event" && kind !== "note")) return null;
  return { title, content, kind, imageAssetId, sourceType, sourceId };
}


app.post("/api/campaigns/:campaignId/investigation/notebooks", requireAuth, (request,response) => {
  const user = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId),user);
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  if (!campaign || user.role !== "player") {response.sendStatus(403); return;}
  if (!name || name.length > 60) {response.sendStatus(400); return;}
  const added = database.prepare("INSERT OR IGNORE INTO personal_notebooks VALUES (?,?,?)").run(campaign.id,user.id,name);
  if (!added.changes) {response.status(409).json({error:"Já existe um quadro com esse nome."});return;}
  emitInvestigationUpdate(campaign.id,campaign.owner_user_id);
  response.status(201).json({name});
});

function notebooks(id:string, owner:string|null) {
  if (!owner) return [];
  return (database.prepare("SELECT name FROM personal_notebooks WHERE campaign_id=? AND owner_id=? ORDER BY name").all(id,owner) as {name:string}[]).map(row=>row.name);
}

app.get("/api/campaigns/:campaignId/investigation", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }

  const board = resolveInvestigationBoardContext(campaign.id, account, request.query.board, request.query.playerId);
  if (!board) {
    response.status(400).json({ error: "Este quadro pessoal não está disponível para esta conta." });
    return;
  }
  const notebook = String(request.query.notebook ?? "");
  const names = notebooks(campaign.id,board.ownerPlayerId);
  if (notebook && !names.includes(notebook)) {response.sendStatus(404);return;}
  const cards = database.prepare(
    "SELECT c.id, c.title, c.content, c.kind, c.image_asset_id, c.board_type, c.owner_player_id, c.source_type, c.source_id, c.x, c.y, c.created_by_user_id, " +
    "u.display_name AS created_by_name, c.created_at, c.updated_at " +
    "FROM campaign_investigation_cards c INNER JOIN users u ON u.id = c.created_by_user_id " +
    "WHERE c.campaign_id = ? AND c.board_type = ? AND ((? IS NULL AND c.owner_player_id IS NULL) OR c.owner_player_id = ?) AND c.notebook = ? ORDER BY c.created_at",
  ).all(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId, notebook) as Array<{
    id: string; title: string; content: string; kind: InvestigationCardKind; image_asset_id: string | null;
    board_type: InvestigationBoardType; owner_player_id: string | null; source_type: InvestigationSourceType | null; source_id: string | null;
    x: number; y: number; created_by_user_id: string; created_by_name: string;
    created_at: string; updated_at: string;
  }>;
  const boardCardIds = new Set(cards.map((card) => card.id));
  const connections = (database.prepare(
    "SELECT c.id, c.source_card_id, c.target_card_id, c.label, c.created_by_user_id, " +
    "u.display_name AS created_by_name, c.created_at " +
    "FROM campaign_investigation_connections c INNER JOIN users u ON u.id = c.created_by_user_id " +
    "WHERE c.campaign_id = ? ORDER BY c.created_at",
  ).all(campaign.id) as Array<{
    id: string; source_card_id: string; target_card_id: string; label: string;
    created_by_user_id: string; created_by_name: string; created_at: string;
  }>).filter((connection) => boardCardIds.has(connection.source_card_id) && boardCardIds.has(connection.target_card_id));

  response.json({
    currentUserId: account.id,
    isMaster: account.role === "master",
    notebooks: names, board: { type: board.boardType, ownerPlayerId: board.ownerPlayerId },
    players: account.role === "master" ? getCampaignQuestPlayers(campaign.id) : [],
    cards: cards.map((card) => {
      const sourceAllowed = !card.source_type || !card.source_id || (board.boardType === "general" && (account.role==="master" || investigationSourceVisibleToPlayer(campaign.id,card.source_type,card.source_id,account.id))) ||
        Boolean(board.ownerPlayerId && investigationSourceVisibleToPlayer(campaign.id, card.source_type, card.source_id, board.ownerPlayerId));
      const source = card.source_type && card.source_id && sourceAllowed
        ? resolveInvestigationSource(campaign.id, card.source_type, card.source_id, board.ownerPlayerId ?? undefined)
        : null;
      return {
        id: card.id,
        title: card.title,
        content: card.content,
        kind: card.kind,
        imageAssetId: sourceAllowed ? card.image_asset_id : null,
        imageUrl: sourceAllowed ? campaignImageUrl(campaign.id, card.image_asset_id) : null,
        boardType: card.board_type,
        ownerPlayerId: card.owner_player_id,
        sourceType: card.source_type,
        sourceId: card.source_id,
        source: source ? { ...source, imageUrl: campaignImageUrl(campaign.id, source.imageAssetId) } : null,
        sourceUnavailable: Boolean(card.source_type && card.source_id && !source),
        x: card.x,
        y: card.y,
        createdById: card.created_by_user_id,
        createdByName: card.created_by_name,
        createdAt: card.created_at,
        updatedAt: card.updated_at,
      };
    }),
    connections: connections.map((connection) => ({
      id: connection.id,
      sourceCardId: connection.source_card_id,
      targetCardId: connection.target_card_id,
      label: connection.label,
      createdById: connection.created_by_user_id,
      createdByName: connection.created_by_name,
      createdAt: connection.created_at,
    })),
  });
});

app.post("/api/campaigns/:campaignId/investigation/cards", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const board = resolveInvestigationBoardContext(campaign.id, account, body.boardType, body.ownerPlayerId);
  if (!board) {
    response.status(400).json({ error: "Selecione um quadro disponível para esta conta." });
    return;
  }
  const input = readInvestigationCardInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título, conteúdo e tipo válidos. O título deve ter de 2 a 120 caracteres." });
    return;
  }
  if (input.imageAssetId && !campaignImageCanAccess(campaign.id, input.imageAssetId, account)) {
    response.status(400).json({ error: "A imagem do cartão não pertence a esta campanha." });
    return;
  }
  if (input.sourceType && input.sourceId) {
    const sourceExists = Boolean(resolveInvestigationSource(campaign.id, input.sourceType, input.sourceId));
    const visibleToBoardOwner = board.ownerPlayerId
      ? investigationSourceVisibleToPlayer(campaign.id, input.sourceType, input.sourceId, board.ownerPlayerId)
      : false;
    const canAttach = account.role === "master"
      ? board.ownerPlayerId ? visibleToBoardOwner : sourceExists
      : investigationSourceVisibleToPlayer(campaign.id, input.sourceType, input.sourceId, account.id);
    if (!sourceExists || !canAttach) {
      response.status(400).json({ error: "Este conteúdo não está disponível para anexar a esse quadro." });
      return;
    }
  }
  const notebook = String(body.notebook ?? "");
  if (notebook && !notebooks(campaign.id, board.ownerPlayerId).includes(notebook)) {response.sendStatus(404);return;}
  const position = database.prepare(
    "SELECT COUNT(*) AS total FROM campaign_investigation_cards WHERE campaign_id = ? AND board_type = ? AND ((? IS NULL AND owner_player_id IS NULL) OR owner_player_id = ?) AND notebook = ?",
  ).get(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId, notebook) as { total: number };
  const index = position.total;
  const x = 48 + (index % 5) * 270;
  const y = 48 + Math.floor(index / 5) * 220;
  const id = randomUUID();
  const now = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_investigation_cards (id, campaign_id, created_by_user_id, title, content, kind, image_asset_id, board_type, owner_player_id, source_type, source_id, x, y, created_at, updated_at, notebook) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, campaign.id, account.id, input.title, input.content, input.kind, input.imageAssetId, board.boardType, board.ownerPlayerId, input.sourceType, input.sourceId, x, y, now, now, notebook);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ ok: true, id });
});

app.patch("/api/campaigns/:campaignId/investigation/cards/:cardId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const cardId = String(request.params.cardId);
  const card = database.prepare(
    "SELECT created_by_user_id, board_type, owner_player_id FROM campaign_investigation_cards WHERE id = ? AND campaign_id = ?",
  ).get(cardId, campaign.id) as { created_by_user_id: string; board_type: InvestigationBoardType; owner_player_id: string | null } | undefined;
  if (!card) {
    response.status(404).json({ error: "Cartão não encontrado." });
    return;
  }
  if (!canManageInvestigationCard(account, card)) {
    response.status(403).json({ error: "Você só pode editar os cartões que criou." });
    return;
  }
  const input = readInvestigationCardInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título, conteúdo e tipo válidos." });
    return;
  }
  if (input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) {
    response.status(400).json({ error: "A imagem do cartão não pertence a esta campanha." });
    return;
  }
  if (input.sourceType && input.sourceId) {
    const sourceExists = Boolean(resolveInvestigationSource(campaign.id, input.sourceType, input.sourceId));
    const sourceVisible = card.owner_player_id
      ? investigationSourceVisibleToPlayer(campaign.id, input.sourceType, input.sourceId, card.owner_player_id)
      : account.role === "master" || investigationSourceVisibleToPlayer(campaign.id, input.sourceType, input.sourceId, account.id);
    if (!sourceExists || !sourceVisible) {
      response.status(400).json({ error: "Este conteúdo não está disponível para anexar a esse quadro." });
      return;
    }
  }
  const now = new Date().toISOString();
  database.prepare(
    "UPDATE campaign_investigation_cards SET title = ?, content = ?, kind = ?, image_asset_id = ?, source_type = ?, source_id = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
  ).run(input.title, input.content, input.kind, input.imageAssetId, input.sourceType, input.sourceId, now, cardId, campaign.id);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.patch("/api/campaigns/:campaignId/investigation/cards/:cardId/position", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const cardId = String(request.params.cardId);
  const card = database.prepare(
    "SELECT created_by_user_id, board_type, owner_player_id FROM campaign_investigation_cards WHERE id = ? AND campaign_id = ?",
  ).get(cardId, campaign.id) as { created_by_user_id: string; board_type: InvestigationBoardType; owner_player_id: string | null } | undefined;
  if (!card) {
    response.status(404).json({ error: "Cartão não encontrado." });
    return;
  }
  if (!canManageInvestigationCard(account, card)) {
    response.status(403).json({ error: "Você não pode mover esse cartão." });
    return;
  }
  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
    ? request.body as Record<string, unknown> : {};
  const x = typeof body.x === "number" && Number.isSafeInteger(body.x) ? body.x : Number.NaN;
  const y = typeof body.y === "number" && Number.isSafeInteger(body.y) ? body.y : Number.NaN;
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    response.status(400).json({ error: "A posição do cartão deve usar coordenadas inteiras válidas." });
    return;
  }
  database.prepare(
    "UPDATE campaign_investigation_cards SET x = ?, y = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
  ).run(x, y, new Date().toISOString(), cardId, campaign.id);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.delete("/api/campaigns/:campaignId/investigation/cards/:cardId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const cardId = String(request.params.cardId);
  const card = database.prepare(
    "SELECT created_by_user_id, board_type, owner_player_id FROM campaign_investigation_cards WHERE id = ? AND campaign_id = ?",
  ).get(cardId, campaign.id) as { created_by_user_id: string; board_type: InvestigationBoardType; owner_player_id: string | null } | undefined;
  if (!card) {
    response.status(404).json({ error: "Cartão não encontrado." });
    return;
  }
  if (!canManageInvestigationCard(account, card)) {
    response.status(403).json({ error: "Você só pode excluir os cartões que criou." });
    return;
  }
  database.prepare("DELETE FROM campaign_investigation_cards WHERE id = ? AND campaign_id = ?").run(cardId, campaign.id);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/investigation/connections", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
    ? request.body as Record<string, unknown> : {};
  const board = resolveInvestigationBoardContext(campaign.id, account, body.boardType, body.ownerPlayerId);
  if (!board) {
    response.status(400).json({ error: "Selecione um quadro disponível para esta conta." });
    return;
  }
  const sourceCardId = typeof body.sourceCardId === "string" ? body.sourceCardId : "";
  const targetCardId = typeof body.targetCardId === "string" ? body.targetCardId : "";
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!sourceCardId || !targetCardId || sourceCardId === targetCardId || label.length > 120) {
    response.status(400).json({ error: "Selecione dois cartões diferentes e use uma relação com até 120 caracteres." });
    return;
  }
  const matchingCards = database.prepare(
    "SELECT id FROM campaign_investigation_cards WHERE campaign_id = ? AND board_type = ? AND ((? IS NULL AND owner_player_id IS NULL) OR owner_player_id = ?) AND id IN (?, ?) AND notebook = ?",
  ).all(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId, sourceCardId, targetCardId, String(body.notebook ?? "")) as Array<{ id: string }>;
  if (matchingCards.length !== 2) {
    response.status(404).json({ error: "Um dos cartões não pertence a esta campanha." });
    return;
  }
  const existing = database.prepare(
    "SELECT 1 AS found FROM campaign_investigation_connections WHERE campaign_id = ? " +
    "AND ((source_card_id = ? AND target_card_id = ?) OR (source_card_id = ? AND target_card_id = ?))",
  ).get(campaign.id, sourceCardId, targetCardId, targetCardId, sourceCardId);
  if (existing) {
    response.status(409).json({ error: "Esses cartões já estão conectados." });
    return;
  }
  const id = randomUUID();
  database.prepare(
    "INSERT INTO campaign_investigation_connections (id, campaign_id, source_card_id, target_card_id, created_by_user_id, label, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, campaign.id, sourceCardId, targetCardId, account.id, label, new Date().toISOString());
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ ok: true, id });
});

app.delete("/api/campaigns/:campaignId/investigation/connections/:connectionId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const connectionId = String(request.params.connectionId);
  const connection = database.prepare(
    "SELECT c.created_by_user_id, s.board_type, s.owner_player_id FROM campaign_investigation_connections c " +
    "INNER JOIN campaign_investigation_cards s ON s.id = c.source_card_id " +
    "INNER JOIN campaign_investigation_cards t ON t.id = c.target_card_id " +
    "WHERE c.id = ? AND c.campaign_id = ? AND s.board_type = t.board_type AND s.owner_player_id IS t.owner_player_id",
  ).get(connectionId, campaign.id) as { created_by_user_id: string; board_type: InvestigationBoardType; owner_player_id: string | null } | undefined;
  if (!connection) {
    response.status(404).json({ error: "Conexão não encontrada." });
    return;
  }
  if (account.role !== "master" && !(connection.board_type === "personal" && connection.owner_player_id === account.id) && connection.created_by_user_id !== account.id) {
    response.status(403).json({ error: "Você só pode remover conexões que criou." });
    return;
  }
  database.prepare("DELETE FROM campaign_investigation_connections WHERE id = ? AND campaign_id = ?").run(connectionId, campaign.id);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

type AuthenticatedSocketData = SocketData & { authTokenHash: string };

io.use((socket, next) => {
const origin = socket.handshake.headers.origin;
if (origin && !originMatchesRequestHost(origin, socket.handshake.headers.host)) {
  next(new Error("ORIGIN_NOT_ALLOWED"));
  return;
}
if (!origin && socket.handshake.headers["sec-fetch-site"] === "cross-site") {
  next(new Error("ORIGIN_NOT_ALLOWED"));
  return;
}
const session = findSessionFromCookie(socket.request.headers.cookie);
if (!session) {
  next(new Error("AUTH_REQUIRED"));
  return;
}
(socket.data as AuthenticatedSocketData).account = session.account;
(socket.data as AuthenticatedSocketData).authTokenHash = session.tokenHash;
next();
});

const lobbyMaps = ["library", "outside", "house", "forest", "chapel"];
type Pose = { x:number; y:number; world:string; dir:string; skin:string; moving:boolean };
type Avatar = Pose & { id:string; name:string };
type LobbyEvents = {
  "lobby:join": (campaignId:string) => void;
  "lobby:leave": () => void;
  "lobby:move": (pose:Pose) => void;
  "lobby:save": (config:unknown) => void;
};
type LobbyUpdates = {
  "lobby:skin": (skin:string) => void;
  "lobby:state": (data:{skin:string; campaignId:string; players:Avatar[]; config:unknown}) => void;
  "lobby:config": (config:unknown) => void;
  "lobby:pose": (pose:Avatar) => void;
  "lobby:left": (id:string) => void;
  "lobby:error": (reason:string) => void;
};

database.exec("CREATE TABLE IF NOT EXISTS campaign_lobbies (campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE, config TEXT NOT NULL)");
const lobbies = new Map<string, Map<string,{socket:SessionSocket; skin:string; pose?:Avatar}>>();
database.exec(`CREATE TABLE IF NOT EXISTS campaign_sprites (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  skin TEXT NOT NULL CHECK (skin IN ('nox','eryndor','traveler')),
  PRIMARY KEY(campaign_id,player_id)
)`);

function lobbySkin(campaignId:string, playerId:string) {
  const row = database.prepare(`SELECT s.skin, u.display_name, u.character_name, c.data_json
    FROM users u LEFT JOIN campaign_sprites s ON s.player_id=u.id AND s.campaign_id=?
    LEFT JOIN campaign_characters c ON c.player_user_id=u.id AND c.campaign_id=?
    WHERE u.id=?`).get(campaignId,campaignId,playerId) as {
      skin:string|null; display_name:string; character_name:string|null; data_json:string|null
    } | undefined;
  if (row?.skin) return row.skin;
  if (row) {
    let initial = "traveler";
    for (const value of [row.display_name, row.character_name, parseCharacterSheet(row.data_json)?.name]) {
      const name = value?.trim().toLowerCase().split(/\s+/)[0];
      if (name === "nox" || /^felipe[0-9]*$/.test(name ?? "")) {initial = "nox"; break;}
      if (name === "eryndor" || /^eryck[0-9]*$/.test(name ?? "")) {initial = "eryndor"; break;}
    }
    return initial;
  }
  return "traveler";
}

app.route("/api/campaigns/:campaignId/sprites/:playerId").all(requireAuth, (req,res) => {
  const account = getAccount(req);
  const campaignId = String(req.params.campaignId), playerId = String(req.params.playerId);
  if (account.role !== "master" || !campaignForQuests(campaignId,account) ||
      !getCampaignQuestPlayers(campaignId).some(p => p.id === playerId)) {
    res.status(403).json({error:"Apenas o mestre pode definir o sprite de um jogador da campanha."});
    return;
  }
  if (req.method === "GET") {
    res.json({skin:lobbySkin(campaignId,playerId)});
    return;
  }
  const skin = req.body?.skin;
  if (req.method !== "PUT" || !["nox","eryndor","traveler"].includes(skin)) {
    res.status(400).json({error:"Escolha um sprite de jogador válido."});
    return;
  }
  database.prepare("INSERT OR REPLACE INTO campaign_sprites(campaign_id,player_id,skin) VALUES (?,?,?)").run(campaignId,playerId,skin);
  const member = lobbies.get(campaignId)?.get(playerId);
  if (member) {
    member.skin = skin;
    member.socket.emit("lobby:skin",skin);
    if (member.pose) {
      member.pose.skin = skin;
      member.socket.to("lobby:"+campaignId).emit("lobby:pose",member.pose);
    }
  }
  res.json({skin});
});

function validLobby(config:unknown) {
  if (!config || typeof config !== "object") return false;
  const data = config as Record<string,Record<string,unknown>>;
  const spawn = data.playerSpawn;
  if (!spawn || !lobbyMaps.includes(String(spawn.map)) || !Number.isFinite(spawn.x) || !Number.isFinite(spawn.y)) return false;
  return lobbyMaps.every(map => ["collisions","occluders","doors","interactionPoints"].every(key=>{
    const list=data[key]?.[map];
    return Array.isArray(list) && list.length<=2000 && list.every(q=> q && typeof q==="object" &&
      (key!=="interactionPoints" || (Number.isFinite(q.x) && Number.isFinite(q.y) && typeof q.name==="string" && q.name.length<200)));
  }));
}
function attachLobby(socket:SessionSocket, account:Account) {
  let current = "", lastMove = 0;
  const leave = () => {
    const members=lobbies.get(current);
    if (members?.get(account.id)?.socket === socket) {
      members.delete(account.id);
      socket.to("lobby:"+current).emit("lobby:left",account.id);
      if (!members.size) lobbies.delete(current);
    }
    if(current) void socket.leave("lobby:"+current);
    current="";
  };
  socket.on("disconnect",leave);
  socket.on("lobby:leave",leave);
  socket.on("lobby:join",id=>{
    if(typeof id!=="string" || !campaignForQuests(id,account)) return socket.emit("lobby:error","Campanha indisponível.");
    leave();
    current=id;
    if(!lobbies.has(id)) lobbies.set(id,new Map());
    const members=lobbies.get(id)!;
    const previous=members.get(account.id);
    if(previous) {
      void previous.socket.leave("lobby:"+id);
      previous.socket.emit("lobby:error","Lobby aberto em outra aba.");
    }
    const skin = account.role==="master" ? "master" : lobbySkin(id,account.id);
    members.set(account.id,{socket,skin,pose:previous?.pose && {...previous.pose,skin}});
    void socket.join("lobby:"+id);
    const row=database.prepare("SELECT config FROM campaign_lobbies WHERE campaign_id=?").get(id) as {config:string}|undefined;
    socket.emit("lobby:state",{campaignId:id,skin,config:row?JSON.parse(row.config):null,
      players:Array.from(members.values()).flatMap(m=>m.pose && m.socket!==socket?[m.pose]:[])});
  });
  socket.on("lobby:move",pose=>{
    const member=lobbies.get(current)?.get(account.id);
    const now=Date.now();
    if(!member || member.socket!==socket || now-lastMove<35 || !pose) return;
    const {world,x,y,dir,skin,moving}=pose;
    if(!lobbyMaps.includes(world)||!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>1280||y<0||y>720||
      !["up","down","left","right"].includes(dir)||(account.role==="master" ? !["traveler","eryndor","nox","master"].includes(skin) : skin!==member.skin)) return;
    lastMove=now;
    member.pose={id:account.id,name:account.characterName||account.name,world,x,y,dir,skin,moving:!!moving};
    socket.to("lobby:"+current).emit("lobby:pose",member.pose);
  });
  socket.on("lobby:save",config=>{
    if(account.role!=="master" || lobbies.get(current)?.get(account.id)?.socket!==socket || !campaignForQuests(current,account) || !validLobby(config))
      return socket.emit("lobby:error","Apenas o mestre pode salvar um mapa válido.");
    const json=JSON.stringify(config);
    if(Buffer.byteLength(json)>700000) return socket.emit("lobby:error","Mapa muito grande.");
    database.prepare("INSERT OR REPLACE INTO campaign_lobbies(campaign_id,config) VALUES (?,?)").run(current,json);
    io.to("lobby:"+current).emit("lobby:config",config);
  });
}

io.on("connection", (socket: SessionSocket) => {
const account = socket.data.account;
attachLobby(socket,account);
const previousTimer = reconnectTimers.get(account.id);
if (previousTimer) {
  clearTimeout(previousTimer);
  reconnectTimers.delete(account.id);
}

const existing = onlineParticipants.get(account.id);
const now = new Date().toISOString();
const participant: OnlineParticipant = existing ?? {
  ...account,
  activity: "idle",
  status: "online",
  connectedAt: now,
  lastActivityAt: now,
  socketIds: new Set<string>(),
  campaignIds: getCampaignIdsForUser(account.id),
  pendingCampaignIds: getPendingCampaignIdsForUser(account.id),
};
participant.status = "online";
participant.lastActivityAt = now;
participant.campaignIds = getCampaignIdsForUser(account.id);
participant.pendingCampaignIds = getPendingCampaignIdsForUser(account.id);
participant.socketIds.add(socket.id);
onlineParticipants.set(account.id, participant);
participantIdBySocketId.set(socket.id, account.id);
socket.join("account:" + account.id);
socket.join("session:" + (socket.data as AuthenticatedSocketData).authTokenHash);
broadcastPresence();

socket.on("activity:update", (activity) => {
  const current = onlineParticipants.get(account.id);
  if (!current || !current.socketIds.has(socket.id) || !isActivity(activity)) return;
  current.activity = activity;
  current.lastActivityAt = new Date().toISOString();
  broadcastPresence();
});

socket.on("campaign:note:update", (payload) => {
  if (account.role !== "player" || !payload || typeof payload.campaignId !== "string" ||
      typeof payload.content !== "string" || payload.content.length > 100000) return;

  const campaign = database.prepare(
    "SELECT id, owner_user_id FROM campaigns WHERE id = ?",
  ).get(payload.campaignId) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) return;
  const membership = database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id);
  if (!membership) return;

  const updatedAt = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_notes (campaign_id, author_user_id, content, updated_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(campaign_id, author_user_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
  ).run(campaign.id, account.id, payload.content, updatedAt);
  database.prepare("UPDATE campaigns SET notes_dirty = 1 WHERE id = ?").run(campaign.id);

  const note: CampaignNote = {
    campaignId: campaign.id,
    authorId: account.id,
    authorName: account.name,
    content: payload.content,
    updatedAt,
  };
  io.to("account:" + campaign.owner_user_id).emit("campaign:note:update", note);
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
});

socket.on("disconnect", () => {
  const mappedAccountId = participantIdBySocketId.get(socket.id);
  if (!mappedAccountId) return;
  participantIdBySocketId.delete(socket.id);

  const current = onlineParticipants.get(mappedAccountId);
  if (!current) return;
  current.socketIds.delete(socket.id);

  if (current.socketIds.size > 0) {
    broadcastPresence();
    return;
  }

  current.status = "reconnecting";
  const previousDisconnectTimer = reconnectTimers.get(mappedAccountId);
  if (previousDisconnectTimer) clearTimeout(previousDisconnectTimer);

  const timer = setTimeout(() => {
    const latest = onlineParticipants.get(mappedAccountId);
    if (latest?.status === "reconnecting" && latest.socketIds.size === 0) {
      onlineParticipants.delete(mappedAccountId);
      reconnectTimers.delete(mappedAccountId);
      broadcastPresence();
    }
  }, RECONNECT_GRACE_PERIOD_MS);
  reconnectTimers.set(mappedAccountId, timer);
  broadcastPresence();
});
});

const campaignsWithAutosave = database.prepare(
  "SELECT id, notes_autosave_minutes FROM campaigns",
).all() as Array<{ id: string; notes_autosave_minutes: number }>;
for (const campaign of campaignsWithAutosave) {
  startCampaignAutosave(campaign.id, campaign.notes_autosave_minutes);
}


const online = process.argv.includes("--online");
const port = Number(process.env.PORT ?? 3001);
const host = online ? "127.0.0.1" : process.env.HOST ?? "0.0.0.0";
let startTunnel: (() => void) | undefined;
if (online) {
  process.env.NODE_ENV = "production";
  process.env.NORDEMVAL_SECURE_COOKIES = "true";
  if (!authentication.getHasMasterAccount()) {
    console.error("Crie a conta do mestre primeiro em modo local com npm.cmd run dev.");
    process.exit(1);
  }
  const { invitedEmails, openTunnel } = await import("./online.js");
  try {
    if (invite) {
      startTunnel = () => openTunnel(port, { code: invite.code });
    } else {
      const emails = await invitedEmails();
      startTunnel = () => openTunnel(port, { emails });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  app.use(express.static(join(projectRoot, "apps/web/dist"), { dotfiles: "deny", redirect: false }));
  httpServer.once("error", (error) => {
    console.error(error.message, "Feche a outra sessão do Nordemval e tente novamente.");
    process.exit(1);
  });
}
httpServer.listen(port, host, () => {
  console.log("Nordemval local server listening on http://" + host + ":" + port);
  console.log("Local data directory: " + dataDirectory);
  startTunnel?.();
});
