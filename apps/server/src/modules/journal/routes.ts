import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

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

type JournalUpdatePayload = {
  campaignId: string;
  playerId: string;
  entryId: string;
};

type JournalDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  emitAccountJournalUpdate: (userId: string, payload: JournalUpdatePayload) => void;
  emitInvestigationUpdate: (campaignId: string, ownerId: string) => void;
};

export function registerJournalRoutes(app: Application, dependencies: JournalDependencies): void {
  const {
    database,
    requireAuth,
    getAccount,
    emitAccountJournalUpdate,
    emitInvestigationUpdate,
  } = dependencies;

  function emitJournalUpdate(campaignId: string, playerId: string, entryId: string, ownerId: string, notifyMaster: boolean): void {
    const payload = { campaignId, playerId, entryId };
    emitAccountJournalUpdate(playerId, payload);
    if (notifyMaster) emitAccountJournalUpdate(ownerId, payload);
    emitInvestigationUpdate(campaignId, ownerId);
  }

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
}
