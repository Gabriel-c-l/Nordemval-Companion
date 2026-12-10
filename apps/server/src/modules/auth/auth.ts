import { createHash, randomBytes, scryptSync, timingSafeEqual, randomUUID } from "node:crypto";
import type { Application, NextFunction, Request, Response } from "express";
import type { DatabaseSync } from "node:sqlite";

export type AccountRole = "master" | "player";
export type Account = { id: string; name: string; characterName: string | null; role: AccountRole; createdAt: string };

type AccountRow = {
  id: string;
  display_name: string;
  character_name: string | null;
  role: AccountRole;
  created_at: string;
  password_hash?: string;
  password_salt?: string;
};

declare global {
  namespace Express {
    interface Request {
      account?: Account;
      authTokenHash?: string;
    }
  }
}

const AUTH_COOKIE_NAME = "nordemval_session";
const AUTH_SESSION_DAYS = 30;

export function createAuthenticationService(database: DatabaseSync) {
  function normalizeName(value: string): string {
    return value.trim().normalize("NFKC").toLocaleLowerCase("pt-BR");
  }

  function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  function hashPassword(password: string, salt: string): string {
    return scryptSync(password, salt, 64).toString("hex");
  }

  function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
    const actual = Buffer.from(hashPassword(password, salt), "hex");
    const expected = Buffer.from(expectedHash, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  function parseCookie(cookieHeader: string | undefined, cookieName: string): string | null {
    if (!cookieHeader) return null;
    for (const item of cookieHeader.split(";")) {
      const separator = item.indexOf("=");
      if (separator < 0) continue;
      if (item.slice(0, separator).trim() === cookieName) return item.slice(separator + 1).trim();
    }
    return null;
  }

  function authCookieSecureAttribute(): string {
    return process.env.NODE_ENV === "production" && process.env.NORDEMVAL_SECURE_COOKIES === "true"
      ? "; Secure"
      : "";
  }

  function setAuthCookie(response: Response, token: string): void {
    const maxAge = AUTH_SESSION_DAYS * 24 * 60 * 60;
    response.setHeader(
      "Set-Cookie",
      AUTH_COOKIE_NAME + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + authCookieSecureAttribute(),
    );
  }

  function clearAuthCookie(response: Response): void {
    response.setHeader(
      "Set-Cookie",
      AUTH_COOKIE_NAME + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" + authCookieSecureAttribute(),
    );
  }

  function toAccount(row: AccountRow): Account {
    return { id: row.id, name: row.display_name, characterName: row.character_name, role: row.role, createdAt: row.created_at };
  }

  function findAccountByToken(token: string): { account: Account; tokenHash: string } | null {
    const tokenHash = hashToken(token);
    const row = database.prepare(`
      SELECT u.id, u.display_name, u.character_name, u.role, u.created_at, s.expires_at
      FROM auth_sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?
    `).get(tokenHash) as ({
      id: string;
      display_name: string;
      character_name: string | null;
      role: AccountRole;
      created_at: string;
      expires_at: string;
    } | undefined);
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    return { account: toAccount(row), tokenHash };
  }

  function createAuthSession(userId: string, response: Response): void {
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + AUTH_SESSION_DAYS * 24 * 60 * 60 * 1000);
    database.prepare(
      "INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    ).run(hashToken(token), userId, expiresAt.toISOString(), now.toISOString());
    setAuthCookie(response, token);
  }

  function requireAuth(request: Request, response: Response, next: NextFunction): void {
    const token = parseCookie(request.headers.cookie, AUTH_COOKIE_NAME);
    const session = token ? findAccountByToken(token) : null;
    if (!session) {
      clearAuthCookie(response);
      response.status(401).json({ error: "Faça login para continuar." });
      return;
    }
    request.account = session.account;
    request.authTokenHash = session.tokenHash;
    next();
  }

  function findSessionFromCookie(cookieHeader: string | undefined): { account: Account; tokenHash: string } | null {
    const token = parseCookie(cookieHeader, AUTH_COOKIE_NAME);
    return token ? findAccountByToken(token) : null;
  }

  function getAccount(request: Request): Account {
    if (!request.account) throw new Error("Authenticated account is missing from the request.");
    return request.account;
  }

  function getHasMasterAccount(): boolean {
    const row = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'master'").get() as { count: number };
    return row.count > 0;
  }

  function isAccountRole(value: unknown): value is AccountRole {
    return value === "master" || value === "player";
  }

  return {
    normalizeName, hashPassword, verifyPassword, parseCookie, clearAuthCookie, toAccount,
    findAccountByToken, findSessionFromCookie, createAuthSession, requireAuth, getAccount, getHasMasterAccount, isAccountRole,
  };
}

export type AuthenticationService = ReturnType<typeof createAuthenticationService>;

type AuthSocketServer = { in(room: string): { disconnectSockets(close?: boolean): void } };

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_MAX_TRACKED_KEYS = 10_000;

export function registerAuthRoutes(app: Application, database: DatabaseSync, io: AuthSocketServer, auth: AuthenticationService): void {
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  function registerFailedLogin(key: string, now: number): void {
    const existing = loginAttempts.get(key);
    if (existing && existing.resetAt > now) {
      existing.count += 1;
      return;
    }
    if (loginAttempts.size >= LOGIN_MAX_TRACKED_KEYS) {
      for (const [trackedKey, attempt] of loginAttempts) {
        if (attempt.resetAt <= now) loginAttempts.delete(trackedKey);
      }
      if (loginAttempts.size >= LOGIN_MAX_TRACKED_KEYS) {
        const oldestKey = loginAttempts.keys().next().value;
        if (oldestKey !== undefined) loginAttempts.delete(oldestKey);
      }
    }
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  }

  app.get("/api/setup", (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const hasMaster = auth.getHasMasterAccount();
    response.json({ hasMaster, registrationRole: hasMaster ? "player" : "master" });
  });

  app.post("/api/auth/register", (request, response) => {
    const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
    const characterName = typeof request.body?.characterName === "string" ? request.body.characterName.trim() : "";
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const role = request.body?.role;

    if (name.length < 2 || name.length > 32) {
      response.status(400).json({ error: "O nome deve ter entre 2 e 32 caracteres." });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      response.status(400).json({ error: "A senha deve ter entre 8 e 128 caracteres." });
      return;
    }
    if (!auth.isAccountRole(role)) {
      response.status(400).json({ error: "Selecione um tipo de usuário válido." });
      return;
    }
    if (role === "player" && (characterName.length < 2 || characterName.length > 40)) {
      response.status(400).json({ error: "O nome do personagem deve ter entre 2 e 40 caracteres." });
      return;
    }
    if (role === "master" && characterName.length > 40) {
      response.status(400).json({ error: "O nome do personagem deve ter até 40 caracteres." });
      return;
    }

    const hasMaster = auth.getHasMasterAccount();
    if (!hasMaster && role !== "master") {
      response.status(409).json({ error: "A primeira conta deste servidor precisa ser a conta do Mestre." });
      return;
    }
    if (hasMaster && role !== "player") {
      response.status(409).json({ error: "Este servidor já possui uma conta Mestre. Novos cadastros são de jogadores." });
      return;
    }

    const id = randomUUID();
    const salt = randomBytes(16).toString("hex");
    const createdAt = new Date().toISOString();
    try {
      database.prepare(`
        INSERT INTO users (id, display_name, normalized_name, character_name, role, password_hash, password_salt, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, auth.normalizeName(name), characterName || null, role, auth.hashPassword(password, salt), salt, createdAt);

      const row = database.prepare(
        "SELECT id, display_name, character_name, role, created_at FROM users WHERE id = ?",
      ).get(id) as AccountRow;
      auth.createAuthSession(id, response);
      response.status(201).json({ account: auth.toAccount(row) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("UNIQUE constraint failed: users.role")) {
        response.status(409).json({ error: "Este servidor já possui uma conta Mestre." });
        return;
      }
      if (message.includes("UNIQUE constraint failed")) {
        response.status(409).json({ error: "Já existe uma conta com esse nome neste servidor." });
        return;
      }
      response.status(500).json({ error: "Não foi possível criar a conta." });
    }
  });

  app.post("/api/auth/login", (request, response) => {
    const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    if (name.length < 2 || name.length > 32 || password.length < 8 || password.length > 128) {
      response.status(400).json({ error: "Informe nome e senha válidos." });
      return;
    }

    const now = Date.now();
    const key = (request.ip || request.socket.remoteAddress || "unknown") + ":" + auth.normalizeName(name);
    const current = loginAttempts.get(key);
    if (current && current.resetAt <= now) loginAttempts.delete(key);
    const active = loginAttempts.get(key);
    if (active && active.count >= LOGIN_MAX_ATTEMPTS) {
      response.setHeader("Retry-After", String(Math.max(1, Math.ceil((active.resetAt - now) / 1000))));
      response.status(429).json({ error: "Muitas tentativas. Aguarde alguns minutos e tente novamente." });
      return;
    }

    const row = database.prepare(`
      SELECT id, display_name, character_name, role, created_at, password_hash, password_salt
      FROM users WHERE normalized_name = ?
    `).get(auth.normalizeName(name)) as AccountRow | undefined;

    if (!row?.password_hash || !row.password_salt || !auth.verifyPassword(password, row.password_salt, row.password_hash)) {
      registerFailedLogin(key, now);
      response.status(401).json({ error: "Nome ou senha incorretos." });
      return;
    }
    loginAttempts.delete(key);
    response.setHeader("Cache-Control", "no-store");
    auth.createAuthSession(row.id, response);
    response.json({ account: auth.toAccount(row) });
  });

  app.get("/api/auth/me", auth.requireAuth, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json({ account: auth.getAccount(request) });
  });

  app.post("/api/auth/logout", auth.requireAuth, (request, response) => {
    const tokenHash = request.authTokenHash;
    if (tokenHash) database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
    // Revoke only sockets authenticated by this session; other devices stay signed in.
    if (tokenHash) io.in("session:" + tokenHash).disconnectSockets(true);
    auth.clearAuthCookie(response);
    response.setHeader("Cache-Control", "no-store");
    response.json({ ok: true });
  });
}
