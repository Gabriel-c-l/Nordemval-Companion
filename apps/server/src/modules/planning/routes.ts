import { randomUUID } from "node:crypto";
import type { Application, Request, RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

type PlanningDependencies = {
  database: DatabaseSync;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
};

export function registerPlanningRoutes(app: Application, dependencies: PlanningDependencies): void {
  const { database, requireAuth, getAccount } = dependencies;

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
}
