import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import { Server, type Socket } from "socket.io";

type ParticipantRole = "master" | "player";
type PresenceStatus = "online" | "reconnecting";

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
  status: PresenceStatus;
  connectedAt: string;
  lastActivityAt: string;
};

type StoredParticipant = Participant & {
  resumeToken: string;
  socketId: string | null;
};

type JoinPayload = {
  name: string;
  role: ParticipantRole;
  resumeToken?: string;
};

type JoinResponse =
  | { ok: true; participant: Participant; resumeToken: string }
  | { ok: false; error: string };

type LeaveResponse = { ok: true };

type ClientToServerEvents = {
  "session:join": (payload: JoinPayload, acknowledge: (response: JoinResponse) => void) => void;
  "session:leave": (acknowledge: (response: LeaveResponse) => void) => void;
  "activity:update": (activity: Activity) => void;
};

type ServerToClientEvents = {
  "presence:update": (participants: Participant[]) => void;
};

type SessionSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

const app = express();
const httpServer = createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);

const participants = new Map<string, StoredParticipant>();
const participantIdByResumeToken = new Map<string, string>();
const participantIdBySocketId = new Map<string, string>();
const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
const RECONNECT_GRACE_PERIOD_MS = 2 * 60 * 1000;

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
    participants: getPublicParticipants(),
  });
});

function toPublicParticipant(participant: StoredParticipant): Participant {
  return {
    id: participant.id,
    name: participant.name,
    role: participant.role,
    activity: participant.activity,
    status: participant.status,
    connectedAt: participant.connectedAt,
    lastActivityAt: participant.lastActivityAt,
  };
}

function getPublicParticipants(): Participant[] {
  return Array.from(participants.values(), toPublicParticipant);
}

function broadcastPresence(): void {
  io.emit("presence:update", getPublicParticipants());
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

function isResumeToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function removeParticipant(participantId: string): void {
  const participant = participants.get(participantId);

  if (!participant) {
    return;
  }

  const timer = disconnectTimers.get(participantId);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(participantId);
  }

  if (participant.socketId) {
    participantIdBySocketId.delete(participant.socketId);
  }

  participants.delete(participantId);

  if (participantIdByResumeToken.get(participant.resumeToken) === participantId) {
    participantIdByResumeToken.delete(participant.resumeToken);
  }

  broadcastPresence();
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

    const resumeToken = isResumeToken(payload.resumeToken) ? payload.resumeToken : randomUUID();
    const existingParticipantId = participantIdByResumeToken.get(resumeToken);
    let participant = existingParticipantId ? participants.get(existingParticipantId) : undefined;
    const now = new Date().toISOString();

    if (!participant) {
      participant = {
        id: randomUUID(),
        name,
        role: payload.role,
        activity: "idle",
        status: "online",
        connectedAt: now,
        lastActivityAt: now,
        resumeToken,
        socketId: socket.id,
      };

      participants.set(participant.id, participant);
      participantIdByResumeToken.set(resumeToken, participant.id);
    } else {
      const timer = disconnectTimers.get(participant.id);
      if (timer) {
        clearTimeout(timer);
        disconnectTimers.delete(participant.id);
      }

      if (participant.socketId && participant.socketId !== socket.id) {
        participantIdBySocketId.delete(participant.socketId);
        io.sockets.sockets.get(participant.socketId)?.disconnect(true);
      }

      participant.name = name;
      participant.role = payload.role;
      participant.status = "online";
      participant.socketId = socket.id;
      participant.lastActivityAt = now;
    }

    participantIdBySocketId.set(socket.id, participant.id);

    acknowledge({
      ok: true,
      participant: toPublicParticipant(participant),
      resumeToken,
    });
    broadcastPresence();
  });

  socket.on("session:leave", (acknowledge) => {
    const participantId = participantIdBySocketId.get(socket.id);

    if (participantId) {
      removeParticipant(participantId);
    }

    acknowledge({ ok: true });
  });

  socket.on("activity:update", (activity) => {
    const participantId = participantIdBySocketId.get(socket.id);
    const participant = participantId ? participants.get(participantId) : undefined;

    if (!participant || !isActivity(activity)) {
      return;
    }

    participant.activity = activity;
    participant.lastActivityAt = new Date().toISOString();
    broadcastPresence();
  });

  socket.on("disconnect", () => {
    const participantId = participantIdBySocketId.get(socket.id);
    const participant = participantId ? participants.get(participantId) : undefined;

    if (!participantId || !participant) {
      return;
    }

    participantIdBySocketId.delete(socket.id);
    participant.socketId = null;
    participant.status = "reconnecting";

    const previousTimer = disconnectTimers.get(participantId);
    if (previousTimer) {
      clearTimeout(previousTimer);
    }

    const timer = setTimeout(() => {
      const currentParticipant = participants.get(participantId);

      if (currentParticipant?.status === "reconnecting" && currentParticipant.socketId === null) {
        removeParticipant(participantId);
      }
    }, RECONNECT_GRACE_PERIOD_MS);

    disconnectTimers.set(participantId, timer);
    broadcastPresence();
  });
});

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";

httpServer.listen(port, host, () => {
  console.log(`Nordemval local server listening on http://${host}:${port}`);
});
