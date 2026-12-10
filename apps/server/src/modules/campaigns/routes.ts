import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

type CampaignFolderReference = {
  id: string;
  folder_name: string;
  storage_path: string | null;
};

type CampaignPresenceState = {
  status: "online" | "reconnecting";
  socketIds: Set<string>;
  campaignIds: string[];
  pendingCampaignIds: string[];
};

type CampaignInvitation = {
  id: string;
  campaignId: string;
  campaignName: string;
  invitedByName: string;
  createdAt: string;
};

type CampaignDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  chooseCampaignParentDirectory: () => Promise<string | null>;
  createCampaignFolder: (
    parentDirectory: string,
    campaign: { id: string; name: string; owner: Account; createdAt: string },
  ) => { folderName: string; folderPath: string };
  getCampaignFolderPath: (campaign: CampaignFolderReference) => string;
  startCampaignAutosave: (campaignId: string, intervalMinutes: number) => void;
  stopCampaignAutosave: (campaignId: string) => void;
  getOnlineParticipant: (userId: string) => CampaignPresenceState | undefined;
  broadcastPresence: () => void;
  emitInvitation: (userId: string, invitation: CampaignInvitation) => void;
  emitCampaignDeleted: (userId: string, campaignId: string) => void;
};

function campaignToApi(row: { id: string; name: string; created_at: string; owner_name: string }) {
  return { id: row.id, name: row.name, createdAt: row.created_at, ownerName: row.owner_name };
}

export function registerCampaignRoutes(app: Application, dependencies: CampaignDependencies): void {
  const {
    database,
    requireAuth,
    getAccount,
    chooseCampaignParentDirectory,
    createCampaignFolder,
    getCampaignFolderPath,
    startCampaignAutosave,
    stopCampaignAutosave,
    getOnlineParticipant,
    broadcastPresence,
    emitInvitation,
    emitCampaignDeleted,
  } = dependencies;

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
  
    const masterPresence = getOnlineParticipant(account.id);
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
  
    stopCampaignAutosave(campaign.id);
    for (const member of affectedRows) {
      const participant = getOnlineParticipant(member.user_id);
      if (participant) {
        participant.campaignIds = participant.campaignIds.filter((id) => id !== campaign.id);
        participant.pendingCampaignIds = participant.pendingCampaignIds.filter((id) => id !== campaign.id);
      }
      emitCampaignDeleted(member.user_id, campaign.id);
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
  
  const onlineTarget = getOnlineParticipant(target.id);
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
  emitInvitation(target.id, invitation);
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
  
  const liveParticipant = getOnlineParticipant(account.id);
  if (liveParticipant) {
    liveParticipant.pendingCampaignIds = liveParticipant.pendingCampaignIds.filter((campaignId) => campaignId !== invitation.campaign_id);
    if (accept && !liveParticipant.campaignIds.includes(invitation.campaign_id)) {
      liveParticipant.campaignIds.push(invitation.campaign_id);
    }
    broadcastPresence();
  }
  response.json({ ok: true, accepted: accept });
  });
}
