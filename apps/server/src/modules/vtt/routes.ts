import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

type VttMapRow = {
  id: string;
  campaign_id: string;
  name: string;
  width: number;
  height: number;
  background_asset_id: string | null;
  state_json: string;
  is_published: number;
  created_at: string;
  updated_at: string;
};

type VttDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  emitMapUpdate: (campaignId: string, mapId: string) => void;
};

function mapToApi(row: VttMapRow, viewerIsMaster = true) {
  const state = JSON.parse(row.state_json) as Record<string, unknown>;
  if (!viewerIsMaster) {
    const objects = Array.isArray(state.objects) ? state.objects as Array<Record<string, unknown>> : [];
    state.objects = objects
      .filter((object) => object.hidden !== true || object.revealed === true)
      .map((object) => {
        const { linkedSegmentId: _linkedSegmentId, ...visibleObject } = object;
        return visibleObject;
      });
    const segments = Array.isArray(state.segments) ? state.segments as Array<Record<string, unknown>> : [];
    state.segments = segments.map((segment) => {
      if (segment.secret === true && segment.revealed !== true) {
        const { secret: _secret, revealed: _revealed, open: _open, ...wall } = segment;
        return { ...wall, type: "wall" };
      }
      if (segment.secret === true) {
        const { secret: _secret, revealed: _revealed, ...visibleDoor } = segment;
        return visibleDoor;
      }
      return segment;
    });
  }
  return {
    id: row.id,
    campaignId: row.campaign_id,
    name: row.name,
    width: row.width,
    height: row.height,
    backgroundAssetId: row.background_asset_id,
    state,
    published: Boolean(row.is_published),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}


type VttStateObject = Record<string, unknown>;

function gridSizeOf(state: VttStateObject): number {
  const grid = state.grid && typeof state.grid === "object" ? state.grid as Record<string, unknown> : {};
  const size = Number(grid.size);
  return Number.isInteger(size) && size >= 20 && size <= 200 ? size : 50;
}

function gridTokenSizeOf(state: VttStateObject): number {
  const grid = state.grid && typeof state.grid === "object" ? state.grid as Record<string, unknown> : {};
  const size = Number(grid.tokenSize);
  return Number.isInteger(size) && size >= 20 && size <= 200 ? size : 42;
}

function tokenSizeOf(token: Record<string, unknown>, state: VttStateObject): number {
  const size = Number(token.size);
  return Number.isInteger(size) && size >= 20 && size <= 200 ? size : gridTokenSizeOf(state);
}

function snapToGrid(value: number, limit: number, size: number): number {
  const half = size / 2;
  const snapped = Math.round((value - half) / size) * size + half;
  return Math.max(Math.min(half, limit / 2), Math.min(Math.max(half, limit - half), snapped));
}

function snapToGridLine(value: number, limit: number, size: number): number {
  return Math.max(0, Math.min(limit, Math.round(value / size) * size));
}

function pointToSegmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSquared));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function normalizeVttState(input: VttStateObject, mapWidth: number, mapHeight: number): VttStateObject {
  const grid = input.grid && typeof input.grid === "object" ? input.grid as Record<string, unknown> : {};
  const enabled = grid.enabled === true;
  const size = gridSizeOf(input);
  const tokenSize = gridTokenSizeOf(input);
  if (!enabled) return { ...input, grid: { enabled: false, size, tokenSize } };

  const snapItems = (items: unknown) => Array.isArray(items)
    ? items.map((item) => {
      if (!item || typeof item !== "object") return item;
      const point = item as Record<string, unknown>;
      return {
        ...point,
        ...(typeof point.x === "number" && Number.isFinite(point.x) ? { x: snapToGrid(point.x, mapWidth, size) } : {}),
        ...(typeof point.y === "number" && Number.isFinite(point.y) ? { y: snapToGrid(point.y, mapHeight, size) } : {}),
      };
    })
    : items;
  const segments = Array.isArray(input.segments)
    ? input.segments.map((item) => {
      if (!item || typeof item !== "object") return item;
      const segment = item as Record<string, unknown>;
      return {
        ...segment,
        ...(typeof segment.x1 === "number" && Number.isFinite(segment.x1) ? { x1: snapToGridLine(segment.x1, mapWidth, size) } : {}),
        ...(typeof segment.y1 === "number" && Number.isFinite(segment.y1) ? { y1: snapToGridLine(segment.y1, mapHeight, size) } : {}),
        ...(typeof segment.x2 === "number" && Number.isFinite(segment.x2) ? { x2: snapToGridLine(segment.x2, mapWidth, size) } : {}),
        ...(typeof segment.y2 === "number" && Number.isFinite(segment.y2) ? { y2: snapToGridLine(segment.y2, mapHeight, size) } : {}),
      };
    })
    : input.segments;
  return { ...input, grid: { enabled: true, size, tokenSize }, tokens: snapItems(input.tokens), objects: snapItems(input.objects), segments };
}


type VttSegment = { id?: string; type?: string; x1?: number; y1?: number; x2?: number; y2?: number; open?: boolean; secret?: boolean; revealed?: boolean };

function segmentToSegmentDistance(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegmentDistance(ax, ay, cx, cy, dx, dy),
    pointToSegmentDistance(bx, by, cx, cy, dx, dy),
    pointToSegmentDistance(cx, cy, ax, ay, bx, by),
    pointToSegmentDistance(dx, dy, ax, ay, bx, by),
  );
}


function segmentSidesChange(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const side = (px: number, py: number) => (dx - cx) * (py - cy) - (dy - cy) * (px - cx);
  const startSide = side(ax, ay);
  const endSide = side(bx, by);
  return startSide * endSide < -0.001;
}

function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const cross = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const onSegment = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    rx >= Math.min(px, qx) - 0.001 && rx <= Math.max(px, qx) + 0.001 &&
    ry >= Math.min(py, qy) - 0.001 && ry <= Math.max(py, qy) + 0.001;
  const o1 = cross(ax, ay, bx, by, cx, cy);
  const o2 = cross(ax, ay, bx, by, dx, dy);
  const o3 = cross(cx, cy, dx, dy, ax, ay);
  const o4 = cross(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  return (Math.abs(o1) <= 0.001 && onSegment(ax, ay, bx, by, cx, cy)) ||
    (Math.abs(o2) <= 0.001 && onSegment(ax, ay, bx, by, dx, dy)) ||
    (Math.abs(o3) <= 0.001 && onSegment(cx, cy, dx, dy, ax, ay)) ||
    (Math.abs(o4) <= 0.001 && onSegment(cx, cy, dx, dy, bx, by));
}

function campaignAccess(database: DatabaseSync, campaignId: string, account: Account) {
  return database.prepare(`
    SELECT c.id, c.owner_user_id
    FROM campaigns c
    INNER JOIN campaign_members m ON m.campaign_id = c.id
    WHERE c.id = ? AND m.user_id = ?
  `).get(campaignId, account.id) as { id: string; owner_user_id: string } | undefined;
}

export function registerVttRoutes(app: Application, dependencies: VttDependencies): void {
  const { database, requireAuth, getAccount, emitMapUpdate } = dependencies;

  database.exec(`
    CREATE TABLE IF NOT EXISTS campaign_vtt_maps (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 2000 CHECK (width BETWEEN 320 AND 10000),
      height INTEGER NOT NULL DEFAULT 1400 CHECK (height BETWEEN 240 AND 10000),
      background_asset_id TEXT,
      state_json TEXT NOT NULL DEFAULT '{}',
      is_published INTEGER NOT NULL DEFAULT 0 CHECK (is_published IN (0, 1)),
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campaign_vtt_maps_campaign
      ON campaign_vtt_maps(campaign_id, created_at);
    CREATE TABLE IF NOT EXISTS campaign_vtt_exploration (
      map_id TEXT NOT NULL REFERENCES campaign_vtt_maps(id) ON DELETE CASCADE,
      player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      polygons_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (map_id, player_user_id)
    );
  `);

  app.get("/api/campaigns/:campaignId/vtt/maps", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign) {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }

    const rows = database.prepare(`
      SELECT * FROM campaign_vtt_maps
      WHERE campaign_id = ? AND (? = 1 OR is_published = 1)
      ORDER BY created_at ASC
    `).all(campaignId, account.role === "master" ? 1 : 0) as VttMapRow[];

    response.json({ maps: rows.map((row) => mapToApi(row, account.role === "master")) });
  });

  app.post("/api/campaigns/:campaignId/vtt/maps", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || campaign.owner_user_id !== account.id || account.role !== "master") {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }

    const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
    const width = Number(request.body?.width ?? 2000);
    const height = Number(request.body?.height ?? 1400);
    if (name.length < 2 || name.length > 80) {
      response.status(400).json({ error: "O nome do mapa deve ter entre 2 e 80 caracteres." });
      return;
    }
    if (!Number.isInteger(width) || width < 320 || width > 10000 ||
        !Number.isInteger(height) || height < 240 || height > 10000) {
      response.status(400).json({ error: "As dimensões do mapa são inválidas." });
      return;
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    database.prepare(`
      INSERT INTO campaign_vtt_maps
        (id, campaign_id, name, width, height, created_by_user_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, campaignId, name, width, height, account.id, now, now);

    emitMapUpdate(campaignId, id);
    const row = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ?").get(id) as VttMapRow;
    response.status(201).json({ map: mapToApi(row) });
  });

  app.patch("/api/campaigns/:campaignId/vtt/maps/:mapId", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || campaign.owner_user_id !== account.id || account.role !== "master") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }

    const existing = database.prepare(
      "SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?",
    ).get(mapId, campaignId) as VttMapRow | undefined;
    if (!existing) {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }

    const name = request.body?.name === undefined ? existing.name :
      typeof request.body.name === "string" ? request.body.name.trim() : "";
    const published = request.body?.published === undefined ? Boolean(existing.is_published) :
      request.body.published;
    const backgroundAssetId = request.body?.backgroundAssetId === undefined
      ? existing.background_asset_id
      : request.body.backgroundAssetId;
    const width = request.body?.width === undefined ? existing.width : Number(request.body.width);
    const height = request.body?.height === undefined ? existing.height : Number(request.body.height);
    const rawState = request.body?.state === undefined
      ? JSON.parse(existing.state_json) as Record<string, unknown>
      : request.body.state;
    const state = rawState && typeof rawState === "object" && !Array.isArray(rawState)
      ? normalizeVttState(rawState as Record<string, unknown>, width, height)
      : rawState;

    if (name.length < 2 || name.length > 80) {
      response.status(400).json({ error: "O nome do mapa deve ter entre 2 e 80 caracteres." });
      return;
    }
    if (typeof published !== "boolean") {
      response.status(400).json({ error: "O estado de publicação é inválido." });
      return;
    }
    if (backgroundAssetId !== null && (typeof backgroundAssetId !== "string" ||
        !database.prepare("SELECT 1 FROM campaign_assets WHERE id = ? AND campaign_id = ?")
          .get(backgroundAssetId, campaignId))) {
      response.status(400).json({ error: "A imagem de fundo não pertence a esta campanha." });
      return;
    }
    if (!Number.isInteger(width) || width < 320 || width > 10000 ||
        !Number.isInteger(height) || height < 240 || height > 10000) {
      response.status(400).json({ error: "As dimensões do mapa são inválidas." });
      return;
    }
    if (!state || typeof state !== "object" || Array.isArray(state) ||
        JSON.stringify(state).length > 2_000_000) {
      response.status(400).json({ error: "O estado do mapa é inválido ou excede 2 MB." });
      return;
    }

    const updatedAt = new Date().toISOString();
    database.prepare(`
      UPDATE campaign_vtt_maps
      SET name = ?, width = ?, height = ?, background_asset_id = ?, state_json = ?, is_published = ?, updated_at = ?
      WHERE id = ? AND campaign_id = ?
    `).run(name, width, height, backgroundAssetId, JSON.stringify(state), published ? 1 : 0, updatedAt, mapId, campaignId);

    emitMapUpdate(campaignId, mapId);
    const row = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ?").get(mapId) as VttMapRow;
    response.json({ map: mapToApi(row) });
  });



  app.get("/api/campaigns/:campaignId/vtt/maps/:mapId/exploration", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || account.role !== "player") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const map = database.prepare(
      "SELECT id, state_json FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ? AND is_published = 1",
    ).get(mapId, campaignId) as { id: string; state_json: string } | undefined;
    if (!map) {
      response.status(404).json({ error: "Mapa não encontrado ou não publicado." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
    if (!tokens.some((token) => token.playerId === account.id)) {
      response.status(404).json({ error: "Seu personagem ainda não possui um token neste mapa." });
      return;
    }
    const row = database.prepare(
      "SELECT polygons_json FROM campaign_vtt_exploration WHERE map_id = ? AND player_user_id = ?",
    ).get(mapId, account.id) as { polygons_json: string } | undefined;
    let polygons: Array<Array<{ x: number; y: number }>> = [];
    try {
      polygons = row ? JSON.parse(row.polygons_json) as Array<Array<{ x: number; y: number }>> : [];
    } catch {
      polygons = [];
    }
    response.json({ polygons });
  });

  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/exploration", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || account.role !== "player") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const map = database.prepare(
      "SELECT id, width, height, state_json FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ? AND is_published = 1",
    ).get(mapId, campaignId) as { id: string; width: number; height: number; state_json: string } | undefined;
    if (!map) {
      response.status(404).json({ error: "Mapa não encontrado ou não publicado." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
    if (!tokens.some((token) => token.playerId === account.id)) {
      response.status(404).json({ error: "Seu personagem ainda não possui um token neste mapa." });
      return;
    }

    const input = request.body?.polygons;
    if (!Array.isArray(input) || input.length < 1 || input.length > 40) {
      response.status(400).json({ error: "Envie de 1 a 40 áreas exploradas por vez." });
      return;
    }
    const nextPolygons: Array<Array<{ x: number; y: number }>> = [];
    for (const polygon of input) {
      if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 420) {
        response.status(400).json({ error: "Uma das áreas exploradas é inválida." });
        return;
      }
      const points: Array<{ x: number; y: number }> = [];
      for (const point of polygon) {
        if (!point || typeof point !== "object" ||
            typeof point.x !== "number" || !Number.isFinite(point.x) ||
            typeof point.y !== "number" || !Number.isFinite(point.y)) {
          response.status(400).json({ error: "Uma das coordenadas exploradas é inválida." });
          return;
        }
        points.push({
          x: Math.max(0, Math.min(map.width, point.x)),
          y: Math.max(0, Math.min(map.height, point.y)),
        });
      }
      nextPolygons.push(points);
    }

    const existing = database.prepare(
      "SELECT polygons_json FROM campaign_vtt_exploration WHERE map_id = ? AND player_user_id = ?",
    ).get(mapId, account.id) as { polygons_json: string } | undefined;
    let stored: Array<Array<{ x: number; y: number }>> = [];
    try {
      stored = existing ? JSON.parse(existing.polygons_json) as Array<Array<{ x: number; y: number }>> : [];
    } catch {
      stored = [];
    }
    const combined = [...stored, ...nextPolygons].slice(-320);
    const serialized = JSON.stringify(combined);
    if (serialized.length > 1_800_000) {
      response.status(413).json({ error: "O histórico de exploração deste mapa atingiu o limite de armazenamento." });
      return;
    }
    const updatedAt = new Date().toISOString();
    database.prepare(
      "INSERT INTO campaign_vtt_exploration (map_id, player_user_id, polygons_json, updated_at) " +
      "VALUES (?, ?, ?, ?) ON CONFLICT(map_id, player_user_id) " +
      "DO UPDATE SET polygons_json = excluded.polygons_json, updated_at = excluded.updated_at",
    ).run(mapId, account.id, serialized, updatedAt);
    response.json({ ok: true, polygons: combined.length, updatedAt });
  });

  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/tokens", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || campaign.owner_user_id !== account.id || account.role !== "master") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const playerId = typeof request.body?.playerId === "string" ? request.body.playerId : "";
    const map = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?").get(mapId, campaignId) as VttMapRow | undefined;
    const member = database.prepare(
      "SELECT u.display_name, c.data_json FROM campaign_members m INNER JOIN users u ON u.id = m.user_id INNER JOIN campaign_characters c ON c.campaign_id = m.campaign_id AND c.player_user_id = m.user_id WHERE m.campaign_id = ? AND m.user_id = ? AND u.role = 'player'"
    ).get(campaignId, playerId) as { display_name: string; data_json: string } | undefined;
    if (!map || !member) {
      response.status(404).json({ error: "Jogador ou ficha não encontrada nesta campanha." });
      return;
    }
    const character = JSON.parse(member.data_json) as { name?: string; portraitImageId?: string | null };
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
    if (tokens.some((token) => token.playerId === playerId)) {
      response.status(409).json({ error: "Este personagem já possui um token neste mapa." });
      return;
    }
    const token = {
      id: randomUUID(),
      playerId,
      name: typeof character.name === "string" && character.name.trim() ? character.name.trim() : member.display_name,
      portraitImageId: typeof character.portraitImageId === "string" ? character.portraitImageId : null,
      x: map.width / 2,
      y: map.height / 2,
      color: "#8d9c79",
      size: gridTokenSizeOf(state),
    };
    const nextState = normalizeVttState({ ...state, tokens: [...tokens, token] }, map.width, map.height);
    const savedTokens = Array.isArray(nextState.tokens) ? nextState.tokens as Array<Record<string, unknown>> : [];
    const savedToken = savedTokens.find((item) => item.id === token.id) ?? token;
    database.prepare("UPDATE campaign_vtt_maps SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextState), new Date().toISOString(), mapId);
    emitMapUpdate(campaignId, mapId);
    const updated = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ?").get(mapId) as VttMapRow;
    response.status(201).json({ map: mapToApi(updated), token: savedToken });
  });

  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/tokens/:tokenId/move", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const tokenId = String(request.params.tokenId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign) {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const map = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?").get(mapId, campaignId) as VttMapRow | undefined;
    if (!map || !map.is_published) {
      response.status(404).json({ error: "Mapa não encontrado ou não publicado." });
      return;
    }
    const x = Number(request.body?.x);
    const y = Number(request.body?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      response.status(400).json({ error: "Posição do token inválida." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
    const token = tokens.find((item) => item.id === tokenId);
    if (!token || (account.role !== "master" && token.playerId !== account.id)) {
      response.status(403).json({ error: "Você só pode mover o token do seu personagem." });
      return;
    }
    if (account.role === "master" && campaign.owner_user_id !== account.id) {
      response.status(403).json({ error: "Você não administra esta campanha." });
      return;
    }
    const oldX = Number(token.x);
    const oldY = Number(token.y);
    const gridConfig = state.grid && typeof state.grid === "object" ? state.grid as Record<string, unknown> : {};
    if (account.role !== "master") {
      const characterRow = database.prepare(
        "SELECT data_json FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
      ).get(campaignId, account.id) as { data_json: string } | undefined;
      let movementRange = 6;
      if (characterRow) {
        try {
          const character = JSON.parse(characterRow.data_json) as Record<string, unknown>;
          const value = Number(character.movementRange);
          if (Number.isFinite(value)) movementRange = Math.max(1, Math.min(20, Math.trunc(value)));
        } catch {
          movementRange = 6;
        }
      }
      const movementUnit = gridSizeOf(state);
      const requestedDistance = Math.hypot(x - oldX, y - oldY);
      if (requestedDistance > movementRange * movementUnit + 0.5) {
        response.status(409).json({ error: "Esse movimento ultrapassa o deslocamento disponível na sua ficha." });
        return;
      }
    }
    const segments = Array.isArray(state.segments) ? state.segments as VttSegment[] : [];
    if (account.role !== "master") {
      const blocked = segments.some((segment) => {
        if (typeof segment.x1 !== "number" || typeof segment.y1 !== "number" ||
            typeof segment.x2 !== "number" || typeof segment.y2 !== "number") return false;
        if (!(segment.type === "wall" || segment.type === "window" || (segment.type === "door" && segment.open !== true))) {
          return false;
        }
        const pathDistance = segmentToSegmentDistance(
          oldX, oldY, x, y, segment.x1, segment.y1, segment.x2, segment.y2,
        );
        const startDistance = pointToSegmentDistance(oldX, oldY, segment.x1, segment.y1, segment.x2, segment.y2);
        const endDistance = pointToSegmentDistance(x, y, segment.x1, segment.y1, segment.x2, segment.y2);
        // Check the entire swept path, not only the destination. This prevents a long drag
        // from teleporting through a barrier and ending far away on the other side.
        const collisionRadius = Math.max(12, tokenSizeOf(token, state) / 2 + 4);
        const crossesToTheOtherSide = segmentSidesChange(
          oldX, oldY, x, y, segment.x1, segment.y1, segment.x2, segment.y2,
        );
        // If the GM drew a barrier over an existing token, let the player leave the overlap
        // on the same side. Never grant this recovery exception when the path crosses the wall.
        const escapingExistingOverlap = startDistance < collisionRadius &&
          endDistance > startDistance + 0.5 && !crossesToTheOtherSide;
        return pathDistance < collisionRadius - 0.25 && !escapingExistingOverlap;
      });
      if (blocked) {
        response.status(409).json({ error: "Há uma parede, janela ou porta fechada bloqueando esse caminho." });
        return;
      }
    }
    const grid = state.grid && typeof state.grid === "object" ? state.grid as Record<string, unknown> : {};
    if (grid.enabled === true) {
      const size = gridSizeOf(state);
      token.x = snapToGrid(x, map.width, size);
      token.y = snapToGrid(y, map.height, size);
    } else {
      token.x = Math.max(0, Math.min(map.width, x));
      token.y = Math.max(0, Math.min(map.height, y));
    }
    database.prepare("UPDATE campaign_vtt_maps SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(state), new Date().toISOString(), mapId);
    emitMapUpdate(campaignId, mapId);
    response.json({ ok: true, token });
  });


  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/objects", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || campaign.owner_user_id !== account.id || account.role !== "master") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const map = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?")
      .get(mapId, campaignId) as VttMapRow | undefined;
    if (!map) {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }
    const type = request.body?.type;
    if (!["chest", "mechanism", "lever"].includes(type)) {
      response.status(400).json({ error: "Tipo de objeto inválido." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const objects = Array.isArray(state.objects) ? state.objects as Array<Record<string, unknown>> : [];
    if (objects.length >= 200) {
      response.status(409).json({ error: "Este mapa já atingiu o limite de 200 objetos." });
      return;
    }
    const object = {
      id: randomUUID(),
      type,
      name: typeof request.body?.name === "string" && request.body.name.trim()
        ? request.body.name.trim().slice(0, 48)
        : type === "chest" ? "Baú" : type === "lever" ? "Alavanca" : "Mecanismo",
      x: Math.round(map.width / 2),
      y: Math.round(map.height / 2) + (objects.length % 7) * 56,
      active: false,
      ...(type === "lever" ? { hidden: true, revealed: false, linkedSegmentId: null } : {}),
    };
    const nextState = normalizeVttState({ ...state, objects: [...objects, object] }, map.width, map.height);
    const savedObjects = Array.isArray(nextState.objects) ? nextState.objects as Array<Record<string, unknown>> : [];
    const savedObject = savedObjects.find((item) => item.id === object.id) ?? object;
    database.prepare("UPDATE campaign_vtt_maps SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextState), new Date().toISOString(), mapId);
    emitMapUpdate(campaignId, mapId);
    const updated = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ?").get(mapId) as VttMapRow;
    response.status(201).json({ map: mapToApi(updated), object: savedObject });
  });

  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/objects/:objectId/interact", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const objectId = String(request.params.objectId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign) {
      response.status(404).json({ error: "Objeto não encontrado." });
      return;
    }
    const map = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?")
      .get(mapId, campaignId) as VttMapRow | undefined;
    if (!map || (account.role !== "master" && !map.is_published)) {
      response.status(404).json({ error: "Objeto não encontrado." });
      return;
    }
    if (account.role === "master" && campaign.owner_user_id !== account.id) {
      response.status(403).json({ error: "Você não administra esta campanha." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const objects = Array.isArray(state.objects) ? state.objects as Array<Record<string, unknown>> : [];
    const object = objects.find((item) => item.id === objectId);
    if (!object) {
      response.status(404).json({ error: "Objeto não encontrado." });
      return;
    }
    if (account.role !== "master" && object.hidden === true && object.revealed !== true) {
      response.status(404).json({ error: "Objeto não encontrado." });
      return;
    }
    if (account.role !== "master") {
      const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
      const playerToken = tokens.find((token) => token.playerId === account.id);
      if (!playerToken) {
        response.status(403).json({ error: "Seu personagem ainda não está neste mapa." });
        return;
      }
      const dx = Number(playerToken.x) - Number(object.x);
      const dy = Number(playerToken.y) - Number(object.y);
      const grid = state.grid && typeof state.grid === "object" ? state.grid as Record<string, unknown> : {};
      const reach = grid.enabled === true ? gridSizeOf(state) * 1.5 : 100;
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) > reach) {
        response.status(409).json({ error: "Aproxime seu personagem para interagir com este objeto." });
        return;
      }
    }
    let linkedDoor: VttSegment | undefined;
    if (object.type === "lever") {
      const linkedSegmentId = typeof object.linkedSegmentId === "string" ? object.linkedSegmentId : "";
      const segments = Array.isArray(state.segments) ? state.segments as VttSegment[] : [];
      linkedDoor = segments.find((segment) => segment.id === linkedSegmentId);
      if (!linkedDoor || linkedDoor.type !== "door" || linkedDoor.secret !== true) {
        response.status(409).json({ error: "Esta alavanca ainda não está conectada a uma porta secreta." });
        return;
      }
    }
    object.active = !Boolean(object.active);
    if (linkedDoor) {
      linkedDoor.revealed = true;
      linkedDoor.open = Boolean(object.active);
    }
    database.prepare("UPDATE campaign_vtt_maps SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(state), new Date().toISOString(), mapId);
    emitMapUpdate(campaignId, mapId);
    const { linkedSegmentId: _linkedSegmentId, ...visibleObject } = object;
    response.json({
      ok: true,
      object: account.role === "master" ? object : visibleObject,
      ...(account.role === "master" && linkedDoor ? { segment: linkedDoor } : {}),
    });
  });


  app.post("/api/campaigns/:campaignId/vtt/maps/:mapId/segments/:segmentId/interact", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const segmentId = String(request.params.segmentId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign) {
      response.status(404).json({ error: "Porta não encontrada." });
      return;
    }
    const map = database.prepare("SELECT * FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?")
      .get(mapId, campaignId) as VttMapRow | undefined;
    if (!map || (account.role !== "master" && !map.is_published)) {
      response.status(404).json({ error: "Porta não encontrada." });
      return;
    }
    if (account.role === "master" && campaign.owner_user_id !== account.id) {
      response.status(403).json({ error: "Você não administra esta campanha." });
      return;
    }
    const state = JSON.parse(map.state_json) as Record<string, unknown>;
    const segments = Array.isArray(state.segments) ? state.segments as VttSegment[] : [];
    const segment = segments.find((item) => item.id === segmentId);
    if (!segment || segment.type !== "door" ||
        (account.role !== "master" && segment.secret === true && segment.revealed !== true)) {
      response.status(404).json({ error: "Porta não encontrada." });
      return;
    }
    if (account.role !== "master") {
      const tokens = Array.isArray(state.tokens) ? state.tokens as Array<Record<string, unknown>> : [];
      const playerToken = tokens.find((token) => token.playerId === account.id);
      if (!playerToken) {
        response.status(403).json({ error: "Seu personagem ainda não está neste mapa." });
        return;
      }
      const reach = (state.grid && typeof state.grid === "object" && (state.grid as Record<string, unknown>).enabled === true)
        ? gridSizeOf(state) * 1.5 : 100;
      if (pointToSegmentDistance(
        Number(playerToken.x), Number(playerToken.y),
        Number(segment.x1), Number(segment.y1), Number(segment.x2), Number(segment.y2),
      ) > reach) {
        response.status(409).json({ error: "Aproxime seu personagem para abrir ou fechar esta porta." });
        return;
      }
    }
    segment.open = segment.open !== true;
    database.prepare("UPDATE campaign_vtt_maps SET state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(state), new Date().toISOString(), mapId);
    emitMapUpdate(campaignId, mapId);
    if (account.role === "master") {
      response.json({ ok: true, segment });
    } else {
      const { secret: _secret, revealed: _revealed, ...visibleSegment } = segment;
      response.json({ ok: true, segment: visibleSegment });
    }
  });

  app.delete("/api/campaigns/:campaignId/vtt/maps/:mapId", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const mapId = String(request.params.mapId);
    const campaign = campaignAccess(database, campaignId, account);
    if (!campaign || campaign.owner_user_id !== account.id || account.role !== "master") {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }

    const result = database.prepare(
      "DELETE FROM campaign_vtt_maps WHERE id = ? AND campaign_id = ?",
    ).run(mapId, campaignId);
    if (Number(result.changes) === 0) {
      response.status(404).json({ error: "Mapa não encontrado." });
      return;
    }

    emitMapUpdate(campaignId, mapId);
    response.json({ ok: true });
  });
}
