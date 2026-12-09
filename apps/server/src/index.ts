import express from "express";
import { createServer } from "node:http";
import { Server, type Socket } from "socket.io";

type ParticipantRole = "master" | "player";

type Activity =
  | "idle"
  | "reading"
  | "investigating"
  | "editing-character"
  | "managing-inventory"
  | "browsing-content";

type Participant = {
  id: string;
  name: string;
  role: ParticipantRole;
  activity: Activity;
  connectedAt: string;
  lastActivityAt: string;
};

type JoinPayload = {
  name: string;
  role: ParticipantRole;
};

type JoinResponse =
  | { ok: true; participant: Participant }
  | { ok: false; error: string };

type ClientToServerEvents = {
  "session:join": (payload: JoinPayload, acknowledge: (response: JoinResponse) => void) => void;
  "activity:update": (activity: Activity) => void;
};

type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
};

type SessionSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

const app = express();
const httpServer = createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);

const participants = new Map<string, Participant>();

app.use(express.json());

app.get("/api/health", (_request, response) => {
  response.json({
    status: "ok",
    service: "nordemval-local-server",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/presence", (_request, response) => {
  response.json({
    participants: Array.from(participants.values()),
  });
});

function broadcastPresence(): void {
  io.emit("presence:update", Array.from(participants.values()));
}

function isParticipantRole(value: unknown): value is ParticipantRole {
  return value === "master" || value === "player";
}

function isActivity(value: unknown): value is Activity {
  return (
    value === "idle" ||
    value === "reading" ||
    value === "investigating" ||
    value === "editing-character" ||
    value === "managing-inventory" ||
    value === "browsing-content"
  );
}

io.on("connection", (socket: SessionSocket) => {
  socket.on("session:join", (payload, acknowledge) => {
    const name = typeof payload?.name === "string" ? payload.name.trim().slice(0, 32) : "";

    if (name.length < 2) {
      acknowledge({ ok: false, error: "Informe um nome com pelo menos 2 caracteres." });
      return;
    }

    if (!isParticipantRole(payload?.role)) {
      acknowledge({ ok: false, error: "Selecione um perfil válido." });
      return;
    }

    const now = new Date().toISOString();
    const participant: Participant = {
      id: socket.id,
      name,
      role: payload.role,
      activity: "idle",
      connectedAt: now,
      lastActivityAt: now,
    };

    participants.set(socket.id, participant);
    acknowledge({ ok: true, participant });
    broadcastPresence();
  });

  socket.on("activity:update", (activity) => {
    const participant = participants.get(socket.id);

    if (!participant || !isActivity(activity)) {
      return;
    }

    participant.activity = activity;
    participant.lastActivityAt = new Date().toISOString();
    broadcastPresence();
  });

  socket.on("disconnect", () => {
    if (participants.delete(socket.id)) {
      broadcastPresence();
    }
  });
});

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";

httpServer.listen(port, host, () => {
  console.log(`Nordemval local server listening on http://${host}:${port}`);
});
