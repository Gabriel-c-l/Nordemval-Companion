import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";
import type { QuestAccessLevel, QuestObjectiveStatus, QuestStatus } from "./types.js";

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

type QuestRewardCharacter = object & { experience: number };

type CharacterUpdatePayload = {
  campaignId: string;
  playerId: string;
  ownerId: string;
  playerName: string;
  character: unknown;
  updatedAt: string;
  levelUpRequested: boolean;
};

type QuestDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  campaignForQuests: (campaignId: string, account: Account) => { id: string; owner_user_id: string } | null;
  getCampaignQuestPlayers: (campaignId: string) => Array<{ id: string; name: string }>;
  playerCanAccessNpc: (campaignId: string, npcId: string | null, playerId: string) => boolean;
  playerCanAccessQuest: (questId: string, accessLevel: QuestAccessLevel, playerId: string) => boolean;
  campaignPlayerExists: (campaignId: string, playerId: string) => boolean;
  campaignImageExists: (campaignId: string, imageId: unknown) => imageId is string;
  campaignImageUrl: (campaignId: string, imageId: string | null) => string | null;
  parseCharacterSheet: (value: string | null | undefined) => QuestRewardCharacter | null;
  emitQuestUpdate: (campaignId: string, ownerId: string) => void;
  emitInvestigationUpdate: (campaignId: string, ownerId: string) => void;
  emitEconomyUpdate: (campaignId: string, playerId: string, ownerId: string) => void;
  emitCharacterUpdate: (payload: CharacterUpdatePayload) => void;
};


export function registerQuestRoutes(app: Application, dependencies: QuestDependencies): void {
  const {
    database,
    requireAuth,
    getAccount,
    campaignForQuests,
    getCampaignQuestPlayers,
    playerCanAccessNpc,
    playerCanAccessQuest,
    campaignPlayerExists,
    campaignImageExists,
    campaignImageUrl,
    parseCharacterSheet,
    emitQuestUpdate,
    emitInvestigationUpdate,
    emitEconomyUpdate,
    emitCharacterUpdate,
  } = dependencies;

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
      emitCharacterUpdate({
        campaignId: campaign.id,
        playerId,
        ownerId: campaign.owner_user_id,
        playerName: player.display_name,
        character: awardedCharacter,
        updatedAt: now,
        levelUpRequested: characterLevelUpRequested,
      });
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
}
