import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

type NpcDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  campaignForQuests: (campaignId: string, account: Account) => { id: string; owner_user_id: string } | null;
  getCampaignQuestPlayers: (campaignId: string) => Array<{ id: string; name: string }>;
  questPlayerIdsAreValid: (campaignId: string, playerIds: string[]) => boolean;
  playerCanAccessNpc: (campaignId: string, npcId: string | null, playerId: string) => boolean;
  campaignImageExists: (campaignId: string, imageId: unknown) => imageId is string;
  campaignImageUrl: (campaignId: string, imageId: string | null) => string | null;
  emitInvestigationUpdate: (campaignId: string, ownerId: string) => void;
  notifyNpcAccount: (userId: string, payload: { campaignId: string }) => void;
};

export function registerNpcRoutes(app: Application, dependencies: NpcDependencies): void {
  const {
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
    notifyNpcAccount,
  } = dependencies;

  function assignQuests(campaignId:string,npcId:string,ids:unknown){
    if(!Array.isArray(ids))return;
    const assign=database.prepare("UPDATE campaign_quests SET npc_id=? WHERE campaign_id=? AND id=? AND npc_id IS NULL");
    for(const id of ids.slice(0,100)) if(typeof id==="string")assign.run(npcId,campaignId,id);
  }
  function emitNpcUpdate(campaignId: string, ownerId: string): void {
    const recipients = new Set([
      ownerId,
      ...(database.prepare("SELECT user_id FROM campaign_members WHERE campaign_id = ?")
        .all(campaignId) as Array<{ user_id: string }>).map((member) => member.user_id),
    ]);
    for (const userId of recipients) {
      // Socket.IO delivery is delegated to the shared notifier through this module dependency.
      notifyNpcAccount(userId, { campaignId });
    }
    emitInvestigationUpdate(campaignId, ownerId);
  }

  app.get("/api/campaigns/:campaignId/npcs", requireAuth, (request, response) => {
    const account = getAccount(request);
    const campaign = campaignForQuests(String(request.params.campaignId), account);
    if (!campaign) {
      response.status(404).json({ error: "Campanha não encontrada ou sem acesso." });
      return;
    }
    const rows = database.prepare(
      "SELECT id, name, region, occupation, description, image_asset_id, access_level, created_at, updated_at FROM campaign_npcs " +
      "WHERE campaign_id = ? ORDER BY name COLLATE NOCASE",
    ).all(campaign.id) as Array<{ id: string; name: string; occupation:string; region:string; description: string; image_asset_id: string | null; access_level: "all" | "selected"; created_at: string; updated_at: string }>;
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
        id: npc.id, name: npc.name, region:npc.region, occupation:npc.occupation, description: npc.description, imageAssetId: npc.image_asset_id,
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
    const region = String(request.body?.region ?? "").trim().slice(0,100);
    const occupation = String(request.body?.occupation ?? "").trim().slice(0,100);
    const hidden = request.body?.accessLevel === "private";
    const accessLevel = hidden || request.body?.accessLevel === "selected" ? "selected" : request.body?.accessLevel === "all" || request.body?.accessLevel === undefined ? "all" : null;
    const playerIds = !hidden && Array.isArray(request.body?.playerIds) && request.body.playerIds.every((id: unknown) => typeof id === "string")
      ? [...new Set(request.body.playerIds as string[])] : [];
    const rawImageAssetId = request.body?.imageAssetId;
    const imageAssetId = typeof rawImageAssetId === "string" && rawImageAssetId ? rawImageAssetId : null;
    if (!name || !accessLevel || (!hidden && accessLevel === "selected" && playerIds.length === 0) ||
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
        "INSERT INTO campaign_npcs (region, occupation, id, campaign_id, name, description, image_asset_id, access_level, created_by_user_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(region,occupation,id, campaign.id, name, description, imageAssetId, accessLevel, account.id, now, now);
      if (accessLevel === "selected") {
        const insertAccess = database.prepare("INSERT INTO campaign_npc_access (npc_id, player_user_id) VALUES (?, ?)");
        for (const playerId of playerIds) insertAccess.run(id, playerId);
      }
      assignQuests(campaign.id,id,request.body.questIds);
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
    const region = String(request.body?.region ?? "").trim().slice(0,100);
    const occupation = String(request.body?.occupation ?? "").trim().slice(0,100);
    const hidden = request.body?.accessLevel === "private";
    const accessLevel = hidden || request.body?.accessLevel === "selected" ? "selected" : request.body?.accessLevel === "all" || request.body?.accessLevel === undefined ? "all" : null;
    const playerIds = !hidden && Array.isArray(request.body?.playerIds) && request.body.playerIds.every((id: unknown) => typeof id === "string")
      ? [...new Set(request.body.playerIds as string[])] : [];
    const rawImageAssetId = request.body?.imageAssetId;
    const imageAssetId = typeof rawImageAssetId === "string" && rawImageAssetId ? rawImageAssetId : null;
    if (!name || !accessLevel || (!hidden && accessLevel === "selected" && playerIds.length === 0) ||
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
        "UPDATE campaign_npcs SET region=?, occupation=?, name = ?, description = ?, image_asset_id = ?, access_level = ?, updated_at = ? WHERE id = ? AND campaign_id = ?",
      ).run(region,occupation,name, description, imageAssetId, accessLevel, new Date().toISOString(), npcId, campaign.id);
      if (result.changes) {
        assignQuests(campaign.id,npcId,request.body.questIds);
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
}
