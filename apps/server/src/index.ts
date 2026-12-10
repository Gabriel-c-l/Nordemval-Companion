import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import express, { type NextFunction, type Request, type Response } from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Server, type Socket } from "socket.io";

type AccountRole = "master" | "player";
type PresenceStatus = "online" | "reconnecting";
type Activity = "idle" | "reading" | "investigating" | "editing-character" | "managing-inventory" | "browsing-content";
type Account = { id: string; name: string; characterName: string | null; role: AccountRole; createdAt: string };
type AccountRow = {
id: string; display_name: string; character_name: string | null; role: AccountRole; created_at: string;
password_hash?: string; password_salt?: string;
};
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
type ClientToServerEvents = {
  "activity:update": (activity: Activity) => void;
  "campaign:note:update": (payload: { campaignId: string; content: string }) => void;
};
type ServerToClientEvents = {
"presence:update": (participants: PublicParticipant[]) => void;
"campaign:invitation": (invitation: Invitation) => void;
  "campaign:note:update": (note: CampaignNote) => void;
  "campaign:character:update": (payload: { campaignId: string; playerId: string; playerName: string; character: CharacterSheetData; updatedAt: string; levelUpRequested: boolean }) => void;
  "campaign:notes:saved": (payload: { campaignId: string; savedAt: string }) => void;
  "campaign:economy:update": (payload: { campaignId: string; playerId: string }) => void;
  "campaign:library:update": (payload: { campaignId: string; fileId: string; fileName: string }) => void;
  "campaign:journal:update": (payload: { campaignId: string; playerId: string; entryId: string }) => void;
  "campaign:quests:update": (payload: { campaignId: string }) => void;
  "campaign:investigation:update": (payload: { campaignId: string }) => void;
  "campaign:npcs:update": (payload: { campaignId: string }) => void;
  "campaign:deleted": (campaignId: string) => void;
};
type InterServerEvents = Record<string, never>;
type SocketData = { account: Account };
type SessionSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

declare global {
namespace Express {
  interface Request {
    account?: Account;
    authTokenHash?: string;
  }
}
}

const app = express();
const httpServer = createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(httpServer);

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

const AUTH_COOKIE_NAME = "nordemval_session";
const AUTH_SESSION_DAYS = 30;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_MAX_TRACKED_KEYS = 10_000;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function registerFailedLogin(key: string, now: number): void {
  const existing = loginAttempts.get(key);
  if (existing && existing.resetAt > now) {
    existing.count += 1;
    return;
  }
  if (loginAttempts.size >= LOGIN_MAX_TRACKED_KEYS) {
    for (const [trackedKey, attempt] of loginAttempts) {
      if (attempt.resetAt <= now) loginAttempts.delete(trackedKey);
    }
    if (loginAttempts.size >= LOGIN_MAX_TRACKED_KEYS) {
      const oldestKey = loginAttempts.keys().next().value;
      if (oldestKey !== undefined) loginAttempts.delete(oldestKey);
    }
  }
  loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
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

app.use(express.json({ limit: "1mb" }));

function normalizeName(value: string): string {
return value.trim().normalize("NFKC").toLocaleLowerCase("pt-BR");
}

function hashToken(token: string): string {
return createHash("sha256").update(token).digest("hex");
}

function hashPassword(password: string, salt: string): string {
return scryptSync(password, salt, 64).toString("hex");
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
const actual = Buffer.from(hashPassword(password, salt), "hex");
const expected = Buffer.from(expectedHash, "hex");
return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseCookie(cookieHeader: string | undefined, cookieName: string): string | null {
if (!cookieHeader) return null;
for (const item of cookieHeader.split(";")) {
  const separator = item.indexOf("=");
  if (separator < 0) continue;
  if (item.slice(0, separator).trim() === cookieName) return item.slice(separator + 1).trim();
}
return null;
}

function authCookieSecureAttribute(): string {
return process.env.NODE_ENV === "production" && process.env.NORDEMVAL_SECURE_COOKIES === "true" ? "; Secure" : "";
}

function setAuthCookie(response: Response, token: string): void {
const maxAge = AUTH_SESSION_DAYS * 24 * 60 * 60;
response.setHeader("Set-Cookie", AUTH_COOKIE_NAME + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + authCookieSecureAttribute());
}

function clearAuthCookie(response: Response): void {
response.setHeader("Set-Cookie", AUTH_COOKIE_NAME + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" + authCookieSecureAttribute());
}

function toAccount(row: AccountRow): Account {
return { id: row.id, name: row.display_name, characterName: row.character_name, role: row.role, createdAt: row.created_at };
}

function findAccountByToken(token: string): { account: Account; tokenHash: string } | null {
const tokenHash = hashToken(token);
const row = database.prepare(`
  SELECT u.id, u.display_name, u.character_name, u.role, u.created_at, s.expires_at
  FROM auth_sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?
`).get(tokenHash) as ({ id: string; display_name: string; character_name: string | null; role: AccountRole; created_at: string; expires_at: string } | undefined);
if (!row) return null;
if (Date.parse(row.expires_at) <= Date.now()) {
  database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
  return null;
}
return { account: toAccount(row), tokenHash };
}

function createAuthSession(userId: string, response: Response): void {
const token = randomBytes(32).toString("base64url");
const now = new Date();
const expiresAt = new Date(now.getTime() + AUTH_SESSION_DAYS * 24 * 60 * 60 * 1000);
database.prepare("INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
  .run(hashToken(token), userId, expiresAt.toISOString(), now.toISOString());
setAuthCookie(response, token);
}

function requireAuth(request: Request, response: Response, next: NextFunction): void {
const token = parseCookie(request.headers.cookie, AUTH_COOKIE_NAME);
const session = token ? findAccountByToken(token) : null;
if (!session) {
  clearAuthCookie(response);
  response.status(401).json({ error: "Faça login para continuar." });
  return;
}
request.account = session.account;
request.authTokenHash = session.tokenHash;
next();
}

function getAccount(request: Request): Account {
if (!request.account) throw new Error("Authenticated account is missing from the request.");
return request.account;
}

function getHasMasterAccount(): boolean {
const row = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'master'").get() as { count: number };
return row.count > 0;
}

function isAccountRole(value: unknown): value is AccountRole {
return value === "master" || value === "player";
}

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

function campaignToApi(row: { id: string; name: string; created_at: string; owner_name: string }): Campaign {
return { id: row.id, name: row.name, createdAt: row.created_at, ownerName: row.owner_name };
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

app.get("/api/setup", (_request, response) => {
response.setHeader("Cache-Control", "no-store");
const hasMaster = getHasMasterAccount();
response.json({ hasMaster, registrationRole: hasMaster ? "player" : "master" });
});

app.post("/api/auth/register", (request, response) => {
const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
const characterName = typeof request.body?.characterName === "string" ? request.body.characterName.trim() : "";
const password = typeof request.body?.password === "string" ? request.body.password : "";
const role = request.body?.role;

if (name.length < 2 || name.length > 32) {
  response.status(400).json({ error: "O nome deve ter entre 2 e 32 caracteres." });
  return;
}
if (password.length < 8 || password.length > 128) {
  response.status(400).json({ error: "A senha deve ter entre 8 e 128 caracteres." });
  return;
}
if (!isAccountRole(role)) {
  response.status(400).json({ error: "Selecione um tipo de usuário válido." });
  return;
}
if (role === "player" && (characterName.length < 2 || characterName.length > 40)) {
  response.status(400).json({ error: "O nome do personagem deve ter entre 2 e 40 caracteres." });
  return;
}
if (role === "master" && characterName.length > 40) {
  response.status(400).json({ error: "O nome do personagem deve ter até 40 caracteres." });
  return;
}

const hasMaster = getHasMasterAccount();
if (!hasMaster && role !== "master") {
  response.status(409).json({ error: "A primeira conta deste servidor precisa ser a conta do Mestre." });
  return;
}
if (hasMaster && role !== "player") {
  response.status(409).json({ error: "Este servidor já possui uma conta Mestre. Novos cadastros são de jogadores." });
  return;
}

const id = randomUUID();
const salt = randomBytes(16).toString("hex");
const createdAt = new Date().toISOString();
try {
  database.prepare(`
    INSERT INTO users (id, display_name, normalized_name, character_name, role, password_hash, password_salt, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, normalizeName(name), characterName || null, role, hashPassword(password, salt), salt, createdAt);

  const row = database.prepare("SELECT id, display_name, character_name, role, created_at FROM users WHERE id = ?").get(id) as AccountRow;
  createAuthSession(id, response);
  response.status(201).json({ account: toAccount(row) });
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("UNIQUE constraint failed: users.role")) {
    response.status(409).json({ error: "Este servidor já possui uma conta Mestre." });
    return;
  }
  if (message.includes("UNIQUE constraint failed")) {
    response.status(409).json({ error: "Já existe uma conta com esse nome neste servidor." });
    return;
  }
  response.status(500).json({ error: "Não foi possível criar a conta." });
}
});

app.post("/api/auth/login", (request, response) => {
const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
const password = typeof request.body?.password === "string" ? request.body.password : "";
// Match the registration limits before hashing or querying. This also prevents
// oversized credentials from consuming unnecessary CPU and memory.
if (name.length < 2 || name.length > 32 || password.length < 8 || password.length > 128) {
  response.status(400).json({ error: "Informe nome e senha válidos." });
  return;
}

// Rate-limit by remote address and account name to slow password guessing
// without locking the account for every other device on the LAN.
const now = Date.now();
const key = (request.ip || request.socket.remoteAddress || "unknown") + ":" + normalizeName(name);
const current = loginAttempts.get(key);
if (current && current.resetAt <= now) loginAttempts.delete(key);
const active = loginAttempts.get(key);
if (active && active.count >= LOGIN_MAX_ATTEMPTS) {
  response.setHeader("Retry-After", String(Math.max(1, Math.ceil((active.resetAt - now) / 1000))));
  response.status(429).json({ error: "Muitas tentativas. Aguarde alguns minutos e tente novamente." });
  return;
}

const row = database.prepare(`
  SELECT id, display_name, character_name, role, created_at, password_hash, password_salt
  FROM users WHERE normalized_name = ?
`).get(normalizeName(name)) as AccountRow | undefined;

if (!row?.password_hash || !row.password_salt || !verifyPassword(password, row.password_salt, row.password_hash)) {
  registerFailedLogin(key, now);
  response.status(401).json({ error: "Nome ou senha incorretos." });
  return;
}
loginAttempts.delete(key);
response.setHeader("Cache-Control", "no-store");
createAuthSession(row.id, response);
response.json({ account: toAccount(row) });
});

app.get("/api/auth/me", requireAuth, (request, response) => {
response.setHeader("Cache-Control", "no-store");
response.json({ account: getAccount(request) });
});

app.post("/api/auth/logout", requireAuth, (request, response) => {
const tokenHash = request.authTokenHash;
if (tokenHash) database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
// Revoke only sockets authenticated by this session; other devices stay signed in.
if (tokenHash) io.in("session:" + tokenHash).disconnectSockets(true);
clearAuthCookie(response);
response.setHeader("Cache-Control", "no-store");
response.json({ ok: true });
});




function emitEconomyUpdate(campaignId: string, playerId: string, ownerId: string): void {
  const payload = { campaignId, playerId };
  io.to("account:" + playerId).emit("campaign:economy:update", payload);
  io.to("account:" + ownerId).emit("campaign:economy:update", payload);
  emitInvestigationUpdate(campaignId, ownerId);
}

function campaignPlayerExists(campaignId: string, playerId: string): boolean {
  return Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
    "WHERE m.campaign_id = ? AND m.user_id = ? AND u.role = 'player'",
  ).get(campaignId, playerId));
}

function getInventoryForPlayer(campaignId: string, playerId: string): Array<Record<string, unknown>> {
  const rows = database.prepare(
    "SELECT id, name, description, category, image_asset_id, quantity, equipment_slot, created_at FROM campaign_inventory_items " +
    "WHERE campaign_id = ? AND player_user_id = ? ORDER BY name COLLATE NOCASE",
  ).all(campaignId, playerId) as Array<{
    id: string; name: string; description: string; category: string; image_asset_id: string | null; quantity: number; equipment_slot: string | null; created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id, name: row.name, description: row.description, category: row.category,
    imageAssetId: row.image_asset_id, imageUrl: campaignImageUrl(campaignId, row.image_asset_id), quantity: row.quantity, equipmentSlot: row.equipment_slot, createdAt: row.created_at,
  }));
}

function getShopItems(campaignId: string, includeDisabled: boolean): Array<Record<string, unknown>> {
  const rows = database.prepare(
    "SELECT i.id, i.name, i.description, i.category, i.image_asset_id, i.price_cp, i.enabled, i.store_id, s.name AS store_name, s.region AS store_region, s.enabled AS store_enabled, i.created_at FROM campaign_shop_items i LEFT JOIN campaign_stores s ON s.id = i.store_id " +
    "WHERE i.campaign_id = ? " + (includeDisabled ? "" : "AND i.enabled = 1 AND (i.store_id IS NULL OR s.enabled = 1) ") + "ORDER BY s.name COLLATE NOCASE, i.name COLLATE NOCASE",
  ).all(campaignId) as Array<{
    id: string; name: string; description: string; category: string; image_asset_id: string | null; price_cp: number; enabled: number; store_id: string | null; store_name: string | null; store_region: string | null; store_enabled: number | null; created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id, name: row.name, description: row.description, category: row.category,
    imageAssetId: row.image_asset_id, imageUrl: campaignImageUrl(campaignId, row.image_asset_id), priceCp: row.price_cp, enabled: row.enabled === 1, storeId: row.store_id, storeName: row.store_name, storeRegion: row.store_region, storeEnabled: row.store_enabled == null || row.store_enabled === 1, createdAt: row.created_at,
  }));
}

function getCampaignStores(campaignId: string): Array<Record<string, unknown>> {
  return (database.prepare("SELECT id, name, region, enabled, created_at, updated_at FROM campaign_stores WHERE campaign_id = ? ORDER BY name COLLATE NOCASE, region COLLATE NOCASE").all(campaignId) as Array<{ id: string; name: string; region: string; enabled: number; created_at: string; updated_at: string }>).map((store) => ({ id: store.id, name: store.name, region: store.region, enabled: store.enabled === 1, createdAt: store.created_at, updatedAt: store.updated_at }));
}

function getEconomyTransactions(campaignId: string, playerId?: string): Array<Record<string, unknown>> {
  const rows = playerId
    ? database.prepare(
        "SELECT t.id, t.player_user_id, player.display_name AS player_name, actor.display_name AS actor_name, " +
        "t.kind, t.amount_cp, t.description, t.created_at FROM campaign_economy_transactions t " +
        "INNER JOIN users player ON player.id = t.player_user_id INNER JOIN users actor ON actor.id = t.actor_user_id " +
        "WHERE t.campaign_id = ? AND t.player_user_id = ? ORDER BY t.created_at DESC LIMIT 30",
      ).all(campaignId, playerId) as Array<{
        id: string; player_user_id: string; player_name: string; actor_name: string; kind: string; amount_cp: number; description: string; created_at: string;
      }>
    : database.prepare(
        "SELECT t.id, t.player_user_id, player.display_name AS player_name, actor.display_name AS actor_name, " +
        "t.kind, t.amount_cp, t.description, t.created_at FROM campaign_economy_transactions t " +
        "INNER JOIN users player ON player.id = t.player_user_id INNER JOIN users actor ON actor.id = t.actor_user_id " +
        "WHERE t.campaign_id = ? ORDER BY t.created_at DESC LIMIT 50",
      ).all(campaignId) as Array<{
        id: string; player_user_id: string; player_name: string; actor_name: string; kind: string; amount_cp: number; description: string; created_at: string;
      }>;
  return rows.map((row) => ({
    id: row.id, playerId: row.player_user_id, playerName: row.player_name, actorName: row.actor_name,
    kind: row.kind, amountCp: row.amount_cp, description: row.description, createdAt: row.created_at,
  }));
}

app.get("/api/campaigns/:campaignId/economy", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const isMasterOwner = account.role === "master" && campaign.owner_user_id === account.id;
  if (account.role === "master" && !isMasterOwner) {
    response.status(403).json({ error: "Você não administra esta campanha." });
    return;
  }
  if (account.role === "player" && !database.prepare(
    "SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?",
  ).get(campaign.id, account.id)) {
    response.status(403).json({ error: "Você não participa desta campanha." });
    return;
  }

  if (isMasterOwner) {
    const rows = database.prepare(
      "SELECT u.id AS player_id, u.display_name AS player_name FROM campaign_members m " +
      "INNER JOIN users u ON u.id = m.user_id WHERE m.campaign_id = ? AND u.role = 'player' " +
      "ORDER BY u.display_name COLLATE NOCASE",
    ).all(campaign.id) as Array<{ player_id: string; player_name: string }>;
    const now = new Date().toISOString();
    for (const player of rows) {
      database.prepare(
        "INSERT OR IGNORE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, 0, ?)",
      ).run(campaign.id, player.player_id, now);
    }
    response.json({
      players: rows.map((player) => {
        const wallet = database.prepare(
          "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
        ).get(campaign.id, player.player_id) as { balance_cp: number };
        return {
          playerId: player.player_id,
          playerName: player.player_name,
          balanceCp: wallet.balance_cp,
          inventory: getInventoryForPlayer(campaign.id, player.player_id),
        };
      }),
      shopItems: getShopItems(campaign.id, true),
      stores: getCampaignStores(campaign.id),
      transactions: getEconomyTransactions(campaign.id),
    });
    return;
  }

  const now = new Date().toISOString();
  database.prepare(
    "INSERT OR IGNORE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, 0, ?)",
  ).run(campaign.id, account.id, now);
  const wallet = database.prepare(
    "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
  ).get(campaign.id, account.id) as { balance_cp: number };
  response.json({
    currentPlayerId: account.id,
    wallet: { balanceCp: wallet.balance_cp },
    inventory: getInventoryForPlayer(campaign.id, account.id),
    shopItems: getShopItems(campaign.id, false),
    stores: getCampaignStores(campaign.id).filter((store) => store.enabled === true),
    transactions: getEconomyTransactions(campaign.id, account.id),
  });
});

app.post("/api/campaigns/:campaignId/economy/stores", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?").get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (account.role !== "master" || !campaign || campaign.owner_user_id !== account.id) { response.status(403).json({ error: "Somente o Mestre desta campanha pode preparar lojas." }); return; }
  const name = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 80) : "";
  const region = typeof request.body?.region === "string" ? request.body.region.trim().slice(0, 100) : "";
  if (name.length < 2 || region.length < 2) { response.status(400).json({ error: "Informe o nome da loja e a região." }); return; }
  const id = randomUUID(); const now = new Date().toISOString();
  try { database.prepare("INSERT INTO campaign_stores (id, campaign_id, name, region, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)").run(id, campaign.id, name, region, now, now); }
  catch { response.status(409).json({ error: "Já existe uma loja com esse nome nesta região." }); return; }
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ id });
});

app.patch("/api/campaigns/:campaignId/economy/stores/:storeId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?").get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (account.role !== "master" || !campaign || campaign.owner_user_id !== account.id) { response.status(403).json({ error: "Somente o Mestre desta campanha pode liberar lojas." }); return; }
  if (typeof request.body?.enabled !== "boolean") { response.status(400).json({ error: "Informe se a loja deve ficar aberta." }); return; }
  const storeId = String(request.params.storeId); const now = new Date().toISOString();
  const result = database.prepare("UPDATE campaign_stores SET enabled = ?, updated_at = ? WHERE id = ? AND campaign_id = ?").run(request.body.enabled ? 1 : 0, now, storeId, campaign.id);
  if (!result.changes) { response.status(404).json({ error: "Loja não encontrada." }); return; }
  emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  const members = database.prepare("SELECT user_id FROM campaign_members WHERE campaign_id = ?").all(campaign.id) as Array<{ user_id: string }>;
  for (const member of members) io.to("account:" + member.user_id).emit("campaign:economy:update", { campaignId: campaign.id, playerId: "" });
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/economy/players/:playerId/wallet", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode alterar as carteiras." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const playerId = String(request.params.playerId);
  if (!campaignPlayerExists(campaign.id, playerId)) {
    response.status(404).json({ error: "Jogador não encontrado nesta campanha." });
    return;
  }
  const operation = request.body?.operation;
  const currency = request.body?.currency;
  const amount = request.body?.amount;
  const currencyValues: Record<string, number> = { cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000 };
  if ((operation !== "add" && operation !== "remove") || typeof currency !== "string" ||
      !(currency in currencyValues) || typeof amount !== "number" || !Number.isInteger(amount) ||
      amount < 1 || amount > 99999999) {
    response.status(400).json({ error: "Informe uma operação, moeda e quantidade válidas." });
    return;
  }
  const changeCp = amount * currencyValues[currency];
  if (!Number.isSafeInteger(changeCp)) {
    response.status(400).json({ error: "O valor informado é muito alto." });
    return;
  }
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      "INSERT OR IGNORE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, 0, ?)",
    ).run(campaign.id, playerId, now);
    const wallet = database.prepare(
      "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaign.id, playerId) as { balance_cp: number };
    if (operation === "remove" && wallet.balance_cp < changeCp) {
      database.exec("ROLLBACK");
      response.status(409).json({ error: "O jogador não possui moedas suficientes para essa remoção." });
      return;
    }
    const newBalance = operation === "add" ? wallet.balance_cp + changeCp : wallet.balance_cp - changeCp;
    database.prepare(
      "UPDATE campaign_wallets SET balance_cp = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
    ).run(newBalance, now, campaign.id, playerId);
    const sign = operation === "add" ? "+" : "−";
    database.prepare(
      "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(randomUUID(), campaign.id, playerId, account.id, operation === "add" ? "credit" : "debit",
      operation === "add" ? changeCp : -changeCp,
      "Carteira: " + sign + " " + amount + " " + currency.toUpperCase(), now);
    database.exec("COMMIT");
    emitEconomyUpdate(campaign.id, playerId, campaign.owner_user_id);
    response.json({ ok: true, balanceCp: newBalance });
  } catch (error) {
    database.exec("ROLLBACK");
    response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível atualizar a carteira." });
  }
});

app.post("/api/campaigns/:campaignId/economy/players/:playerId/inventory", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode enviar itens aos jogadores." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const playerId = String(request.params.playerId);
  if (!campaignPlayerExists(campaign.id, playerId)) {
    response.status(404).json({ error: "Jogador não encontrado nesta campanha." });
    return;
  }
  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 1000) : "";
  const categories = ["equipment", "weapon", "armor", "consumable", "treasure", "quest", "other"];
  const category = typeof body.category === "string" && categories.includes(body.category) ? body.category : "other";
  const imageAssetId = typeof body.imageAssetId === "string" && body.imageAssetId ? body.imageAssetId : null;
  const quantity = body.quantity;
  if (!name || (body.imageAssetId != null && typeof body.imageAssetId !== "string") || (imageAssetId && !campaignImageExists(campaign.id, imageAssetId)) || typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
    response.status(400).json({ error: "Informe o nome do item e uma quantidade válida." });
    return;
  }
  const now = new Date().toISOString();
  const itemId = randomUUID();
  database.prepare(
    "INSERT INTO campaign_inventory_items (id, campaign_id, player_user_id, source_shop_item_id, name, description, category, image_asset_id, quantity, created_at, updated_at) " +
    "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
  ).run(itemId, campaign.id, playerId, name, description, category, imageAssetId, quantity, now, now);
  database.prepare(
    "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
    "VALUES (?, ?, ?, ?, 'grant', 0, ?, ?)",
  ).run(randomUUID(), campaign.id, playerId, account.id, "Item enviado: " + name + " ×" + quantity, now);
  emitEconomyUpdate(campaign.id, playerId, campaign.owner_user_id);
  response.status(201).json({ ok: true, itemId });
});

app.delete("/api/campaigns/:campaignId/economy/players/:playerId/inventory/:itemId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode remover itens do inventário." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const playerId = String(request.params.playerId);
  const itemId = String(request.params.itemId);
  if (!campaignPlayerExists(campaign.id, playerId)) {
    response.status(404).json({ error: "Jogador não encontrado nesta campanha." });
    return;
  }
  const item = database.prepare(
    "SELECT name, quantity FROM campaign_inventory_items WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
  ).get(itemId, campaign.id, playerId) as { name: string; quantity: number } | undefined;
  if (!item) {
    response.status(404).json({ error: "Item não encontrado no inventário deste jogador." });
    return;
  }
  database.prepare("DELETE FROM campaign_inventory_items WHERE id = ?").run(itemId);
  database.prepare(
    "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
    "VALUES (?, ?, ?, ?, 'revoke', 0, ?, ?)",
  ).run(randomUUID(), campaign.id, playerId, account.id, "Item removido: " + item.name + " ×" + item.quantity, new Date().toISOString());
  emitEconomyUpdate(campaign.id, playerId, campaign.owner_user_id);
  response.json({ ok: true });
});

app.patch("/api/campaigns/:campaignId/economy/players/:playerId/inventory/:itemId/equip", requireAuth, (request, response) => {
  const account = getAccount(request); const campaignId = String(request.params.campaignId); const playerId = String(request.params.playerId);
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?").get(campaignId) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || (account.role !== "master" && account.id !== playerId)) { response.status(403).json({ error: "Somente o dono da mochila pode equipar os próprios itens." }); return; }
  if (account.role === "master" && campaign.owner_user_id !== account.id) { response.status(404).json({ error: "Campanha não encontrada." }); return; }
  if (!campaignPlayerExists(campaignId, playerId)) { response.status(404).json({ error: "Jogador não encontrado nesta campanha." }); return; }
  const slot = request.body?.slot === null || request.body?.slot === "" ? null : request.body?.slot;
  const slots = ["head", "body", "hands", "feet", "main_hand", "off_hand", "accessory"];
  if (slot !== null && (typeof slot !== "string" || !slots.includes(slot))) { response.status(400).json({ error: "Escolha um espaço válido de equipamento." }); return; }
  const itemId = String(request.params.itemId);
  const item = database.prepare("SELECT id, name, category FROM campaign_inventory_items WHERE id = ? AND campaign_id = ? AND player_user_id = ?").get(itemId, campaignId, playerId) as { id: string; name: string; category: string } | undefined;
  if (!item) { response.status(404).json({ error: "Item não encontrado na mochila." }); return; }
  if (slot && !["equipment", "weapon", "armor"].includes(item.category)) { response.status(400).json({ error: "Somente equipamentos, armas e armaduras podem ser equipados." }); return; }
  const now = new Date().toISOString();
  if (slot) database.prepare("UPDATE campaign_inventory_items SET equipment_slot = NULL, updated_at = ? WHERE campaign_id = ? AND player_user_id = ? AND equipment_slot = ?").run(now, campaignId, playerId, slot);
  database.prepare("UPDATE campaign_inventory_items SET equipment_slot = ?, updated_at = ? WHERE id = ? AND campaign_id = ? AND player_user_id = ?").run(slot, now, itemId, campaignId, playerId);
  database.prepare("INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) VALUES (?, ?, ?, ?, 'equipment', 0, ?, ?)").run(randomUUID(), campaignId, playerId, account.id, slot ? "Equipado: " + item.name : "Guardado: " + item.name, now);
  emitEconomyUpdate(campaignId, playerId, campaign.owner_user_id);
  response.json({ ok: true, equipmentSlot: slot });
});

app.post("/api/campaigns/:campaignId/economy/shop", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode administrar a loja." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 1000) : "";
  const categories = ["equipment", "weapon", "armor", "consumable", "treasure", "quest", "other"];
  const category = typeof body.category === "string" && categories.includes(body.category) ? body.category : "other";
  const imageAssetId = typeof body.imageAssetId === "string" && body.imageAssetId ? body.imageAssetId : null;
  const storeId = typeof body.storeId === "string" && body.storeId ? body.storeId : null;
  const priceGp = body.priceGp;
  if (!name || (storeId && !database.prepare("SELECT id FROM campaign_stores WHERE id = ? AND campaign_id = ?").get(storeId, campaign.id)) || (body.imageAssetId != null && typeof body.imageAssetId !== "string") || (imageAssetId && !campaignImageExists(campaign.id, imageAssetId)) || typeof priceGp !== "number" || !Number.isFinite(priceGp) || priceGp <= 0 || priceGp > 1000000) {
    response.status(400).json({ error: "Informe um nome e um preço válido em PO." });
    return;
  }
  const priceCp = Math.round(priceGp * 100);
  if (priceCp < 1 || priceCp > 100000000) {
    response.status(400).json({ error: "O preço informado está fora do limite permitido." });
    return;
  }
  const now = new Date().toISOString();
  const id = randomUUID();
  database.prepare(
    "INSERT INTO campaign_shop_items (id, campaign_id, name, description, category, image_asset_id, price_cp, enabled, created_by_user_id, store_id, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
  ).run(id, campaign.id, name, description, category, imageAssetId, priceCp, account.id, storeId, now, now);
  response.status(201).json({ ok: true, id });
});

app.patch("/api/campaigns/:campaignId/economy/shop/:itemId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode administrar a loja." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign || campaign.owner_user_id !== account.id) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  if (typeof request.body?.enabled !== "boolean") {
    response.status(400).json({ error: "Informe se o item ficará disponível na loja." });
    return;
  }
  const itemId = String(request.params.itemId);
  const result = database.prepare(
    "UPDATE campaign_shop_items SET enabled = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
  ).run(request.body.enabled ? 1 : 0, new Date().toISOString(), itemId, campaign.id);
  if (result.changes === 0) {
    response.status(404).json({ error: "Item não encontrado nesta loja." });
    return;
  }
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/economy/shop/:itemId/purchase", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem comprar itens." });
    return;
  }
  const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
    .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  if (!database.prepare("SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?")
    .get(campaign.id, account.id)) {
    response.status(403).json({ error: "Você não participa desta campanha." });
    return;
  }
  const quantity = request.body?.quantity;
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    response.status(400).json({ error: "A quantidade precisa estar entre 1 e 99." });
    return;
  }
  const itemId = String(request.params.itemId);
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    const item = database.prepare(
      "SELECT i.id, i.name, i.description, i.category, i.image_asset_id, i.price_cp FROM campaign_shop_items i LEFT JOIN campaign_stores s ON s.id = i.store_id WHERE i.id = ? AND i.campaign_id = ? AND i.enabled = 1 AND (i.store_id IS NULL OR s.enabled = 1)",
    ).get(itemId, campaign.id) as { id: string; name: string; description: string; category: string; image_asset_id: string | null; price_cp: number } | undefined;
    if (!item) {
      database.exec("ROLLBACK");
      response.status(404).json({ error: "Este item não está disponível para compra." });
      return;
    }
    const totalPrice = item.price_cp * quantity;
    if (!Number.isSafeInteger(totalPrice)) {
      database.exec("ROLLBACK");
      response.status(400).json({ error: "O valor total da compra é muito alto." });
      return;
    }
    database.prepare(
      "INSERT OR IGNORE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, 0, ?)",
    ).run(campaign.id, account.id, now);
    const wallet = database.prepare(
      "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaign.id, account.id) as { balance_cp: number };
    if (wallet.balance_cp < totalPrice) {
      database.exec("ROLLBACK");
      response.status(409).json({ error: "Moedas insuficientes. Seu saldo é " + wallet.balance_cp + " PC." });
      return;
    }
    const newBalance = wallet.balance_cp - totalPrice;
    database.prepare(
      "UPDATE campaign_wallets SET balance_cp = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
    ).run(newBalance, now, campaign.id, account.id);
    const existing = database.prepare(
      "SELECT id, quantity FROM campaign_inventory_items WHERE campaign_id = ? AND player_user_id = ? AND source_shop_item_id = ?",
    ).get(campaign.id, account.id, item.id) as { id: string; quantity: number } | undefined;
    if (existing) {
      database.prepare(
        "UPDATE campaign_inventory_items SET quantity = ?, image_asset_id = ?, updated_at = ? WHERE id = ?",
      ).run(existing.quantity + quantity, item.image_asset_id, now, existing.id);
    } else {
      database.prepare(
        "INSERT INTO campaign_inventory_items (id, campaign_id, player_user_id, source_shop_item_id, name, description, category, image_asset_id, quantity, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(randomUUID(), campaign.id, account.id, item.id, item.name, item.description, item.category, item.image_asset_id, quantity, now, now);
    }
    database.prepare(
      "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
      "VALUES (?, ?, ?, ?, 'purchase', ?, ?, ?)",
    ).run(randomUUID(), campaign.id, account.id, account.id, -totalPrice, "Compra: " + item.name + " ×" + quantity, now);
    database.exec("COMMIT");
    emitEconomyUpdate(campaign.id, account.id, campaign.owner_user_id);
    response.json({ ok: true, balanceCp: newBalance, totalPriceCp: totalPrice });
  } catch (error) {
    database.exec("ROLLBACK");
    response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível concluir a compra." });
  }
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

app.get("/api/campaigns/:campaignId/images/:imageId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForImages(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Imagem não encontrada ou sem acesso." });
    return;
  }
  const image = database.prepare(
    "SELECT stored_name, mime_type FROM campaign_assets WHERE id = ? AND campaign_id = ?",
  ).get(String(request.params.imageId), campaign.id) as { stored_name: string; mime_type: string } | undefined;
  if (!image) {
    response.status(404).json({ error: "Imagem não encontrada." });
    return;
  }
  const imagePath = join(getCampaignFolderPath(campaign), "assets", "images", image.stored_name);
  try {
    response.setHeader("Content-Type", image.mime_type);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "private, max-age=3600");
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
    ).get(file.id, account.id))) || Boolean(database.prepare(
      "SELECT 1 AS found FROM campaign_investigation_cards c WHERE c.campaign_id = ? AND c.source_type = 'library' AND c.source_id = ? AND c.board_type = 'general'",
    ).get(campaign.id, file.id));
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



type QuestStatus = "draft" | "active" | "completed" | "archived";
type QuestAccessLevel = "all" | "selected";
type QuestObjectiveStatus = "pending" | "in_progress" | "completed";

type QuestRow = {
  id: string;
  campaign_id: string;
  title: string;
  description: string;
  image_asset_id: string | null;
  npc_id: string | null;
  npc_name: string | null;
  status: QuestStatus;
  access_level: QuestAccessLevel;
  created_at: string;
  updated_at: string;
};

type QuestObjectiveRow = {
  id: string;
  quest_id: string;
  title: string;
  description: string;
  image_asset_id: string | null;
  assigned_player_id: string | null;
  assigned_player_name: string | null;
  status: QuestObjectiveStatus;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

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

function emitNpcUpdate(campaignId: string, ownerId: string): void {
  const recipients = new Set([
    ownerId,
    ...(database.prepare("SELECT user_id FROM campaign_members WHERE campaign_id = ?")
      .all(campaignId) as Array<{ user_id: string }>).map((member) => member.user_id),
  ]);
  for (const userId of recipients) io.to("account:" + userId).emit("campaign:npcs:update", { campaignId });
  emitInvestigationUpdate(campaignId, ownerId);
}

type StoryLinkType = "quest" | "npc" | "library" | "investigation";
const storyLinkLabels: Record<StoryLinkType, string> = { quest: "Missão", npc: "Personagem", library: "Arquivo", investigation: "Pista" };

function getStoryLinkTitle(campaignId: string, type: StoryLinkType, id: string): string | null {
  const queries: Record<StoryLinkType, string> = {
    quest: "SELECT title AS title FROM campaign_quests WHERE id = ? AND campaign_id = ?",
    npc: "SELECT name AS title FROM campaign_npcs WHERE id = ? AND campaign_id = ?",
    library: "SELECT original_name AS title FROM campaign_library_files WHERE id = ? AND campaign_id = ?",
    investigation: "SELECT title AS title FROM campaign_investigation_cards WHERE id = ? AND campaign_id = ?",
  };
  const row = database.prepare(queries[type]).get(id, campaignId) as { title: string } | undefined;
  return row?.title ?? null;
}

function storyCampaign(campaignId: string, account: Account): { id: string } | null {
  if (account.role !== "master") return null;
  return database.prepare("SELECT id FROM campaigns WHERE id = ? AND owner_user_id = ?").get(campaignId, account.id) as { id: string } | undefined ?? null;
}

app.get("/api/campaigns/:campaignId/planning", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaignId = String(request.params.campaignId);
  if (!storyCampaign(campaignId, account)) { response.status(404).json({ error: "Área de planejamento disponível apenas ao Mestre desta campanha." }); return; }
  const arcs = (database.prepare("SELECT id, title, description, status, private_notes, created_at, updated_at FROM campaign_story_arcs WHERE campaign_id = ? ORDER BY updated_at DESC").all(campaignId) as Array<{ id: string; title: string; description: string; status: string; private_notes: string; created_at: string; updated_at: string }>).map((arc) => ({
    id: arc.id, title: arc.title, description: arc.description, status: arc.status, privateNotes: arc.private_notes, createdAt: arc.created_at, updatedAt: arc.updated_at,
    links: (database.prepare("SELECT source_type, source_id, created_at FROM campaign_story_links WHERE arc_id = ? ORDER BY created_at").all(arc.id) as Array<{ source_type: StoryLinkType; source_id: string; created_at: string }>).flatMap((link) => {
      const title = getStoryLinkTitle(campaignId, link.source_type, link.source_id);
      return title ? [{ type: link.source_type, id: link.source_id, title, label: storyLinkLabels[link.source_type] }] : [];
    }),
  }));
  const sessions = database.prepare("SELECT id, arc_id, title, scheduled_at, agenda, private_notes, summary, next_steps, created_at, updated_at FROM campaign_session_plans WHERE campaign_id = ? ORDER BY scheduled_at IS NULL, scheduled_at DESC, updated_at DESC").all(campaignId) as Array<{ id: string; arc_id: string | null; title: string; scheduled_at: string | null; agenda: string; private_notes: string; summary: string; next_steps: string; created_at: string; updated_at: string }>;
  const sources = [
    ...(database.prepare("SELECT id, title, 'quest' AS type FROM campaign_quests WHERE campaign_id = ? ORDER BY title").all(campaignId) as Array<{ id: string; title: string; type: StoryLinkType }>),
    ...(database.prepare("SELECT id, name AS title, 'npc' AS type FROM campaign_npcs WHERE campaign_id = ? ORDER BY name").all(campaignId) as Array<{ id: string; title: string; type: StoryLinkType }>),
    ...(database.prepare("SELECT id, original_name AS title, 'library' AS type FROM campaign_library_files WHERE campaign_id = ? ORDER BY original_name").all(campaignId) as Array<{ id: string; title: string; type: StoryLinkType }>),
    ...(database.prepare("SELECT id, title, 'investigation' AS type FROM campaign_investigation_cards WHERE campaign_id = ? AND board_type = 'general' ORDER BY title").all(campaignId) as Array<{ id: string; title: string; type: StoryLinkType }>),
  ];
  response.json({ arcs, sessions: sessions.map((item) => ({ id: item.id, arcId: item.arc_id, title: item.title, scheduledAt: item.scheduled_at, agenda: item.agenda, privateNotes: item.private_notes, summary: item.summary, nextSteps: item.next_steps, createdAt: item.created_at, updatedAt: item.updated_at })), sources });
});

app.post("/api/campaigns/:campaignId/planning/arcs", requireAuth, (request, response) => {
  const account = getAccount(request); const campaignId = String(request.params.campaignId);
  if (!storyCampaign(campaignId, account)) { response.status(404).json({ error: "Campanha não encontrada ou sem permissão." }); return; }
  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
  if (title.length < 2) { response.status(400).json({ error: "O arco precisa de um título com pelo menos 2 caracteres." }); return; }
  const description = typeof body.description === "string" ? body.description.slice(0, 10000) : "";
  const status = ["idea", "preparing", "active", "paused", "completed"].includes(String(body.status)) ? String(body.status) : "idea";
  const privateNotes = typeof body.privateNotes === "string" ? body.privateNotes.slice(0, 50000) : "";
  const links = Array.isArray(body.links) ? body.links as Array<Record<string, unknown>> : [];
  const id = typeof body.id === "string" && database.prepare("SELECT id FROM campaign_story_arcs WHERE id = ? AND campaign_id = ?").get(body.id, campaignId) ? body.id : randomUUID();
  const now = new Date().toISOString();
  database.prepare("INSERT INTO campaign_story_arcs (id, campaign_id, title, description, status, private_notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, description = excluded.description, status = excluded.status, private_notes = excluded.private_notes, updated_at = excluded.updated_at").run(id, campaignId, title, description, status, privateNotes, now, now);
  database.prepare("DELETE FROM campaign_story_links WHERE arc_id = ?").run(id);
  const insertLink = database.prepare("INSERT OR IGNORE INTO campaign_story_links (arc_id, source_type, source_id, created_at) VALUES (?, ?, ?, ?)");
  for (const link of links.slice(0, 100)) {
    const type = link.type as StoryLinkType; const sourceId = typeof link.id === "string" ? link.id : "";
    if (["quest", "npc", "library", "investigation"].includes(type) && sourceId && getStoryLinkTitle(campaignId, type, sourceId)) insertLink.run(id, type, sourceId, now);
  }
  response.status(201).json({ id });
});

app.delete("/api/campaigns/:campaignId/planning/arcs/:arcId", requireAuth, (request, response) => {
  const account = getAccount(request); const campaignId = String(request.params.campaignId);
  if (!storyCampaign(campaignId, account)) { response.status(404).json({ error: "Campanha não encontrada ou sem permissão." }); return; }
  database.prepare("DELETE FROM campaign_story_arcs WHERE id = ? AND campaign_id = ?").run(String(request.params.arcId), campaignId);
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/planning/sessions", requireAuth, (request, response) => {
  const account = getAccount(request); const campaignId = String(request.params.campaignId);
  if (!storyCampaign(campaignId, account)) { response.status(404).json({ error: "Campanha não encontrada ou sem permissão." }); return; }
  const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
  if (title.length < 2) { response.status(400).json({ error: "A sessão precisa de um título com pelo menos 2 caracteres." }); return; }
  const id = typeof body.id === "string" && database.prepare("SELECT id FROM campaign_session_plans WHERE id = ? AND campaign_id = ?").get(body.id, campaignId) ? body.id : randomUUID();
  const arcId = typeof body.arcId === "string" && database.prepare("SELECT id FROM campaign_story_arcs WHERE id = ? AND campaign_id = ?").get(body.arcId, campaignId) ? body.arcId : null;
  const scheduledAt = typeof body.scheduledAt === "string" && body.scheduledAt.length <= 40 ? body.scheduledAt : null;
  const field = (name: string, max: number) => typeof body[name] === "string" ? (body[name] as string).slice(0, max) : "";
  const now = new Date().toISOString();
  database.prepare("INSERT INTO campaign_session_plans (id, campaign_id, arc_id, title, scheduled_at, agenda, private_notes, summary, next_steps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET arc_id = excluded.arc_id, title = excluded.title, scheduled_at = excluded.scheduled_at, agenda = excluded.agenda, private_notes = excluded.private_notes, summary = excluded.summary, next_steps = excluded.next_steps, updated_at = excluded.updated_at").run(id, campaignId, arcId, title, scheduledAt, field("agenda", 30000), field("privateNotes", 30000), field("summary", 30000), field("nextSteps", 30000), now, now);
  response.status(201).json({ id });
});

app.delete("/api/campaigns/:campaignId/planning/sessions/:sessionId", requireAuth, (request, response) => {
  const account = getAccount(request); const campaignId = String(request.params.campaignId);
  if (!storyCampaign(campaignId, account)) { response.status(404).json({ error: "Campanha não encontrada ou sem permissão." }); return; }
  database.prepare("DELETE FROM campaign_session_plans WHERE id = ? AND campaign_id = ?").run(String(request.params.sessionId), campaignId);
  response.json({ ok: true });
});

app.get("/api/campaigns/:campaignId/npcs", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const rows = database.prepare(
    "SELECT id, name, description, image_asset_id, access_level, created_at, updated_at FROM campaign_npcs " +
    "WHERE campaign_id = ? ORDER BY name COLLATE NOCASE",
  ).all(campaign.id) as Array<{ id: string; name: string; description: string; image_asset_id: string | null; access_level: "all" | "selected"; created_at: string; updated_at: string }>;
  const visibleRows = account.role === "master" ? rows : rows.filter((npc) => playerCanAccessNpc(campaign.id, npc.id, account.id));
  const noteRows = account.role === "master"
    ? database.prepare(
        "SELECT n.npc_id, n.player_user_id, u.display_name, n.content, n.updated_at FROM campaign_npc_notes n " +
        "INNER JOIN users u ON u.id = n.player_user_id INNER JOIN campaign_npcs c ON c.id = n.npc_id " +
        "WHERE c.campaign_id = ? ORDER BY u.display_name COLLATE NOCASE",
      ).all(campaign.id) as Array<{ npc_id: string; player_user_id: string; display_name: string; content: string; updated_at: string }>
    : database.prepare(
        "SELECT npc_id, player_user_id, '' AS display_name, content, updated_at FROM campaign_npc_notes " +
        "WHERE player_user_id = ? AND npc_id IN (SELECT id FROM campaign_npcs WHERE campaign_id = ?)",
      ).all(account.id, campaign.id) as Array<{ npc_id: string; player_user_id: string; display_name: string; content: string; updated_at: string }>;
  const notesByNpc = new Map<string, Array<{ playerId: string; playerName: string; content: string; updatedAt: string }>>();
  for (const note of noteRows) {
    const list = notesByNpc.get(note.npc_id) ?? [];
    list.push({ playerId: note.player_user_id, playerName: note.display_name, content: note.content, updatedAt: note.updated_at });
    notesByNpc.set(note.npc_id, list);
  }
  response.json({
    npcs: visibleRows.map((npc) => ({
      id: npc.id, name: npc.name, description: npc.description, imageAssetId: npc.image_asset_id,
      imageUrl: campaignImageUrl(campaign.id, npc.image_asset_id), createdAt: npc.created_at, updatedAt: npc.updated_at,
      accessLevel: npc.access_level,
      accessPlayerIds: account.role === "master"
        ? (database.prepare("SELECT player_user_id FROM campaign_npc_access WHERE npc_id = ?").all(npc.id) as Array<{ player_user_id: string }>).map((entry) => entry.player_user_id)
        : [],
      notes: notesByNpc.get(npc.id) ?? [],
    })),
    players: account.role === "master" ? getCampaignQuestPlayers(campaign.id) : [],
  });
});

app.post("/api/campaigns/:campaignId/npcs", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode cadastrar personagens conhecidos." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const name = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 100) : "";
  const description = typeof request.body?.description === "string" ? request.body.description.trim().slice(0, 5000) : "";
  const accessLevel = request.body?.accessLevel === "selected" ? "selected" : request.body?.accessLevel === "all" || request.body?.accessLevel === undefined ? "all" : null;
  const playerIds = Array.isArray(request.body?.playerIds) && request.body.playerIds.every((id: unknown) => typeof id === "string")
    ? [...new Set(request.body.playerIds as string[])] : [];
  const rawImageAssetId = request.body?.imageAssetId;
  const imageAssetId = typeof rawImageAssetId === "string" && rawImageAssetId ? rawImageAssetId : null;
  if (!name || !accessLevel || (accessLevel === "selected" && playerIds.length === 0) ||
      (accessLevel === "selected" && !questPlayerIdsAreValid(campaign.id, playerIds)) ||
      (rawImageAssetId != null && typeof rawImageAssetId !== "string") || (imageAssetId && !campaignImageExists(campaign.id, imageAssetId))) {
    response.status(400).json({ error: "Informe o nome do personagem e uma imagem válida." });
    return;
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      "INSERT INTO campaign_npcs (id, campaign_id, name, description, image_asset_id, access_level, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, campaign.id, name, description, imageAssetId, accessLevel, account.id, now, now);
    if (accessLevel === "selected") {
      const insertAccess = database.prepare("INSERT INTO campaign_npc_access (npc_id, player_user_id) VALUES (?, ?)");
      for (const playerId of playerIds) insertAccess.run(id, playerId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  emitNpcUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ id });
});

app.patch("/api/campaigns/:campaignId/npcs/:npcId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode editar personagens conhecidos." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const name = typeof request.body?.name === "string" ? request.body.name.trim().slice(0, 100) : "";
  const description = typeof request.body?.description === "string" ? request.body.description.trim().slice(0, 5000) : "";
  const accessLevel = request.body?.accessLevel === "selected" ? "selected" : request.body?.accessLevel === "all" || request.body?.accessLevel === undefined ? "all" : null;
  const playerIds = Array.isArray(request.body?.playerIds) && request.body.playerIds.every((id: unknown) => typeof id === "string")
    ? [...new Set(request.body.playerIds as string[])] : [];
  const rawImageAssetId = request.body?.imageAssetId;
  const imageAssetId = typeof rawImageAssetId === "string" && rawImageAssetId ? rawImageAssetId : null;
  if (!name || !accessLevel || (accessLevel === "selected" && playerIds.length === 0) ||
      (accessLevel === "selected" && !questPlayerIdsAreValid(campaign.id, playerIds)) ||
      (rawImageAssetId != null && typeof rawImageAssetId !== "string") || (imageAssetId && !campaignImageExists(campaign.id, imageAssetId))) {
    response.status(400).json({ error: "Informe o nome do personagem e uma imagem válida." });
    return;
  }
  const npcId = String(request.params.npcId);
  database.exec("BEGIN IMMEDIATE");
  let result;
  try {
    result = database.prepare(
      "UPDATE campaign_npcs SET name = ?, description = ?, image_asset_id = ?, access_level = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
    ).run(name, description, imageAssetId, accessLevel, new Date().toISOString(), npcId, campaign.id);
    if (result.changes) {
      database.prepare("DELETE FROM campaign_npc_access WHERE npc_id = ?").run(npcId);
      if (accessLevel === "selected") {
        const insertAccess = database.prepare("INSERT INTO campaign_npc_access (npc_id, player_user_id) VALUES (?, ?)");
        for (const playerId of playerIds) insertAccess.run(npcId, playerId);
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  if (!result.changes) {
    response.status(404).json({ error: "Personagem conhecido não encontrado." });
    return;
  }
  emitNpcUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.delete("/api/campaigns/:campaignId/npcs/:npcId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode remover personagens conhecidos." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const result = database.prepare("DELETE FROM campaign_npcs WHERE id = ? AND campaign_id = ?")
    .run(String(request.params.npcId), campaign.id);
  if (!result.changes) {
    response.status(404).json({ error: "Personagem conhecido não encontrado." });
    return;
  }
  emitNpcUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.put("/api/campaigns/:campaignId/npcs/:npcId/notes", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "As anotações de personagens conhecidos são feitas pelos jogadores." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const npcId = String(request.params.npcId);
  if (!database.prepare("SELECT 1 AS found FROM campaign_npcs WHERE id = ? AND campaign_id = ?").get(npcId, campaign.id) ||
      !playerCanAccessNpc(campaign.id, npcId, account.id)) {
    response.status(404).json({ error: "Personagem conhecido não encontrado." });
    return;
  }
  const content = typeof request.body?.content === "string" ? request.body.content.trim().slice(0, 5000) : "";
  const now = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_npc_notes (npc_id, player_user_id, content, updated_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(npc_id, player_user_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
  ).run(npcId, account.id, content, now);
  emitNpcUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true, updatedAt: now });
});

function readQuestInput(body: unknown): {
  title: string;
  description: string;
  imageAssetId: string | null;
  npcId: string | null;
  status: QuestStatus;
  accessLevel: QuestAccessLevel;
  playerIds: string[];
} | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const description = typeof value.description === "string" ? value.description.trim() : "";
  const imageAssetId = value.imageAssetId === null || value.imageAssetId === undefined || value.imageAssetId === ""
    ? null : typeof value.imageAssetId === "string" ? value.imageAssetId : "__invalid__";
  const npcId = value.npcId === null || value.npcId === undefined || value.npcId === ""
    ? null : typeof value.npcId === "string" ? value.npcId : "__invalid__";
  const status = value.status;
  const accessLevel = value.accessLevel;
  const playerIds = Array.isArray(value.playerIds)
    ? [...new Set(value.playerIds.filter((item): item is string => typeof item === "string"))]
    : [];
  if (title.length < 2 || title.length > 120 || description.length > 5000 || imageAssetId === "__invalid__" || npcId === "__invalid__" ||
      (status !== "draft" && status !== "active" && status !== "completed" && status !== "archived") ||
      (accessLevel !== "all" && accessLevel !== "selected") ||
      (accessLevel === "selected" && playerIds.length === 0)) return null;
  return { title, description, imageAssetId, npcId, status, accessLevel, playerIds };
}

function questPlayerIdsAreValid(campaignId: string, playerIds: string[]): boolean {
  const validIds = new Set(getCampaignQuestPlayers(campaignId).map((player) => player.id));
  return playerIds.every((playerId) => validIds.has(playerId));
}

function readQuestObjectiveInput(body: unknown): {
  title: string;
  description: string;
  imageAssetId: string | null;
  assignedPlayerId: string | null;
} | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const description = typeof value.description === "string" ? value.description.trim() : "";
  const imageAssetId = value.imageAssetId === null || value.imageAssetId === undefined || value.imageAssetId === ""
    ? null : typeof value.imageAssetId === "string" ? value.imageAssetId : "__invalid__";
  const assignedPlayerId = value.assignedPlayerId === null || value.assignedPlayerId === undefined || value.assignedPlayerId === ""
    ? null
    : typeof value.assignedPlayerId === "string" ? value.assignedPlayerId : "__invalid__";
  if (!title || title.length > 140 || description.length > 1500 || assignedPlayerId === "__invalid__" || imageAssetId === "__invalid__") return null;
  return { title, description, imageAssetId, assignedPlayerId };
}


type QuestPlayerStateStatus = "active" | "abandoned" | "completion_requested" | "needs_work" | "completed";
type QuestPlayerStateRow = {
  player_user_id: string;
  player_name: string;
  status: QuestPlayerStateStatus;
  review_message: string;
  reward_text: string;
  xp_awarded: number;
  reward_coins_cp: number;
  reward_items_json: string;
  completion_notice_dismissed: number;
  updated_at: string | null;
};

function serializeQuestPlayerState(row: QuestPlayerStateRow): Record<string, unknown> {
  return {
    playerId: row.player_user_id,
    playerName: row.player_name,
    status: row.status,
    reviewMessage: row.review_message,
    rewardText: row.reward_text,
    xpAwarded: row.xp_awarded,
    rewardCoinsCp: row.reward_coins_cp,
    rewardItems: (() => {
      try {
        const parsed = JSON.parse(row.reward_items_json) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })(),
    notificationPending: row.status === "completed" && row.completion_notice_dismissed === 0,
    updatedAt: row.updated_at,
  };
}

function playerCanAccessQuest(questId: string, accessLevel: QuestAccessLevel, playerId: string): boolean {
  return accessLevel === "all" || Boolean(database.prepare(
    "SELECT 1 AS found FROM campaign_quest_access WHERE quest_id = ? AND player_user_id = ?",
  ).get(questId, playerId));
}

app.get("/api/campaigns/:campaignId/quests", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }

  const isMasterOwner = account.role === "master";
  const questRows = (isMasterOwner
    ? database.prepare(
        "SELECT q.id, q.campaign_id, q.title, q.description, q.image_asset_id, q.npc_id, n.name AS npc_name, " +
        "q.status, q.access_level, q.created_at, q.updated_at FROM campaign_quests q " +
        "LEFT JOIN campaign_npcs n ON n.id = q.npc_id WHERE q.campaign_id = ? ORDER BY q.updated_at DESC, q.created_at DESC",
      ).all(campaign.id)
    : database.prepare(
        "SELECT q.id, q.campaign_id, q.title, q.description, q.image_asset_id, q.npc_id, n.name AS npc_name, " +
        "q.status, q.access_level, q.created_at, q.updated_at FROM campaign_quests q LEFT JOIN campaign_npcs n ON n.id = q.npc_id " +
        "WHERE q.campaign_id = ? AND q.status <> 'draft' AND " +
        "(q.access_level = 'all' OR EXISTS (SELECT 1 FROM campaign_quest_access a " +
        "WHERE a.quest_id = q.id AND a.player_user_id = ?)) ORDER BY q.updated_at DESC, q.created_at DESC",
      ).all(campaign.id, account.id)) as QuestRow[];

  const quests = questRows.map((quest) => {
    const objectives = database.prepare(
      "SELECT o.id, o.quest_id, o.title, o.description, o.image_asset_id, o.assigned_player_id, " +
      "u.display_name AS assigned_player_name, o.status, o.sort_order, o.created_at, o.updated_at " +
      "FROM campaign_quest_objectives o LEFT JOIN users u ON u.id = o.assigned_player_id " +
      "WHERE o.quest_id = ? ORDER BY o.sort_order, o.created_at",
    ).all(quest.id) as QuestObjectiveRow[];
    const accessPlayerIds = isMasterOwner
      ? (database.prepare("SELECT player_user_id FROM campaign_quest_access WHERE quest_id = ?")
          .all(quest.id) as Array<{ player_user_id: string }>).map((item) => item.player_user_id)
      : [];
    const playerStates = isMasterOwner
      ? (database.prepare(
          "SELECT u.id AS player_user_id, u.display_name AS player_name, COALESCE(ps.status, 'active') AS status, " +
          "COALESCE(ps.review_message, '') AS review_message, COALESCE(ps.reward_text, '') AS reward_text, " +
          "COALESCE(ps.xp_awarded, 0) AS xp_awarded, COALESCE(ps.reward_coins_cp, 0) AS reward_coins_cp, " +
          "COALESCE(ps.reward_items_json, '[]') AS reward_items_json, " +
          "COALESCE(ps.completion_notice_dismissed, 1) AS completion_notice_dismissed, " +
          "ps.updated_at FROM campaign_members m INNER JOIN users u ON u.id = m.user_id " +
          "LEFT JOIN campaign_quest_player_states ps ON ps.quest_id = ? AND ps.player_user_id = u.id " +
          "WHERE m.campaign_id = ? AND u.role = 'player' AND (? = 'all' OR EXISTS (" +
          "SELECT 1 FROM campaign_quest_access qa WHERE qa.quest_id = ? AND qa.player_user_id = u.id)) " +
          "ORDER BY u.display_name COLLATE NOCASE",
        ).all(quest.id, campaign.id, quest.access_level, quest.id) as QuestPlayerStateRow[])
        .map(serializeQuestPlayerState)
      : [];
    const stateRow = !isMasterOwner
      ? database.prepare(
          "SELECT ? AS player_user_id, u.display_name AS player_name, COALESCE(ps.status, 'active') AS status, " +
          "COALESCE(ps.review_message, '') AS review_message, COALESCE(ps.reward_text, '') AS reward_text, " +
          "COALESCE(ps.xp_awarded, 0) AS xp_awarded, COALESCE(ps.reward_coins_cp, 0) AS reward_coins_cp, " +
          "COALESCE(ps.reward_items_json, '[]') AS reward_items_json, " +
          "COALESCE(ps.completion_notice_dismissed, 1) AS completion_notice_dismissed, " +
          "ps.updated_at FROM users u LEFT JOIN campaign_quest_player_states ps ON ps.quest_id = ? AND ps.player_user_id = u.id " +
          "WHERE u.id = ?",
        ).get(account.id, quest.id, account.id) as QuestPlayerStateRow | undefined
      : undefined;
    return {
      id: quest.id,
      campaignId: quest.campaign_id,
      title: quest.title,
      description: quest.description,
      imageAssetId: quest.image_asset_id,
      imageUrl: campaignImageUrl(campaign.id, quest.image_asset_id),
      npcId: isMasterOwner || playerCanAccessNpc(campaign.id, quest.npc_id, account.id) ? quest.npc_id : null,
      npcName: isMasterOwner || playerCanAccessNpc(campaign.id, quest.npc_id, account.id) ? quest.npc_name : null,
      status: quest.status,
      accessLevel: quest.access_level,
      accessPlayerIds,
      playerStates,
      playerState: stateRow ? serializeQuestPlayerState(stateRow) : null,
      createdAt: quest.created_at,
      updatedAt: quest.updated_at,
      objectives: objectives.map((objective) => ({
        id: objective.id,
        title: objective.title,
        description: objective.description,
        imageAssetId: objective.image_asset_id,
        imageUrl: campaignImageUrl(campaign.id, objective.image_asset_id),
        assignedPlayerId: objective.assigned_player_id,
        assignedPlayerName: objective.assigned_player_name,
        status: objective.status,
        sortOrder: objective.sort_order,
        createdAt: objective.created_at,
        updatedAt: objective.updated_at,
      })),
    };
  });

  const npcRows = database.prepare("SELECT id, name FROM campaign_npcs WHERE campaign_id = ? ORDER BY name COLLATE NOCASE")
    .all(campaign.id) as Array<{ id: string; name: string }>;
  const npcs = isMasterOwner ? npcRows : npcRows.filter((npc) => playerCanAccessNpc(campaign.id, npc.id, account.id));
  response.json({ quests, players: isMasterOwner ? getCampaignQuestPlayers(campaign.id) : [], npcs, currentPlayerId: isMasterOwner ? null : account.id });
});


app.post("/api/campaigns/:campaignId/quests/:questId/participation", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem alterar a própria participação." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou você não participa dela." });
    return;
  }
  const questId = String(request.params.questId);
  const quest = database.prepare(
    "SELECT id, status, access_level FROM campaign_quests WHERE id = ? AND campaign_id = ?",
  ).get(questId, campaign.id) as { id: string; status: QuestStatus; access_level: QuestAccessLevel } | undefined;
  if (!quest || quest.status !== "active" || !playerCanAccessQuest(questId, quest.access_level, account.id)) {
    response.status(404).json({ error: "Missão não encontrada ou indisponível para você." });
    return;
  }
  const action = request.body?.action;
  if (action !== "abandon" && action !== "request_completion") {
    response.status(400).json({ error: "Ação de participação inválida." });
    return;
  }
  const current = database.prepare(
    "SELECT status FROM campaign_quest_player_states WHERE quest_id = ? AND player_user_id = ?",
  ).get(questId, account.id) as { status: QuestPlayerStateStatus } | undefined;
  if (action === "request_completion") {
    if (current && current.status !== "needs_work" && current.status !== "active") {
      response.status(409).json({ error: "Esta missão já possui uma solicitação ou uma decisão registrada." });
      return;
    }
  } else if (current && (current.status === "completed" || current.status === "abandoned")) {
    response.status(409).json({ error: "Você já encerrou sua participação nesta missão." });
    return;
  }

  const now = new Date().toISOString();
  const nextStatus: QuestPlayerStateStatus = action === "abandon" ? "abandoned" : "completion_requested";
  database.prepare(
    "INSERT INTO campaign_quest_player_states (quest_id, player_user_id, status, review_message, reward_text, xp_awarded, completion_notice_dismissed, created_at, updated_at) " +
    "VALUES (?, ?, ?, '', '', 0, 1, ?, ?) ON CONFLICT(quest_id, player_user_id) DO UPDATE SET " +
    "status = excluded.status, review_message = '', reward_text = '', xp_awarded = 0, completion_notice_dismissed = 1, updated_at = excluded.updated_at",
  ).run(questId, account.id, nextStatus, now, now);
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true, status: nextStatus });
});

app.patch("/api/campaigns/:campaignId/quests/:questId/players/:playerId/review", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode avaliar a conclusão de uma missão." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const questId = String(request.params.questId);
  const playerId = String(request.params.playerId);
  const quest = database.prepare(
    "SELECT id, title, access_level FROM campaign_quests WHERE id = ? AND campaign_id = ?",
  ).get(questId, campaign.id) as { id: string; title: string; access_level: QuestAccessLevel } | undefined;
  if (!quest || !playerCanAccessQuest(questId, quest.access_level, playerId) || !campaignPlayerExists(campaign.id, playerId)) {
    response.status(404).json({ error: "Missão ou jogador não encontrado." });
    return;
  }
  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
    ? request.body as Record<string, unknown> : {};
  if (typeof body.approved !== "boolean") {
    response.status(400).json({ error: "Informe se a missão foi concluída." });
    return;
  }
  const feedback = typeof body.feedback === "string" ? body.feedback.trim() : "";
  const rewardText = typeof body.rewardText === "string" ? body.rewardText.trim() : "";
  const xpAwarded: number = body.xpAwarded === undefined
    ? 0
    : typeof body.xpAwarded === "number" ? body.xpAwarded : Number.NaN;

  const currencyValues: Record<"cp" | "sp" | "ep" | "gp" | "pp", number> = {
    cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000,
  };
  const rawCoins = body.coinRewards && typeof body.coinRewards === "object" && !Array.isArray(body.coinRewards)
    ? body.coinRewards as Record<string, unknown>
    : {};
  const coinRewards = {
    cp: rawCoins.cp === undefined ? 0 : rawCoins.cp,
    sp: rawCoins.sp === undefined ? 0 : rawCoins.sp,
    ep: rawCoins.ep === undefined ? 0 : rawCoins.ep,
    gp: rawCoins.gp === undefined ? 0 : rawCoins.gp,
    pp: rawCoins.pp === undefined ? 0 : rawCoins.pp,
  };
  const coinsAreValid = (Object.keys(coinRewards) as Array<keyof typeof coinRewards>).every((currency) =>
    typeof coinRewards[currency] === "number" && Number.isInteger(coinRewards[currency]) &&
    (coinRewards[currency] as number) >= 0 && (coinRewards[currency] as number) <= 99999999);
  const rewardCoinsCp = coinsAreValid
    ? (Object.keys(coinRewards) as Array<keyof typeof coinRewards>)
        .reduce((total, currency) => total + (coinRewards[currency] as number) * currencyValues[currency], 0)
    : Number.NaN;
  const rewardCategories = ["equipment", "weapon", "armor", "consumable", "treasure", "quest", "other"];
  const rawRewardItems = body.rewardItems === undefined ? [] : body.rewardItems;
  const rewardItems: Array<{ name: string; description: string; category: string; quantity: number; imageAssetId: string | null }> = [];
  let rewardItemsAreValid = Array.isArray(rawRewardItems) && rawRewardItems.length <= 30;
  if (rewardItemsAreValid) {
    for (const rawItem of rawRewardItems as unknown[]) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        rewardItemsAreValid = false;
        break;
      }
      const item = rawItem as Record<string, unknown>;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const description = typeof item.description === "string" ? item.description.trim() : "";
      const category = typeof item.category === "string" && rewardCategories.includes(item.category) ? item.category : "";
      const imageAssetId = item.imageAssetId === null || item.imageAssetId === undefined || item.imageAssetId === ""
        ? null : typeof item.imageAssetId === "string" ? item.imageAssetId : "__invalid__";
      const quantity = item.quantity;
      if (!name || name.length > 100 || description.length > 1000 || !category ||
          (imageAssetId && (imageAssetId === "__invalid__" || !campaignImageExists(campaign.id, imageAssetId))) ||
          typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
        rewardItemsAreValid = false;
        break;
      }
      rewardItems.push({ name, description, category, quantity, imageAssetId });
    }
  }

  if (!body.approved && (!feedback || feedback.length > 1000)) {
    response.status(400).json({ error: "Explique ao jogador o que ainda falta concluir (até 1.000 caracteres)." });
    return;
  }
  if (body.approved && (!Number.isInteger(xpAwarded) || xpAwarded < 0 || xpAwarded > 1000000 ||
      rewardText.length > 2000 || !coinsAreValid || !Number.isSafeInteger(rewardCoinsCp) ||
      !rewardItemsAreValid)) {
    response.status(400).json({ error: "Confira o XP, as moedas e os itens informados nas recompensas." });
    return;
  }
  const currentState = database.prepare(
    "SELECT status FROM campaign_quest_player_states WHERE quest_id = ? AND player_user_id = ?",
  ).get(questId, playerId) as { status: QuestPlayerStateStatus } | undefined;
  if (!currentState || currentState.status !== "completion_requested") {
    response.status(409).json({ error: "Não existe uma solicitação de conclusão pendente para este jogador." });
    return;
  }

  const now = new Date().toISOString();
  let awardedCharacter: CharacterSheetData | null = null;
  let characterLevelUpRequested = false;
  if (body.approved && xpAwarded > 0) {
    const row = database.prepare(
      "SELECT data_json, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaign.id, playerId) as { data_json: string; level_up_requested: number } | undefined;
    const currentCharacter = row ? parseCharacterSheet(row.data_json) : null;
    if (!row || !currentCharacter) {
      response.status(409).json({ error: "O jogador ainda não possui uma ficha válida para receber XP. Defina XP manualmente depois que a ficha for criada." });
      return;
    }
    awardedCharacter = {
      ...currentCharacter,
      experience: Math.min(99999999, currentCharacter.experience + xpAwarded),
    };
    characterLevelUpRequested = row.level_up_requested === 1;
  }

  let economyUpdated = false;
  database.exec("BEGIN IMMEDIATE");
  try {
    if (awardedCharacter) {
      database.prepare(
        "UPDATE campaign_characters SET data_json = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
      ).run(JSON.stringify(awardedCharacter), now, campaign.id, playerId);
    }

    if (body.approved && rewardCoinsCp > 0) {
      database.prepare(
        "INSERT OR IGNORE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, 0, ?)",
      ).run(campaign.id, playerId, now);
      const wallet = database.prepare(
        "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
      ).get(campaign.id, playerId) as { balance_cp: number };
      const newBalance = wallet.balance_cp + rewardCoinsCp;
      if (!Number.isSafeInteger(newBalance)) {
        throw new Error("A carteira do jogador atingiria um valor máximo permitido.");
      }
      database.prepare(
        "UPDATE campaign_wallets SET balance_cp = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
      ).run(newBalance, now, campaign.id, playerId);
      database.prepare(
        "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
        "VALUES (?, ?, ?, ?, 'credit', ?, ?, ?)",
      ).run(randomUUID(), campaign.id, playerId, account.id, rewardCoinsCp,
        "Recompensa da missão: " + quest.title, now);
      economyUpdated = true;
    }

    if (body.approved && rewardItems.length > 0) {
      const addItem = database.prepare(
        "INSERT INTO campaign_inventory_items (id, campaign_id, player_user_id, source_shop_item_id, name, description, category, image_asset_id, quantity, created_at, updated_at) " +
        "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?) ",
      );
      const addTransaction = database.prepare(
        "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
        "VALUES (?, ?, ?, ?, 'grant', 0, ?, ?)",
      );
      for (const item of rewardItems) {
        addItem.run(randomUUID(), campaign.id, playerId, item.name, item.description, item.category, item.imageAssetId, item.quantity, now, now);
        addTransaction.run(randomUUID(), campaign.id, playerId, account.id,
          "Recompensa da missão: " + item.name + " ×" + item.quantity + " · " + quest.title, now);
      }
      economyUpdated = true;
    }

    database.prepare(
      "UPDATE campaign_quest_player_states SET status = ?, review_message = ?, reward_text = ?, xp_awarded = ?, " +
      "reward_coins_cp = ?, reward_items_json = ?, completion_notice_dismissed = 0, updated_at = ? " +
      "WHERE quest_id = ? AND player_user_id = ?",
    ).run(body.approved ? "completed" : "needs_work", body.approved ? "" : feedback,
      body.approved ? rewardText : "", body.approved ? xpAwarded : 0,
      body.approved ? rewardCoinsCp : 0,
      body.approved ? JSON.stringify(rewardItems) : "[]",
      now, questId, playerId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    response.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível registrar as recompensas." });
    return;
  }

  if (awardedCharacter) {
    const player = database.prepare("SELECT display_name FROM users WHERE id = ?").get(playerId) as { display_name: string };
    const payload = {
      campaignId: campaign.id,
      playerId,
      playerName: player.display_name,
      character: awardedCharacter,
      updatedAt: now,
      levelUpRequested: characterLevelUpRequested,
    };
    io.to("account:" + playerId).emit("campaign:character:update", payload);
    io.to("account:" + campaign.owner_user_id).emit("campaign:character:update", payload);
    emitInvestigationUpdate(campaign.id, campaign.owner_user_id);
  }
  if (economyUpdated) emitEconomyUpdate(campaign.id, playerId, campaign.owner_user_id);
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true, status: body.approved ? "completed" : "needs_work" });
});

app.post("/api/campaigns/:campaignId/quests/:questId/notice-dismiss", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente o jogador pode dispensar a própria notificação." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const questId = String(request.params.questId);
  const result = database.prepare(
    "UPDATE campaign_quest_player_states SET completion_notice_dismissed = 1 " +
    "WHERE quest_id = ? AND player_user_id = ? AND status = 'completed'",
  ).run(questId, account.id);
  if (Number(result.changes) === 0) {
    response.status(404).json({ error: "Notificação de conclusão não encontrada." });
    return;
  }
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/quests", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode criar missões." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const input = readQuestInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título, descrição, situação e visibilidade válidos. Missões selecionadas precisam ter ao menos um jogador." });
    return;
  }
  if (!questPlayerIdsAreValid(campaign.id, input.playerIds)) {
    response.status(400).json({ error: "Um ou mais jogadores selecionados não participam desta campanha." });
    return;
  }
  if ((input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) ||
      (input.npcId && !database.prepare("SELECT 1 AS found FROM campaign_npcs WHERE id = ? AND campaign_id = ?").get(input.npcId, campaign.id))) {
    response.status(400).json({ error: "Confira a imagem e o personagem associado à missão." });
    return;
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      "INSERT INTO campaign_quests (id, campaign_id, title, description, image_asset_id, npc_id, status, access_level, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, campaign.id, input.title, input.description, input.imageAssetId, input.npcId, input.status, input.accessLevel, account.id, now, now);
    const addAccess = database.prepare("INSERT INTO campaign_quest_access (quest_id, player_user_id) VALUES (?, ?)");
    if (input.accessLevel === "selected") {
      for (const playerId of input.playerIds) addAccess.run(id, playerId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ id });
});

app.patch("/api/campaigns/:campaignId/quests/:questId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode editar missões." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const input = readQuestInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe dados válidos para a missão. Missões selecionadas precisam ter ao menos um jogador." });
    return;
  }
  if (!questPlayerIdsAreValid(campaign.id, input.playerIds)) {
    response.status(400).json({ error: "Um ou mais jogadores selecionados não participam desta campanha." });
    return;
  }
  if ((input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) ||
      (input.npcId && !database.prepare("SELECT 1 AS found FROM campaign_npcs WHERE id = ? AND campaign_id = ?").get(input.npcId, campaign.id))) {
    response.status(400).json({ error: "Confira a imagem e o personagem associado à missão." });
    return;
  }
  const questId = String(request.params.questId);
  const exists = database.prepare("SELECT 1 AS found FROM campaign_quests WHERE id = ? AND campaign_id = ?")
    .get(questId, campaign.id);
  if (!exists) {
    response.status(404).json({ error: "Missão não encontrada." });
    return;
  }
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      "UPDATE campaign_quests SET title = ?, description = ?, image_asset_id = ?, npc_id = ?, status = ?, access_level = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
    ).run(input.title, input.description, input.imageAssetId, input.npcId, input.status, input.accessLevel, now, questId, campaign.id);
    database.prepare("DELETE FROM campaign_quest_access WHERE quest_id = ?").run(questId);
    if (input.accessLevel === "selected") {
      const addAccess = database.prepare("INSERT INTO campaign_quest_access (quest_id, player_user_id) VALUES (?, ?)");
      for (const playerId of input.playerIds) addAccess.run(questId, playerId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.delete("/api/campaigns/:campaignId/quests/:questId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode excluir missões." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const questId = String(request.params.questId);
  const result = database.prepare("DELETE FROM campaign_quests WHERE id = ? AND campaign_id = ?")
    .run(questId, campaign.id);
  if (Number(result.changes) === 0) {
    response.status(404).json({ error: "Missão não encontrada." });
    return;
  }
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.post("/api/campaigns/:campaignId/quests/:questId/objectives", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode criar objetivos." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const questId = String(request.params.questId);
  const quest = database.prepare("SELECT 1 AS found FROM campaign_quests WHERE id = ? AND campaign_id = ?")
    .get(questId, campaign.id);
  if (!quest) {
    response.status(404).json({ error: "Missão não encontrada." });
    return;
  }
  const input = readQuestObjectiveInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título e uma descrição válidos para o objetivo." });
    return;
  }
  if (input.assignedPlayerId && !campaignPlayerExists(campaign.id, input.assignedPlayerId)) {
    response.status(400).json({ error: "O jogador selecionado não participa desta campanha." });
    return;
  }
  if (input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) {
    response.status(400).json({ error: "A imagem do objetivo não pertence a esta campanha." });
    return;
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  const sortRow = database.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM campaign_quest_objectives WHERE quest_id = ?")
    .get(questId) as { next_order: number };
  database.prepare(
    "INSERT INTO campaign_quest_objectives (id, quest_id, title, description, image_asset_id, assigned_player_id, status, sort_order, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
  ).run(id, questId, input.title, input.description, input.imageAssetId, input.assignedPlayerId, sortRow.next_order, now, now);
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.status(201).json({ id });
});

app.patch("/api/campaigns/:campaignId/quests/:questId/objectives/:objectiveId", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }
  const questId = String(request.params.questId);
  const objectiveId = String(request.params.objectiveId);
  const quest = database.prepare("SELECT id, status, access_level FROM campaign_quests WHERE id = ? AND campaign_id = ?")
    .get(questId, campaign.id) as { id: string; status: QuestStatus; access_level: QuestAccessLevel } | undefined;
  if (!quest) {
    response.status(404).json({ error: "Missão não encontrada." });
    return;
  }
  const current = database.prepare(
    "SELECT id, assigned_player_id FROM campaign_quest_objectives WHERE id = ? AND quest_id = ?",
  ).get(objectiveId, questId) as { id: string; assigned_player_id: string | null } | undefined;
  if (!current) {
    response.status(404).json({ error: "Objetivo não encontrado." });
    return;
  }

  const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
    ? request.body as Record<string, unknown> : {};
  const allowedStatuses: QuestObjectiveStatus[] = ["pending", "in_progress", "completed"];
  const now = new Date().toISOString();

  if (account.role === "player") {
    const canAccessQuest = quest.access_level === "all" || Boolean(database.prepare(
      "SELECT 1 AS found FROM campaign_quest_access WHERE quest_id = ? AND player_user_id = ?",
    ).get(questId, account.id));
    if (quest.status !== "active" || !canAccessQuest || current.assigned_player_id !== account.id ||
        Object.keys(body).some((key) => key !== "status") ||
        !allowedStatuses.includes(body.status as QuestObjectiveStatus)) {
      response.status(403).json({ error: "Você só pode atualizar o andamento de objetivos ativos atribuídos a você." });
      return;
    }
    database.prepare(
      "UPDATE campaign_quest_objectives SET status = ?, updated_at = ? WHERE id = ? AND quest_id = ? AND assigned_player_id = ?",
    ).run(body.status as QuestObjectiveStatus, now, objectiveId, questId, account.id);
  } else {
    const input = readQuestObjectiveInput(body);
    const status = body.status;
    if (!input || !allowedStatuses.includes(status as QuestObjectiveStatus)) {
      response.status(400).json({ error: "Informe título, descrição, responsável e andamento válidos." });
      return;
    }
    if (input.assignedPlayerId && !campaignPlayerExists(campaign.id, input.assignedPlayerId)) {
      response.status(400).json({ error: "O jogador selecionado não participa desta campanha." });
      return;
    }
    if (input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) {
      response.status(400).json({ error: "A imagem do objetivo não pertence a esta campanha." });
      return;
    }
    database.prepare(
      "UPDATE campaign_quest_objectives SET title = ?, description = ?, image_asset_id = ?, assigned_player_id = ?, status = ?, updated_at = ? " +
      "WHERE id = ? AND quest_id = ?",
    ).run(input.title, input.description, input.imageAssetId, input.assignedPlayerId, status as QuestObjectiveStatus, now, objectiveId, questId);
  }

  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});

app.delete("/api/campaigns/:campaignId/quests/:questId/objectives/:objectiveId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode excluir objetivos." });
    return;
  }
  const campaign = campaignForQuests(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }
  const questId = String(request.params.questId);
  const objectiveId = String(request.params.objectiveId);
  const result = database.prepare(
    "DELETE FROM campaign_quest_objectives WHERE id = ? AND quest_id = ? AND EXISTS " +
    "(SELECT 1 FROM campaign_quests WHERE id = ? AND campaign_id = ?)",
  ).run(objectiveId, questId, questId, campaign.id);
  if (Number(result.changes) === 0) {
    response.status(404).json({ error: "Objetivo não encontrado." });
    return;
  }
  emitQuestUpdate(campaign.id, campaign.owner_user_id);
  response.json({ ok: true });
});


type JournalVisibility = "private" | "master";
type JournalEntryRow = {
  id: string;
  campaign_id: string;
  player_user_id: string;
  player_name: string;
  title: string;
  content: string;
  entry_date: string;
  visibility: JournalVisibility;
  created_at: string;
  updated_at: string;
};

function campaignForJournal(campaignId: string, account: Account): { id: string; owner_user_id: string } | null {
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

function serializeJournalEntry(row: JournalEntryRow): Record<string, unknown> {
  return {
    id: row.id,
    campaignId: row.campaign_id,
    playerId: row.player_user_id,
    playerName: row.player_name,
    title: row.title,
    content: row.content,
    entryDate: row.entry_date,
    visibility: row.visibility,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readJournalInput(body: unknown): { title: string; content: string; entryDate: string; visibility: JournalVisibility } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const content = typeof value.content === "string" ? value.content.trim() : "";
  const entryDate = typeof value.entryDate === "string" ? value.entryDate : "";
  const visibility = value.visibility;
  if (!title || title.length > 120 || !content || content.length > 30000 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entryDate) ||
      !Number.isFinite(Date.parse(entryDate + "T00:00:00.000Z")) ||
      (visibility !== "private" && visibility !== "master")) return null;
  const parsedDate = new Date(entryDate + "T00:00:00.000Z");
  if (parsedDate.toISOString().slice(0, 10) !== entryDate) return null;
  return { title, content, entryDate, visibility };
}

function emitJournalUpdate(campaignId: string, playerId: string, entryId: string, ownerId: string, notifyMaster: boolean): void {
  const payload = { campaignId, playerId, entryId };
  io.to("account:" + playerId).emit("campaign:journal:update", payload);
  if (notifyMaster) io.to("account:" + ownerId).emit("campaign:journal:update", payload);
  emitInvestigationUpdate(campaignId, ownerId);
}

app.get("/api/campaigns/:campaignId/journal", requireAuth, (request, response) => {
  const account = getAccount(request);
  const campaign = campaignForJournal(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
    return;
  }

  const rows = account.role === "master"
    ? database.prepare(
        "SELECT j.id, j.campaign_id, j.player_user_id, u.display_name AS player_name, j.title, j.content, " +
        "j.entry_date, j.visibility, j.created_at, j.updated_at FROM campaign_journal_entries j " +
        "INNER JOIN users u ON u.id = j.player_user_id WHERE j.campaign_id = ? AND j.visibility = 'master' " +
        "ORDER BY j.entry_date DESC, j.updated_at DESC",
      ).all(campaign.id) as JournalEntryRow[]
    : database.prepare(
        "SELECT j.id, j.campaign_id, j.player_user_id, u.display_name AS player_name, j.title, j.content, " +
        "j.entry_date, j.visibility, j.created_at, j.updated_at FROM campaign_journal_entries j " +
        "INNER JOIN users u ON u.id = j.player_user_id WHERE j.campaign_id = ? AND j.player_user_id = ? " +
        "ORDER BY j.entry_date DESC, j.updated_at DESC",
      ).all(campaign.id, account.id) as JournalEntryRow[];

  response.json({ entries: rows.map(serializeJournalEntry) });
});

app.post("/api/campaigns/:campaignId/journal", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem criar entradas no próprio diário." });
    return;
  }
  const campaign = campaignForJournal(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou você não participa dela." });
    return;
  }
  const input = readJournalInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título, data, texto e visibilidade válidos. O texto pode ter até 30.000 caracteres." });
    return;
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_journal_entries (id, campaign_id, player_user_id, title, content, entry_date, visibility, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, campaign.id, account.id, input.title, input.content, input.entryDate, input.visibility, now, now);
  emitJournalUpdate(campaign.id, account.id, id, campaign.owner_user_id, input.visibility === "master");
  response.status(201).json({
    entry: {
      id, campaignId: campaign.id, playerId: account.id, playerName: account.name,
      ...input, createdAt: now, updatedAt: now,
    },
  });
});

app.put("/api/campaigns/:campaignId/journal/:entryId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem editar as próprias entradas." });
    return;
  }
  const campaign = campaignForJournal(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou você não participa dela." });
    return;
  }
  const input = readJournalInput(request.body);
  if (!input) {
    response.status(400).json({ error: "Informe um título, data, texto e visibilidade válidos. O texto pode ter até 30.000 caracteres." });
    return;
  }
  const entryId = String(request.params.entryId);
  const current = database.prepare(
    "SELECT visibility FROM campaign_journal_entries WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
  ).get(entryId, campaign.id, account.id) as { visibility: JournalVisibility } | undefined;
  if (!current) {
    response.status(404).json({ error: "Entrada não encontrada no seu diário." });
    return;
  }
  const now = new Date().toISOString();
  database.prepare(
    "UPDATE campaign_journal_entries SET title = ?, content = ?, entry_date = ?, visibility = ?, updated_at = ? " +
    "WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
  ).run(input.title, input.content, input.entryDate, input.visibility, now, entryId, campaign.id, account.id);
  emitJournalUpdate(campaign.id, account.id, entryId, campaign.owner_user_id,
    current.visibility === "master" || input.visibility === "master");
  response.json({
    entry: {
      id: entryId, campaignId: campaign.id, playerId: account.id, playerName: account.name,
      ...input, createdAt: "", updatedAt: now,
    },
  });
});

app.delete("/api/campaigns/:campaignId/journal/:entryId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "player") {
    response.status(403).json({ error: "Somente jogadores podem excluir as próprias entradas." });
    return;
  }
  const campaign = campaignForJournal(String(request.params.campaignId), account);
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada ou você não participa dela." });
    return;
  }
  const entryId = String(request.params.entryId);
  const current = database.prepare(
    "SELECT visibility FROM campaign_journal_entries WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
  ).get(entryId, campaign.id, account.id) as { visibility: JournalVisibility } | undefined;
  if (!current) {
    response.status(404).json({ error: "Entrada não encontrada no seu diário." });
    return;
  }
  database.prepare(
    "DELETE FROM campaign_journal_entries WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
  ).run(entryId, campaign.id, account.id);
  emitJournalUpdate(campaign.id, account.id, entryId, campaign.owner_user_id, current.visibility === "master");
  response.json({ ok: true });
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
  if (!character || !character.name.trim() || (character.portraitImageId && !campaignImageExists(campaign.id, character.portraitImageId))) {
    response.status(400).json({ error: "Informe pelo menos o nome do personagem." });
    return;
  }

  // XP, level and combat resources are initialized by the Master, never by the player.
  character.level = 1;
  character.experience = 0;
  character.hitPoints = { current: 0, maximum: 0, temporary: 0 };
  character.resource = { name: character.resource.name, current: 0, maximum: 0 };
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
  if (submittedCharacter.portraitImageId && !campaignImageExists(campaign.id, submittedCharacter.portraitImageId)) {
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

app.get("/api/campaigns", requireAuth, (request, response) => {
const account = getAccount(request);
const rows = database.prepare(`
  SELECT c.id, c.name, c.created_at, owner.display_name AS owner_name
  FROM campaign_members m
  INNER JOIN campaigns c ON c.id = m.campaign_id
  INNER JOIN users owner ON owner.id = c.owner_user_id
  WHERE m.user_id = ? ORDER BY c.created_at DESC
`).all(account.id) as Array<{ id: string; name: string; created_at: string; owner_name: string }>;
response.json({ campaigns: rows.map(campaignToApi) });
});

app.post("/api/campaigns", requireAuth, async (request, response) => {
const account = getAccount(request);
if (account.role !== "master") {
  response.status(403).json({ error: "Somente o Mestre pode criar campanhas." });
  return;
}

const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
if (name.length < 2 || name.length > 80) {
  response.status(400).json({ error: "O nome da campanha deve ter entre 2 e 80 caracteres." });
  return;
}

let parentDirectory: string | null;
try {
  parentDirectory = await chooseCampaignParentDirectory();
} catch (error) {
  response.status(500).json({
    error: error instanceof Error ? error.message : "Não foi possível abrir o seletor de pastas.",
  });
  return;
}

if (!parentDirectory) {
  response.status(409).json({ error: "Criação cancelada. Nenhuma pasta foi escolhida." });
  return;
}

const id = randomUUID();
const createdAt = new Date().toISOString();
let createdFolderPath: string | null = null;
try {
  const folder = createCampaignFolder(parentDirectory, { id, name, owner: account, createdAt });
  createdFolderPath = folder.folderPath;

  database.exec("BEGIN IMMEDIATE");
  database.prepare("INSERT INTO campaigns (id, name, owner_user_id, folder_name, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, name, account.id, folder.folderName, folder.folderPath, createdAt);
  database.prepare("INSERT INTO campaign_members (campaign_id, user_id, joined_at) VALUES (?, ?, ?)")
    .run(id, account.id, createdAt);
  database.exec("COMMIT");
  startCampaignAutosave(id, 10);

  const masterPresence = onlineParticipants.get(account.id);
  if (masterPresence && !masterPresence.campaignIds.includes(id)) {
    masterPresence.campaignIds.push(id);
    broadcastPresence();
  }

  response.status(201).json({
    campaign: { id, name, createdAt, ownerName: account.name },
    storage: folder.folderPath,
  });
} catch (error) {
  try { database.exec("ROLLBACK"); } catch { /* Transaction may not have started. */ }
  if (createdFolderPath) {
    try { rmSync(createdFolderPath, { recursive: true, force: true }); } catch { /* Preserve the original error. */ }
  }
  response.status(500).json({
    error: error instanceof Error ? error.message : "Não foi possível criar a campanha no local escolhido.",
  });
}
});


app.delete("/api/campaigns/:campaignId", requireAuth, (request, response) => {
  const account = getAccount(request);
  if (account.role !== "master") {
    response.status(403).json({ error: "Somente o Mestre pode excluir campanhas." });
    return;
  }

  const campaign = database.prepare(
    "SELECT id, folder_name, storage_path FROM campaigns WHERE id = ? AND owner_user_id = ?",
  ).get(String(request.params.campaignId), account.id) as {
    id: string;
    folder_name: string;
    storage_path: string | null;
  } | undefined;
  if (!campaign) {
    response.status(404).json({ error: "Campanha não encontrada." });
    return;
  }

  const affectedRows = database.prepare(
    "SELECT user_id FROM campaign_members WHERE campaign_id = ? " +
    "UNION SELECT invited_user_id AS user_id FROM campaign_invitations WHERE campaign_id = ? AND status = 'pending'",
  ).all(campaign.id, campaign.id) as Array<{ user_id: string }>;

  try {
    const folderPath = getCampaignFolderPath(campaign);
    rmSync(folderPath, { recursive: true, force: true });
    database.prepare("DELETE FROM campaigns WHERE id = ?").run(campaign.id);
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : "Não foi possível excluir a campanha e sua pasta.",
    });
    return;
  }

  const timer = campaignAutosaveTimers.get(campaign.id);
  if (timer) {
    clearInterval(timer);
    campaignAutosaveTimers.delete(campaign.id);
  }
  for (const member of affectedRows) {
    const participant = onlineParticipants.get(member.user_id);
    if (participant) {
      participant.campaignIds = participant.campaignIds.filter((id) => id !== campaign.id);
      participant.pendingCampaignIds = participant.pendingCampaignIds.filter((id) => id !== campaign.id);
    }
    io.to("account:" + member.user_id).emit("campaign:deleted", campaign.id);
  }
  broadcastPresence();
  response.json({ ok: true, deletedCampaignId: campaign.id });
});

app.post("/api/campaigns/:campaignId/invitations", requireAuth, (request, response) => {
const account = getAccount(request);
if (account.role !== "master") {
  response.status(403).json({ error: "Somente o Mestre pode convidar jogadores." });
  return;
}

const campaign = database.prepare("SELECT id, name FROM campaigns WHERE id = ? AND owner_user_id = ?")
  .get(String(request.params.campaignId), account.id) as { id: string; name: string } | undefined;
if (!campaign) {
  response.status(404).json({ error: "Campanha não encontrada." });
  return;
}

const invitedUserId = typeof request.body?.userId === "string" ? request.body.userId : "";
const target = database.prepare("SELECT id, role FROM users WHERE id = ?")
  .get(invitedUserId) as { id: string; role: AccountRole } | undefined;
if (!target || target.role !== "player") {
  response.status(404).json({ error: "Jogador não encontrado." });
  return;
}

const membership = database.prepare("SELECT 1 AS found FROM campaign_members WHERE campaign_id = ? AND user_id = ?")
  .get(campaign.id, target.id);
if (membership) {
  response.status(409).json({ error: "Este jogador já participa desta campanha." });
  return;
}

const pending = database.prepare("SELECT 1 AS found FROM campaign_invitations WHERE campaign_id = ? AND invited_user_id = ? AND status = 'pending'")
  .get(campaign.id, target.id);
if (pending) {
  response.status(409).json({ error: "Este jogador já possui um convite pendente para esta campanha." });
  return;
}

const onlineTarget = onlineParticipants.get(target.id);
if (!onlineTarget || onlineTarget.status !== "online" || onlineTarget.socketIds.size === 0) {
  response.status(409).json({ error: "Este jogador não está conectado neste momento." });
  return;
}



const invitation: Invitation = {
  id: randomUUID(),
  campaignId: campaign.id,
  campaignName: campaign.name,
  invitedByName: account.name,
  createdAt: new Date().toISOString(),
};
database.prepare(`
  INSERT INTO campaign_invitations (id, campaign_id, invited_user_id, invited_by_user_id, status, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'pending', ?, ?)
`).run(invitation.id, campaign.id, target.id, account.id, invitation.createdAt, invitation.createdAt);

if (!onlineTarget.pendingCampaignIds.includes(campaign.id)) {
  onlineTarget.pendingCampaignIds.push(campaign.id);
}
broadcastPresence();
io.to("account:" + target.id).emit("campaign:invitation", invitation);
response.status(201).json({ invitation });
});

app.get("/api/invitations", requireAuth, (request, response) => {
const account = getAccount(request);
if (account.role !== "player") {
  response.json({ invitations: [] });
  return;
}

const rows = database.prepare(`
  SELECT i.id, i.campaign_id, c.name AS campaign_name, owner.display_name AS invited_by_name, i.created_at
  FROM campaign_invitations i
  INNER JOIN campaigns c ON c.id = i.campaign_id
  INNER JOIN users owner ON owner.id = i.invited_by_user_id
  WHERE i.invited_user_id = ? AND i.status = 'pending' ORDER BY i.created_at DESC
`).all(account.id) as Array<{
  id: string; campaign_id: string; campaign_name: string; invited_by_name: string; created_at: string;
}>;
response.json({
  invitations: rows.map((row) => ({
    id: row.id, campaignId: row.campaign_id, campaignName: row.campaign_name,
    invitedByName: row.invited_by_name, createdAt: row.created_at,
  })),
});
});

app.post("/api/invitations/:invitationId/respond", requireAuth, (request, response) => {
const account = getAccount(request);
if (account.role !== "player") {
  response.status(403).json({ error: "Somente jogadores podem responder convites." });
  return;
}
const accept = request.body?.accept;
if (typeof accept !== "boolean") {
  response.status(400).json({ error: "Informe se deseja aceitar o convite." });
  return;
}

const invitation = database.prepare("SELECT id, campaign_id, status FROM campaign_invitations WHERE id = ? AND invited_user_id = ?")
  .get(String(request.params.invitationId), account.id) as { id: string; campaign_id: string; status: string } | undefined;
if (!invitation) {
  response.status(404).json({ error: "Convite não encontrado." });
  return;
}
if (invitation.status !== "pending") {
  response.status(409).json({ error: "Este convite já foi respondido." });
  return;
}

const updatedAt = new Date().toISOString();
database.exec("BEGIN IMMEDIATE");
try {
  database.prepare("UPDATE campaign_invitations SET status = ?, updated_at = ? WHERE id = ?")
    .run(accept ? "accepted" : "declined", updatedAt, invitation.id);
  if (accept) {
    database.prepare("INSERT OR IGNORE INTO campaign_members (campaign_id, user_id, joined_at) VALUES (?, ?, ?)")
      .run(invitation.campaign_id, account.id, updatedAt);
  }
  database.exec("COMMIT");
} catch {
  database.exec("ROLLBACK");
  response.status(500).json({ error: "Não foi possível responder ao convite." });
  return;
}

const liveParticipant = onlineParticipants.get(account.id);
if (liveParticipant) {
  liveParticipant.pendingCampaignIds = liveParticipant.pendingCampaignIds.filter((campaignId) => campaignId !== invitation.campaign_id);
  if (accept && !liveParticipant.campaignIds.includes(invitation.campaign_id)) {
    liveParticipant.campaignIds.push(invitation.campaign_id);
  }
  broadcastPresence();
}
response.json({ ok: true, accepted: accept });
});


type InvestigationCardKind = "clue" | "theory" | "person" | "place" | "event" | "note";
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
  if (sourceType === "shop") return Boolean(database.prepare("SELECT 1 AS found FROM campaign_shop_items WHERE id = ? AND campaign_id = ? AND enabled = 1").get(sourceId, campaignId));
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
  const cards = database.prepare(
    "SELECT c.id, c.title, c.content, c.kind, c.image_asset_id, c.board_type, c.owner_player_id, c.source_type, c.source_id, c.x, c.y, c.created_by_user_id, " +
    "u.display_name AS created_by_name, c.created_at, c.updated_at " +
    "FROM campaign_investigation_cards c INNER JOIN users u ON u.id = c.created_by_user_id " +
    "WHERE c.campaign_id = ? AND c.board_type = ? AND ((? IS NULL AND c.owner_player_id IS NULL) OR c.owner_player_id = ?) ORDER BY c.created_at",
  ).all(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId) as Array<{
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
    board: { type: board.boardType, ownerPlayerId: board.ownerPlayerId },
    players: account.role === "master" ? getCampaignQuestPlayers(campaign.id) : [],
    cards: cards.map((card) => {
      const sourceAllowed = !card.source_type || !card.source_id || board.boardType === "general" ||
        Boolean(board.ownerPlayerId && investigationSourceVisibleToPlayer(campaign.id, card.source_type, card.source_id, board.ownerPlayerId));
      const source = card.source_type && card.source_id && sourceAllowed
        ? resolveInvestigationSource(campaign.id, card.source_type, card.source_id, board.ownerPlayerId ?? undefined)
        : null;
      return {
        id: card.id,
        title: card.title,
        content: card.content,
        kind: card.kind,
        imageAssetId: card.image_asset_id,
        imageUrl: campaignImageUrl(campaign.id, card.image_asset_id),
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
  if (input.imageAssetId && !campaignImageExists(campaign.id, input.imageAssetId)) {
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
  const position = database.prepare(
    "SELECT COUNT(*) AS total FROM campaign_investigation_cards WHERE campaign_id = ? AND board_type = ? AND ((? IS NULL AND owner_player_id IS NULL) OR owner_player_id = ?)",
  ).get(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId) as { total: number };
  const index = position.total;
  const x = 48 + (index % 5) * 270;
  const y = 48 + (Math.floor(index / 5) % 5) * 220;
  const id = randomUUID();
  const now = new Date().toISOString();
  database.prepare(
    "INSERT INTO campaign_investigation_cards (id, campaign_id, created_by_user_id, title, content, kind, image_asset_id, board_type, owner_player_id, source_type, source_id, x, y, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, campaign.id, account.id, input.title, input.content, input.kind, input.imageAssetId, board.boardType, board.ownerPlayerId, input.sourceType, input.sourceId, x, y, now, now);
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
  const x = typeof body.x === "number" ? Math.trunc(body.x) : Number.NaN;
  const y = typeof body.y === "number" ? Math.trunc(body.y) : Number.NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 5000 || y > 5000) {
    response.status(400).json({ error: "A posição do cartão é inválida." });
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
    "SELECT id FROM campaign_investigation_cards WHERE campaign_id = ? AND board_type = ? AND ((? IS NULL AND owner_player_id IS NULL) OR owner_player_id = ?) AND id IN (?, ?)",
  ).all(campaign.id, board.boardType, board.ownerPlayerId, board.ownerPlayerId, sourceCardId, targetCardId) as Array<{ id: string }>;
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
const token = parseCookie(socket.request.headers.cookie, AUTH_COOKIE_NAME);
const session = token ? findAccountByToken(token) : null;
if (!session) {
  next(new Error("AUTH_REQUIRED"));
  return;
}
(socket.data as AuthenticatedSocketData).account = session.account;
(socket.data as AuthenticatedSocketData).authTokenHash = session.tokenHash;
next();
});

io.on("connection", (socket: SessionSocket) => {
const account = socket.data.account;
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

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";
httpServer.listen(port, host, () => {
console.log("Nordemval local server listening on http://" + host + ":" + port);
console.log("Local data directory: " + dataDirectory);
});
