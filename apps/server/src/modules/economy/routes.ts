import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";

type Account = {
  id: string;
  role: "master" | "player";
};

type EconomySocketServer = {
  to(room: string): {
    emit(event: "campaign:economy:update", payload: { campaignId: string; playerId: string }): unknown;
    emit(event: "campaign:character:update", payload: { campaignId: string; playerId: string; playerName: string; character: Record<string, unknown>; updatedAt: string; levelUpRequested: boolean }): unknown;
  };
};

type EconomyDependencies = {
  database: DatabaseSync;
  io: EconomySocketServer;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  emitInvestigationUpdate: (campaignId: string, ownerId: string) => void;
  emitEconomyUpdate: (campaignId: string, playerId: string, ownerId: string) => void;
  campaignPlayerExists: (campaignId: string, playerId: string) => boolean;
  campaignImageUrl: (campaignId: string, imageId: string | null) => string | null;
  campaignImageExists: (campaignId: string, imageId: unknown) => imageId is string;
};

export function registerEconomyRoutes(app: Application, dependencies: EconomyDependencies): void {
  const {
    database,
    io,
    requireAuth,
    getAccount,
    emitInvestigationUpdate,
    emitEconomyUpdate,
    campaignPlayerExists,
    campaignImageUrl,
    campaignImageExists,
  } = dependencies;

  database.exec(`
    CREATE TABLE IF NOT EXISTS campaign_character_effects (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      player_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      effect_type TEXT NOT NULL,
      name TEXT NOT NULL,
      effect_value REAL NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      source_item_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS campaign_character_effects_player_idx
      ON campaign_character_effects(campaign_id, player_user_id, expires_at);
    CREATE TABLE IF NOT EXISTS campaign_item_catalog (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'other',
      inventory_image_asset_id TEXT,
      map_image_asset_id TEXT,
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS campaign_item_catalog_campaign_idx
      ON campaign_item_catalog(campaign_id, name COLLATE NOCASE);
  `);

  function ensureColumn(table: string, column: string, definition: string) {
    const columns = database.prepare("PRAGMA table_info(" + table + ")").all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) database.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
  }
  ensureColumn("campaign_item_catalog", "weight_kg", "REAL NOT NULL DEFAULT 0");
  ensureColumn("campaign_item_catalog", "effect_type", "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn("campaign_item_catalog", "effect_value", "REAL NOT NULL DEFAULT 0");
  ensureColumn("campaign_item_catalog", "effect_duration_seconds", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("campaign_inventory_items", "weight_kg", "REAL NOT NULL DEFAULT 0");
  ensureColumn("campaign_inventory_items", "effect_type", "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn("campaign_inventory_items", "effect_value", "REAL NOT NULL DEFAULT 0");
  ensureColumn("campaign_inventory_items", "effect_duration_seconds", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("campaign_shop_items", "weight_kg", "REAL NOT NULL DEFAULT 0");

  function details(body: Record<string,unknown>) {
    const value = Number(body.saleCp ?? 0);
    return [Number.isFinite(value) ? Math.max(0,Math.min(100000000,Math.round(value))) : 0, String(body.traits ?? "").trim().slice(0,1500)] as const;
  }
  const itemCategories = ["equipment", "weapon", "armor", "consumable", "treasure", "quest", "thrown", "other"];

  function getCatalogItems(campaignId: string): Array<Record<string, unknown>> {
    const rows = database.prepare(
      "SELECT id, map_id,region,sale_cp, traits, name, description, category, inventory_image_asset_id, map_image_asset_id, weight_kg, effect_type, effect_value, effect_duration_seconds, created_at, updated_at " +
      "FROM campaign_item_catalog WHERE campaign_id = ? ORDER BY name COLLATE NOCASE",
    ).all(campaignId) as Array<{
      id: string; name: string; description: string; category: string;
      region:string;map_id:string|null;inventory_image_asset_id: string | null; map_image_asset_id: string | null;
      sale_cp:number; traits:string; weight_kg: number; effect_type: string; effect_value: number; effect_duration_seconds: number;
      created_at: string; updated_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id, name: row.name, description: row.description, category: row.category,
      region:row.region,mapId:row.map_id,inventoryImageAssetId: row.inventory_image_asset_id,
      inventoryImageUrl: campaignImageUrl(campaignId, row.inventory_image_asset_id),
      mapImageAssetId: row.map_image_asset_id,
      mapImageUrl: campaignImageUrl(campaignId, row.map_image_asset_id),
      weightKg: row.weight_kg, saleCp:row.sale_cp, traits:row.traits,
      effectType: row.effect_type,
      effectValue: row.effect_value,
      effectDurationSeconds: row.effect_duration_seconds,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  function parseCatalogInput(body: Record<string, unknown>, campaignId: string) {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
    const description = typeof body.description === "string" ? body.description.trim().slice(0, 1000) : "";
    const category = typeof body.category === "string" && itemCategories.includes(body.category) ? body.category : "other";
    const inventoryImageAssetId = typeof body.inventoryImageAssetId === "string" && body.inventoryImageAssetId ? body.inventoryImageAssetId : null;
    const mapImageAssetId = typeof body.mapImageAssetId === "string" && body.mapImageAssetId ? body.mapImageAssetId : null;
    const weightKg = body.weightKg === undefined ? 0 : Number(body.weightKg);
    const effectTypes = ["none", "heal", "strength", "speed", "celerity"];
    const effectType = typeof body.effectType === "string" && effectTypes.includes(body.effectType) ? body.effectType : "none";
    const effectValue = body.effectValue === undefined ? 0 : Number(body.effectValue);
    const effectDurationSeconds = body.effectDurationSeconds === undefined ? 0 : Number(body.effectDurationSeconds);
    const invalidEffect = !Number.isFinite(weightKg) || weightKg < 0 || weightKg > 10000 ||
      !Number.isFinite(effectValue) || effectValue < 0 || effectValue > 9999 ||
      !Number.isInteger(effectDurationSeconds) || effectDurationSeconds < 0 || effectDurationSeconds > 604800 ||
      (category !== "consumable" && effectType !== "none") ||
      (effectType !== "none" && (effectValue <= 0 || effectDurationSeconds < 1));
    const invalidImages =
      (body.inventoryImageAssetId != null && typeof body.inventoryImageAssetId !== "string") ||
      (body.mapImageAssetId != null && typeof body.mapImageAssetId !== "string") ||
      (inventoryImageAssetId && !campaignImageExists(campaignId, inventoryImageAssetId)) ||
      (mapImageAssetId && !campaignImageExists(campaignId, mapImageAssetId));
    return { name, description, category, inventoryImageAssetId, mapImageAssetId, weightKg, effectType, effectValue, effectDurationSeconds, invalidImages, invalidEffect };
  }

  app.get("/api/campaigns/:campaignId/economy/items", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
      .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
    if (!campaign || account.role !== "master" || campaign.owner_user_id !== account.id) {
      response.status(404).json({ error: "Catálogo não encontrado." });
      return;
    }
    response.json({ items: getCatalogItems(campaign.id) });
  });

  app.post("/api/campaigns/:campaignId/economy/items", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
      .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
    if (!campaign || account.role !== "master" || campaign.owner_user_id !== account.id) {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }
    const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
    const item = parseCatalogInput(body, campaign.id);
    if (item.name.length < 2 || item.invalidImages || item.invalidEffect) {
      response.status(400).json({ error: "Informe um nome válido, peso e configuração de efeito permitidos." });
      return;
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    database.prepare(
      "INSERT INTO campaign_item_catalog (sale_cp,traits,id, campaign_id, name, description, category, inventory_image_asset_id, map_image_asset_id, weight_kg, effect_type, effect_value, effect_duration_seconds, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(...details(request.body),id, campaign.id, item.name, item.description, item.category, item.inventoryImageAssetId, item.mapImageAssetId, item.weightKg, item.effectType, item.effectValue, item.effectDurationSeconds, account.id, now, now);
    emitEconomyUpdate(campaign.id, campaign.owner_user_id, campaign.owner_user_id);
    response.status(201).json({ ok: true, item: getCatalogItems(campaign.id).find((entry) => entry.id === id) });
  });

  app.patch("/api/campaigns/:campaignId/economy/items/:itemId", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
      .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
    if (!campaign || account.role !== "master" || campaign.owner_user_id !== account.id) {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }
    const itemId = String(request.params.itemId);
    if (!database.prepare("SELECT 1 FROM campaign_item_catalog WHERE id = ? AND campaign_id = ?").get(itemId, campaign.id)) {
      response.status(404).json({ error: "Item não encontrado no catálogo." });
      return;
    }
    const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
    const item = parseCatalogInput(body, campaign.id);
    if (item.name.length < 2 || item.invalidImages || item.invalidEffect) {
      response.status(400).json({ error: "Informe um nome válido, peso e configuração de efeito permitidos." });
      return;
    }
    const now = new Date().toISOString();
    database.prepare(
      "UPDATE campaign_item_catalog SET sale_cp=?, traits=?,name = ?, description = ?, category = ?, inventory_image_asset_id = ?, map_image_asset_id = ?, weight_kg = ?, effect_type = ?, effect_value = ?, effect_duration_seconds = ?, updated_at = ? " +
      "WHERE id = ? AND campaign_id = ?",
    ).run(...details(request.body),item.name, item.description, item.category, item.inventoryImageAssetId, item.mapImageAssetId, item.weightKg, item.effectType, item.effectValue, item.effectDurationSeconds, now, itemId, campaign.id);
    emitEconomyUpdate(campaign.id, campaign.owner_user_id, campaign.owner_user_id);
    response.json({ ok: true, item: getCatalogItems(campaign.id).find((entry) => entry.id === itemId) });
  });

  app.delete("/api/campaigns/:campaignId/economy/items/:itemId", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
      .get(String(request.params.campaignId)) as { id: string; owner_user_id: string } | undefined;
    if (!campaign || account.role !== "master" || campaign.owner_user_id !== account.id) {
      response.status(404).json({ error: "Campanha não encontrada." });
      return;
    }
    const itemId = String(request.params.itemId);
    if (database.prepare(
      "SELECT 1 FROM campaign_vtt_ground_items WHERE campaign_id = ? AND catalog_item_id = ? AND collected_by_player_id IS NULL LIMIT 1",
    ).get(campaign.id, itemId)) {
      response.status(409).json({ error: "Este item ainda está colocado em um mapa. Remova as cópias disponíveis antes de excluir o cadastro." });
      return;
    }
    database.prepare(
      "DELETE FROM campaign_vtt_ground_items WHERE campaign_id = ? AND catalog_item_id = ? AND collected_by_player_id IS NOT NULL",
    ).run(campaign.id, itemId);
    const result = database.prepare("DELETE FROM campaign_item_catalog WHERE id = ? AND campaign_id = ?").run(itemId, campaign.id);
    if (!result.changes) {
      response.status(404).json({ error: "Item não encontrado no catálogo." });
      return;
    }
    emitEconomyUpdate(campaign.id, campaign.owner_user_id, campaign.owner_user_id);
    response.json({ ok: true });
  });

  function getInventoryForPlayer(campaignId: string, playerId: string): Array<Record<string, unknown>> {
    const rows = database.prepare(
      "SELECT id, sale_cp, traits, name, description, category, image_asset_id, quantity, equipment_slot, weight_kg, effect_type, effect_value, effect_duration_seconds, created_at FROM campaign_inventory_items " +
      "WHERE campaign_id = ? AND player_user_id = ? ORDER BY name COLLATE NOCASE",
    ).all(campaignId, playerId) as Array<{
      id: string; name: string; description: string; category: string; image_asset_id: string | null; quantity: number; equipment_slot: string | null;
      sale_cp:number; traits:string; weight_kg: number; effect_type: string; effect_value: number; effect_duration_seconds: number; created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id, name: row.name, description: row.description, category: row.category,
      imageAssetId: row.image_asset_id, imageUrl: campaignImageUrl(campaignId, row.image_asset_id), quantity: row.quantity,
      equipmentSlot: row.equipment_slot, weightKg: row.weight_kg, saleCp:row.sale_cp, traits:row.traits,
      effectType: row.effect_type, effectValue: row.effect_value, effectDurationSeconds: row.effect_duration_seconds,
      createdAt: row.created_at,
    }));
  }
  
  function getActiveCharacterEffects(campaignId: string, playerId: string): Array<Record<string, unknown>> {
    const now = new Date().toISOString();
    const rows = database.prepare(
      "SELECT id, effect_type, name, effect_value, expires_at, source_item_id, created_at " +
      "FROM campaign_character_effects WHERE campaign_id = ? AND player_user_id = ? AND expires_at > ? ORDER BY expires_at ASC",
    ).all(campaignId, playerId, now) as Array<{
      id: string; effect_type: string; name: string; effect_value: number; expires_at: string; source_item_id: string | null; created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id, effectType: row.effect_type, name: row.name, value: row.effect_value,
      expiresAt: row.expires_at, remainingSeconds: Math.max(0, Math.ceil((Date.parse(row.expires_at) - Date.now()) / 1000)),
      sourceItemId: row.source_item_id, createdAt: row.created_at,
    }));
  }

  function getCarryingSummary(campaignId: string, playerId: string) {
    const load = database.prepare(
      "SELECT COALESCE(SUM(weight_kg * quantity), 0) AS inventory_weight FROM campaign_inventory_items WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaignId, playerId) as { inventory_weight: number };
    const wallet = database.prepare(
      "SELECT balance_cp FROM campaign_wallets WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaignId, playerId) as { balance_cp: number } | undefined;
    const characterRow = database.prepare(
      "SELECT data_json FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
    ).get(campaignId, playerId) as { data_json: string } | undefined;
    let capacityKg = 30;
    if (characterRow) {
      try {
        const character = JSON.parse(characterRow.data_json) as Record<string, unknown>;
        const capacity = Number(character.carryingCapacityKg);
        if (Number.isFinite(capacity)) capacityKg = Math.max(0, Math.min(10000, capacity));
      } catch { /* Existing character data remains compatible. */ }
    }
    const coinWeightKg = Math.max(0, (wallet?.balance_cp ?? 0) / 100 * 0.01);
    const inventoryWeightKg = Math.max(0, Number(load.inventory_weight) || 0);
    const totalWeightKg = inventoryWeightKg + coinWeightKg;
    return {
      inventoryWeightKg: Math.round(inventoryWeightKg * 1000) / 1000,
      coinWeightKg: Math.round(coinWeightKg * 1000) / 1000,
      totalWeightKg: Math.round(totalWeightKg * 1000) / 1000,
      capacityKg: Math.round(capacityKg * 100) / 100,
      overloaded: totalWeightKg > capacityKg,
      movementFactor: totalWeightKg > capacityKg ? 1 / 3 : 1,
    };
  }

  function getShopItems(campaignId: string, includeDisabled: boolean): Array<Record<string, unknown>> {
    const rows = database.prepare(
      "SELECT i.id, i.name, i.description, i.category, i.image_asset_id, i.price_cp, i.stock, i.sale_cp, i.traits, i.weight_kg, i.enabled, i.store_id, s.name AS store_name, s.region AS store_region, s.enabled AS store_enabled, i.created_at FROM campaign_shop_items i LEFT JOIN campaign_stores s ON s.id = i.store_id " +
      "WHERE i.campaign_id = ? " + (includeDisabled ? "" : "AND i.enabled = 1 AND (i.store_id IS NULL OR s.enabled = 1) ") + "ORDER BY s.name COLLATE NOCASE, i.name COLLATE NOCASE",
    ).all(campaignId) as Array<{
      id: string; name: string; description: string; category: string; image_asset_id: string | null; price_cp: number; stock:number|null; sale_cp:number; traits:string; weight_kg: number; enabled: number; store_id: string | null; store_name: string | null; store_region: string | null; store_enabled: number | null; created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id, name: row.name, description: row.description, category: row.category,
      imageAssetId: row.image_asset_id, imageUrl: campaignImageUrl(campaignId, row.image_asset_id), stock:row.stock,priceCp: row.price_cp, weightKg: row.weight_kg, saleCp:row.sale_cp, traits:row.traits, enabled: row.enabled === 1, storeId: row.store_id, storeName: row.store_name, storeRegion: row.store_region, storeEnabled: row.store_enabled == null || row.store_enabled === 1, createdAt: row.created_at,
    }));
  }
  
  function notifyShops(campaignId:string) {
    for(const member of database.prepare("SELECT user_id FROM campaign_members WHERE campaign_id=?").all(campaignId)){
      io.to("account:"+member.user_id).emit("campaign:economy:update",{campaignId,playerId:""});
    }
  }

  function getCampaignStores(campaignId: string, viewer?:string): Array<Record<string, unknown>> {
    return (database.prepare("SELECT id, name, region, art,npc_id,map_id, enabled, created_at, updated_at FROM campaign_stores WHERE campaign_id = ? ORDER BY name COLLATE NOCASE, region COLLATE NOCASE").all(campaignId) as Array<{ id: string; name: string; region: string; art:string|null; npc_id:string|null;map_id:string|null; enabled: number; created_at: string; updated_at: string }>).map((store) => ({ id: store.id, name: store.name, region: store.region, art:store.art,
      keeper:database.prepare("SELECT name,image_asset_id AS portrait FROM campaign_npcs WHERE campaign_id=? AND id=? AND (? IS NULL OR access_level='all' OR EXISTS(SELECT 1 FROM campaign_npc_access WHERE npc_id=? AND player_user_id=?))").get(campaignId,store.npc_id,viewer??null,store.npc_id,viewer??null),
      map:database.prepare("SELECT name FROM campaign_vtt_maps WHERE campaign_id=? AND id=? AND (? IS NULL OR is_published=1)").get(campaignId,store.map_id,viewer??null), enabled: store.enabled === 1, createdAt: store.created_at, updatedAt: store.updated_at }));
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
            carrying: getCarryingSummary(campaign.id, player.player_id),
            activeEffects: getActiveCharacterEffects(campaign.id, player.player_id),
          };
        }),
        shopItems: getShopItems(campaign.id, true),
        catalogItems: getCatalogItems(campaign.id),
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
      carrying: getCarryingSummary(campaign.id, account.id),
      activeEffects: getActiveCharacterEffects(campaign.id, account.id),
      shopItems: getShopItems(campaign.id, false),
      stores: getCampaignStores(campaign.id,account.id).filter((store) => store.enabled === true),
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
    const categories = itemCategories;
    const category = typeof body.category === "string" && categories.includes(body.category) ? body.category : "other";
    const imageAssetId = typeof body.imageAssetId === "string" && body.imageAssetId ? body.imageAssetId : null;
    const quantity = body.quantity;
    const weightKg = body.weightKg === undefined ? 0 : Number(body.weightKg);
    const effectTypes = ["none", "heal", "strength", "speed", "celerity"];
    const effectType = typeof body.effectType === "string" && effectTypes.includes(body.effectType) ? body.effectType : "none";
    const effectValue = body.effectValue === undefined ? 0 : Number(body.effectValue);
    const effectDurationSeconds = body.effectDurationSeconds === undefined ? 0 : Number(body.effectDurationSeconds);
    if (!name || (body.imageAssetId != null && typeof body.imageAssetId !== "string") || (imageAssetId && !campaignImageExists(campaign.id, imageAssetId)) ||
        typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999 ||
        !Number.isFinite(weightKg) || weightKg < 0 || weightKg > 10000 ||
        !Number.isFinite(effectValue) || effectValue < 0 || effectValue > 9999 ||
        !Number.isInteger(effectDurationSeconds) || effectDurationSeconds < 0 || effectDurationSeconds > 604800 ||
        (category !== "consumable" && effectType !== "none") ||
        (effectType !== "none" && (effectValue <= 0 || effectDurationSeconds < 1))) {
      response.status(400).json({ error: "Informe o nome do item e uma quantidade válida." });
      return;
    }
    const now = new Date().toISOString();
    const itemId = randomUUID();
    database.prepare(
      "INSERT INTO campaign_inventory_items (sale_cp,traits,id, campaign_id, player_user_id, source_shop_item_id, name, description, category, image_asset_id, quantity, weight_kg, effect_type, effect_value, effect_duration_seconds, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(...details(body),itemId, campaign.id, playerId, name, description, category, imageAssetId, quantity, weightKg, effectType, effectValue, effectDurationSeconds, now, now);
    database.prepare(
      "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
      "VALUES (?, ?, ?, ?, 'grant', 0, ?, ?)",
    ).run(randomUUID(), campaign.id, playerId, account.id, "Item enviado: " + name + " ×" + quantity, now);
    emitEconomyUpdate(campaign.id, playerId, campaign.owner_user_id);
    response.status(201).json({ ok: true, itemId });
  });
  
  app.post("/api/campaigns/:campaignId/economy/players/:playerId/inventory/:itemId/use", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaignId = String(request.params.campaignId);
    const playerId = String(request.params.playerId);
    const itemId = String(request.params.itemId);
    if (account.role !== "player" || account.id !== playerId) {
      response.status(403).json({ error: "Somente o próprio jogador pode usar itens da sua mochila." });
      return;
    }
    const campaign = database.prepare("SELECT id, owner_user_id FROM campaigns WHERE id = ?")
      .get(campaignId) as { id: string; owner_user_id: string } | undefined;
    if (!campaign || !campaignPlayerExists(campaignId, playerId)) {
      response.status(404).json({ error: "Campanha ou personagem não encontrado." });
      return;
    }
    const now = new Date();
    const nowIso = now.toISOString();
    database.exec("BEGIN IMMEDIATE");
    try {
      const item = database.prepare(
        "SELECT id, name, category, quantity, effect_type, effect_value, effect_duration_seconds " +
        "FROM campaign_inventory_items WHERE id = ? AND campaign_id = ? AND player_user_id = ?",
      ).get(itemId, campaignId, playerId) as {
        id: string; name: string; category: string; quantity: number;
        effect_type: string; effect_value: number; effect_duration_seconds: number;
      } | undefined;
      if (!item || item.category !== "consumable" || item.quantity < 1 || item.effect_type === "none") {
        database.exec("ROLLBACK");
        response.status(409).json({ error: "Este item não é um consumível com efeito configurado." });
        return;
      }
      const characterRow = database.prepare(
        "SELECT data_json, level_up_requested FROM campaign_characters WHERE campaign_id = ? AND player_user_id = ?",
      ).get(campaignId, playerId) as { data_json: string; level_up_requested: number } | undefined;
      if (!characterRow) {
        database.exec("ROLLBACK");
        response.status(409).json({ error: "Sua ficha ainda não foi criada." });
        return;
      }
      const character = JSON.parse(characterRow.data_json) as Record<string, unknown>;
      let visualEffectDuration = item.effect_duration_seconds;
      if (item.effect_type === "heal") {
        const hitPoints = character.hitPoints && typeof character.hitPoints === "object"
          ? character.hitPoints as Record<string, unknown> : {};
        const current = Math.max(0, Number(hitPoints.current) || 0);
        const maximum = Math.max(0, Number(hitPoints.maximum) || 0);
        hitPoints.current = Math.min(maximum, current + item.effect_value);
        character.hitPoints = hitPoints;
        visualEffectDuration = 5;
      } else {
        const expiresAt = new Date(now.getTime() + item.effect_duration_seconds * 1000).toISOString();
        database.prepare(
          "INSERT INTO campaign_character_effects (id, campaign_id, player_user_id, effect_type, name, effect_value, expires_at, source_item_id, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(randomUUID(), campaignId, playerId, item.effect_type, item.name, item.effect_value, expiresAt, itemId, nowIso);
      }
      if (item.effect_type === "heal") {
        database.prepare(
          "INSERT INTO campaign_character_effects (id, campaign_id, player_user_id, effect_type, name, effect_value, expires_at, source_item_id, created_at) " +
          "VALUES (?, ?, ?, 'healing', ?, ?, ?, ?, ?)",
        ).run(randomUUID(), campaignId, playerId, "Recuperação", item.effect_value,
          new Date(now.getTime() + visualEffectDuration * 1000).toISOString(), itemId, nowIso);
      }
      if (item.quantity === 1) {
        database.prepare("DELETE FROM campaign_inventory_items WHERE id = ?").run(itemId);
      } else {
        database.prepare("UPDATE campaign_inventory_items SET quantity = quantity - 1, updated_at = ? WHERE id = ?").run(nowIso, itemId);
      }
      database.prepare(
        "UPDATE campaign_characters SET data_json = ?, updated_at = ? WHERE campaign_id = ? AND player_user_id = ?",
      ).run(JSON.stringify(character), nowIso, campaignId, playerId);
      database.prepare(
        "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
        "VALUES (?, ?, ?, ?, 'use', 0, ?, ?)",
      ).run(randomUUID(), campaignId, playerId, playerId, "Consumível utilizado: " + item.name, nowIso);
      database.exec("COMMIT");
      const player = database.prepare("SELECT display_name FROM users WHERE id = ?").get(playerId) as { display_name: string };
      const payload = {
        campaignId, playerId, playerName: player.display_name, character,
        updatedAt: nowIso, levelUpRequested: characterRow.level_up_requested === 1,
      };
      io.to("account:" + playerId).emit("campaign:character:update", payload);
      io.to("account:" + campaign.owner_user_id).emit("campaign:character:update", payload);
      emitEconomyUpdate(campaignId, playerId, campaign.owner_user_id);
      response.json({ ok: true, name: item.name, effectType: item.effect_type, remainingQuantity: item.quantity - 1 });
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* Transaction already rolled back. */ }
      response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível usar o consumível." });
    }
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
    const categories = itemCategories;
    const category = typeof body.category === "string" && categories.includes(body.category) ? body.category : "other";
    const imageAssetId = typeof body.imageAssetId === "string" && body.imageAssetId ? body.imageAssetId : null;
    const storeId = typeof body.storeId === "string" && body.storeId ? body.storeId : null;
    const priceGp = body.priceGp;
    const weightKg = body.weightKg === undefined ? 0 : Number(body.weightKg);
    if (!name || !Number.isFinite(weightKg) || weightKg < 0 || weightKg > 10000 ||
        (storeId && !database.prepare("SELECT id FROM campaign_stores WHERE id = ? AND campaign_id = ?").get(storeId, campaign.id)) ||
        (body.imageAssetId != null && typeof body.imageAssetId !== "string") ||
        (imageAssetId && !campaignImageExists(campaign.id, imageAssetId)) ||
        typeof priceGp !== "number" || !Number.isFinite(priceGp) || priceGp <= 0 || priceGp > 1000000) {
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
      "INSERT INTO campaign_shop_items (sale_cp,traits,id, campaign_id, name, description, category, image_asset_id, price_cp, weight_kg, enabled, created_by_user_id, store_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
    ).run(...details(body),id, campaign.id, name, description, category, imageAssetId, priceCp, weightKg, account.id, storeId, now, now);
    notifyShops(campaign.id);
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
      "UPDATE campaign_shop_items SET enabled = ?, updated_at = ? WHERE id = ? AND campaign_id = ? AND (stock IS NULL OR stock>0)",
    ).run(request.body.enabled ? 1 : 0, new Date().toISOString(), itemId, campaign.id);
    if (result.changes === 0) {
      response.status(404).json({ error: "Item não encontrado ou esgotado." });
      return;
    }
    notifyShops(campaign.id);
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
        "SELECT i.id, i.name, i.description, i.category, i.image_asset_id, i.price_cp, i.stock, i.sale_cp, i.traits, i.weight_kg FROM campaign_shop_items i LEFT JOIN campaign_stores s ON s.id = i.store_id WHERE i.id = ? AND i.campaign_id = ? AND i.enabled = 1 AND (i.store_id IS NULL OR s.enabled = 1)",
      ).get(itemId, campaign.id) as { id: string; name: string; description: string; category: string; image_asset_id: string | null; price_cp: number; stock:number|null; sale_cp:number; traits:string; weight_kg: number } | undefined;
      if (!item) {
        database.exec("ROLLBACK");
        response.status(404).json({ error: "Este item não está disponível para compra." });
        return;
      }
      if(item.stock!==null){
        if(item.stock<quantity){database.exec("ROLLBACK");response.status(409).json({error:"Estoque insuficiente."});return;}
        database.prepare("UPDATE campaign_shop_items SET stock=stock-?, enabled=CASE WHEN stock=? THEN 0 ELSE enabled END WHERE id=?").run(quantity,quantity,item.id);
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
          "UPDATE campaign_inventory_items SET quantity = ?, image_asset_id = ?, weight_kg = ?, updated_at = ? WHERE id = ?",
        ).run(existing.quantity + quantity, item.image_asset_id, item.weight_kg, now, existing.id);
      } else {
        database.prepare(
          "INSERT INTO campaign_inventory_items (sale_cp,traits,id, campaign_id, player_user_id, source_shop_item_id, name, description, category, image_asset_id, quantity, weight_kg, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(item.sale_cp,item.traits,randomUUID(), campaign.id, account.id, item.id, item.name, item.description, item.category, item.image_asset_id, quantity, item.weight_kg, now, now);
      }
      database.prepare(
        "INSERT INTO campaign_economy_transactions (id, campaign_id, player_user_id, actor_user_id, kind, amount_cp, description, created_at) " +
        "VALUES (?, ?, ?, ?, 'purchase', ?, ?, ?)",
      ).run(randomUUID(), campaign.id, account.id, account.id, -totalPrice, "Compra: " + item.name + " ×" + quantity, now);
      database.exec("COMMIT");
      emitEconomyUpdate(campaign.id, account.id, campaign.owner_user_id);
      if(item.stock!==null) notifyShops(campaign.id);
      response.json({ ok: true, balanceCp: newBalance, totalPriceCp: totalPrice });
    } catch (error) {
      database.exec("ROLLBACK");
      response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível concluir a compra." });
    }
  });
}
