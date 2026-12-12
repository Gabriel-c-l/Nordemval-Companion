import { CampaignImageField } from "./CampaignImageField";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent, type WheelEvent } from "react";
import type { Socket } from "socket.io-client";
import { campaignSocket } from "./realtime";
import "./VttWorkspace.css";

type VttToken = {
  id: string; name: string; x: number; y: number; color: string; size?: number; playerId?: string; portraitImageId?: string | null;
  entityType?: "character" | "enemy";
  hitPoints?: { current: number; maximum: number; temporary?: number };
  resource?: { name: string; current: number; maximum: number };
  inventoryText?: string;
};
type VttCatalogItem = {
  mapId?:string;region?:string;
  id: string; name: string; description: string; category: string;
  inventoryImageAssetId: string | null; inventoryImageUrl: string | null;
  mapImageAssetId: string | null; mapImageUrl: string | null;
};
type VttGroundItem = {
  id: string; catalogItemId: string; name: string; description: string; category: string;
  imageAssetId: string | null; imageUrl: string | null; mapImageAssetId: string | null; mapImageUrl: string | null;
  x: number; y: number; size: number; quantity: number; visibleToPlayers: boolean; collected: boolean;
};
type VttEffect = { id: string; effectType: string; name: string; value: number; expiresAt: string; remainingSeconds: number };
type VttInventoryItem = { id: string; name: string; description: string; category: string; quantity: number; weightKg: number; imageUrl: string | null; equipmentSlot: string | null };
type VttCarrying = { inventoryWeightKg: number; coinWeightKg: number; totalWeightKg: number; capacityKg: number; overloaded: boolean; movementFactor: number };
type VttCharacter = {
  playerId: string;
  playerName: string;
  character: {
    name: string; portraitImageId: string | null; movementRange?: number; visionRange?: number; carryingCapacityKg?: number;
    hitPoints?: { current: number; maximum: number; temporary: number };
    resource?: { name: string; current: number; maximum: number };
    abilities?: { strength: number; dexterity: number; constitution: number; intelligence: number; wisdom: number; charisma: number };
  } | null;
  carrying?: VttCarrying;
  activeEffects?: VttEffect[];
  inventory?: VttInventoryItem[];
  wallet?: { balanceCp: number };
};
type MapPoint = { x: number; y: number };
type ExplorationPolygon = MapPoint[];
type VttObject = { id: string; type: "chest" | "mechanism" | "lever"; name: string; x: number; y: number; active: boolean; hidden?: boolean; revealed?: boolean; linkedSegmentId?: string | null };
type VttSegment = { id: string; type: "wall" | "door" | "window"; x1: number; y1: number; x2: number; y2: number; open?: boolean; secret?: boolean; revealed?: boolean; displayAsWall?: boolean };
type FogStroke = { id: string; mode: "reveal" | "hide"; radius: number; points: Array<{ x: number; y: number }> };
type FogState = { enabled: boolean; strokes: FogStroke[] };
type DrawMode = "select" | "wall" | "door" | "window" | "erase" | "fog-reveal" | "fog-hide";
type VttWorkspaceMode = "build" | "preview" | "play";
type BuildFolder = "geometry" | "objects" | "visibility" | "grid" | "map";
type DraftSegment = { type: VttSegment["type"]; x1: number; y1: number; x2: number; y2: number };
type VttGridConfig = { enabled?: boolean; size?: number; tokenSize?: number };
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
  "campaign:character:update": (payload: { campaignId: string; playerId: string }) => void;
  "campaign:economy:update": (payload: { campaignId: string; playerId: string }) => void;
};
type Props = { initialMap?:string; campaignId: string; campaignName: string; isMaster: boolean; currentUserId: string };
type Viewport = { x: number; y: number; zoom: number };
type DragState = { pointerId: number; startX: number; startY: number; originX: number; originY: number } | null;

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...options,
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      ...(options.body && typeof options.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

function mapTokens(map: VttMap): VttToken[] {
  const tokens = map.state.tokens;
  return Array.isArray(tokens) ? tokens as VttToken[] : [];
}

function mapObjects(map: VttMap): VttObject[] {
  const objects = map.state.objects;
  return Array.isArray(objects) ? objects.filter((item) => {
    const object = item as VttObject;
    return object.type === "chest" || object.type === "mechanism" || object.type === "lever";
  }) as VttObject[] : [];
}

function mapSegments(map: VttMap): VttSegment[] {
  const segments = map.state.segments;
  return Array.isArray(segments) ? segments as VttSegment[] : [];
}

function categoryLabelsVtt(category: string): string {
  const labels: Record<string, string> = {
    equipment: "Equipamento",
    weapon: "Arma",
    armor: "Armadura",
    consumable: "Consumível",
    treasure: "Tesouro",
    quest: "Item de missão",
    thrown: "Arremessável",
    other: "Outro",
  };
  return labels[category] ?? "Outro";
}

function snapMapCoordinate(value: number, limit: number, size: number): number {
  const half = size / 2;
  const snapped = Math.round((value - half) / size) * size + half;
  return Math.max(Math.min(half, limit / 2), Math.min(Math.max(half, limit - half), snapped));
}

function snapMapLineCoordinate(value: number, limit: number, size: number): number {
  return Math.max(0, Math.min(limit, Math.round(value / size) * size));
}


function raySegmentDistance(
  origin: { x: number; y: number },
  direction: { x: number; y: number },
  segment: VttSegment,
  maxDistance: number,
): number | null {
  const sx = segment.x2 - segment.x1;
  const sy = segment.y2 - segment.y1;
  const qx = segment.x1 - origin.x;
  const qy = segment.y1 - origin.y;
  const denominator = direction.x * sy - direction.y * sx;
  if (Math.abs(denominator) < 0.000001) return null;
  const distance = (qx * sy - qy * sx) / denominator;
  const alongSegment = (qx * direction.y - qy * direction.x) / denominator;
  if (distance < 0.5 || distance > maxDistance || alongSegment < 0 || alongSegment > 1) return null;
  return distance;
}

function visibilityPolygonPoints(
  origin: MapPoint,
  radius: number,
  blockers: VttSegment[],
): MapPoint[] {
  const angles = new Set<number>();
  const rayCount = 240;
  for (let index = 0; index < rayCount; index++) {
    angles.add((Math.PI * 2 * index) / rayCount);
  }
  // Cast extra rays immediately beside each wall endpoint so corners stay crisp.
  for (const segment of blockers) {
    for (const point of [{ x: segment.x1, y: segment.y1 }, { x: segment.x2, y: segment.y2 }]) {
      const angle = Math.atan2(point.y - origin.y, point.x - origin.x);
      angles.add(angle - 0.0005);
      angles.add(angle);
      angles.add(angle + 0.0005);
    }
  }

  const points = Array.from(angles).sort((a, b) => a - b).map((angle) => {
    const direction = { x: Math.cos(angle), y: Math.sin(angle) };
    let distance = radius;
    for (const segment of blockers) {
      const hit = raySegmentDistance(origin, direction, segment, distance);
      if (hit !== null && hit < distance) distance = hit;
    }
    return {
      x: origin.x + direction.x * distance,
      y: origin.y + direction.y * distance,
    };
  });

  return points;
}

function polygonPath(points: MapPoint[]): string {
  if (points.length === 0) return "";
  return points.map((point, index) =>
    (index === 0 ? "M " : "L ") + point.x.toFixed(2) + " " + point.y.toFixed(2),
  ).join(" ") + " Z";
}

function boundedPolygon(points: MapPoint[], maximumPoints = 200): MapPoint[] {
  if (points.length <= maximumPoints) return points;
  const sampled: MapPoint[] = [];
  for (let index = 0; index < maximumPoints; index++) {
    sampled.push(points[Math.floor(index * points.length / maximumPoints)]);
  }
  return sampled;
}

const VTT_TOKEN_COLLISION_RADIUS = 25;

function tokenCollisionRadius(tokenSize: number): number {
  return Math.max(12, tokenSize / 2 + 4);
}

function pointToSegmentDistance(px: number, py: number, segment: VttSegment): number {
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - segment.x1, py - segment.y1);
  const t = Math.max(0, Math.min(1, ((px - segment.x1) * dx + (py - segment.y1) * dy) / lengthSquared));
  return Math.hypot(px - (segment.x1 + t * dx), py - (segment.y1 + t * dy));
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

function segmentSidesChange(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const side = (px: number, py: number) => (dx - cx) * (py - cy) - (dy - cy) * (px - cx);
  return side(ax, ay) * side(bx, by) < -0.001;
}

function segmentToSegmentDistance(
  ax: number, ay: number, bx: number, by: number, segment: VttSegment,
): number {
  if (segmentsIntersect(ax, ay, bx, by, segment.x1, segment.y1, segment.x2, segment.y2)) return 0;
  return Math.min(
    pointToSegmentDistance(ax, ay, segment),
    pointToSegmentDistance(bx, by, segment),
    pointToSegmentDistance(segment.x1, segment.y1, { x1: ax, y1: ay, x2: bx, y2: by } as VttSegment),
    pointToSegmentDistance(segment.x2, segment.y2, { x1: ax, y1: ay, x2: bx, y2: by } as VttSegment),
  );
}

function canMoveTokenAlongStep(
  from: { x: number; y: number },
  to: { x: number; y: number },
  segments: VttSegment[],
  collisionRadius = VTT_TOKEN_COLLISION_RADIUS,
): boolean {
  for (const segment of segments) {
    const solid = segment.type === "wall" || segment.type === "window" ||
      (segment.type === "door" && segment.open !== true);
    if (!solid) continue;

    const pathDistance = segmentToSegmentDistance(from.x, from.y, to.x, to.y, segment);
    if (pathDistance >= collisionRadius - 0.25) continue;

    const startDistance = pointToSegmentDistance(from.x, from.y, segment);
    const endDistance = pointToSegmentDistance(to.x, to.y, segment);
    const crossesToTheOtherSide = segmentSidesChange(
      from.x, from.y, to.x, to.y, segment.x1, segment.y1, segment.x2, segment.y2,
    );
    // A token overlapped by a newly drawn wall may leave that overlap, but cannot cross it.
    const escapingExistingOverlap = startDistance < collisionRadius &&
      endDistance > startDistance + 0.1 && !crossesToTheOtherSide;
    if (!escapingExistingOverlap) return false;
  }
  return true;
}

function moveTokenWithCollision(
  start: { x: number; y: number },
  target: { x: number; y: number },
  segments: VttSegment[],
  allowSliding: boolean,
  collisionRadius = VTT_TOKEN_COLLISION_RADIUS,
): { x: number; y: number } {
  const dx = target.x - start.x;
  const dy = target.y - start.y;
  const distance = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(distance / 4));
  let current = { ...start };

  // Sweep the token in small increments so a quick mouse movement cannot tunnel through a wall.
  for (let step = 1; step <= steps; step++) {
    const progress = step / steps;
    const desired = { x: start.x + dx * progress, y: start.y + dy * progress };
    if (canMoveTokenAlongStep(current, desired, segments, collisionRadius)) {
      current = desired;
      continue;
    }
    if (!allowSliding) break;

    // Try each axis independently. This lets the token slide along a wall instead of sticking.
    const candidates = [
      { x: desired.x, y: current.y },
      { x: current.x, y: desired.y },
    ].filter((candidate) => canMoveTokenAlongStep(current, candidate, segments, collisionRadius));
    if (candidates.length === 0) break;
    candidates.sort((a, b) =>
      Math.hypot(target.x - a.x, target.y - a.y) - Math.hypot(target.x - b.x, target.y - b.y),
    );
    current = candidates[0];
  }

  return current;
}

export function VttWorkspace({ initialMap,campaignId, campaignName, isMaster, currentUserId }: Props) {
  const [maps, setMaps] = useState<VttMap[]>([]);
  const [characters, setCharacters] = useState<VttCharacter[]>([]);
  const [catalogItems, setCatalogItems] = useState<VttCatalogItem[]>([]);
  const [groundItems, setGroundItems] = useState<VttGroundItem[]>([]);
  const [selectedCatalogItemId, setSelectedCatalogItemId] = useState("");
  const [selectedGroundItemId, setSelectedGroundItemId] = useState<string | null>(null);
  const [groundItemSizeDraft, setGroundItemSizeDraft] = useState(56);
  const [groundItemVisibleDraft, setGroundItemVisibleDraft] = useState(false);
  const [pickupItemId, setPickupItemId] = useState<string | null>(null);
  const [pickupBusy, setPickupBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [effectClock, setEffectClock] = useState(Date.now());
  const [selectedCharacterId, setSelectedCharacterId] = useState("");
  const [selectedMapId, setSelectedMapId] = useState<string | null>(initialMap||null);
  const [newMapName, setNewMapName] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [newObjectType, setNewObjectType] = useState<VttObject["type"]>("chest");
  const [workspaceMode, setWorkspaceMode] = useState<VttWorkspaceMode>(isMaster ? "build" : "play");
  const [buildFolder, setBuildFolder] = useState<BuildFolder | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [drawMode, setDrawMode] = useState<DrawMode>("select");
  const [draftSegment, setDraftSegment] = useState<DraftSegment | null>(null);
  const [eraserCursor, setEraserCursor] = useState<{ x: number; y: number } | null>(null);
  const [fogDraft, setFogDraft] = useState<FogStroke | null>(null);
  const [fogCursor, setFogCursor] = useState<{ x: number; y: number } | null>(null);
  const [fogBrushSize, setFogBrushSize] = useState(150);
  const [gridSizeDraft, setGridSizeDraft] = useState(50);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [selectedCombatTokenId, setSelectedCombatTokenId] = useState<string | null>(null);
  const [tokenSizeDraft, setTokenSizeDraft] = useState(42);
  const [portrait,setPortrait]=useState<string|null>(null);
  const [enemyNameDraft, setEnemyNameDraft] = useState("");
  const [enemyHpDraft, setEnemyHpDraft] = useState("20");
  const [enemyCurrentHpDraft, setEnemyCurrentHpDraft] = useState("20");
  const [enemyResourceNameDraft, setEnemyResourceNameDraft] = useState("Mana");
  const [enemyResourceDraft, setEnemyResourceDraft] = useState("0");
  const [enemyCurrentResourceDraft, setEnemyCurrentResourceDraft] = useState("0");
  const [enemyInventoryDraft, setEnemyInventoryDraft] = useState("");
  const [selectedObjectId, setSelectedObjectId] = useState<string | null>(null);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [objectNameDraft, setObjectNameDraft] = useState("");
  const [leverDoorDraft, setLeverDoorDraft] = useState("");
  const [leverRevealedDraft, setLeverRevealedDraft] = useState(false);
  const [selectedSecretDoorId, setSelectedSecretDoorId] = useState<string | null>(null);
  const [secretDoorDraft, setSecretDoorDraft] = useState(false);
  const [exploredPolygons, setExploredPolygons] = useState<ExplorationPolygon[]>([]);
  const [explorationReady, setExplorationReady] = useState(false);
  const [error, setError] = useState("");
  const selectedMapIdRef = useRef<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 28, y: 28, zoom: 0.45 });
  const [dragging, setDragging] = useState<DragState>(null);
  const [pan, setPan] = useState<DragState>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const latestMapState = useRef<Record<string, unknown>>({});
  const draggedTokenId = useRef<string | null>(null);
  const draggedObjectId = useRef<string | null>(null);
  const draggedGroundItemId = useRef<string | null>(null);
  const latestGroundItems = useRef<VttGroundItem[]>([]);
  const objectDragMoved = useRef(false);
  const drawingPointerId = useRef<number | null>(null);
  const eraserPointerId = useRef<number | null>(null);
  const lastEraserPoint = useRef<{ x: number; y: number } | null>(null);
  const eraserChanged = useRef(false);
  const fogPointerId = useRef<number | null>(null);
  const fogDraftRef = useRef<FogStroke | null>(null);
  const lastFogPoint = useRef<{ x: number; y: number } | null>(null);
  const lastExplorationCenter = useRef<MapPoint | null>(null);
  const lastExplorationVisionKey = useRef<string | null>(null);
  const explorationSaving = useRef(false);

  const mapVersion = useRef(0);
  const pendingRefresh = useRef<number | undefined>(undefined);
  const loadMaps = useCallback(async () => {
    window.clearTimeout(pendingRefresh.current);
    const version = ++mapVersion.current;
    try {
      const result = await request<{ maps: VttMap[] }>("/api/campaigns/" + campaignId + "/vtt/maps");
      if (version !== mapVersion.current) return;
      setMaps(result.maps);
      setSelectedMapId((current) =>
        current && result.maps.some((map) => map.id === current)
          ? current
          : result.maps.find((map) => map.published)?.id ?? result.maps[0]?.id ?? null,
      );
      setError("");
    } catch (cause) {
      if (version === mapVersion.current) setError(cause instanceof Error ? cause.message : "Não foi possível carregar os mapas.");
    } finally {
      if (version === mapVersion.current) setLoading(false);
    }
  }, [campaignId]);

  const loadCatalogItems = useCallback(async () => {
    if (!isMaster) {
      setCatalogItems([]);
      return;
    }
    try {
      const result = await request<{ items: VttCatalogItem[] }>("/api/campaigns/" + campaignId + "/economy/items");
      setCatalogItems(result.items);
      setSelectedCatalogItemId((current) => current || result.items[0]?.id || "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar o catálogo de itens.");
    }
  }, [campaignId, isMaster]);

  const groundVersion = useRef(0);
  const loadGroundItems = useCallback(async (mapId: string | null) => {
    const version = ++groundVersion.current;
    if (!mapId) {
      setGroundItems([]);
      latestGroundItems.current = [];
      return;
    }
    try {
      const result = await request<{ items: VttGroundItem[] }>("/api/campaigns/" + campaignId + "/vtt/maps/" + mapId + "/ground-items");
      if (version !== groundVersion.current || selectedMapIdRef.current !== mapId) return;
      setGroundItems(result.items);
      latestGroundItems.current = result.items;
    } catch (cause) {
      if (version !== groundVersion.current || selectedMapIdRef.current !== mapId) return;
      setGroundItems([]);
      latestGroundItems.current = [];
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar os itens deste mapa.");
    }
  }, [campaignId]);

  const loadCharacters = useCallback(async () => {
    try {
      const [result, economy] = await Promise.all([
        request<{ characters?: VttCharacter[]; playerId?: string; character?: VttCharacter["character"] }>("/api/campaigns/" + campaignId + "/characters"),
        request<Record<string, unknown>>("/api/campaigns/" + campaignId + "/economy"),
      ]);
      if (isMaster) {
        const available = result.characters ?? [];
        const players = Array.isArray(economy.players) ? economy.players as Array<Record<string, unknown>> : [];
        const enriched = available.map((item) => {
          const data = players.find((entry) => entry.playerId === item.playerId);
          return {
            ...item,
            carrying: data?.carrying as VttCarrying | undefined,
            activeEffects: Array.isArray(data?.activeEffects) ? data.activeEffects as VttEffect[] : [],
            inventory: Array.isArray(data?.inventory) ? data.inventory as VttInventoryItem[] : [],
            wallet: { balanceCp: Number(data?.balanceCp) || 0 },
          };
        });
        setCharacters(enriched.filter((item) => item.character));
        setSelectedCharacterId((current) => current || enriched.find((item) => item.character)?.playerId || "");
      } else {
        const available = result.playerId && result.character ? [{
          playerId: result.playerId,
          playerName: result.character.name,
          character: result.character,
          carrying: economy.carrying as VttCarrying | undefined,
          activeEffects: Array.isArray(economy.activeEffects) ? economy.activeEffects as VttEffect[] : [],
          inventory: Array.isArray(economy.inventory) ? economy.inventory as VttInventoryItem[] : [],
          wallet: economy.wallet as { balanceCp: number } | undefined,
        }] : [];
        setCharacters(available);
        setSelectedCharacterId((current) => current || result.playerId || "");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar as fichas e o inventário.");
    }
  }, [campaignId, isMaster]);

  useEffect(() => {
    const end = characters.reduce((latest, character) =>
      (character.activeEffects ?? []).reduce((time, effect) =>
        Math.max(time, Date.parse(effect.expiresAt) || 0), latest), 0);
    if (end <= Date.now()) return;
    setEffectClock(Date.now());
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (!document.hidden || now >= end) setEffectClock(now);
      if (now >= end) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [characters]);

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === workspaceRef.current);
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  useEffect(() => {
    void loadMaps();
    void loadCharacters();
    if (isMaster) void loadCatalogItems();
    const socket = campaignSocket as unknown as Socket<VttEvents>;
    let groundTimer: number | undefined;
    const syncAfterReconnect = () => {
      void loadMaps();
      void loadCharacters();
      void loadGroundItems(selectedMapIdRef.current);
      if (isMaster) void loadCatalogItems();
    };
    const handleUpdate = (payload: { campaignId: string; mapId: string }) => {
      if (payload.campaignId === campaignId) {
        window.clearTimeout(pendingRefresh.current);
        pendingRefresh.current = window.setTimeout(() => void loadMaps(), 80);
        if (payload.mapId === selectedMapIdRef.current) {
          window.clearTimeout(groundTimer);
          groundTimer = window.setTimeout(() => void loadGroundItems(selectedMapIdRef.current), 100);
        }
      }
    };
    const handleEconomyUpdate = (payload: { campaignId: string }) => {
      if (payload.campaignId === campaignId) {
        void loadCharacters();
        if (isMaster) void loadCatalogItems();
      }
    };
    const handleCharacterUpdate = (payload: { campaignId: string }) => {
      if (payload.campaignId === campaignId) void loadCharacters();
    };
    socket.on("connect", syncAfterReconnect);
    socket.on("campaign:vtt:update", handleUpdate);
    socket.on("campaign:character:update", handleCharacterUpdate);
    socket.on("campaign:economy:update", handleEconomyUpdate);
    return () => {
      window.clearTimeout(pendingRefresh.current);
      window.clearTimeout(groundTimer);
      socket.off("connect", syncAfterReconnect);
      socket.off("campaign:vtt:update", handleUpdate);
      socket.off("campaign:character:update", handleCharacterUpdate);
      socket.off("campaign:economy:update", handleEconomyUpdate);
    };
  }, [campaignId, isMaster, loadMaps, loadCharacters, loadCatalogItems, loadGroundItems]);

  useEffect(() => {
    void loadGroundItems(selectedMapId);
  }, [loadGroundItems, selectedMapId]);

  const selectedMap = maps.find((map) => map.id === selectedMapId) ?? null;
  const isBuilding = isMaster && workspaceMode === "build";
  const isPreviewing = isMaster && workspaceMode === "preview";
  const playerPerspective = !isMaster || isPreviewing;
  selectedMapIdRef.current = selectedMapId;
  const tokens = useMemo(() => selectedMap ? mapTokens(selectedMap) : [], [selectedMap]);
  const objects = useMemo(() => selectedMap ? mapObjects(selectedMap) : [], [selectedMap]);
  const segments = useMemo(() => selectedMap ? mapSegments(selectedMap) : [], [selectedMap]);
  const fogConfig = selectedMap?.state.fog && typeof selectedMap.state.fog === "object"
    ? selectedMap.state.fog as Partial<FogState>
    : null;
  const fogEnabled = fogConfig?.enabled === true;
  const fogStrokes = Array.isArray(fogConfig?.strokes) ? fogConfig.strokes : [];
  const fogPreviewStrokes = fogDraft ? [...fogStrokes, fogDraft] : fogStrokes;
  const gridConfig = selectedMap?.state.grid && typeof selectedMap.state.grid === "object"
    ? selectedMap.state.grid as VttGridConfig
    : null;
  const gridEnabled = gridConfig?.enabled === true;
  const gridSize = Number.isInteger(gridConfig?.size) && Number(gridConfig?.size) >= 20 && Number(gridConfig?.size) <= 200
    ? Number(gridConfig?.size)
    : 50;
  const defaultTokenSize = Number.isInteger(gridConfig?.tokenSize) && Number(gridConfig?.tokenSize) >= 20 && Number(gridConfig?.tokenSize) <= 200
    ? Number(gridConfig?.tokenSize)
    : 42;
  const selectedToken = tokens.find((token) => token.id === selectedTokenId) ?? null;
  const selectedCombatToken = tokens.find((token) => token.id === selectedCombatTokenId) ?? null;
  const selectedCombatCharacter = selectedCombatToken?.playerId
    ? characters.find((item) => item.playerId === selectedCombatToken.playerId) ?? null
    : null;
  const selectedTokenSize = selectedToken?.size ?? defaultTokenSize;
  const selectedLever = objects.find((object) => object.id === selectedObjectId && object.type === "lever") ?? null;
  const selectedGroundItem = groundItems.find((item) => item.id === selectedGroundItemId) ?? null;
  const pickupItem = groundItems.find((item) => item.id === pickupItemId) ?? null;
  const selectedSecretDoor = segments.find((segment) => segment.id === selectedSecretDoorId && segment.type === "door" && segment.secret === true) ?? null;
  const selectedObject = objects.find((object) => object.id === selectedObjectId) ?? null;
  const selectedSegment = segments.find((segment) => segment.id === selectedSegmentId) ?? null;
  const secretDoors = segments.filter((segment) => segment.type === "door" && segment.secret === true);
  const currentPlayerData = characters.find((item) => item.playerId === currentUserId) ?? null;
  const activeCharacterData = isPreviewing
    ? characters.find((item) => item.playerId === selectedCharacterId) ?? null
    : currentPlayerData;
  const currentCharacter = activeCharacterData?.character ?? null;
  const activeMovementEffects = activeCharacterData?.activeEffects ?? [];
  const movementSpeedBonus = activeMovementEffects
    .filter((effect) => effect.effectType === "speed")
    .reduce((total, effect) => total + Math.max(0, effect.value), 0);
  const celerityMultiplier = activeMovementEffects
    .filter((effect) => effect.effectType === "celerity")
    .reduce((total, effect) => total * (1 + Math.max(0, effect.value) / 100), 1);
  const baseMovement = Math.max(1, Math.min(20, currentCharacter?.movementRange ?? 6));
  const movementAfterLoad = activeCharacterData?.carrying?.overloaded
    ? Math.max(1, Math.floor(baseMovement / 3))
    : baseMovement;
  const movementRange = Math.max(1, Math.floor((movementAfterLoad + movementSpeedBonus) * celerityMultiplier));
  const visionRange = Math.max(1, Math.min(20, currentCharacter?.visionRange ?? 4));
  const playerToken = tokens.find((token) => token.playerId === currentUserId) ?? null;
  const previewCharacter = characters.find((item) => item.playerId === selectedCharacterId)?.character ?? null;
  const previewToken = tokens.find((token) => token.playerId === selectedCharacterId) ?? tokens[0] ?? null;
  const activeViewToken = isPreviewing ? previewToken : playerToken;
  const activeVisionRange = isPreviewing ? Math.max(1, Math.min(20, previewCharacter?.visionRange ?? 4)) : visionRange;
  const visionBlockers = useMemo(() => segments.filter((segment) =>
    segment.type === "wall" || (segment.type === "door" && segment.open !== true),
  ), [segments]);
  const visionConfigurationKey = useMemo(() => JSON.stringify({
    range: activeVisionRange,
    unit: gridSize,
    blockers: visionBlockers.map((segment) => [segment.id, segment.x1, segment.y1, segment.x2, segment.y2, segment.open]),
  }), [visionRange, gridEnabled, gridSize, visionBlockers]);
  const playerVisionPolygon = useMemo(() => {
    if (!playerPerspective || !fogEnabled || !activeViewToken) return [];
    const radius = gridSize * activeVisionRange;
    return visibilityPolygonPoints({ x: activeViewToken.x, y: activeViewToken.y }, radius, visionBlockers);
  }, [playerPerspective, fogEnabled, activeViewToken, activeVisionRange, gridEnabled, gridSize, visionBlockers]);
  const playerVisionPath = useMemo(() => polygonPath(playerVisionPolygon), [playerVisionPolygon]);
  latestMapState.current = selectedMap?.state ?? {};

  useEffect(() => {
    setGridSizeDraft(gridSize);
  }, [selectedMapId, gridSize]);

  useEffect(() => {
    setSelectedTokenId(null);
    setSelectedObjectId(null);
    setSelectedSegmentId(null);
    setSelectedSecretDoorId(null);
    setSelectedCombatTokenId(null);
    setSelectedGroundItemId(null);
    setPickupItemId(null);
  }, [selectedMapId]);

  useEffect(() => {
    setObjectNameDraft(selectedObject?.name ?? "");
  }, [selectedMapId, selectedObjectId, selectedObject?.name]);

  useEffect(() => {
    setGroundItemSizeDraft(selectedGroundItem?.size ?? 56);
    setGroundItemVisibleDraft(selectedGroundItem?.visibleToPlayers === true);
  }, [selectedMapId, selectedGroundItemId, selectedGroundItem?.size, selectedGroundItem?.visibleToPlayers]);

  useEffect(() => {
    latestGroundItems.current = groundItems;
  }, [groundItems]);

  useEffect(() => {
    setLeverDoorDraft(selectedLever?.linkedSegmentId ?? "");
    setLeverRevealedDraft(selectedLever?.revealed === true);
  }, [selectedMapId, selectedObjectId, selectedLever?.linkedSegmentId, selectedLever?.revealed]);

  useEffect(() => {
    setTokenSizeDraft(selectedTokenSize);
  }, [selectedMapId, selectedTokenId, selectedTokenSize]);

  useEffect(() => {
    setExploredPolygons([]);
    setExplorationReady(false);
    lastExplorationCenter.current = null;
    lastExplorationVisionKey.current = null;
    explorationSaving.current = false;
    if (isMaster || !selectedMapId) {
      setExplorationReady(true);
      return;
    }
    let cancelled = false;
    request<{ polygons: ExplorationPolygon[] }>(
      "/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMapId + "/exploration",
    ).then((result) => {
      if (!cancelled) setExploredPolygons(result.polygons ?? []);
    }).catch(() => {
      if (!cancelled) setExploredPolygons([]);
    }).finally(() => {
      if (!cancelled) setExplorationReady(true);
    });
    return () => { cancelled = true; };
  }, [campaignId, selectedMapId, isMaster]);

  useEffect(() => {
    if (isMaster || !fogEnabled || !selectedMap || !playerToken || !explorationReady ||
        playerVisionPolygon.length < 3 || explorationSaving.current) return;
    if (lastExplorationVisionKey.current !== visionConfigurationKey) {
      lastExplorationVisionKey.current = visionConfigurationKey;
      lastExplorationCenter.current = null;
    }
    const center = { x: playerToken.x, y: playerToken.y };
    const last = lastExplorationCenter.current;
    const threshold = Math.max(30, gridSize * visionRange * 0.5);
    if (last && Math.hypot(center.x - last.x, center.y - last.y) < threshold) return;

    lastExplorationCenter.current = center;
    explorationSaving.current = true;
    const polygon = boundedPolygon(playerVisionPolygon);
    void request<{ ok: true; polygons: number }>(
      "/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/exploration",
      { method: "POST", body: JSON.stringify({ polygons: [polygon] }) },
    ).then(() => {
      if (selectedMapIdRef.current === selectedMap.id) {
        setExploredPolygons((current) => [...current, polygon].slice(-320));
      }
    }).catch((cause) => {
      lastExplorationCenter.current = null;
      if (selectedMapIdRef.current === selectedMap.id) {
        setError(cause instanceof Error ? cause.message : "Não foi possível salvar a exploração do mapa.");
      }
    }).finally(() => {
      explorationSaving.current = false;
    });
  }, [campaignId, isMaster, fogEnabled, selectedMap, selectedMapId, playerToken, explorationReady, playerVisionPolygon, gridEnabled, gridSize, visionRange, visionConfigurationKey, exploredPolygons]);

  useEffect(() => {
    setViewport({ x: 28, y: 28, zoom: 0.45 });
  }, [selectedMapId]);

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === workspaceRef.current) {
        await document.exitFullscreen();
      } else {
        await workspaceRef.current?.requestFullscreen();
      }
    } catch {
      setError("Não foi possível abrir o VTT em tela cheia neste navegador.");
    }
  }

  function centerOnToken(token: VttToken | null) {
    if (!token || !stageRef.current) return;
    const bounds = stageRef.current.getBoundingClientRect();
    setViewport((current) => ({
      ...current,
      x: bounds.width / 2 - token.x * current.zoom,
      y: bounds.height / 2 - token.y * current.zoom,
    }));
  }

  function toggleBuildFolder(folder: BuildFolder) {
    setBuildFolder((current) => current === folder ? null : folder);
    setDrawMode("select");
    setDraftSegment(null);
  }

  function changeWorkspaceMode(mode: VttWorkspaceMode) {
    if (!isMaster) return;
    setWorkspaceMode(mode);
    setDrawMode("select");
    setDraftSegment(null);
    setBuildFolder(null);
    drawingPointerId.current = null;
    eraserPointerId.current = null;
    lastEraserPoint.current = null;
    fogPointerId.current = null;
    fogDraftRef.current = null;
    setFogDraft(null);
    setFogCursor(null);
    setEraserCursor(null);
    setDragging(null);
    setPan(null);
    setSelectedObjectId(null);
    setSelectedSegmentId(null);
    setSelectedSecretDoorId(null);
    setSelectedTokenId(null);
    setSelectedCombatTokenId(null);
    setSelectedGroundItemId(null);
    setPickupItemId(null);
  }

  async function createMap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newMapName.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ map: VttMap }>("/api/campaigns/" + campaignId + "/vtt/maps", {
        method: "POST",
        body: JSON.stringify({ name: newMapName.trim() }),
      });
      setNewMapName("");
      setSelectedMapId(result.map.id);
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível criar o mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function persistMap(map: VttMap, changes: Record<string, unknown>) {
    const result = await request<{ map: VttMap }>(
      "/api/campaigns/" + campaignId + "/vtt/maps/" + map.id,
      { method: "PATCH", body: JSON.stringify(changes) },
    );
    setMaps((current) => current.map((item) => item.id === map.id ? result.map : item));
  }

  async function importMapImage(file: File, target: VttMap | null) {
    if (!isMaster || busy) return;
    setNotice("");
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setError("Escolha uma imagem PNG, JPG ou WebP.");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setError("A imagem pode ter no máximo 8 MB.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const upload = await fetch(
        "/api/campaigns/" + campaignId + "/images?name=" + encodeURIComponent(file.name),
        { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream" }, body: file },
      );
      const uploaded = await upload.json() as { imageId?: string; error?: string };
      if (!upload.ok || !uploaded.imageId) throw new Error(uploaded.error || "Não foi possível enviar a imagem.");
      const dimensions = await new Promise<{ width: number; height: number }>((resolve, reject) => {
        const image = new Image();
        const objectUrl = URL.createObjectURL(file);
        image.onload = () => { resolve({ width: image.naturalWidth, height: image.naturalHeight }); URL.revokeObjectURL(objectUrl); };
        image.onerror = () => { URL.revokeObjectURL(objectUrl); reject(new Error("Não foi possível ler as dimensões da imagem.")); };
        image.src = objectUrl;
      });
      const imageFields = {
        backgroundAssetId: uploaded.imageId,
        width: Math.max(320, Math.min(10000, dimensions.width)),
        height: Math.max(240, Math.min(10000, dimensions.height)),
      };
      if (target) {
        await persistMap(target, imageFields);
      } else {
        const base = newMapName.trim() || file.name.replace(/\.[^.]+$/, "").trim();
        const name = base.length < 2 ? "Mapa " + base : base.slice(0, 80);
        const { map } = await request<{ map: VttMap }>("/api/campaigns/" + campaignId + "/vtt/maps", {
          method: "POST", body: JSON.stringify({ name, ...imageFields }),
        });
        setNewMapName("");
        setMaps(current => [map, ...current.filter(item => item.id !== map.id)]);
        setSelectedMapId(map.id);
        changeWorkspaceMode("build");
        setBuildFolder("map");
        setNotice("Mapa importado em modo privado. Use Publicar mapa para mostrar aos jogadores.");
      }
      setViewport({ x: 28, y: 28, zoom: Math.min(0.8, 760 / dimensions.width, 480 / dimensions.height) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Falha ao importar o mapa.");
    } finally {
      setBusy(false);

    }
  }

  async function togglePublished(map: VttMap) {
    setBusy(true);
    setError("");
    try {
      await persistMap(map, { published: !map.published });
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
      await request<{ ok: true }>("/api/campaigns/" + campaignId + "/vtt/maps/" + map.id, { method: "DELETE" });
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível excluir o mapa.");
    } finally {
      setBusy(false);
    }
  }


  async function saveMapScale() {
    if (!selectedMap || !isMaster) return;
    setBusy(true);
    setError("");
    try {
      const nextState = {
        ...selectedMap.state,
        grid: { enabled: gridEnabled, size: gridSizeDraft, tokenSize: defaultTokenSize },
      };
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar a escala do mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function saveSelectedTokenSize() {
    if (!selectedMap || !isMaster || !selectedToken) return;
    setBusy(true);
    setError("");
    try {
      const currentTokens = Array.isArray(latestMapState.current.tokens)
        ? latestMapState.current.tokens as VttToken[]
        : tokens;
      const nextTokens = currentTokens.map((token) =>
        token.id === selectedToken.id ? { ...token, size: Math.max(20, Math.min(200, Math.round(tokenSizeDraft))) } : token,
      );
      const nextState = { ...latestMapState.current, tokens: nextTokens };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar o tamanho do token.");
    } finally {
      setBusy(false);
    }
  }

  async function saveSelectedLeverSettings() {
    if (!selectedMap || !isMaster || !selectedLever) return;
    setBusy(true);
    setError("");
    try {
      const currentObjects = Array.isArray(latestMapState.current.objects)
        ? latestMapState.current.objects as VttObject[]
        : objects;
      const nextObjects = currentObjects.map((object) => object.id === selectedLever.id
        ? { ...object, name: objectNameDraft.trim().slice(0, 48) || object.name, hidden: true, revealed: leverRevealedDraft, linkedSegmentId: leverDoorDraft || null }
        : object);
      const nextState = { ...latestMapState.current, objects: nextObjects };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar a configuração da alavanca.");
    } finally {
      setBusy(false);
    }
  }

  async function saveSelectedSecretDoorVisibility() {
    if (!selectedMap || !isMaster || !selectedSecretDoor) return;
    setBusy(true);
    setError("");
    try {
      const currentSegments = Array.isArray(latestMapState.current.segments)
        ? latestMapState.current.segments as VttSegment[]
        : segments;
      const nextSegments = currentSegments.map((segment) => segment.id === selectedSecretDoor.id
        ? { ...segment, secret: true, revealed: !selectedSecretDoor.revealed }
        : segment);
      const nextState = { ...latestMapState.current, segments: nextSegments };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível atualizar a porta secreta.");
    } finally {
      setBusy(false);
    }
  }

  async function activateSelectedLever() {
    if (!selectedMap || !selectedLever) return;
    setBusy(true);
    setError("");
    try {
      await request<{ ok: true }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/objects/" + selectedLever.id + "/interact", { method: "POST" });
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível acionar a alavanca.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleGrid() {
    if (!selectedMap || !isMaster) return;
    setBusy(true);
    setError("");
    try {
      await persistMap(selectedMap, { state: { ...selectedMap.state, grid: { enabled: !gridEnabled, size: gridSizeDraft, tokenSize: defaultTokenSize } } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível atualizar a grade.");
    } finally {
      setBusy(false);
    }
  }

  async function addInteractiveObject() {
    if (!selectedMap || !isMaster) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ map: VttMap; object: VttObject }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/objects", {
        method: "POST",
        body: JSON.stringify({ type: newObjectType }),
      });
      setMaps((current) => current.map((map) => map.id === selectedMap.id ? result.map : map));
      setSelectedObjectId(result.object.id);
      setSelectedSegmentId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível adicionar o objeto.");
    } finally {
      setBusy(false);
    }
  }

  async function placeCatalogItemOnMap() {
    if (!selectedMap || !isBuilding || !selectedCatalogItemId) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await request<{ item: VttGroundItem }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/ground-items", {
        method: "POST",
        body: JSON.stringify({
          catalogItemId: selectedCatalogItemId,
          x: Math.round(selectedMap.width / 2),
          y: Math.round(selectedMap.height / 2),
          size: 58,
          quantity: 1,
          visibleToPlayers: false,
        }),
      });
      const nextItems = [...latestGroundItems.current, result.item];
      latestGroundItems.current = nextItems;
      setGroundItems(nextItems);
      setSelectedGroundItemId(result.item.id);
      setSelectedObjectId(null);
      setSelectedSegmentId(null);
      setSelectedSecretDoorId(null);
      setBuildFolder(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível colocar o item no mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function saveSelectedGroundItem() {
    if (!selectedMap || !isBuilding || !selectedGroundItem) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ item: VttGroundItem }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/ground-items/" + selectedGroundItem.id, {
        method: "PATCH",
        body: JSON.stringify({ size: groundItemSizeDraft, visibleToPlayers: groundItemVisibleDraft }),
      });
      const nextItems = latestGroundItems.current.map((item) => item.id === result.item.id ? result.item : item);
      latestGroundItems.current = nextItems;
      setGroundItems(nextItems);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar o item no mapa.");
      await loadGroundItems(selectedMap.id);
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelectedGroundItem() {
    if (!selectedMap || !isBuilding || !selectedGroundItem) return;
    if (!window.confirm("Remover " + selectedGroundItem.name + " deste mapa?")) return;
    setBusy(true);
    setError("");
    try {
      await request<{ ok: true }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/ground-items/" + selectedGroundItem.id, { method: "DELETE" });
      const nextItems = latestGroundItems.current.filter((item) => item.id !== selectedGroundItem.id);
      latestGroundItems.current = nextItems;
      setGroundItems(nextItems);
      setSelectedGroundItemId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível remover o item do mapa.");
    } finally {
      setBusy(false);
    }
  }

  async function collectGroundItem() {
    if (!selectedMap || !pickupItem || isMaster) return;
    setPickupBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await request<{ ok: true; name: string; quantity: number }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/ground-items/" + pickupItem.id + "/collect", { method: "POST" });
      setPickupItemId(null);
      setNotice(result.quantity > 1
        ? result.name + " ×" + result.quantity + " foi guardado no seu inventário."
        : result.name + " foi guardado no seu inventário.");
      await loadGroundItems(selectedMap.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível recolher o item.");
    } finally {
      setPickupBusy(false);
    }
  }

  async function saveFogState(nextFog: FogState) {
    if (!selectedMap || !isMaster) return;
    const nextState = { ...selectedMap.state, fog: nextFog };
    latestMapState.current = nextState;
    setBusy(true);
    setError("");
    try {
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar a névoa de guerra.");
    } finally {
      setBusy(false);
    }
  }

  function toggleFog() {
    if (!selectedMap || !isMaster) return;
    const enabled = !fogEnabled;
    setDrawMode(enabled ? "fog-reveal" : "select");
    void saveFogState({ enabled, strokes: fogStrokes });
  }

  function undoFogStroke() {
    if (!fogEnabled || fogStrokes.length === 0) return;
    void saveFogState({ enabled: true, strokes: fogStrokes.slice(0, -1) });
  }

  function revealWholeMap() {
    if (!fogEnabled) return;
    setDrawMode("select");
    void saveFogState({ enabled: false, strokes: fogStrokes });
  }

  function eraseAtPoint(point: { x: number; y: number }, radius: number) {
    const state = latestMapState.current;
    const currentSegments = Array.isArray(state.segments) ? state.segments as VttSegment[] : segments;
    const currentObjects = Array.isArray(state.objects) ? state.objects as VttObject[] : objects;
    const removedSegmentIds = new Set<string>();
    const nextSegments = currentSegments.filter((segment) => {
      if (pointToSegmentDistance(point.x, point.y, segment) <= radius) {
        removedSegmentIds.add(segment.id);
        return false;
      }
      return true;
    });
    const nextObjects = currentObjects.filter((object) => Math.hypot(point.x - object.x, point.y - object.y) > radius + 18);
    const objectsChanged = nextObjects.length !== currentObjects.length;
    const segmentsChanged = removedSegmentIds.size > 0;
    if (!objectsChanged && !segmentsChanged) return;
    const cleanedObjects = nextObjects.map((object) =>
      object.linkedSegmentId && removedSegmentIds.has(object.linkedSegmentId)
        ? { ...object, linkedSegmentId: null }
        : object,
    );
    const nextState = { ...state, segments: nextSegments, objects: cleanedObjects };
    latestMapState.current = nextState;
    eraserChanged.current = true;
    setMaps((current) => current.map((map) => map.id === selectedMap?.id ? { ...map, state: nextState } : map));
    if (selectedSegmentId && removedSegmentIds.has(selectedSegmentId)) setSelectedSegmentId(null);
    if (!cleanedObjects.some((object) => object.id === selectedObjectId)) setSelectedObjectId(null);
  }

  function eraseAlongPath(from: { x: number; y: number }, to: { x: number; y: number }) {
    const radius = 22
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const steps = Math.max(1, Math.ceil(distance / (radius * 0.45)));
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      eraseAtPoint({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }, radius);
    }
  }

  async function interactWithSegment(segment: VttSegment) {
    if (!selectedMap || segment.type !== "door") return;
    if (isMaster && workspaceMode === "build") {
      setSelectedSegmentId(segment.id);
      setSelectedSecretDoorId(segment.secret === true ? segment.id : null);
      setSelectedObjectId(null);
      setSelectedTokenId(null);
      return;
    }
    if (isMaster && workspaceMode === "preview") return;
    setError("");
    try {
      await request<{ ok: true }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/segments/" + segment.id + "/interact", { method: "POST" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível abrir ou fechar a porta.");
    }
  }

  function pointOnMap(clientX: number, clientY: number, snap = true) {
    if (!stageRef.current || !selectedMap) return { x: 0, y: 0 };
    const rect = stageRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(selectedMap.width, (clientX - rect.left - viewport.x) / viewport.zoom));
    const y = Math.max(0, Math.min(selectedMap.height, (clientY - rect.top - viewport.y) / viewport.zoom));
    return {
      x: gridEnabled && snap ? snapMapLineCoordinate(x, selectedMap.width, gridSize) : x,
      y: gridEnabled && snap ? snapMapLineCoordinate(y, selectedMap.height, gridSize) : y,
    };
  }

  function beginStagePointer(event: PointerEvent<HTMLDivElement>) {
    if (isBuilding && (drawMode === "fog-reveal" || drawMode === "fog-hide") && fogEnabled) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      const point = pointOnMap(event.clientX, event.clientY, false);
      const stroke: FogStroke = {
        id: "fog-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
        mode: drawMode === "fog-reveal" ? "reveal" : "hide",
        radius: fogBrushSize / 2,
        points: [point],
      };
      fogPointerId.current = event.pointerId;
      fogDraftRef.current = stroke;
      lastFogPoint.current = point;
      setFogDraft(stroke);
      setFogCursor(point);
      return;
    }
    if (isBuilding && drawMode === "erase") {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      const point = pointOnMap(event.clientX, event.clientY, false);
      setEraserCursor(point);
      eraserPointerId.current = event.pointerId;
      lastEraserPoint.current = point;
      eraserChanged.current = false;
      eraseAtPoint(point, 22);
      return;
    }
    if (isBuilding && (drawMode === "wall" || drawMode === "door" || drawMode === "window")) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      const point = pointOnMap(event.clientX, event.clientY, false);
      drawingPointerId.current = event.pointerId;
      setDraftSegment({ type: drawMode, x1: point.x, y1: point.y, x2: point.x, y2: point.y });
      return;
    }
    if (drawMode !== "erase") startPan(event);
  }

  function moveStagePointer(event: PointerEvent<HTMLDivElement>) {
    if (isBuilding && (drawMode === "fog-reveal" || drawMode === "fog-hide")) {
      const point = pointOnMap(event.clientX, event.clientY, false);
      setFogCursor(point);
      if (fogPointerId.current === event.pointerId && lastFogPoint.current) {
        const distance = Math.hypot(point.x - lastFogPoint.current.x, point.y - lastFogPoint.current.y);
        if (distance >= 2) {
          const current = fogDraftRef.current;
          if (current) {
            const next = { ...current, points: [...current.points, point] };
            fogDraftRef.current = next;
            setFogDraft(next);
          }
          lastFogPoint.current = point;
        }
      }
      return;
    }
    if (isBuilding && drawMode === "erase") {
      const point = pointOnMap(event.clientX, event.clientY, false);
      setEraserCursor(point);
      if (eraserPointerId.current === event.pointerId && lastEraserPoint.current) {
        eraseAlongPath(lastEraserPoint.current, point);
        lastEraserPoint.current = point;
      }
      return;
    }
    if (eraserPointerId.current === event.pointerId && lastEraserPoint.current) {
      const point = pointOnMap(event.clientX, event.clientY, false);
      eraseAlongPath(lastEraserPoint.current, point);
      lastEraserPoint.current = point;
      return;
    }
    if (isBuilding && drawingPointerId.current === event.pointerId && draftSegment) {
      const point = pointOnMap(event.clientX, event.clientY, false);
      setDraftSegment({ ...draftSegment, x2: point.x, y2: point.y });
      return;
    }
    movePan(event);
  }

  async function finishStagePointer(event: PointerEvent<HTMLDivElement>) {
    if (isBuilding && fogPointerId.current === event.pointerId && selectedMap) {
      fogPointerId.current = null;
      lastFogPoint.current = null;
      setFogCursor(null);
      const stroke = fogDraftRef.current;
      fogDraftRef.current = null;
      setFogDraft(null);
      if (stroke) {
        const currentFog = latestMapState.current.fog && typeof latestMapState.current.fog === "object"
          ? latestMapState.current.fog as FogState
          : { enabled: true, strokes: [] };
        const nextFog: FogState = {
          enabled: true,
          strokes: [...(Array.isArray(currentFog.strokes) ? currentFog.strokes : []), stroke],
        };
        const nextState = { ...latestMapState.current, fog: nextFog };
        latestMapState.current = nextState;
        try {
          await persistMap(selectedMap, { state: nextState });
        } catch (cause) {
          await loadMaps();
          setError(cause instanceof Error ? cause.message : "Não foi possível salvar a área revelada.");
        }
      }
      return;
    }
    if (isBuilding && eraserPointerId.current === event.pointerId && selectedMap) {
      eraserPointerId.current = null;
      lastEraserPoint.current = null;
      setEraserCursor(null);
      if (eraserChanged.current) {
        try {
          await persistMap(selectedMap, { state: latestMapState.current });
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Não foi possível apagar o trecho da parede.";
          await loadMaps();
          setError(message);
        }
      }
      return;
    }
    if (isBuilding && drawingPointerId.current === event.pointerId && draftSegment && selectedMap) {
      drawingPointerId.current = null;
      setDraftSegment(null);
      const length = Math.hypot(draftSegment.x2 - draftSegment.x1, draftSegment.y2 - draftSegment.y1);
      if (length < (gridEnabled ? gridSize * 0.5 : 12)) return;
      const segment: VttSegment = {
        id: "segment-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
        ...draftSegment,
        open: draftSegment.type === "door" ? false : undefined,
        ...(draftSegment.type === "door" && secretDoorDraft ? { secret: true, revealed: false } : {}),
      };
      try {
        await persistMap(selectedMap, { state: { ...selectedMap.state, segments: [...segments, segment] } });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Não foi possível salvar a parede.");
      }
      return;
    }
    finishPan(event);
  }

  async function saveSelectedObjectSettings() {
    if (!selectedMap || !isBuilding || !selectedObject) return;
    const name = objectNameDraft.trim();
    if (!name) {
      setError("O objeto precisa ter um nome.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const currentObjects = Array.isArray(latestMapState.current.objects) ? latestMapState.current.objects as VttObject[] : objects;
      const nextObjects = currentObjects.map((object) => object.id === selectedObject.id ? { ...object, name: name.slice(0, 48) } : object);
      const nextState = { ...latestMapState.current, objects: nextObjects };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível editar o objeto.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelectedElement() {
    if (!selectedMap || !isBuilding || (!selectedObject && !selectedSegment)) return;
    const description = selectedObject?.name ?? (selectedSegment?.type === "door" ? "porta" : selectedSegment?.type === "window" ? "janela" : "parede");
    if (!window.confirm('Excluir "' + description + '" do cenário?')) return;
    setBusy(true);
    setError("");
    try {
      const currentObjects = Array.isArray(latestMapState.current.objects) ? latestMapState.current.objects as VttObject[] : objects;
      const currentSegments = Array.isArray(latestMapState.current.segments) ? latestMapState.current.segments as VttSegment[] : segments;
      const removedSegmentIds = new Set<string>();
      const nextObjects = selectedObject ? currentObjects.filter((object) => object.id !== selectedObject.id) : currentObjects;
      const nextSegments = selectedSegment ? currentSegments.filter((segment) => {
        if (segment.id === selectedSegment.id) { removedSegmentIds.add(segment.id); return false; }
        return true;
      }) : currentSegments;
      const cleanedObjects = nextObjects.map((object) =>
        object.linkedSegmentId && removedSegmentIds.has(object.linkedSegmentId) ? { ...object, linkedSegmentId: null } : object,
      );
      const nextState = { ...latestMapState.current, objects: cleanedObjects, segments: nextSegments };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
      setSelectedObjectId(null);
      setSelectedSegmentId(null);
      setSelectedSecretDoorId(null);
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível excluir o elemento.");
    } finally {
      setBusy(false);
    }
  }

  async function interactWithObject(object: VttObject) {
    if (!selectedMap) return;
    setError("");
    try {
      await request<{ ok: true }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/objects/" + object.id + "/interact", { method: "POST" });
      await loadMaps();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível interagir com o objeto.");
    }
  }

  async function addEnemyToken() {
    if (!selectedMap || !isBuilding || enemyNameDraft.trim().length < 2) return;
    const maximumHp = Math.max(1, Math.min(99999, Math.trunc(Number(enemyHpDraft) || 1)));
    const maximumResource = Math.max(0, Math.min(99999, Math.trunc(Number(enemyResourceDraft) || 0)));
    const enemy: VttToken = {
      id: crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join(""),
      entityType: "enemy",
      portraitImageId:portrait,
      name: enemyNameDraft.trim().slice(0, 60),
      x: selectedMap.width / 2,
      y: selectedMap.height / 2,
      color: "#8f625b",
      size: defaultTokenSize,
      hitPoints: { current: Math.max(0, Math.min(maximumHp, Math.trunc(Number(enemyCurrentHpDraft) || 0))), maximum: maximumHp, temporary: 0 },
      resource: { name: enemyResourceNameDraft.trim().slice(0, 40) || "Mana", current: Math.max(0, Math.min(maximumResource, Math.trunc(Number(enemyCurrentResourceDraft) || 0))), maximum: maximumResource },
      inventoryText: enemyInventoryDraft.trim().slice(0, 1500),
    };
    setBusy(true);
    setError("");
    try {
      const currentTokens = Array.isArray(latestMapState.current.tokens) ? latestMapState.current.tokens as VttToken[] : tokens;
      const nextState = { ...latestMapState.current, tokens: [...currentTokens, enemy] };
      latestMapState.current = nextState;
      await persistMap(selectedMap, { state: nextState });
      setSelectedCombatTokenId(enemy.id);
      setPortrait(null);
      setEnemyHpDraft(String(maximumHp));
      setEnemyResourceDraft(String(maximumResource));
      setBuildFolder(null);
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível criar o inimigo.");
    } finally {
      setBusy(false);
    }
  }

  async function saveEnemyTokenStatus() {
    if (!selectedMap || !isMaster || !selectedCombatToken || selectedCombatToken.entityType !== "enemy") return;
    const maximumHp = Math.max(1, Math.min(99999, Math.trunc(Number(enemyHpDraft) || 1)));
    const currentHp = Math.max(0, Math.min(maximumHp, Math.trunc(Number(enemyCurrentHpDraft) || 0)));
    const maximumResource = Math.max(0, Math.min(99999, Math.trunc(Number(enemyResourceDraft) || 0)));
    const currentResource = Math.max(0, Math.min(maximumResource, Math.trunc(Number(enemyCurrentResourceDraft) || 0)));
    const nextTokens = tokens.map((token) => token.id === selectedCombatToken.id ? {
      ...token,
      hitPoints: { current: currentHp, maximum: maximumHp, temporary: selectedCombatToken.hitPoints?.temporary ?? 0 },
      resource: { name: enemyResourceNameDraft || selectedCombatToken.resource?.name || "Mana", current: currentResource, maximum: maximumResource },
      inventoryText: enemyInventoryDraft.trim().slice(0, 1500),
    } : token);
    const nextState = { ...latestMapState.current, tokens: nextTokens };
    latestMapState.current = nextState;
    setBusy(true);
    try {
      await persistMap(selectedMap, { state: nextState });
    } catch (cause) {
      await loadMaps();
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar o inimigo.");
    } finally {
      setBusy(false);
    }
  }

  async function addCharacterToken() {
    if (!selectedMap || !isMaster || !selectedCharacterId) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ map: VttMap }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/tokens", {
        method: "POST",
        body: JSON.stringify({ playerId: selectedCharacterId }),
      });
      setMaps((current) => current.map((map) => map.id === selectedMap.id ? result.map : map));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível criar o token do personagem.");
    } finally {
      setBusy(false);
    }
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest("[data-vtt-token], [data-vtt-object], [data-vtt-ground-item], .vtt-zoom-controls")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setPan({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: viewport.x, originY: viewport.y });
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    if (pan && pan.pointerId === event.pointerId) {
      setViewport((current) => ({ ...current, x: pan.originX + event.clientX - pan.startX, y: pan.originY + event.clientY - pan.startY }));
    }
  }

  function finishPan(event: PointerEvent<HTMLDivElement>) {
    if (pan?.pointerId === event.pointerId) setPan(null);
  }

  function startTokenDrag(event: PointerEvent<HTMLButtonElement>, token: VttToken) {
    if (!selectedMap || (!isMaster && token.playerId !== currentUserId) || (isMaster && workspaceMode === "preview")) return;
    draggedObjectId.current = null;
    draggedTokenId.current = token.id;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: token.x, originY: token.y });
  }

  function moveToken(event: PointerEvent<HTMLButtonElement>, token: VttToken) {
    if (!dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    const dx = (event.clientX - dragging.startX) / viewport.zoom;
    const dy = (event.clientY - dragging.startY) / viewport.zoom;
    let rawX = Math.max(0, Math.min(selectedMap.width, dragging.originX + dx));
    let rawY = Math.max(0, Math.min(selectedMap.height, dragging.originY + dy));
    if (!isMaster) {
      const movementUnit = gridSize;
      const maximumDistance = movementRange * movementUnit;
      const offsetX = rawX - dragging.originX;
      const offsetY = rawY - dragging.originY;
      const requestedDistance = Math.hypot(offsetX, offsetY);
      if (requestedDistance > maximumDistance) {
        const scale = maximumDistance / requestedDistance;
        rawX = dragging.originX + offsetX * scale;
        rawY = dragging.originY + offsetY * scale;
      }
    }
    let target = {
      x: gridEnabled ? snapMapCoordinate(rawX, selectedMap.width, gridSize) : rawX,
      y: gridEnabled ? snapMapCoordinate(rawY, selectedMap.height, gridSize) : rawY,
    };
    if (!isMaster && gridEnabled && Math.hypot(target.x - dragging.originX, target.y - dragging.originY) > movementRange * gridSize + 0.5) {
      let best: MapPoint = { x: dragging.originX, y: dragging.originY };
      let bestError = Math.hypot(rawX - best.x, rawY - best.y);
      for (let cellX = -movementRange; cellX <= movementRange; cellX++) {
        for (let cellY = -movementRange; cellY <= movementRange; cellY++) {
          if (cellX * cellX + cellY * cellY > movementRange * movementRange) continue;
          const candidate = {
            x: Math.max(gridSize / 2, Math.min(selectedMap.width - gridSize / 2, dragging.originX + cellX * gridSize)),
            y: Math.max(gridSize / 2, Math.min(selectedMap.height - gridSize / 2, dragging.originY + cellY * gridSize)),
          };
          if (Math.hypot(candidate.x - dragging.originX, candidate.y - dragging.originY) > movementRange * gridSize + 0.5) continue;
          const candidateError = Math.hypot(rawX - candidate.x, rawY - candidate.y);
          if (candidateError < bestError) { best = candidate; bestError = candidateError; }
        }
      }
      target = best;
    }
    const currentTokens = Array.isArray(latestMapState.current.tokens)
      ? latestMapState.current.tokens as VttToken[]
      : tokens;
    const currentToken = currentTokens.find((item) => item.id === token.id) ?? token;
    const currentPosition = { x: currentToken.x, y: currentToken.y };
    const resolvedPosition = isMaster
      ? target
      : moveTokenWithCollision(currentPosition, target, segments, !gridEnabled, tokenCollisionRadius(currentToken.size ?? defaultTokenSize));
    const snappedResolvedPosition = gridEnabled
      ? {
          x: snapMapCoordinate(resolvedPosition.x, selectedMap.width, gridSize),
          y: snapMapCoordinate(resolvedPosition.y, selectedMap.height, gridSize),
        }
      : resolvedPosition;
    const nextPosition = isMaster
      ? target
      : gridEnabled
        ? (canMoveTokenAlongStep(currentPosition, snappedResolvedPosition, segments, tokenCollisionRadius(currentToken.size ?? defaultTokenSize))
            ? snappedResolvedPosition
            : currentPosition)
        : resolvedPosition;
    const updated = currentTokens.map((item) =>
      item.id === token.id ? { ...item, ...nextPosition } : item,
    );
    const nextState = { ...latestMapState.current, tokens: updated };
    latestMapState.current = nextState;
    setMaps((current) => current.map((map) => map.id === selectedMap.id ? { ...map, state: nextState } : map));
  }

  function startObjectDrag(event: PointerEvent<HTMLButtonElement>, object: VttObject) {
    if (!isBuilding || !selectedMap || drawMode !== "select") return;
    draggedTokenId.current = null;
    draggedObjectId.current = object.id;
    objectDragMoved.current = false;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: object.x, originY: object.y });
  }

  function moveObject(event: PointerEvent<HTMLButtonElement>, object: VttObject) {
    if (!isMaster || !dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    const dx = (event.clientX - dragging.startX) / viewport.zoom;
    const dy = (event.clientY - dragging.startY) / viewport.zoom;
    if (Math.abs(dx) + Math.abs(dy) > 3) objectDragMoved.current = true;
    const rawX = Math.max(0, Math.min(selectedMap.width, dragging.originX + dx));
    const rawY = Math.max(0, Math.min(selectedMap.height, dragging.originY + dy));
    const updated = objects.map((item) => item.id === object.id ? { ...item, x: rawX, y: rawY } : item);
    const nextState = { ...selectedMap.state, objects: updated };
    latestMapState.current = nextState;
    setMaps((current) => current.map((map) => map.id === selectedMap.id ? { ...map, state: nextState } : map));
  }

  async function finishObjectDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!draggedObjectId.current || !dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    setDragging(null);
    draggedObjectId.current = null;
    const didMove = objectDragMoved.current;
    try {
      if (didMove) await persistMap(selectedMap, { state: latestMapState.current });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar a posição do objeto.");
      void loadMaps();
    }
  }

  function startGroundItemDrag(event: PointerEvent<HTMLButtonElement>, item: VttGroundItem) {
    if (!isBuilding || !selectedMap || drawMode !== "select") return;
    draggedTokenId.current = null;
    draggedObjectId.current = null;
    draggedGroundItemId.current = item.id;
    objectDragMoved.current = false;
    setSelectedGroundItemId(item.id);
    setSelectedObjectId(null);
    setSelectedSegmentId(null);
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: item.x, originY: item.y });
  }

  function moveGroundItem(event: PointerEvent<HTMLButtonElement>, item: VttGroundItem) {
    if (!isBuilding || !dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    const dx = (event.clientX - dragging.startX) / viewport.zoom;
    const dy = (event.clientY - dragging.startY) / viewport.zoom;
    if (Math.abs(dx) + Math.abs(dy) > 3) objectDragMoved.current = true;
    const x = Math.max(0, Math.min(selectedMap.width, dragging.originX + dx));
    const y = Math.max(0, Math.min(selectedMap.height, dragging.originY + dy));
    const nextItems = latestGroundItems.current.map((current) =>
      current.id === item.id ? { ...current, x, y } : current,
    );
    latestGroundItems.current = nextItems;
    setGroundItems(nextItems);
  }

  async function finishGroundItemDrag(event: PointerEvent<HTMLButtonElement>) {
    const itemId = draggedGroundItemId.current;
    if (!itemId || !dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    setDragging(null);
    draggedGroundItemId.current = null;
    const didMove = objectDragMoved.current;
    const moved = latestGroundItems.current.find((item) => item.id === itemId);
    if (!didMove || !moved) return;
    try {
      const result = await request<{ item: VttGroundItem }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/ground-items/" + itemId, {
        method: "PATCH",
        body: JSON.stringify({ x: moved.x, y: moved.y }),
      });
      const nextItems = latestGroundItems.current.map((item) => item.id === itemId ? result.item : item);
      latestGroundItems.current = nextItems;
      setGroundItems(nextItems);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar a posição do item.");
      await loadGroundItems(selectedMap.id);
    }
  }

  async function finishTokenDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!dragging || dragging.pointerId !== event.pointerId || !selectedMap) return;
    setDragging(null);
    try {
      const tokenId = draggedTokenId.current;
      draggedTokenId.current = null;
      if (isMaster) {
        await persistMap(selectedMap, { state: latestMapState.current });
      } else if (tokenId) {
        const latestTokens = Array.isArray(latestMapState.current.tokens) ? latestMapState.current.tokens as VttToken[] : tokens;
        const moved = latestTokens.find((token) => token.id === tokenId);
        if (moved) {
          await request<{ ok: true; token: VttToken }>("/api/campaigns/" + campaignId + "/vtt/maps/" + selectedMap.id + "/tokens/" + tokenId + "/move", {
            method: "POST",
            body: JSON.stringify({ x: moved.x, y: moved.y }),
          });
          // Reload the authoritative position accepted by the server.
          await loadMaps();
        }
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Não foi possível salvar a posição do token.";
      await loadMaps();
      setError(message);
    }
  }

  function zoomAt(event: WheelEvent<HTMLDivElement>) {
    // A roda do mouse dentro do canvas pertence exclusivamente ao mapa:
    // não deixa o evento chegar aos containers da página.
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const cursorX = event.clientX - rect.left;
    const cursorY = event.clientY - rect.top;
    setViewport((current) => {
      const zoom = Math.max(0.12, Math.min(2.5, current.zoom * (event.deltaY < 0 ? 1.12 : 0.89)));
      const worldX = (cursorX - current.x) / current.zoom;
      const worldY = (cursorY - current.y) / current.zoom;
      return { zoom, x: cursorX - worldX * zoom, y: cursorY - worldY * zoom };
    });
  }

  return (
    <main ref={workspaceRef} className={"vtt-workspace" + (isFullscreen ? " is-fullscreen" : "") + (isBuilding ? " mode-building" : isPreviewing ? " mode-preview" : " mode-play")}>
      <header className="vtt-heading">
        <div>
          <p className="eyebrow">MESA VIRTUAL · {campaignName}</p>
          <h1>Mapas da campanha</h1>
          <p>{isBuilding ? "Monte o cenário, posicione elementos e edite cada detalhe." : isPreviewing ? "Confira o que um personagem consegue perceber no mapa." : isMaster ? "Conduza a sessão, mova personagens e acione os mecanismos." : "Explore o cenário e interaja com seus elementos."}</p>
        </div>
        <div className="vtt-heading-actions">
          {isMaster && <>
            <input hidden type="file" ref={fileRef} accept="image/png,image/jpeg,image/webp" aria-label="Imagem do novo mapa"
              onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void importMapImage(file, null);
              }} />
            <button type="button" className="primary-button" disabled={busy} onClick={() => fileRef.current?.click()}>Importar mapa</button>
          </>}
          {isMaster ? (
            <nav className="vtt-mode-switch" aria-label="Modo do mestre">
              <button type="button" className={workspaceMode === "build" ? "active" : ""} aria-pressed={workspaceMode === "build"} onClick={() => changeWorkspaceMode("build")}><span>⌘</span><strong>Construção</strong><small>Editar cenário</small></button>
              <button type="button" className={workspaceMode === "preview" ? "active" : ""} aria-pressed={workspaceMode === "preview"} onClick={() => changeWorkspaceMode("preview")}><span>◉</span><strong>Visualização</strong><small>Ver como jogador</small></button>
              <button type="button" className={workspaceMode === "play" ? "active" : ""} aria-pressed={workspaceMode === "play"} onClick={() => changeWorkspaceMode("play")}><span>⚄</span><strong>Jogo</strong><small>Controlar a sessão</small></button>
            </nav>
          ) : <span className="vtt-player-mode"><span>⚄</span> MODO DE JOGO</span>}
          <button type="button" className="vtt-fullscreen-button" onClick={() => void toggleFullscreen()} title={isFullscreen ? "Sair da tela cheia" : "Abrir em tela cheia"}>
            <span>{isFullscreen ? "⤢" : "⛶"}</span>{isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
          </button>
        </div>
      </header>

      {isBuilding && !selectedMap && !loading && (
        <form className="vtt-create-map-folder" onSubmit={createMap}>
          <input value={newMapName} onChange={event => setNewMapName(event.target.value)} placeholder="Nome do mapa" aria-label="Nome do mapa" minLength={2} maxLength={80} required />
          <button type="submit" className="secondary-button" disabled={busy}>Criar em branco</button>
        </form>
      )}
      {error && <p className="vtt-error" role="alert">{error}</p>}
      {notice && <p className="vtt-success" role="status">{notice}</p>}

      <div className="vtt-layout">
        <aside className="vtt-map-list">
          <div className="vtt-list-heading"><strong>Mapas</strong><span>{maps.length}</span></div>
          {loading ? <p className="help-text">Carregando mapas…</p> :
            maps.length === 0 ? <p className="help-text">Ainda não há mapas publicados nesta campanha.</p> :
              maps.map((map) => (
                <button type="button" key={map.id} className={"vtt-map-entry" + (selectedMapId === map.id ? " selected" : "")} onClick={() => setSelectedMapId(map.id)}>
                  <span className="vtt-map-entry-name">{map.name}</span>
                  <span className={map.published ? "vtt-map-state published" : "vtt-map-state"}>{map.published ? "Visível aos jogadores" : "Preparação privada"}</span>
                </button>
              ))}
        </aside>

        <section className="vtt-stage-panel">
          {selectedMap ? (
            <>
              <div className="vtt-stage-toolbar vtt-context-toolbar">
                <div className="vtt-stage-title">
                  <div className="vtt-stage-title-mark">{isBuilding ? "⌘" : isPreviewing ? "◉" : "⚄"}</div>
                  <div>
                    <h2>{selectedMap.name}</h2>
                    <span>{selectedMap.width} × {selectedMap.height} · {selectedMap.published ? "Publicado para a campanha" : "Rascunho privado"}</span>
                  </div>
                </div>
                <button type="button" className="vtt-fit-button" onClick={() => setViewport({ x: 28, y: 28, zoom: Math.min(0.8, 760 / selectedMap.width, 480 / selectedMap.height) })}>
                  <span>⌗</span> Enquadrar mapa
                </button>
              </div>

              {isBuilding && (
                <section className="vtt-build-dock" aria-label="Pastas de construção">
                  <nav className="vtt-build-folders" aria-label="Pastas de ferramentas">
                    <button type="button" className={buildFolder === "geometry" ? "active" : ""} aria-expanded={buildFolder === "geometry"} onClick={() => toggleBuildFolder("geometry")}>
                      <span className="vtt-folder-icon">⌖</span><span><strong>Paredes e portas</strong><small>Janelas e bloqueios</small></span><span className="vtt-folder-chevron">⌄</span>
                    </button>
                    <button type="button" className={buildFolder === "objects" ? "active" : ""} aria-expanded={buildFolder === "objects"} onClick={() => toggleBuildFolder("objects")}>
                      <span className="vtt-folder-icon">◈</span><span><strong>Tokens e itens</strong><small>Objetos e mecanismos</small></span><span className="vtt-folder-chevron">⌄</span>
                    </button>
                    <button type="button" className={buildFolder === "visibility" ? "active" : ""} aria-expanded={buildFolder === "visibility"} onClick={() => toggleBuildFolder("visibility")}>
                      <span className="vtt-folder-icon">◐</span><span><strong>Visibilidade</strong><small>Névoa e descoberta</small></span><span className="vtt-folder-chevron">⌄</span>
                    </button>
                    <button type="button" className={buildFolder === "grid" ? "active" : ""} aria-expanded={buildFolder === "grid"} onClick={() => toggleBuildFolder("grid")}>
                      <span className="vtt-folder-icon">▦</span><span><strong>Grade</strong><small>Escala e movimento</small></span><span className="vtt-folder-chevron">⌄</span>
                    </button>
                    <button type="button" className={buildFolder === "map" ? "active" : ""} aria-expanded={buildFolder === "map"} onClick={() => toggleBuildFolder("map")}>
                      <span className="vtt-folder-icon">▤</span><span><strong>Mapa</strong><small>Imagem e publicação</small></span><span className="vtt-folder-chevron">⌄</span>
                    </button>
                  </nav>

                  {buildFolder && (
                    <div className="vtt-folder-content">
                      {buildFolder === "geometry" && (
                        <>
                          <div className="vtt-folder-intro"><strong>Desenhar cenário</strong><span>Escolha uma ferramenta e arraste sobre o mapa.</span></div>
                          <div className="vtt-folder-controls" role="toolbar" aria-label="Ferramentas de geometria">
                            {([
                              ["select", "Selecionar"],
                              ["wall", "Parede"],
                              ["door", "Porta"],
                              ["window", "Janela"],
                              ["erase", "Borracha"],
                            ] as Array<[DrawMode, string]>).map(([mode, label]) => (
                              <button key={mode} type="button" className={"vtt-tool-chip" + (drawMode === mode ? " active" : "")} aria-pressed={drawMode === mode} onClick={() => {
                                drawingPointerId.current = null;
                                setDraftSegment(null);
                                setDrawMode(mode);
                                setBuildFolder(null);
                              }}>{label}</button>
                            ))}
                            <label className="vtt-secret-door-toggle"><input type="checkbox" checked={secretDoorDraft} onChange={(event) => setSecretDoorDraft(event.target.checked)} /> Portas secretas</label>
                            {draftSegment && <button type="button" className="vtt-tool-chip" onClick={() => { drawingPointerId.current = null; setDraftSegment(null); }}>Cancelar desenho</button>}
                          </div>
                        </>
                      )}

                      {buildFolder === "objects" && (
                        <>
                          <div className="vtt-folder-intro"><strong>Elementos do cenário</strong><span>Adicione personagens e objetos interativos.</span></div>
                          <div className="vtt-folder-controls">
                            <label className="vtt-folder-select"><span>Personagem</span><select className="vtt-character-select" value={selectedCharacterId} onChange={(event) => setSelectedCharacterId(event.target.value)}>
                              <option value="">Escolher ficha…</option>
                              {characters.map((item) => <option key={item.playerId} value={item.playerId}>{item.character?.name || item.playerName}</option>)}
                            </select></label>
                            <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy || !selectedCharacterId} onClick={() => void addCharacterToken()}>+ Adicionar token</button>
                            <label className="vtt-folder-select"><span>Objeto</span><select className="vtt-character-select" value={newObjectType} onChange={(event) => setNewObjectType(event.target.value as VttObject["type"])}>
                              <option value="chest">Baú</option><option value="mechanism">Mecanismo</option><option value="lever">Alavanca secreta</option>
                            </select></label>
                            <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy} onClick={() => void addInteractiveObject()}>+ Criar objeto</button>
                            <label className="vtt-folder-select vtt-ground-catalog-select"><span>Item cadastrado</span><select className="vtt-character-select" value={selectedCatalogItemId} onChange={(event) => setSelectedCatalogItemId(event.target.value)}>
                              <option value="">Escolher item do acervo…</option>
                              {[...catalogItems].sort((a,b)=>Number(b.mapId===selectedMap.id)-Number(a.mapId===selectedMap.id)).map((item) => <option key={item.id} value={item.id}>{item.mapId===selectedMap.id?"Neste mapa · ":""}{item.name}{item.region?" · "+item.region:""}</option>)}
                            </select></label>
                            <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy || !selectedCatalogItemId} onClick={() => void placeCatalogItemOnMap()}>+ Colocar no mapa</button>
                            {catalogItems.length === 0 && <span className="vtt-folder-empty-hint">Cadastre itens em Acervo de itens para colocá-los aqui.</span>}
                            <div className="vtt-enemy-create">
                              <strong>Adicionar inimigo</strong>
                              <CampaignImageField campaignId={campaignId} imageId={portrait} onChange={setPortrait} label="Retrato do token"/>
                              <input value={enemyNameDraft} maxLength={60} onChange={(event) => setEnemyNameDraft(event.target.value)} placeholder="Nome do inimigo" />
                              <label>Vida atual<input type="number" min="0" max="99999" value={enemyCurrentHpDraft} onChange={(event) => setEnemyCurrentHpDraft(event.target.value)} /></label>
                              <label>Vida máxima<input type="number" min="1" max="99999" value={enemyHpDraft} onChange={(event) => setEnemyHpDraft(event.target.value)} /></label>
                              <label>Recurso<input value={enemyResourceNameDraft} maxLength={40} onChange={(event) => setEnemyResourceNameDraft(event.target.value)} /></label>
                              <label>Atual<input type="number" min="0" max="99999" value={enemyCurrentResourceDraft} onChange={(event) => setEnemyCurrentResourceDraft(event.target.value)} /></label>
                              <label>Máximo<input type="number" min="0" max="99999" value={enemyResourceDraft} onChange={(event) => setEnemyResourceDraft(event.target.value)} /></label>
                              <textarea value={enemyInventoryDraft} maxLength={1500} onChange={(event) => setEnemyInventoryDraft(event.target.value)} placeholder="Inventário, equipamento ou anotações do inimigo…" rows={2} />
                              <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy || enemyNameDraft.trim().length < 2} onClick={() => void addEnemyToken()}>+ Criar inimigo</button>
                            </div>
                          </div>
                        </>
                      )}

                      {buildFolder === "visibility" && (
                        <>
                          <div className="vtt-folder-intro"><strong>Visibilidade e descoberta</strong><span>Controle o que os jogadores conseguem enxergar.</span></div>
                          <div className="vtt-folder-controls">
                            <button type="button" className={"vtt-tool-chip" + (fogEnabled ? " active" : "")} disabled={busy} onClick={toggleFog}>{fogEnabled ? "Névoa ligada" : "Ativar névoa"}</button>
                            {fogEnabled && (
                              <>
                                <button type="button" className={"vtt-tool-chip" + (drawMode === "fog-reveal" ? " active" : "")} aria-pressed={drawMode === "fog-reveal"} onClick={() => setDrawMode("fog-reveal")}>Revelar área</button>
                                <button type="button" className={"vtt-tool-chip" + (drawMode === "fog-hide" ? " active" : "")} aria-pressed={drawMode === "fog-hide"} onClick={() => setDrawMode("fog-hide")}>Ocultar área</button>
                                <label className="vtt-fog-brush">Pincel <input type="range" min="40" max="300" step="10" value={fogBrushSize} onChange={(event) => setFogBrushSize(Number(event.target.value))} /><span>{fogBrushSize}px</span></label>
                                <button type="button" className="vtt-tool-chip" disabled={busy || fogStrokes.length === 0} onClick={undoFogStroke}>Desfazer</button>
                                <button type="button" className="vtt-tool-chip" disabled={busy} onClick={revealWholeMap}>Revelar tudo</button>
                              </>
                            )}
                          </div>
                        </>
                      )}

                      {buildFolder === "grid" && (
                        <>
                          <div className="vtt-folder-intro"><strong>Grade do mapa</strong><span>Ajusta o movimento dos tokens sem deslocar paredes ou objetos.</span></div>
                          <div className="vtt-folder-controls">
                            <button type="button" className={"vtt-tool-chip" + (gridEnabled ? " active" : "")} disabled={busy} onClick={() => void toggleGrid()}>{gridEnabled ? "Desativar grade" : "Ativar grade"}</button>
                            <label className="vtt-scale-control"><span>Tamanho da célula</span><input type="range" min="20" max="200" step="1" value={gridSizeDraft} onChange={(event) => setGridSizeDraft(Number(event.target.value))} /><output>{gridSizeDraft}px</output></label>
                            <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy || gridSizeDraft === gridSize} onClick={() => void saveMapScale()}>Aplicar tamanho</button>
                          </div>
                        </>
                      )}

                      {buildFolder === "map" && (
                        <>
                          <div className="vtt-folder-intro"><strong>Configurações do mapa</strong><span>Imagem de fundo, publicação e gerenciamento.</span></div>
                          <div className="vtt-folder-controls">
                            <form className="vtt-create-map-folder" onSubmit={createMap}>
                              <input value={newMapName} onChange={event => setNewMapName(event.target.value)} placeholder="Nome do novo mapa" aria-label="Nome do novo mapa" minLength={2} maxLength={80} required />
                              <button type="submit" className="vtt-tool-chip" disabled={busy}>Criar em branco</button>
                            </form>
                            <input id="vtt-replace-image" className="vtt-file-input" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { const file = event.target.files?.[0]; event.currentTarget.value = ""; if (file) void importMapImage(file, selectedMap); }} />
                            <button type="button" className="vtt-tool-chip" disabled={busy} onClick={() => document.getElementById("vtt-replace-image")?.click()}>Trocar imagem</button>
                            <button type="button" className="vtt-tool-chip vtt-tool-primary" disabled={busy} onClick={() => void togglePublished(selectedMap)}>{selectedMap.published ? "Retirar publicação" : "Publicar mapa"}</button>
                            <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteMap(selectedMap)}>Excluir mapa</button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>
              )}

              {isPreviewing && (
                <section className="vtt-preview-dock" aria-label="Pré-visualização do jogador">
                  <div className="vtt-preview-mark">◉</div>
                  <div className="vtt-preview-copy"><strong>Prévia do jogador</strong><span>Visão simulada · mapa bloqueado para edição</span></div>
                  <label className="vtt-preview-character"><span>Personagem</span><select className="vtt-character-select" value={selectedCharacterId} onChange={(event) => setSelectedCharacterId(event.target.value)}>
                    <option value="">Escolher personagem…</option>
                    {characters.map((item) => <option key={item.playerId} value={item.playerId}>{item.character?.name || item.playerName}</option>)}
                  </select></label>
                  <button type="button" className="vtt-tool-chip" disabled={!previewToken} onClick={() => centerOnToken(previewToken)}>Centralizar visão</button>
                  <span className="vtt-preview-lock"><span>●</span> Somente leitura</span>
                </section>
              )}

              {isMaster && workspaceMode === "play" && (
                <section className="vtt-live-dock" aria-label="Painel da sessão">
                  <div className="vtt-live-heading">
                    <span className="vtt-live-indicator" />
                    <div><strong>Mesa ao vivo</strong><small>{selectedMap.published ? "Mapa publicado para os jogadores" : "Mapa privado · somente o mestre"}</small></div>
                  </div>
                  <div className="vtt-live-roster">
                    <span className="vtt-live-roster-label">PERSONAGENS</span>
                    {tokens.length === 0 ? <span className="vtt-live-empty">Nenhum token neste mapa</span> : tokens.map((token) => (
                      <button key={token.id} type="button" className="vtt-live-player" onClick={() => centerOnToken(token)}>
                        <span className="vtt-live-avatar" style={{ background: token.color }}>{token.portraitImageId ? <img src={"/api/campaigns/" + campaignId + "/images/" + token.portraitImageId} alt="" /> : token.name.slice(0, 1).toUpperCase()}</span>
                        <span>{token.name}</span><small>Centralizar</small>
                      </button>
                    ))}
                  </div>
                </section>
              )}

                {isBuilding && selectedGroundItem && (
                  <div className="vtt-inspector vtt-ground-item-inspector" aria-label="Editar item no cenário">
                    <div className="vtt-inspector-heading">
                      <span className="vtt-inspector-kicker">ITEM NO CENÁRIO</span>
                      <strong>{selectedGroundItem.name}</strong>
                      <span>{categoryLabelsVtt(selectedGroundItem.category)} · arraste o item no mapa para mudar sua posição.</span>
                    </div>
                    <label className="vtt-ground-visibility">
                      <input type="checkbox" checked={groundItemVisibleDraft} onChange={(event) => setGroundItemVisibleDraft(event.target.checked)} />
                      Visível para os jogadores
                    </label>
                    <label className="vtt-scale-control vtt-ground-size-control">
                      <span>Tamanho no mapa</span>
                      <input type="range" min="20" max="220" step="1" value={groundItemSizeDraft} onChange={(event) => setGroundItemSizeDraft(Number(event.target.value))} />
                      <output>{groundItemSizeDraft}px</output>
                    </label>
                    <button type="button" className="primary-button compact-button" disabled={busy || (groundItemSizeDraft === selectedGroundItem.size && groundItemVisibleDraft === selectedGroundItem.visibleToPlayers)} onClick={() => void saveSelectedGroundItem()}>Salvar item</button>
                    <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteSelectedGroundItem()}>Remover do mapa</button>
                    <button type="button" className="secondary-button compact-button" onClick={() => setSelectedGroundItemId(null)}>Fechar</button>
                  </div>
                )}
                {isBuilding && selectedLever && (
                  <div className="vtt-secret-controls" aria-label="Configuração da alavanca">
                    <div className="vtt-token-size-heading">
                      <strong>⚙ {selectedLever.name}</strong>
                      <span>Alavanca · edite o nome, a descoberta e a porta que ela controla.</span>
                    </div>
                    <label className="vtt-inspector-field">
                      <span>Nome do objeto</span>
                      <input value={objectNameDraft} maxLength={48} onChange={(event) => setObjectNameDraft(event.target.value)} />
                    </label>
                    <label className="vtt-secret-visibility">
                      <input type="checkbox" checked={leverRevealedDraft} onChange={(event) => setLeverRevealedDraft(event.target.checked)} />
                      Revelada aos jogadores
                    </label>
                    <label className="vtt-secret-link">
                      <span>Porta secreta conectada</span>
                      <select value={leverDoorDraft} onChange={(event) => setLeverDoorDraft(event.target.value)}>
                        <option value="">Sem porta conectada</option>
                        {secretDoors.map((door) => <option key={door.id} value={door.id}>Porta secreta · {Math.round(door.x1)}, {Math.round(door.y1)}</option>)}
                      </select>
                    </label>
                    <button type="button" className="primary-button compact-button" disabled={busy} onClick={() => void saveSelectedLeverSettings()}>Salvar alterações</button>
                    <button type="button" className="secondary-button compact-button" disabled={busy || !selectedLever.linkedSegmentId} onClick={() => void activateSelectedLever()}>Testar alavanca</button>
                    <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteSelectedElement()}>Excluir objeto</button>
                    <button type="button" className="secondary-button compact-button" onClick={() => setSelectedObjectId(null)}>Fechar</button>
                  </div>
                )}
                {isBuilding && selectedObject && !selectedLever && (
                  <div className="vtt-inspector" aria-label="Editar objeto selecionado">
                    <div className="vtt-inspector-heading">
                      <span className="vtt-inspector-kicker">PROPRIEDADES DO OBJETO</span>
                      <strong>{selectedObject.name}</strong>
                    </div>
                    <label className="vtt-inspector-field">
                      <span>Nome</span>
                      <input value={objectNameDraft} maxLength={48} onChange={(event) => setObjectNameDraft(event.target.value)} />
                    </label>
                    <button type="button" className="primary-button compact-button" disabled={busy || !objectNameDraft.trim()} onClick={() => void saveSelectedObjectSettings()}>Salvar nome</button>
                    <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteSelectedElement()}>Excluir objeto</button>
                    <button type="button" className="secondary-button compact-button" onClick={() => setSelectedObjectId(null)}>Fechar</button>
                  </div>
                )}
                {isBuilding && selectedSecretDoor && (
                  <div className="vtt-secret-controls" aria-label="Configuração da porta secreta">
                    <div className="vtt-token-size-heading">
                      <strong>Porta secreta</strong>
                      <span>Os jogadores veem este trecho como parte da parede até ser revelado.</span>
                    </div>
                    <span className="vtt-secret-status">{selectedSecretDoor.revealed ? "Revelada aos jogadores" : "Oculta dos jogadores"}</span>
                    <button type="button" className="secondary-button compact-button" disabled={busy} onClick={() => void saveSelectedSecretDoorVisibility()}>
                      {selectedSecretDoor.revealed ? "Ocultar novamente" : "Revelar porta"}
                    </button>
                    <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteSelectedElement()}>Excluir porta</button>
                    <button type="button" className="secondary-button compact-button" onClick={() => { setSelectedSecretDoorId(null); setSelectedSegmentId(null); }}>Fechar</button>
                  </div>
                )}
                {isBuilding && selectedSegment && !selectedSecretDoor && (
                  <div className="vtt-inspector" aria-label="Elemento selecionado">
                    <div className="vtt-inspector-heading">
                      <span className="vtt-inspector-kicker">ELEMENTO SELECIONADO</span>
                      <strong>{selectedSegment.type === "wall" ? "Parede" : selectedSegment.type === "door" ? "Porta" : "Janela"}</strong>
                      <span>Trecho no mapa · {Math.round(Math.hypot(selectedSegment.x2 - selectedSegment.x1, selectedSegment.y2 - selectedSegment.y1))} px</span>
                    </div>
                    <button type="button" className="vtt-danger-button" disabled={busy} onClick={() => void deleteSelectedElement()}>Excluir elemento</button>
                    <button type="button" className="secondary-button compact-button" onClick={() => setSelectedSegmentId(null)}>Fechar</button>
                  </div>
                )}
                {isBuilding && selectedToken && (
                  <div className="vtt-token-size-controls" aria-label="Tamanho individual do token selecionado">
                    <div className="vtt-token-size-heading">
                      <strong>{selectedToken.name}</strong>
                      <span>Personalizar tamanho deste token</span>
                    </div>
                    <label className="vtt-scale-control">
                      <span>Diâmetro do token</span>
                      <input
                        type="range"
                        min="20"
                        max="200"
                        step="1"
                        value={tokenSizeDraft}
                        onChange={(event) => setTokenSizeDraft(Number(event.target.value))}
                      />
                      <output>{tokenSizeDraft}px</output>
                    </label>
                    <button
                      type="button"
                      className="secondary-button compact-button"
                      disabled={busy || tokenSizeDraft === selectedTokenSize}
                      onClick={() => void saveSelectedTokenSize()}
                    >
                      Aplicar ao token
                    </button>
                    <button
                      type="button"
                      className="secondary-button compact-button"
                      onClick={() => setSelectedTokenId(null)}
                    >
                      Fechar
                    </button>
                  </div>
                )}
              {isMaster && workspaceMode === "play" && selectedCombatToken && (
                <section className="vtt-combat-inspector" aria-label="Status da entidade selecionada">
                  <header className="vtt-combat-inspector-heading">
                    <div className="vtt-combat-inspector-identity">
                      <span className={selectedCombatToken.entityType === "enemy" ? "vtt-combat-kind enemy" : "vtt-combat-kind"}>{selectedCombatToken.entityType === "enemy" ? "INIMIGO" : "PERSONAGEM"}</span>
                      <strong>{selectedCombatCharacter?.character?.name || selectedCombatToken.name}</strong>
                      <small>{selectedCombatCharacter ? selectedCombatCharacter.playerName : selectedCombatToken.entityType === "enemy" ? "Controlado pelo Mestre" : "Token sem ficha vinculada"}</small>
                    </div>
                    <button type="button" className="vtt-combat-close" onClick={() => setSelectedCombatTokenId(null)} aria-label="Fechar painel">×</button>
                  </header>
                  {selectedCombatCharacter?.character ? (
                    <>
                      <form key={selectedCombatCharacter.playerId+"-"+selectedCombatCharacter.character.hitPoints?.current} className="token-health" onSubmit={async e=>{
                        e.preventDefault();
                        const d=new FormData(e.currentTarget);
                        setBusy(true);
                        try{
                          await request("/api/campaigns/"+campaignId+"/characters/"+selectedCombatCharacter.playerId+"/admin",{
                            method:"PUT",body:JSON.stringify({currentHitPoints:Number(d.get("hp")),movementRange:Number(d.get("move"))})
                          });
                          await loadCharacters();
                        }catch(err){setError(err instanceof Error?err.message:"Erro ao atualizar ficha.")}
                        finally{setBusy(false)}
                      }}>
                        <label>Vida atual<input name="hp" type="number" required min="0" max={selectedCombatCharacter.character.hitPoints?.maximum??9999} defaultValue={selectedCombatCharacter.character.hitPoints?.current??0}/></label>
                        <label>Movimento em casas<input name="move" type="number" required min="1" max="20" defaultValue={selectedCombatCharacter.character.movementRange??6}/></label>
                        <button className="secondary-button" disabled={busy}>Atualizar ficha</button>
                      </form>
                      <div className="vtt-combat-vitals">
                        <div className="vtt-combat-vital hp">
                          <div><span>VIDA</span><strong>{selectedCombatCharacter.character.hitPoints?.current ?? 0} / {selectedCombatCharacter.character.hitPoints?.maximum ?? 0}</strong></div>
                          <div className="vtt-combat-meter"><span style={{ width: Math.max(0, Math.min(100, (selectedCombatCharacter.character.hitPoints?.current ?? 0) / Math.max(1, selectedCombatCharacter.character.hitPoints?.maximum ?? 0) * 100)) + "%" }} /></div>
                          {(selectedCombatCharacter.character.hitPoints?.temporary ?? 0) > 0 && <small>+{selectedCombatCharacter.character.hitPoints?.temporary} temporários</small>}
                        </div>
                        <div className="vtt-combat-vital resource">
                          <div><span>{(selectedCombatCharacter.character.resource?.name || "RECURSO").toUpperCase()}</span><strong>{selectedCombatCharacter.character.resource?.current ?? 0} / {selectedCombatCharacter.character.resource?.maximum ?? 0}</strong></div>
                          <div className="vtt-combat-meter"><span style={{ width: Math.max(0, Math.min(100, (selectedCombatCharacter.character.resource?.current ?? 0) / Math.max(1, selectedCombatCharacter.character.resource?.maximum ?? 0) * 100)) + "%" }} /></div>
                        </div>
                      </div>
                      <div className="vtt-combat-carry">
                        <strong>Carga</strong>
                        <span>{(selectedCombatCharacter.carrying?.totalWeightKg ?? 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} / {(selectedCombatCharacter.carrying?.capacityKg ?? selectedCombatCharacter.character.carryingCapacityKg ?? 30).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} kg</span>
                        {selectedCombatCharacter.carrying?.overloaded && <strong className="atlas-warning">SOBRECARREGADO · 1/3 MOVIMENTO</strong>}
                      </div>
                      {(() => {
                        const baseStrength = selectedCombatCharacter.character.abilities?.strength ?? 10;
                        const bonus = (selectedCombatCharacter.activeEffects ?? []).filter((effect) => effect.effectType === "strength" && Date.parse(effect.expiresAt) > effectClock).reduce((total, effect) => total + effect.value, 0);
                        return <div className="vtt-combat-attribute"><span>FORÇA</span><strong>{baseStrength}{bonus > 0 ? " → " + (baseStrength + bonus) + " (+" + bonus + ")" : ""}</strong></div>;
                      })()}
                      <div className="vtt-combat-effects">
                        <strong>Efeitos ativos</strong>
                        {(selectedCombatCharacter.activeEffects ?? []).length === 0
                          ? <small>Nenhum efeito ativo.</small>
                          : selectedCombatCharacter.activeEffects?.map((effect) => (
                            <span key={effect.id} className={"vtt-combat-effect " + effect.effectType}>
                              {effect.name} · {effect.effectType === "speed" ? "+" + effect.value + " casas" : effect.effectType === "celerity" ? "+" + effect.value + "%" : effect.effectType === "strength" ? "+" + effect.value + " força" : "Cura"}
                              <small>{Math.max(0, Math.ceil((Date.parse(effect.expiresAt) - effectClock) / 1000))} s</small>
                            </span>
                          ))}
                      </div>
                      <div className="vtt-combat-inventory">
                        <strong>Inventário · {selectedCombatCharacter.inventory?.length ?? 0}</strong>
                        {(selectedCombatCharacter.inventory ?? []).length === 0
                          ? <small>Mochila vazia.</small>
                          : selectedCombatCharacter.inventory?.map((item) => (
                            <div key={item.id}>
                              {item.imageUrl && <img src={item.imageUrl} alt="" />}
                              <span>{item.name} ×{item.quantity}</span>
                              <small>{(item.weightKg * item.quantity).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} kg</small>
                            </div>
                          ))}
                        <small>Moedas: {((selectedCombatCharacter.wallet?.balanceCp ?? 0) / 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} PO equivalente · {(selectedCombatCharacter.carrying?.coinWeightKg ?? 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} kg</small>
                      </div>
                    </>
                  ) : selectedCombatToken.entityType === "enemy" ? (
                    <>
                      <div className="vtt-combat-vitals">
                        <div className="vtt-combat-vital hp">
                          <div><span>VIDA</span><strong>{selectedCombatToken.hitPoints?.current ?? 0} / {selectedCombatToken.hitPoints?.maximum ?? 0}</strong></div>
                          <div className="vtt-combat-meter"><span style={{ width: Math.max(0, Math.min(100, (selectedCombatToken.hitPoints?.current ?? 0) / Math.max(1, selectedCombatToken.hitPoints?.maximum ?? 0) * 100)) + "%" }} /></div>
                        </div>
                        <div className="vtt-combat-vital resource">
                          <div><span>{(selectedCombatToken.resource?.name || "RECURSO").toUpperCase()}</span><strong>{selectedCombatToken.resource?.current ?? 0} / {selectedCombatToken.resource?.maximum ?? 0}</strong></div>
                          <div className="vtt-combat-meter"><span style={{ width: Math.max(0, Math.min(100, (selectedCombatToken.resource?.current ?? 0) / Math.max(1, selectedCombatToken.resource?.maximum ?? 0) * 100)) + "%" }} /></div>
                        </div>
                      </div>
                      <div className="vtt-enemy-edit-grid">
                        <label>Vida atual<input type="number" min="0" max="99999" value={enemyCurrentHpDraft} onChange={(event) => setEnemyCurrentHpDraft(event.target.value)} /></label>
                        <label>Vida máxima<input type="number" min="1" max="99999" value={enemyHpDraft} onChange={(event) => setEnemyHpDraft(event.target.value)} /></label>
                        <label>Recurso<input value={enemyResourceNameDraft} maxLength={40} onChange={(event) => setEnemyResourceNameDraft(event.target.value)} /></label>
                        <label>Atual<input type="number" min="0" max="99999" value={enemyCurrentResourceDraft} onChange={(event) => setEnemyCurrentResourceDraft(event.target.value)} /></label>
                        <label>Máximo<input type="number" min="0" max="99999" value={enemyResourceDraft} onChange={(event) => setEnemyResourceDraft(event.target.value)} /></label>
                      </div>
                      <label className="vtt-enemy-inventory-field">Itens, equipamento e anotações<textarea rows={2} maxLength={1500} value={enemyInventoryDraft} onChange={(event) => setEnemyInventoryDraft(event.target.value)} /></label>
                      <button type="button" className="primary-button compact-button" disabled={busy} onClick={() => void saveEnemyTokenStatus()}>Salvar status do inimigo</button>
                    </>
                  ) : <small>Este token não está vinculado a uma ficha nem possui dados de inimigo.</small>}
                </section>
              )}
              {pickupItem && (
                <div className="vtt-pickup-backdrop" role="presentation" onClick={() => setPickupItemId(null)}>
                  <section className="vtt-pickup-dialog" role="dialog" aria-modal="true" aria-labelledby="vtt-pickup-title" onClick={(event) => event.stopPropagation()}>
                    <button type="button" className="vtt-pickup-close" aria-label="Fechar detalhes" onClick={() => setPickupItemId(null)}>×</button>
                    <div className="vtt-pickup-art">
                      {pickupItem.imageUrl ? <img src={pickupItem.imageUrl} alt={pickupItem.name} /> : <span>{pickupItem.category === "weapon" ? "⚔" : pickupItem.category === "consumable" ? "⚗" : "✦"}</span>}
                    </div>
                    <div className="vtt-pickup-copy">
                      <span className="vtt-pickup-kicker">ITEM ENCONTRADO · {categoryLabelsVtt(pickupItem.category).toUpperCase()}</span>
                      <h3 id="vtt-pickup-title">{pickupItem.name}</h3>
                      <p>{pickupItem.description || "Não há uma descrição registrada para este item."}</p>
                      {pickupItem.quantity > 1 && <small>Quantidade disponível: ×{pickupItem.quantity}</small>}
                      <div className="vtt-pickup-actions">
                        {!isMaster && !isPreviewing
                          ? <button type="button" className="primary-button" disabled={pickupBusy} onClick={() => void collectGroundItem()}>{pickupBusy ? "Guardando…" : "Colocar no inventário"}</button>
                          : <span className="vtt-pickup-readonly">{isPreviewing ? "Prévia · coleta desativada" : "Mestre · item no cenário"}</span>}
                        <button type="button" className="secondary-button" disabled={pickupBusy} onClick={() => setPickupItemId(null)}>Deixar aqui</button>
                      </div>
                    </div>
                  </section>
                </div>
              )}
              <div
                ref={stageRef}
                data-draw-mode={drawMode}
                className="vtt-map-stage vtt-editor-viewport"
                onPointerDown={beginStagePointer}
                onPointerMove={moveStagePointer}
                onPointerUp={finishStagePointer}
                onPointerCancel={finishStagePointer}
                onPointerLeave={() => {
                  if (!eraserPointerId.current) setEraserCursor(null);
                  if (fogPointerId.current === null) setFogCursor(null);
                }}
                onWheelCapture={zoomAt}
              >
                <div className="vtt-world" style={{ width: selectedMap.width, height: selectedMap.height, transform: "translate(" + viewport.x + "px, " + viewport.y + "px) scale(" + viewport.zoom + ")" }}>
                  {selectedMap.backgroundAssetId ? (
                    <img className="vtt-background-image" draggable={false} src={"/api/campaigns/" + campaignId + "/images/" + selectedMap.backgroundAssetId} alt={"Mapa " + selectedMap.name} />
                  ) : (
                    <div className="vtt-no-background"><span>✧</span><strong>{selectedMap.name}</strong><p>Importe uma imagem para começar a montar este cenário.</p></div>
                  )}
                  {gridEnabled && <div className="vtt-world-grid" style={{ backgroundSize: gridSize + "px " + gridSize + "px" }} aria-hidden="true" />}
                  {segments.filter((segment) => playerPerspective
                    ? segment.type === "door" || segment.displayAsWall === true || (segment.secret === true && segment.revealed !== true)
                    : true).map((segment) => {
                    const secretLooksLikeWall = playerPerspective && (segment.displayAsWall === true || segment.secret === true);
                    const displayType = secretLooksLikeWall ? "wall" : segment.type;
                    const dx = segment.x2 - segment.x1;
                    const dy = segment.y2 - segment.y1;
                    const length = Math.hypot(dx, dy);
                    const angle = Math.atan2(dy, dx) * 180 / Math.PI;
                    return (
                      <button
                        type="button"
                        key={segment.id}
                        data-vtt-segment
                        aria-label={secretLooksLikeWall ? "Parede" : segment.type === "door" ? (segment.open ? "Porta aberta" : "Porta fechada") : segment.type === "window" ? "Janela" : "Parede"}
                        title={secretLooksLikeWall ? "Parede" : segment.secret ? "Porta secreta · clique para configurar" : segment.type === "door" ? (segment.open ? "Porta aberta · clique para fechar" : "Porta fechada · clique para abrir") : segment.type === "window" ? "Janela" : "Parede"}
                        className={"vtt-segment vtt-segment-" + displayType + (segment.type === "door" && segment.open && !secretLooksLikeWall ? " open" : "") + (isBuilding && segment.secret ? " secret" : "") + (isBuilding && selectedSegmentId === segment.id ? " selected" : "") + (drawMode === "erase" && isBuilding ? " erase-target" : "")}
                        style={{ left: segment.x1, top: segment.y1, width: Math.max(8, length), transform: "rotate(" + angle + "deg)" }}
                        onPointerDown={(event) => {
                          if (!isBuilding || drawMode === "select") event.stopPropagation();
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (isBuilding) {
                            setSelectedSegmentId(segment.id);
                            setSelectedSecretDoorId(segment.type === "door" && segment.secret === true ? segment.id : null);
                            setSelectedObjectId(null);
                            setSelectedTokenId(null);
                          } else if (!isPreviewing && segment.type === "door") {
                            void interactWithSegment(segment);
                          }
                        }}
                      />
                    );
                  })}
                  {eraserCursor && isBuilding && drawMode === "erase" && (
                    <div
                      className="vtt-eraser-cursor"
                      style={{
                        left: eraserCursor.x,
                        top: eraserCursor.y,
                        width: 44,
                        height: 44,
                      }}
                    />
                  )}
                  {draftSegment && isBuilding && (
                    <div
                      className={"vtt-segment vtt-segment-preview vtt-segment-" + draftSegment.type}
                      style={{
                        left: draftSegment.x1,
                        top: draftSegment.y1,
                        width: Math.max(8, Math.hypot(draftSegment.x2 - draftSegment.x1, draftSegment.y2 - draftSegment.y1)),
                        transform: "rotate(" + (Math.atan2(draftSegment.y2 - draftSegment.y1, draftSegment.x2 - draftSegment.x1) * 180 / Math.PI) + "deg)",
                      }}
                    />
                  )}
                  {groundItems.filter((item) => !playerPerspective || item.visibleToPlayers).map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      data-vtt-ground-item
                      className={"vtt-ground-item" + (isBuilding ? " editable" : "") + (isBuilding && selectedGroundItemId === item.id ? " selected" : "") + (!item.visibleToPlayers && isMaster ? " hidden-from-players" : "")}
                      style={{ left: item.x, top: item.y, width: item.size, height: item.size }}
                      aria-label={item.name + (isBuilding && !item.visibleToPlayers ? " · oculto dos jogadores" : "")}
                      title={item.name + (isBuilding && !item.visibleToPlayers ? " · oculto dos jogadores" : "")}
                      onPointerDown={(event) => { if (isBuilding) startGroundItemDrag(event, item); }}
                      onPointerMove={(event) => { if (isBuilding) moveGroundItem(event, item); }}
                      onPointerUp={(event) => { if (isBuilding && draggedGroundItemId.current) void finishGroundItemDrag(event); }}
                      onPointerCancel={(event) => { if (isBuilding && draggedGroundItemId.current) void finishGroundItemDrag(event); }}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (objectDragMoved.current) { objectDragMoved.current = false; return; }
                        if (isBuilding) {
                          setSelectedGroundItemId(item.id);
                          setSelectedObjectId(null);
                          setSelectedSegmentId(null);
                          setSelectedTokenId(null);
                        } else {
                          setPickupItemId(item.id);
                        }
                      }}
                    >
                      {item.mapImageUrl || item.imageUrl
                        ? <img src={item.mapImageUrl || item.imageUrl || ""} alt="" draggable={false} />
                        : <span>{item.category === "weapon" ? "⚔" : item.category === "consumable" ? "⚗" : item.category === "armor" ? "⛨" : "✦"}</span>}
                      {isBuilding && !item.visibleToPlayers && <i aria-hidden="true">Oculto</i>}
                      <small>{item.name}</small>
                    </button>
                  ))}
                  {fogEnabled && (
                    <svg
                      className="vtt-fog-layer"
                      width={selectedMap.width}
                      height={selectedMap.height}
                      viewBox={"0 0 " + selectedMap.width + " " + selectedMap.height}
                      aria-hidden="true"
                    >
                      <defs>
                        <mask id={"vtt-fog-mask-" + selectedMap.id} x="0" y="0" width={selectedMap.width} height={selectedMap.height} maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse">
                          <rect x="0" y="0" width={selectedMap.width} height={selectedMap.height} fill="white" />
                          {playerPerspective && !isPreviewing && exploredPolygons.map((polygon, index) => (
                            <path key={"explored-" + index} d={polygonPath(polygon)} fill="black" />
                          ))}
                          {playerVisionPath && <path d={playerVisionPath} fill="black" />}
                          {fogPreviewStrokes.map((stroke) => (
                            stroke.points.length === 1 ? (
                              <circle key={stroke.id} cx={stroke.points[0].x} cy={stroke.points[0].y} r={stroke.radius} fill={stroke.mode === "reveal" ? "black" : "white"} />
                            ) : (
                              <polyline
                                key={stroke.id}
                                points={stroke.points.map((point) => point.x + "," + point.y).join(" ")}
                                fill="none"
                                stroke={stroke.mode === "reveal" ? "black" : "white"}
                                strokeWidth={stroke.radius * 2}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            )
                          ))}
                        </mask>
                        <mask id={"vtt-memory-mask-" + selectedMap.id} x="0" y="0" width={selectedMap.width} height={selectedMap.height} maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse">
                          <rect x="0" y="0" width={selectedMap.width} height={selectedMap.height} fill="black" />
                          {playerPerspective && !isPreviewing && exploredPolygons.map((polygon, index) => (
                            <path key={"memory-" + index} d={polygonPath(polygon)} fill="white" />
                          ))}
                          {playerVisionPath && <path d={playerVisionPath} fill="black" />}
                          {fogPreviewStrokes.map((stroke) => (
                            stroke.points.length === 1 ? (
                              <circle key={"memory-" + stroke.id} cx={stroke.points[0].x} cy={stroke.points[0].y} r={stroke.radius} fill="black" />
                            ) : (
                              <polyline
                                key={"memory-" + stroke.id}
                                points={stroke.points.map((point) => point.x + "," + point.y).join(" ")}
                                fill="none"
                                stroke="black"
                                strokeWidth={stroke.radius * 2}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            )
                          ))}
                        </mask>
                      </defs>
                      {playerPerspective && !isPreviewing && (
                        <rect x="0" y="0" width={selectedMap.width} height={selectedMap.height} fill="#080b0a" opacity="0.48" mask={"url(#vtt-memory-mask-" + selectedMap.id + ")"} />
                      )}
                      <rect
                        x="0"
                        y="0"
                        width={selectedMap.width}
                        height={selectedMap.height}
                        fill="#080b0a"
                        opacity={playerPerspective ? 0.985 : 0.34}
                        mask={"url(#vtt-fog-mask-" + selectedMap.id + ")"}
                      />
                      {isBuilding && (fogCursor || drawMode === "fog-reveal" || drawMode === "fog-hide") && fogCursor && (
                        <circle className="vtt-fog-cursor" cx={fogCursor.x} cy={fogCursor.y} r={fogBrushSize / 2} />
                      )}
                    </svg>
                  )}
                  {objects.filter((object) => !playerPerspective || object.hidden !== true || object.revealed === true).map((object) => (
                    <button
                      type="button"
                      key={object.id}
                      data-vtt-object
                      className={"vtt-object vtt-object-" + object.type + (object.active ? " active" : "") + (isBuilding ? " editable" : "") + (isBuilding && selectedObjectId === object.id ? " selected" : "")}
                      style={{ left: object.x, top: object.y }}
                      title={object.name + " · " + (object.active ? "Ativo/aberto" : "Inativo/fechado")}
                      onPointerDown={(event) => { if (isBuilding) startObjectDrag(event, object); }}
                      onPointerMove={(event) => moveObject(event, object)}
                      onPointerUp={(event) => { if (draggedObjectId.current) void finishObjectDrag(event); }}
                      onPointerCancel={(event) => { if (draggedObjectId.current) void finishObjectDrag(event); }}
                      onClick={() => {
                        if (drawMode !== "select") return;
                        if (objectDragMoved.current) { objectDragMoved.current = false; return; }
                        if (isBuilding) {
                          setSelectedObjectId(object.id);
                          setSelectedSegmentId(null);
                          setSelectedSecretDoorId(null);
                          setSelectedTokenId(null);
                          return;
                        }
                        if (isPreviewing) return;
                        void interactWithObject(object);
                      }}
                    >
                      <span>{object.type === "chest" ? "📦" : object.type === "lever" ? "🕹️" : "⚙️"}</span>
                      <small>{object.name} · {object.active ? (object.type === "mechanism" || object.type === "lever" ? "Ativado" : "Aberto") : (object.type === "mechanism" || object.type === "lever" ? "Desativado" : "Fechado")}</small>
                    </button>
                  ))}
                  {tokens.map((token) => {
                    const visualSize = Number.isInteger(token.size) && Number(token.size) >= 20 && Number(token.size) <= 200
                      ? Number(token.size)
                      : defaultTokenSize;
                    const tokenCharacter = token.playerId ? characters.find((item) => item.playerId === token.playerId) : null;
                    const healingGlow = tokenCharacter?.activeEffects?.some((effect) => effect.effectType === "healing" && Date.parse(effect.expiresAt) > effectClock) === true;
                    return (
                      <button
                        type="button"
                        key={token.id}
                        data-vtt-token
                        className={"vtt-token" + ((isMaster || token.playerId === currentUserId) ? " editable" : "") + (isMaster && selectedTokenId === token.id ? " selected" : "") + (isMaster && selectedCombatTokenId === token.id ? " combat-selected" : "") + (token.entityType === "enemy" ? " enemy-token" : "") + (healingGlow ? " healing-glow" : "") + (draggedTokenId.current === token.id && dragging ? " following" : "")}
                        style={{ left: token.x, top: token.y, background: token.color, width: visualSize, height: visualSize, borderWidth: Math.max(1, visualSize / 21) }}
                        title={token.name}
                        onPointerDown={(event) => startTokenDrag(event, token)}
                        onPointerMove={(event) => moveToken(event, token)}
                        onPointerUp={(event) => void finishTokenDrag(event)}
                        onPointerCancel={(event) => void finishTokenDrag(event)}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (isBuilding) {
                            setSelectedTokenId(token.id);
                            setSelectedObjectId(null);
                            setSelectedSegmentId(null);
                            setSelectedSecretDoorId(null);
                            setSelectedCombatTokenId(null);
                          } else if (isMaster && workspaceMode === "play") {
                            setSelectedCombatTokenId(token.id);
                            setEnemyHpDraft(String(token.hitPoints?.maximum ?? token.hitPoints?.current ?? 20));
                            setEnemyCurrentHpDraft(String(token.hitPoints?.current ?? 0));
                            setEnemyResourceDraft(String(token.resource?.maximum ?? token.resource?.current ?? 0));
                            setEnemyCurrentResourceDraft(String(token.resource?.current ?? 0));
                            setEnemyResourceNameDraft(token.resource?.name ?? "Mana");
                            setEnemyInventoryDraft(token.inventoryText ?? "");
                          }
                        }}
                      >{token.portraitImageId ? <img src={"/api/campaigns/" + campaignId + "/images/" + token.portraitImageId} alt="" /> : <span>{token.name.slice(0, 1).toUpperCase()}</span>}<small>{token.name}</small></button>
                    );
                  })}
                </div>
                <div className="vtt-zoom-controls">
                  <button type="button" aria-label="Aumentar zoom" onClick={() => setViewport((value) => ({ ...value, zoom: Math.min(2.5, value.zoom * 1.2) }))}>+</button>
                  <span>{Math.round(viewport.zoom * 100)}%</span>
                  <button type="button" aria-label="Diminuir zoom" onClick={() => setViewport((value) => ({ ...value, zoom: Math.max(0.12, value.zoom / 1.2) }))}>−</button>
                </div>
                <span className="vtt-canvas-hint">{isBuilding ? drawMode === "erase" ? "Pincel: arraste sobre paredes, portas, janelas e objetos para remover." : drawMode === "wall" || drawMode === "door" || drawMode === "window" ? "Clique e arraste para desenhar " + (drawMode === "wall" ? "uma parede." : drawMode === "door" ? "uma porta." : "uma janela.") : "Selecione um elemento para editar ou excluir; arraste objetos e tokens para reposicionar." : isPreviewing ? "Prévia da perspectiva do personagem selecionado · sem alterações no cenário." : isMaster ? "Modo de jogo · arraste tokens e clique em portas ou mecanismos para interagir." : fogEnabled ? "Visão atual iluminada; áreas visitadas permanecem na memória." : "Segure e arraste seu personagem; paredes e janelas bloqueiam a passagem."} {!isMaster ? "· Movimento: " + movementRange + " casas · Visão: " + visionRange + " casas" : ""} · {gridEnabled ? "Grade ativa" : "Movimento livre"}</span>
              </div>
            </>
          ) : (
            <div className="vtt-empty-stage"><span>✧</span><h2>{isMaster ? "Prepare o primeiro cenário" : "Aguardando o mestre"}</h2><p>{isMaster ? "Use Importar mapa no topo da tela. Escolha um PNG, JPG ou WebP de até 8 MB." : "O mestre ainda não publicou um mapa para esta campanha."}</p></div>
          )}
        </section>
      </div>
    </main>
  );
}
