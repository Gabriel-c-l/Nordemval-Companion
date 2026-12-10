import { useEffect, useRef, useState, type FormEvent, type PointerEvent, type TouchEvent as ReactTouchEvent, type WheelEvent as ReactWheelEvent } from "react";
import { io } from "socket.io-client";
import { CampaignImageField, campaignImageUrl } from "./CampaignImageField";

type CardKind = "clue" | "theory" | "person" | "place" | "event" | "note";
type InvestigationCard = {
  id: string;
  title: string;
  content: string;
  kind: CardKind;
  imageAssetId: string | null;
  x: number;
  y: number;
  createdById: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
};
type InvestigationConnection = {
  id: string;
  sourceCardId: string;
  targetCardId: string;
  label: string;
  createdById: string;
  createdByName: string;
  createdAt: string;
};
type InvestigationData = {
  currentUserId: string;
  isMaster: boolean;
  cards: InvestigationCard[];
  connections: InvestigationConnection[];
};
type CardDraft = { title: string; content: string; kind: CardKind; imageAssetId: string | null };
type JournalEntry = { id: string; title: string; content: string; visibility: "private" | "master" };
type BoardSource = { key: string; group: string; label: string; title: string; content: string; kind: CardKind; imageAssetId: string | null };
type InventorySource = { id: string; name: string; description: string; category: string; quantity: number; imageAssetId: string | null };
type EconomySources = { inventory?: InventorySource[]; players?: Array<{ playerId: string; playerName: string; inventory: InventorySource[] }>; shopItems?: Array<InventorySource & { priceCp: number; enabled: boolean }> };
type QuestSources = { quests: Array<{ id: string; title: string; description: string; imageAssetId: string | null; npcName: string | null; status: string; objectives: Array<{ id: string; title: string; description: string; status: string; imageAssetId: string | null }> }> };
type NpcSources = { npcs: Array<{ id: string; name: string; description: string; imageAssetId: string | null }> };
type LibrarySources = { files: Array<{ id: string; name: string; folderName: string; mimeType: string; description: string; accessLevel: string }> };
type CharacterRecord = { playerId?: string; playerName?: string; character: null | { name: string; species: string; className: string; subclass: string; background: string; level: number; experience: number; portraitImageId: string | null; entries: Array<{ name: string; category: string; source: string; notes: string }> } };
type CharacterSources = { characters?: CharacterRecord[]; character?: CharacterRecord["character"] };
type CampaignNoteSources = { notes: Array<{ authorId: string; authorName: string; content: string }> };
type ApiError = { error?: string };

const cardKinds: Array<{ value: CardKind; label: string }> = [
  { value: "clue", label: "Pista" },
  { value: "theory", label: "Teoria" },
  { value: "person", label: "Pessoa" },
  { value: "place", label: "Local" },
  { value: "event", label: "Acontecimento" },
  { value: "note", label: "Anotação" },
];
const kindLabels = Object.fromEntries(cardKinds.map((item) => [item.value, item.label])) as Record<CardKind, string>;
const emptyData = (): InvestigationData => ({ currentUserId: "", isMaster: false, cards: [], connections: [] });

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const payload = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) throw new Error(payload.error || "Não foi possível concluir a operação.");
  return payload;
}

function formatBoardDate(value: string): string {
  return new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

type Props = { campaignId: string; campaignName: string; isMaster: boolean };

export function InvestigationBoard({ campaignId, campaignName, isMaster }: Props) {
  const [data, setData] = useState<InvestigationData>(emptyData);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newKind, setNewKind] = useState<CardKind>("clue");
  const [search, setSearch] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<CardDraft>({ title: "", content: "", kind: "clue", imageAssetId: null });
  const [newImageId, setNewImageId] = useState<string | null>(null);
  const [boardSources, setBoardSources] = useState<BoardSource[]>([]);
  const [selectedSourceKey, setSelectedSourceKey] = useState("");
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const [sourceCardId, setSourceCardId] = useState("");
  const [targetCardId, setTargetCardId] = useState("");
  const [connectionLabel, setConnectionLabel] = useState("");
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [panX, setPanX] = useState(0);
  const [panY, setPanY] = useState(0);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia("(max-width: 820px), (pointer: coarse)").matches);
  const [orientationLocked, setOrientationLocked] = useState(false);
  const [orientationHint, setOrientationHint] = useState("");
  const boardRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    cardId: string;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
  } | null>(null);
  const panRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);
  const pinchRef = useRef<{
    startDistance: number;
    startZoom: number;
    contentX: number;
    contentY: number;
  } | null>(null);

  const maxCardRight = data.cards.reduce((max, card) => Math.max(max, card.x + 248 + 48), 360);
  const maxCardBottom = data.cards.reduce((max, card) => Math.max(max, card.y + 320 + 48), 500);
  const viewportWidth = viewportRef.current?.clientWidth ?? 900;
  const canvasWidth = Math.max(360, viewportWidth, Math.min(2200, maxCardRight));
  const canvasHeight = Math.max(500, Math.min(1600, maxCardBottom));

  async function refresh(): Promise<void> {
    const result = await request<InvestigationData>("/api/campaigns/" + encodeURIComponent(campaignId) + "/investigation");
    setData(result);
  }

  async function refreshSources(): Promise<void> {
    setSourcesLoading(true);
    const base = "/api/campaigns/" + encodeURIComponent(campaignId);
    const [economyResult, questResult, npcResult, journalResult, libraryResult, characterResult, notesResult] = await Promise.allSettled([
      request<EconomySources>(base + "/economy"),
      request<QuestSources>(base + "/quests"),
      request<NpcSources>(base + "/npcs"),
      request<{ entries: JournalEntry[] }>(base + "/journal"),
      request<LibrarySources>(base + "/library"),
      request<CharacterSources>(base + "/characters"),
      request<CampaignNoteSources>(base + "/notes"),
    ]);
    const sources: BoardSource[] = [];
    if (economyResult.status === "fulfilled") {
      const economy = economyResult.value;
      const inventories = economy.players
        ? economy.players.flatMap((player) => player.inventory.map((item) => ({ item, owner: player.playerName, ownerId: player.playerId })))
        : (economy.inventory ?? []).map((item) => ({ item, owner: "Seu inventário", ownerId: "me" }));
      for (const { item, owner, ownerId } of inventories) sources.push({
        key: "inventory:" + ownerId + ":" + item.id, group: "Inventário", label: item.name + " · " + owner,
        title: item.name, content: [item.description, "Quantidade: " + item.quantity, "Categoria: " + item.category, "Origem: " + owner].filter(Boolean).join("\n"),
        kind: "clue", imageAssetId: item.imageAssetId,
      });
      for (const item of economy.shopItems ?? []) if (item.enabled) sources.push({
        key: "shop:" + item.id, group: "Catálogo da loja", label: item.name,
        title: item.name, content: [item.description, "Categoria: " + item.category, "Preço: " + item.priceCp + " PC", "Origem: catálogo da loja"].filter(Boolean).join("\n"),
        kind: "note", imageAssetId: item.imageAssetId,
      });
    }
    if (questResult.status === "fulfilled") for (const quest of questResult.value.quests) {
      sources.push({
        key: "quest:" + quest.id, group: "Missões", label: quest.title,
        title: quest.title, content: [quest.description, quest.npcName ? "Personagem relacionado: " + quest.npcName : "", "Situação: " + quest.status, ...quest.objectives.map((objective) => "Objetivo · " + objective.title + (objective.description ? ": " + objective.description : ""))].filter(Boolean).join("\n"),
        kind: "event", imageAssetId: quest.imageAssetId,
      });
      for (const objective of quest.objectives) sources.push({
        key: "objective:" + objective.id, group: "Objetivos", label: objective.title + " · " + quest.title,
        title: objective.title, content: [objective.description, "Missão: " + quest.title, "Andamento: " + objective.status].filter(Boolean).join("\n"),
        kind: "clue", imageAssetId: objective.imageAssetId,
      });
    }
    if (npcResult.status === "fulfilled") for (const npc of npcResult.value.npcs) sources.push({
      key: "npc:" + npc.id, group: "Personagens conhecidos", label: npc.name,
      title: npc.name, content: [npc.description, "Origem: personagens conhecidos"].filter(Boolean).join("\n"),
      kind: "person", imageAssetId: npc.imageAssetId,
    });
    if (journalResult.status === "fulfilled") {
      for (const entry of journalResult.value.entries) sources.push({
        key: "journal:" + entry.id, group: "Anotações do diário", label: entry.title,
        title: entry.title, content: entry.content, kind: "note", imageAssetId: null,
      });
    }
    if (libraryResult.status === "fulfilled") for (const file of libraryResult.value.files) {
      // The investigation board is shared with the whole campaign; only add files already shared with everyone.
      if (file.accessLevel !== "all") continue;
      const filePath = "/api/campaigns/" + encodeURIComponent(campaignId) + "/library/" + encodeURIComponent(file.id) + "/download";
      sources.push({
        key: "library:" + file.id, group: "Biblioteca da campanha", label: file.name + " · " + file.folderName,
        title: file.name, content: [file.description, "Pasta: " + file.folderName, file.mimeType.startsWith("image/") ? "Imagem da biblioteca: " + filePath + "?inline=1" : "Arquivo da biblioteca: " + filePath].filter(Boolean).join("\n"),
        kind: "note", imageAssetId: null,
      });
    }
    if (characterResult.status === "fulfilled") {
      const characters = characterResult.value.characters ?? (characterResult.value.character ? [{ character: characterResult.value.character }] : []);
      for (const record of characters) {
        const character = record.character;
        if (!character) continue;
        const owner = record.playerName ? " · " + record.playerName : "";
        const characterTitle = character.name || "Personagem";
        sources.push({
          key: "character:" + (record.playerId ?? "me"), group: "Fichas de personagem", label: characterTitle + owner,
          title: characterTitle, content: ["Jogador: " + (record.playerName ?? "Você"), "Espécie: " + character.species, "Classe: " + character.className + (character.subclass ? " / " + character.subclass : ""), "Antecedente: " + character.background, "Nível: " + character.level, "Experiência: " + character.experience + " XP", ...character.entries.map((entry) => "Poder · " + entry.name + (entry.notes ? ": " + entry.notes : ""))].filter(Boolean).join("\n"),
          kind: "person", imageAssetId: character.portraitImageId,
        });
        for (const entry of character.entries) sources.push({
          key: "character-entry:" + (record.playerId ?? "me") + ":" + entry.name, group: "Poderes das fichas", label: entry.name + owner,
          title: entry.name, content: ["Personagem: " + characterTitle, "Categoria: " + entry.category, entry.source ? "Origem: " + entry.source : "", entry.notes].filter(Boolean).join("\n"),
          kind: "clue", imageAssetId: null,
        });
      }
    }
    if (notesResult.status === "fulfilled") for (const note of notesResult.value.notes) sources.push({
      key: "campaign-note:" + note.authorId, group: "Anotações da campanha", label: note.authorName,
      title: "Anotações · " + note.authorName, content: note.content, kind: "note", imageAssetId: null,
    });
    setBoardSources(sources);
    setSourcesLoading(false);
  }

  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = await request<InvestigationData>("/api/campaigns/" + encodeURIComponent(campaignId) + "/investigation");
      if (active) setData(result);
    };
    setLoading(true);
    setMessage("");
    load()
      .catch((error: unknown) => {
        if (active) setMessage(error instanceof Error ? error.message : "Não foi possível carregar o mural.");
      })
      .finally(() => { if (active) setLoading(false); });
    void refreshSources().catch(() => { if (active) setSourcesLoading(false); });

    const socket = io({ autoConnect: false });
    socket.on("campaign:investigation:update", (payload: { campaignId: string }) => {
      if (payload?.campaignId !== campaignId) return;
      void load().catch(() => undefined);
    });
    for (const eventName of ["campaign:economy:update", "campaign:quests:update", "campaign:npcs:update", "campaign:journal:update", "campaign:library:update", "campaign:character:update", "campaign:note:update"]) {
      socket.on(eventName, (payload: { campaignId: string }) => {
        if (payload?.campaignId === campaignId) void refreshSources().catch(() => undefined);
      });
    }
    socket.connect();
    return () => {
      active = false;
      socket.disconnect();
    };
  }, [campaignId]);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 820px), (pointer: coarse)");
    const updateMobile = () => setIsMobile(media.matches);
    const updateFullscreen = () => {
      const active = document.fullscreenElement === boardRef.current;
      setImmersive(active);
      if (!active) {
        const orientation = window.screen.orientation as { unlock?: () => void } | undefined;
        try { orientation?.unlock?.(); } catch { /* Orientation locking is optional. */ }
        setOrientationLocked(false);
        setOrientationHint("");
      }
    };
    media.addEventListener("change", updateMobile);
    document.addEventListener("fullscreenchange", updateFullscreen);
    return () => {
      media.removeEventListener("change", updateMobile);
      document.removeEventListener("fullscreenchange", updateFullscreen);
    };
  }, []);

  useEffect(() => {
    if (!immersive) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [immersive]);

  function applyZoomAtPoint(nextZoom: number, clientX: number, clientY: number, contentX: number, contentY: number): void {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    setZoom(nextZoom);
    setPanX(clientX - rect.left - contentX * nextZoom);
    setPanY(clientY - rect.top - contentY * nextZoom);
  }

  function zoomAtClientPoint(nextZoom: number, clientX: number, clientY: number): void {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const contentX = (clientX - rect.left - panX) / zoom;
    const contentY = (clientY - rect.top - panY) / zoom;
    applyZoomAtPoint(nextZoom, clientX, clientY, contentX, contentY);
  }

  function handleWheelZoom(event: ReactWheelEvent<HTMLDivElement>): void {
    event.preventDefault();
    const nextZoom = Math.max(0.25, Math.min(1.5, zoom * Math.exp(-event.deltaY * 0.0015)));
    zoomAtClientPoint(nextZoom, event.clientX, event.clientY);
  }

  function handleTouchStart(event: ReactTouchEvent<HTMLDivElement>): void {
    if (event.touches.length < 2) return;
    event.preventDefault();
    const first = event.touches[0];
    const second = event.touches[1];
    const midpointX = (first.clientX + second.clientX) / 2;
    const midpointY = (first.clientY + second.clientY) / 2;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    pinchRef.current = {
      startDistance: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY),
      startZoom: zoom,
      contentX: (midpointX - rect.left - panX) / zoom,
      contentY: (midpointY - rect.top - panY) / zoom,
    };
    panRef.current = null;
    dragRef.current = null;
    setIsPanning(false);
    setDraggingCardId(null);
  }

  function handleTouchMove(event: ReactTouchEvent<HTMLDivElement>): void {
    const pinch = pinchRef.current;
    if (!pinch || event.touches.length < 2) return;
    event.preventDefault();
    const first = event.touches[0];
    const second = event.touches[1];
    const midpointX = (first.clientX + second.clientX) / 2;
    const midpointY = (first.clientY + second.clientY) / 2;
    const distance = Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
    const nextZoom = Math.max(0.25, Math.min(1.5, pinch.startZoom * distance / pinch.startDistance));
    applyZoomAtPoint(nextZoom, midpointX, midpointY, pinch.contentX, pinch.contentY);
  }

  function handleTouchEnd(event: ReactTouchEvent<HTMLDivElement>): void {
    if (event.touches.length < 2) pinchRef.current = null;
  }

  function fitBoard(): void {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const availableWidth = Math.max(180, viewport.clientWidth - 36);
    const availableHeight = Math.max(160, viewport.clientHeight - 36);
    const nextZoom = Math.max(0.25, Math.min(1.5, availableWidth / canvasWidth, availableHeight / canvasHeight));
    setZoom(nextZoom);
    setPanX((viewport.clientWidth - canvasWidth * nextZoom) / 2);
    setPanY((viewport.clientHeight - canvasHeight * nextZoom) / 2);
  }

  async function enterImmersive(): Promise<void> {
    const element = boardRef.current;
    setSearch("");
    setOrientationHint("");
    setImmersive(true);
    window.requestAnimationFrame(() => fitBoard());
    if (!element?.requestFullscreen) {
      setMessage("Seu navegador não oferece tela cheia. O modo expandido foi ativado.");
      return;
    }
    try {
      await element.requestFullscreen();
    } catch {
      setMessage("O navegador bloqueou a tela cheia. O modo expandido continua disponível nesta página.");
    }
  }

  async function exitImmersive(): Promise<void> {
    const orientation = window.screen.orientation as {
      unlock?: () => void;
    } | undefined;
    try { orientation?.unlock?.(); } catch { /* Orientation locking is optional. */ }
    setOrientationLocked(false);
    setOrientationHint("");
    setImmersive(false);
    if (document.fullscreenElement === boardRef.current) {
      try { await document.exitFullscreen(); } catch { /* The browser may already have exited fullscreen. */ }
    }
  }

  async function toggleLandscape(): Promise<void> {
    const orientation = window.screen.orientation as {
      lock?: (value: string) => Promise<void>;
      unlock?: () => void;
      type?: string;
    } | undefined;
    if (orientationLocked) {
      try { orientation?.unlock?.(); } catch { /* The browser may not support unlocking. */ }
      setOrientationLocked(false);
      setOrientationHint("Orientação desbloqueada. Você pode girar o aparelho livremente.");
      return;
    }
    if (!orientation?.lock) {
      setOrientationHint("Este navegador não permite travar a orientação. Gire o celular manualmente para usar o quadro na horizontal.");
      return;
    }
    try {
      await orientation.lock("landscape");
      setOrientationLocked(true);
      setOrientationHint("Modo horizontal ativado.");
    } catch {
      setOrientationHint("Não foi possível travar a orientação. Gire o celular manualmente para a horizontal.");
    }
  }

  async function perform(action: () => Promise<void>, successMessage: string): Promise<void> {
    setBusy(true);
    setMessage("");
    try {
      await action();
      await refresh();
      setMessage(successMessage);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar as alterações.");
    } finally {
      setBusy(false);
    }
  }

  async function createCard(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!newTitle.trim()) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/cards", {
        method: "POST",
        body: JSON.stringify({
          title: newTitle.trim(),
          content: newContent.trim(),
          kind: newKind,
          imageAssetId: newImageId,
          x: 48 + (data.cards.length % 5) * 270,
          y: 48 + (Math.floor(data.cards.length / 5) % 5) * 220,
        }),
      });
      setNewTitle("");
      setNewContent("");
      setNewKind("clue");
      setNewImageId(null);
    }, "Cartão adicionado ao mural.");
  }

  function beginEdit(card: InvestigationCard): void {
    setEditingId(card.id);
    setEditDraft({ title: card.title, content: card.content, kind: card.kind, imageAssetId: card.imageAssetId });
    setMessage("");
  }

  async function saveCard(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editingId || !editDraft.title.trim()) return;
    const cardId = editingId;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/cards/" + cardId, {
        method: "PATCH",
        body: JSON.stringify({ ...editDraft, title: editDraft.title.trim(), content: editDraft.content.trim() }),
      });
      setEditingId(null);
    }, "Cartão atualizado.");
  }

  async function importBoardSource(): Promise<void> {
    const source = boardSources.find((item) => item.key === selectedSourceKey);
    if (!source) return;
    if (!window.confirm("Adicionar \"" + source.title + "\" ao mural compartilhado? Todos os participantes da campanha poderão ver o conteúdo copiado.")) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/cards", {
        method: "POST",
        body: JSON.stringify({ title: source.title.slice(0, 120), content: source.content.slice(0, 10000), kind: source.kind, imageAssetId: source.imageAssetId }),
      });
      setSelectedSourceKey("");
    }, "Conteúdo adicionado ao mural.");
  }

  function renderCardContent(content: string) {
    const campaignLibraryPrefix = "/api/campaigns/" + encodeURIComponent(campaignId) + "/library/";
    return content.split("\n").map((line, index) => {
      const fileMarker = "Arquivo da biblioteca: ";
      const imageMarker = "Imagem da biblioteca: ";
      const isLibraryImage = line.startsWith(imageMarker);
      const filePath = line.startsWith(fileMarker) ? line.slice(fileMarker.length).trim() :
        isLibraryImage ? line.slice(imageMarker.length).trim() : "";
      const validPath = filePath.startsWith(campaignLibraryPrefix) && filePath.includes("/download");
      return <span key={index}>{index > 0 && <br />}{validPath && isLibraryImage
        ? <img className="investigation-card-image" src={filePath} alt="Imagem anexada da biblioteca" />
        : validPath ? <a href={filePath} target="_blank" rel="noreferrer">Abrir arquivo da biblioteca</a> : line}</span>;
    });
  }

  async function deleteCard(card: InvestigationCard): Promise<void> {
    if (!window.confirm("Excluir \"" + card.title + "\"? As conexões desse cartão também serão removidas.")) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/cards/" + card.id, { method: "DELETE" });
      if (editingId === card.id) setEditingId(null);
    }, "Cartão removido.");
  }

  async function createConnection(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!sourceCardId || !targetCardId || sourceCardId === targetCardId) return;
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/connections", {
        method: "POST",
        body: JSON.stringify({ sourceCardId, targetCardId, label: connectionLabel.trim() }),
      });
      setConnectionLabel("");
    }, "Relação adicionada ao mural.");
  }

  async function deleteConnection(connection: InvestigationConnection): Promise<void> {
    await perform(async () => {
      await request("/api/campaigns/" + campaignId + "/investigation/connections/" + connection.id, { method: "DELETE" });
    }, "Relação removida.");
  }

  function startPan(event: PointerEvent<HTMLDivElement>): void {
    const target = event.target as HTMLElement;
    if (
      event.button !== 0 ||
      target.closest(".investigation-card-heading") ||
      target.closest("button, input, textarea, select, a, [contenteditable='true']")
    ) return;
    const viewport = event.currentTarget;
    event.preventDefault();
    viewport.setPointerCapture(event.pointerId);
    panRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startPanX: panX,
      startPanY: panY,
    };
    setIsPanning(true);
  }

  function startDrag(event: PointerEvent<HTMLDivElement>, card: InvestigationCard): void {
    if (editingId === card.id || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      cardId: card.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: card.x,
      startY: card.y,
    };
    setDraggingCardId(card.id);
  }

  function moveDraggedCard(event: PointerEvent<HTMLDivElement>): void {
    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      setPanX(pan.startPanX + (event.clientX - pan.startClientX));
      setPanY(pan.startPanY + (event.clientY - pan.startClientY));
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const x = Math.max(0, Math.min(1650, drag.startX + Math.round((event.clientX - drag.startClientX) / zoom)));
    const y = Math.max(0, Math.min(1120, drag.startY + Math.round((event.clientY - drag.startClientY) / zoom)));
    setData((current) => ({
      ...current,
      cards: current.cards.map((card) => card.id === drag.cardId ? { ...card, x, y } : card),
    }));
  }

  async function finishPointer(event: PointerEvent<HTMLDivElement>): Promise<void> {
    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      panRef.current = null;
      setIsPanning(false);
      return;
    }
    await finishDrag(event);
  }

  async function finishDrag(event: PointerEvent<HTMLDivElement>): Promise<void> {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDraggingCardId(null);
    const x = Math.max(0, Math.min(1650, drag.startX + Math.round((event.clientX - drag.startClientX) / zoom)));
    const y = Math.max(0, Math.min(1120, drag.startY + Math.round((event.clientY - drag.startClientY) / zoom)));
    setData((current) => ({
      ...current,
      cards: current.cards.map((card) => card.id === drag.cardId ? { ...card, x, y } : card),
    }));
    try {
      await request("/api/campaigns/" + campaignId + "/investigation/cards/" + drag.cardId + "/position", {
        method: "PATCH",
        body: JSON.stringify({ x, y }),
      });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar a posição do cartão.");
      void refresh().catch(() => undefined);
    }
  }

  const visibleCards = data.cards.filter((card) => {
    const term = search.trim().toLocaleLowerCase("pt-BR");
    if (!term) return true;
    return (card.title + " " + card.content + " " + kindLabels[card.kind] + " " + card.createdByName)
      .toLocaleLowerCase("pt-BR").includes(term);
  });
  const visibleIds = new Set(visibleCards.map((card) => card.id));
  const canManage = (card: InvestigationCard) => isMaster || card.createdById === data.currentUserId;
  const cardById = new Map(data.cards.map((card) => [card.id, card]));
  return (
    <section ref={boardRef} className={"panel investigation-panel" + (immersive ? " is-immersive" : "")}>
      <div className="panel-heading investigation-heading">
        <div>
          <p className="eyebrow">INVESTIGATION ROOM / {isMaster ? "MASTER" : "PARTY"}</p>
          <h2>Quadro de investigação</h2>
          <p className="notes-subtitle">{campaignName} · Reúnam pistas, teorias e pessoas. Arrastem os cartões e registrem como as descobertas se relacionam.</p>
        </div>
        <div className="investigation-view-toolbar" aria-label="Controles de visualização">
          <button className="secondary-button compact-button" type="button" onClick={() => setZoom((current) => Math.max(0.25, Math.min(1.5, Math.round((current - 0.1) * 100) / 100)))} aria-label="Diminuir zoom" disabled={zoom <= 0.25}>−</button>
          <span className="investigation-zoom-value">{Math.round(zoom * 100)}%</span>
          <button className="secondary-button compact-button" type="button" onClick={() => setZoom((current) => Math.max(0.25, Math.min(1.5, Math.round((current + 0.1) * 100) / 100)))} aria-label="Aumentar zoom" disabled={zoom >= 1.5}>+</button>
          <button className="secondary-button compact-button" type="button" onClick={fitBoard}>Ajustar</button>
          <button className="secondary-button compact-button investigation-one-to-one" type="button" onClick={() => setZoom(1)}>100%</button>
          {isMobile && immersive && (
            <button className="secondary-button compact-button investigation-rotate-button" type="button" onClick={() => void toggleLandscape()}>
              {orientationLocked ? "Destravar horizontal" : "Girar horizontal"}
            </button>
          )}
          {immersive ? (
            <button className="primary-button compact-button investigation-exit-button" type="button" onClick={() => void exitImmersive()}>
              Sair do modo de investigação
            </button>
          ) : (
            <button className="primary-button compact-button" type="button" onClick={() => void enterImmersive()}>
              Tela cheia
            </button>
          )}
        </div>
        <span className="count-badge investigation-count">{data.cards.length} cartões</span>
      </div>
      {orientationHint && immersive && <p className="investigation-orientation-hint" role="status">{orientationHint}</p>}

      {message && <p className="operation-message investigation-message" role="status">{message}</p>}

      <form className="investigation-create" onSubmit={createCard}>
        <div className="investigation-create-heading">
          <div>
            <strong>Adicionar descoberta</strong>
            <span>O cartão ficará visível para todos os participantes da campanha.</span>
          </div>
        </div>
        <div className="investigation-create-fields">
          <label>Tipo
            <select value={newKind} onChange={(event) => setNewKind(event.target.value as CardKind)}>
              {cardKinds.map((kind) => <option value={kind.value} key={kind.value}>{kind.label}</option>)}
            </select>
          </label>
          <label className="investigation-title-field">Título
            <input value={newTitle} onChange={(event) => setNewTitle(event.target.value)} minLength={2} maxLength={120} placeholder="Ex.: Pegadas perto do moinho" required />
          </label>
          <label className="investigation-content-field">Detalhes
            <textarea value={newContent} onChange={(event) => setNewContent(event.target.value)} maxLength={10000} rows={2} placeholder="O que foi encontrado? Quem percebeu? O que ainda não sabemos?" />
          </label>
          <CampaignImageField campaignId={campaignId} imageId={newImageId} onChange={setNewImageId} label="Imagem da descoberta (opcional)" />
          <button className="primary-button" type="submit" disabled={busy || newTitle.trim().length < 2}>Adicionar cartão</button>
        </div>
      </form>

      <div className="investigation-import-notes">
        <label>Adicionar do conteúdo da campanha
          <select value={selectedSourceKey} onChange={(event) => setSelectedSourceKey(event.target.value)} disabled={sourcesLoading || boardSources.length === 0}>
            <option value="">{sourcesLoading ? "Carregando conteúdo…" : boardSources.length ? "Escolher missão, item, NPC ou anotação" : "Nenhum conteúdo disponível"}</option>
            {Array.from(new Set(boardSources.map((source) => source.group))).map((group) => <optgroup label={group} key={group}>
              {boardSources.filter((source) => source.group === group).map((source) => <option value={source.key} key={source.key}>{source.label}</option>)}
            </optgroup>)}
          </select>
        </label>
        <button className="secondary-button compact-button" type="button" onClick={() => void importBoardSource()} disabled={busy || !selectedSourceKey}>Adicionar ao mural</button>
        <small>Missões, objetivos, inventário, loja, NPCs liberados, diário e arquivos compartilhados. O cartão será uma cópia visível para todos; pessoas desconhecidas podem ser criadas manualmente como Pessoa.</small>
      </div>

      <div className="investigation-tools">
        <label className="investigation-search">Buscar no mural
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filtrar por texto, tipo ou autor…" />
        </label>
        <span>{visibleCards.length} de {data.cards.length} cartões visíveis</span>
      </div>

      <form className="investigation-connect" onSubmit={createConnection}>
        <div>
          <strong>Conectar descobertas</strong>
          <span>Crie uma relação entre dois cartões. Ex.: “aponta para”, “contradiz”, “foi visto em”.</span>
        </div>
        <label>Da descoberta
          <select value={sourceCardId} onChange={(event) => setSourceCardId(event.target.value)} required>
            <option value="">Selecionar cartão</option>
            {data.cards.map((card) => <option value={card.id} key={card.id}>{card.title}</option>)}
          </select>
        </label>
        <label>Para a descoberta
          <select value={targetCardId} onChange={(event) => setTargetCardId(event.target.value)} required>
            <option value="">Selecionar cartão</option>
            {data.cards.map((card) => <option value={card.id} key={card.id}>{card.title}</option>)}
          </select>
        </label>
        <label className="investigation-relation-label">Relação
          <input value={connectionLabel} onChange={(event) => setConnectionLabel(event.target.value)} maxLength={120} placeholder="Ex.: foi encontrado perto de" />
        </label>
        <button className="secondary-button compact-button" type="submit" disabled={busy || data.cards.length < 2 || !sourceCardId || !targetCardId || sourceCardId === targetCardId}>Conectar</button>
      </form>

      {loading ? (
        <div className="empty-state compact-empty"><p>Carregando o quadro de investigação…</p></div>
      ) : data.cards.length === 0 ? (
        <div className="empty-state compact-empty investigation-empty">
          <strong>O mural ainda está em branco</strong>
          <p>Comecem registrando uma pista, um suspeito, um local ou uma teoria. Depois, conectem os cartões para montar a linha de investigação.</p>
        </div>
      ) : (
        <>
          <div className="investigation-board-help">Arraste o fundo para mover o mural. Use o scroll do mouse ou a pinça para ajustar o zoom; arraste o cabeçalho para mover um cartão.</div>
          <div
            ref={viewportRef}
            className={"investigation-board-viewport" + (isPanning ? " is-panning" : "")}
            onPointerDown={startPan}
            onPointerMove={moveDraggedCard}
            onPointerUp={(event) => void finishPointer(event)}
            onPointerCancel={(event) => void finishPointer(event)}
            onWheel={handleWheelZoom}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchEnd}
          >
            <div className="investigation-board-scaled" style={{ width: canvasWidth * zoom, height: canvasHeight * zoom }}>
            <div className="investigation-board-canvas" style={{ width: canvasWidth, height: canvasHeight, transform: "translate(" + panX + "px, " + panY + "px) scale(" + zoom + ")", transformOrigin: "top left" }}>
              <svg className="investigation-connections-layer" viewBox={"0 0 " + canvasWidth + " " + canvasHeight} aria-hidden="true">
                {data.connections.map((connection) => {
                  const source = cardById.get(connection.sourceCardId);
                  const target = cardById.get(connection.targetCardId);
                  if (!source || !target || !visibleIds.has(source.id) || !visibleIds.has(target.id)) return null;
                  const x1 = source.x + 124;
                  const y1 = source.y + 82;
                  const x2 = target.x + 124;
                  const y2 = target.y + 82;
                  return (
                    <g key={connection.id}>
                      <line x1={x1} y1={y1} x2={x2} y2={y2} />
                      {connection.label && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 8}>{connection.label}</text>}
                    </g>
                  );
                })}
              </svg>
              {visibleCards.map((card) => (
                <article
                  className={"investigation-card investigation-card-" + card.kind + (draggingCardId === card.id ? " is-dragging" : "")}
                  key={card.id}
                  style={{ left: card.x, top: card.y }}
                >
                  <div className="investigation-card-heading" onPointerDown={(event) => startDrag(event, card)}>
                    <span className="investigation-card-type">{kindLabels[card.kind]}</span>
                    <span className="investigation-card-author">{card.createdByName}</span>
                  </div>
                  {editingId === card.id ? (
                    <form className="investigation-card-edit" onSubmit={(event) => void saveCard(event)}>
                      <label>Título
                        <input value={editDraft.title} onChange={(event) => setEditDraft((current) => ({ ...current, title: event.target.value }))} minLength={2} maxLength={120} required />
                      </label>
                      <label>Tipo
                        <select value={editDraft.kind} onChange={(event) => setEditDraft((current) => ({ ...current, kind: event.target.value as CardKind }))}>
                          {cardKinds.map((kind) => <option value={kind.value} key={kind.value}>{kind.label}</option>)}
                        </select>
                      </label>
                      <label>Detalhes
                        <textarea value={editDraft.content} onChange={(event) => setEditDraft((current) => ({ ...current, content: event.target.value }))} maxLength={10000} rows={5} />
                      </label>
                      <CampaignImageField campaignId={campaignId} imageId={editDraft.imageAssetId} onChange={(imageAssetId) => setEditDraft((current) => ({ ...current, imageAssetId }))} label="Imagem da descoberta" />
                      <div className="investigation-card-actions">
                        <button className="primary-button compact-button" type="submit" disabled={busy || editDraft.title.trim().length < 2}>Salvar</button>
                        <button className="secondary-button compact-button" type="button" onClick={() => setEditingId(null)}>Cancelar</button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <h3>{card.title}</h3>
                      {card.imageAssetId && <img className="investigation-card-image" src={campaignImageUrl(campaignId, card.imageAssetId) ?? undefined} alt={card.title} />}
                      {card.content ? <p className="investigation-card-content">{renderCardContent(card.content)}</p> : <p className="investigation-card-empty">Sem detalhes registrados.</p>}
                      <div className="investigation-card-footer">
                        <span>Atualizado {formatBoardDate(card.updatedAt)}</span>
                        {canManage(card) && (
                          <div className="investigation-card-actions">
                            <button type="button" className="secondary-button compact-button" onClick={() => beginEdit(card)}>Editar</button>
                            <button type="button" className="danger-button" onClick={() => void deleteCard(card)} disabled={busy}>Excluir</button>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </article>
              ))}
            </div>
            </div>
          </div>
        </>
      )}

      {data.connections.length > 0 && (
        <div className="investigation-relations-list">
          <div className="investigation-relations-heading">
            <strong>Relações registradas</strong>
            <span>{data.connections.length}</span>
          </div>
          {data.connections.map((connection) => {
            const source = cardById.get(connection.sourceCardId);
            const target = cardById.get(connection.targetCardId);
            return (
              <div className="investigation-relation-row" key={connection.id}>
                <span className="investigation-relation-cards">
                  <strong>{source?.title ?? "Cartão removido"}</strong>
                  <span>{connection.label || "relaciona-se com"}</span>
                  <strong>{target?.title ?? "Cartão removido"}</strong>
                </span>
                <small>por {connection.createdByName}</small>
                {(isMaster || connection.createdById === data.currentUserId) && (
                  <button className="danger-button" type="button" onClick={() => void deleteConnection(connection)} disabled={busy}>Remover</button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!loading && data.cards.length > 0 && (
        <p className="investigation-permissions-note">
          {isMaster
            ? "Como Mestre, você pode editar e remover qualquer cartão ou relação."
            : "Você pode editar e remover os cartões e relações que criou. Todos os participantes podem reorganizar os cartões no quadro."}
        </p>
      )}
    </section>
  );
}
