import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { io as createSocketClient } from "socket.io-client";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

async function findAvailablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(baseUrl, child, getLogs) {
  const deadline = Date.now() + 15_000;
  let lastError = "server did not become ready";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error("Server exited before becoming ready.\n" + getLogs());
    }
    try {
      const response = await fetch(baseUrl + "/api/health");
      if (response.ok) return;
      lastError = "health endpoint returned " + response.status;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(150);
  }
  throw new Error("Timed out waiting for the test server (" + lastError + ").\n" + getLogs());
}

function makeApi(baseUrl) {
  async function request(path, options = {}) {
    const headers = {};
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.origin !== false) headers.Origin = options.origin ?? baseUrl;
    if (options.secFetchSite) headers["Sec-Fetch-Site"] = options.secFetchSite;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(baseUrl + path, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { response, data, text };
  }

  async function register(name, role, characterName = "") {
    const result = await request("/api/auth/register", {
      method: "POST",
      body: { name, characterName, password: "correct-horse-123", role },
    });
    assert.equal(result.response.status, 201, "account registration should succeed: " + result.text);
    const setCookie = result.response.headers.get("set-cookie");
    assert.ok(setCookie, "registration should set an authentication cookie");
    return {
      account: result.data.account,
      cookie: setCookie.split(";")[0],
    };
  }

  return { request, register };
}

function seedCampaign(database, campaignId, name, ownerId, memberIds, createdAt) {
  database.prepare(
    "INSERT INTO campaigns (id, name, owner_user_id, folder_name, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(campaignId, name, ownerId, "test-" + campaignId, null, createdAt);

  const addMember = database.prepare(
    "INSERT INTO campaign_members (campaign_id, user_id, joined_at) VALUES (?, ?, ?)",
  );
  for (const userId of memberIds) addMember.run(campaignId, userId, createdAt);
}

function connectSocket(baseUrl, cookie, origin) {
  return new Promise((resolve, reject) => {
    const extraHeaders = { Cookie: cookie };
    if (origin) extraHeaders.Origin = origin;
    const socket = createSocketClient(baseUrl, {
      autoConnect: false,
      reconnection: false,
      transports: ["websocket"],
      extraHeaders,
    });
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("Timed out connecting the authenticated Socket.IO client."));
    }, 5_000);
    socket.once("connect", () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timeout);
      socket.close();
      reject(error);
    });
    socket.connect();
  });
}

test("session invite protects the game and expires with the server", async t => {
  const { tsImport } = await import("tsx/esm/api");
  const { createInvite } = await tsImport("../apps/server/src/invite.ts",import.meta.url);
  const { default: express } = await import("express");
  const app = express();
  const invite = createInvite();
  app.use((_req,res,next) => { res.setHeader("Referrer-Policy","no-referrer"); next(); });
  invite.install(app);
  app.get("/api/setup", (_req,res) => res.json({ok:true}));
  const server = app.listen(0,"127.0.0.1");
  t.after(() => server.close());
  await once(server,"listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const enter = code => fetch(url+"/mesa/entrar",{method:"POST",redirect:"manual",body:new URLSearchParams({code})});
  assert.equal((await fetch(url+"/api/setup")).status,401);
  const page = await fetch(url + "/");
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  const retry = await enter("invalid");
  assert.equal(retry.status, 403);
  assert.equal(retry.headers.get("referrer-policy"), "same-origin");
  const reply = await enter(invite.code);
  assert.equal(reply.status,303);
  const header = reply.headers.get("set-cookie");
  assert.match(header,/HttpOnly/);
  assert.match(header,/Secure/);
  const cookie = header.split(";")[0];
  assert.equal(invite.accepts(cookie),true);
  assert.equal(createInvite().accepts(cookie),false);
  assert.equal((await fetch(url+"/api/setup",{headers:{cookie}})).status,200);
});

test("security integration: campaign isolation, private data, files and sessions", async (t) => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "nordemval-security-"));
  const dataDirectory = join(temporaryRoot, "data");
  const port = await findAvailablePort();
  const baseUrl = "http://127.0.0.1:" + port;
  let serverProcess;
  let serverOutput = "";
  let serverError = "";

  t.after(async () => {
    if (serverProcess && serverProcess.exitCode === null) {
      const exited = once(serverProcess, "exit");
      serverProcess.kill("SIGTERM");
      await exited;
    }
    rmSync(temporaryRoot, { recursive: true, force: true });
  });

  serverProcess = spawn(
    process.execPath,
    ["--import", "tsx", "apps/server/src/index.ts"],
    {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        HOST: "127.0.0.1",
        PORT: String(port),
        NORDEMVAL_DATA_DIR: dataDirectory,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverProcess.stdout.setEncoding("utf8");
  serverProcess.stderr.setEncoding("utf8");
  serverProcess.stdout.on("data", (chunk) => { serverOutput += chunk; });
  serverProcess.stderr.on("data", (chunk) => { serverError += chunk; });
  const getLogs = () => serverOutput + "\n" + serverError;

  await waitForServer(baseUrl, serverProcess, getLogs);
  const api = makeApi(baseUrl);

  const master = await api.register("Mestre", "master");
  const playerOne = await api.register("Jogador Um", "player", "Aventureiro Um");
  const playerTwo = await api.register("Jogador Dois", "player", "Aventureiro Dois");

  const campaignA = "campaign-security-a";
  const campaignB = "campaign-security-b";
  const now = new Date().toISOString();
  const privateJournalId = "journal-player-one-private";
  const masterJournalId = "journal-player-one-master";
  const otherPlayerJournalId = "journal-player-two-private";
  const privateFileId = "library-private-file";
  const selectedFileId = "library-selected-file";
  const sharedFileId = "library-shared-file";
  const selectedNpcAssetId = "asset-selected-npc";
  const sharedNpcAssetId = "asset-shared-npc";
  const selectedQuestAssetId = "asset-selected-quest";
  const draftQuestAssetId = "asset-draft-quest";
  const playerOrphanAssetId = "asset-player-orphan";
  const catalogItemImageAssetId = "asset-ground-item-inventory";
  const catalogItemMapAssetId = "asset-ground-item-map";

  const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
  try {
    seedCampaign(database, campaignA, "Campanha A", master.account.id, [
      master.account.id, playerOne.account.id, playerTwo.account.id,
    ], now);
    seedCampaign(database, campaignB, "Campanha B", master.account.id, [
      master.account.id, playerTwo.account.id,
    ], now);

    const insertQuest = database.prepare(
      "INSERT INTO campaign_quests (id, campaign_id, title, description, image_asset_id, npc_id, status, access_level, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, '', NULL, NULL, ?, ?, ?, ?, ?)",
    );
    insertQuest.run("quest-shared-active", campaignA, "Missão compartilhada", "active", "all", master.account.id, now, now);
    insertQuest.run("quest-selected-active", campaignA, "Missão selecionada", "active", "selected", master.account.id, now, now);
    insertQuest.run("quest-draft-hidden", campaignA, "Missão em rascunho", "draft", "all", master.account.id, now, now);
    database.prepare(
      "INSERT INTO campaign_quest_access (quest_id, player_user_id) VALUES (?, ?)",
    ).run("quest-selected-active", playerTwo.account.id);
    database.prepare(
      "INSERT INTO campaign_quest_objectives (id, quest_id, title, description, image_asset_id, assigned_player_id, status, sort_order, created_at, updated_at) " +
      "VALUES (?, ?, ?, '', NULL, ?, 'pending', 0, ?, ?)",
    ).run("objective-player-one", "quest-shared-active", "Encontrar a pista", playerOne.account.id, now, now);
    const insertNpc = database.prepare(
      "INSERT INTO campaign_npcs (id, campaign_id, name, description, image_asset_id, access_level, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, '', NULL, ?, ?, ?, ?)",
    );
    insertNpc.run("npc-shared", campaignA, "Informante", "all", master.account.id, now, now);
    insertNpc.run("npc-selected", campaignA, "Contato reservado", "selected", master.account.id, now, now);
    database.prepare("INSERT INTO campaign_npc_access (npc_id, player_user_id) VALUES (?, ?)")
      .run("npc-selected", playerTwo.account.id);
    const insertNpcNote = database.prepare(
      "INSERT INTO campaign_npc_notes (npc_id, player_user_id, content, updated_at) VALUES (?, ?, ?, ?)",
    );
    insertNpcNote.run("npc-shared", playerOne.account.id, "Observação do Jogador Um", now);
    insertNpcNote.run("npc-shared", playerTwo.account.id, "Observação do Jogador Dois", now);

    const imageDirectory = join(dataDirectory, "campaigns", campaignA, "assets", "images");
    mkdirSync(imageDirectory, { recursive: true });
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    const insertAsset = database.prepare(
      "INSERT INTO campaign_assets (id, campaign_id, uploaded_by_user_id, original_name, stored_name, mime_type, size_bytes, created_at) " +
      "VALUES (?, ?, ?, ?, ?, 'image/png', ?, ?)",
    );
    const imageFixtures = [
      { id: selectedNpcAssetId, uploader: playerOne.account.id },
      { id: sharedNpcAssetId, uploader: master.account.id },
      { id: selectedQuestAssetId, uploader: playerOne.account.id },
      { id: draftQuestAssetId, uploader: master.account.id },
      { id: playerOrphanAssetId, uploader: playerOne.account.id },
      { id: catalogItemImageAssetId, uploader: master.account.id },
      { id: catalogItemMapAssetId, uploader: master.account.id },
    ];
    for (const asset of imageFixtures) {
      const storedName = asset.id + ".png";
      writeFileSync(join(imageDirectory, storedName), pngBytes);
      insertAsset.run(asset.id, campaignA, asset.uploader, storedName, storedName, pngBytes.length, now);
    }
    database.prepare("UPDATE campaign_npcs SET image_asset_id = ? WHERE id = ?")
      .run(selectedNpcAssetId, "npc-selected");
    database.prepare("UPDATE campaign_npcs SET image_asset_id = ? WHERE id = ?")
      .run(sharedNpcAssetId, "npc-shared");
    database.prepare("UPDATE campaign_quests SET image_asset_id = ? WHERE id = ?")
      .run(selectedQuestAssetId, "quest-selected-active");
    database.prepare("UPDATE campaign_quests SET image_asset_id = ? WHERE id = ?")
      .run(draftQuestAssetId, "quest-draft-hidden");

    const insertJournal = database.prepare(
      "INSERT INTO campaign_journal_entries (id, campaign_id, player_user_id, title, content, entry_date, visibility, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertJournal.run(privateJournalId, campaignA, playerOne.account.id, "Nota privada", "Segredo do Jogador Um", "2026-12-01", "private", now, now);
    insertJournal.run(masterJournalId, campaignA, playerOne.account.id, "Nota para o mestre", "Pista reservada ao mestre", "2026-12-02", "master", now, now);
    insertJournal.run(otherPlayerJournalId, campaignA, playerTwo.account.id, "Diário do Jogador Dois", "Outro segredo", "2026-12-03", "private", now, now);

    const insertNote = database.prepare(
      "INSERT INTO campaign_notes (campaign_id, author_user_id, content, updated_at) VALUES (?, ?, ?, ?)",
    );
    insertNote.run(campaignA, playerOne.account.id, "Anotação privada um", now);
    insertNote.run(campaignA, playerTwo.account.id, "Anotação privada dois", now);

    database.prepare(
      "INSERT INTO campaign_story_arcs (id, campaign_id, title, description, status, private_notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("story-arc-private", campaignA, "Arco secreto", "", "idea", "Plano oculto do mestre", now, now);

    const insertInvestigationCard = database.prepare(
      "INSERT INTO campaign_investigation_cards (id, campaign_id, created_by_user_id, title, content, image_asset_id, board_type, owner_player_id, source_type, source_id, kind, x, y, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, 40, 40, ?, ?)",
    );
    insertInvestigationCard.run("general-card-player-two", campaignA, playerTwo.account.id, "Pista compartilhada", "", "general", null, "clue", now, now);
    insertInvestigationCard.run("personal-card-player-one", campaignA, playerOne.account.id, "Rascunho um", "", "personal", playerOne.account.id, "note", now, now);
    insertInvestigationCard.run("personal-card-player-two", campaignA, playerTwo.account.id, "Rascunho dois", "", "personal", playerTwo.account.id, "note", now, now);

    const insertLibraryFile = database.prepare(
      "INSERT INTO campaign_library_files (id, campaign_id, folder_id, original_name, stored_name, mime_type, size_bytes, description, access_level, uploaded_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const libraryDirectory = join(dataDirectory, "campaigns", campaignA, "assets", "library");
    mkdirSync(libraryDirectory, { recursive: true });
    const fileFixtures = [
      { id: privateFileId, name: "privado.txt", stored: "private.txt", level: "private", content: "Conteúdo privado" },
      { id: selectedFileId, name: "selecionado.txt", stored: "selected.txt", level: "selected", content: "Conteúdo para jogador dois" },
      { id: sharedFileId, name: "compartilhado.txt", stored: "shared.txt", level: "all", content: "Conteúdo para todos" },
    ];
    for (const file of fileFixtures) {
      const bytes = Buffer.from(file.content, "utf8");
      writeFileSync(join(libraryDirectory, file.stored), bytes);
      insertLibraryFile.run(
        file.id, campaignA, file.name, file.stored, "text/plain", bytes.length,
        "", file.level, master.account.id, now, now,
      );
    }
    database.prepare(
      "INSERT INTO campaign_library_file_access (file_id, player_user_id) VALUES (?, ?)",
    ).run(selectedFileId, playerTwo.account.id);

    const vttState = {
      grid: { enabled: false, size: 50 },
      tokens: [
        { id: "vtt-player-one-token", playerId: playerOne.account.id, name: "Aventureiro Um", x: 100, y: 100 },
        { id: "vtt-player-two-token", playerId: playerTwo.account.id, name: "Aventureiro Dois", x: 100, y: 50 },
      ],
      segments: [{ id: "vtt-test-wall", type: "wall", x1: 150, y1: 0, x2: 150, y2: 200 }],
    };
    database.prepare(
      "INSERT INTO campaign_vtt_maps (id, campaign_id, name, width, height, state_json, is_published, created_by_user_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
    ).run("vtt-collision-map", campaignA, "Mapa de colisão", 500, 500, JSON.stringify(vttState), master.account.id, now, now);
  } finally {
    database.close();
  }

  await t.test("adds defensive response headers and avoids caching setup state", async () => {
    const health = await api.request("/api/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(health.response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(health.response.headers.get("x-powered-by"), null);

    const setup = await api.request("/api/setup");
    assert.equal(setup.response.status, 200);
    assert.match(setup.response.headers.get("cache-control") ?? "", /no-store/i);
  });

  await t.test("does not cache auth responses and validates login input bounds", async () => {
    const registration = await api.request("/api/auth/register", {
      method: "POST",
      body: {
        name: "Jogador Teste",
        characterName: "Personagem Teste",
        password: "correct-horse-456",
        role: "player",
      },
    });
    assert.equal(registration.response.status, 201, registration.text);
    assert.match(registration.response.headers.get("cache-control") ?? "", /no-store/i);
    const registeredCookie = registration.response.headers.get("set-cookie") ?? "";
    assert.match(registeredCookie, /HttpOnly/i);
    assert.match(registeredCookie, /SameSite=Lax/i);
    assert.match(registeredCookie, /Max-Age=/i);

    const failedLogin = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "Jogador Teste", password: "incorrect-password" },
    });
    assert.equal(failedLogin.response.status, 401);
    assert.match(failedLogin.response.headers.get("cache-control") ?? "", /no-store/i);

    const successfulLogin = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "Jogador Teste", password: "correct-horse-456" },
    });
    assert.equal(successfulLogin.response.status, 200);
    assert.match(successfulLogin.response.headers.get("cache-control") ?? "", /no-store/i);

    const unauthenticatedMe = await api.request("/api/auth/me");
    assert.equal(unauthenticatedMe.response.status, 401);
    assert.match(unauthenticatedMe.response.headers.get("cache-control") ?? "", /no-store/i);

    const oversizedName = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "n".repeat(33), password: "correct-horse-456" },
    });
    assert.equal(oversizedName.response.status, 400);

    const oversizedPassword = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "Jogador Teste", password: "p".repeat(129) },
    });
    assert.equal(oversizedPassword.response.status, 400);
  });

  await t.test("isolates campaign endpoints by membership", async () => {
    const ownCampaign = await api.request("/api/campaigns/" + campaignA + "/economy", {
      cookie: playerOne.cookie,
    });
    assert.equal(ownCampaign.response.status, 200);

    const otherEconomy = await api.request("/api/campaigns/" + campaignB + "/economy", {
      cookie: playerOne.cookie,
    });
    assert.equal(otherEconomy.response.status, 403);

    for (const path of [
      "/api/campaigns/" + campaignB + "/journal",
      "/api/campaigns/" + campaignB + "/library",
      "/api/campaigns/" + campaignB + "/investigation",
    ]) {
      const denied = await api.request(path, { cookie: playerOne.cookie });
      assert.equal(denied.response.status, 404, path + " should not reveal a campaign to a non-member");
    }

    const playerOneCampaigns = await api.request("/api/campaigns", { cookie: playerOne.cookie });
    assert.deepEqual(playerOneCampaigns.data.campaigns.map((item) => item.id), [campaignA]);

    const playerTwoCampaigns = await api.request("/api/campaigns", { cookie: playerTwo.cookie });
    assert.deepEqual(new Set(playerTwoCampaigns.data.campaigns.map((item) => item.id)), new Set([campaignA, campaignB]));
  });

  await t.test("GM moves enemies only and saving the scene does not move players", async () => {
    const path="/api/campaigns/"+campaignA+"/vtt/maps/vtt-collision-map";
    const move=id=>api.request(path+"/tokens/"+id+"/move",{method:"POST",cookie:master.cookie,body:{x:250,y:250}});
    assert.equal((await move("vtt-player-one-token")).response.status,403);
    const db=new DatabaseSync(join(dataDirectory,"nordemval.sqlite"));
    const read=()=>JSON.parse(db.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id=?").get("vtt-collision-map").state_json);
    const original=read();
    try {
      const state=read();
      state.tokens[0].x=320;
      state.tokens.push({id:"test-enemy",entityType:"enemy",x:300,y:400,name:"Lobo"});
      assert.equal((await api.request(path,{method:"PATCH",cookie:master.cookie,body:{state}})).response.status,200);
      assert.equal(read().tokens[0].x,original.tokens[0].x);
      assert.equal((await move("test-enemy")).response.status,200);
    } finally {
      db.prepare("UPDATE campaign_vtt_maps SET state_json=? WHERE id=?").run(JSON.stringify(original),"vtt-collision-map");
      db.close();
    }
  });

  await t.test("blocks player token movement through walls, windows and closed doors", async () => {
    const mapId = "vtt-collision-map";
    const mapPath = "/api/campaigns/" + campaignA + "/vtt/maps/" + mapId;
    const movePath = mapPath + "/tokens/vtt-player-one-token/move";
    const setSegments = async (segments) => {
      const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
      try {
        const row = database.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
        const state = JSON.parse(row.state_json);
        state.segments = segments;
        database.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
      } finally {
        database.close();
      }
    };
    const setTokenPosition = async (x, y) => {
      const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
      try {
        const row = database.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
        const state = JSON.parse(row.state_json);
        const token = state.tokens.find((item) => item.id === "vtt-player-one-token");
        token.x = x;
        token.y = y;
        database.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
      } finally {
        database.close();
      }
    };
    const setTokenSize = async (size) => {
      const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
      try {
        const row = database.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
        const state = JSON.parse(row.state_json);
        const token = state.tokens.find((item) => item.id === "vtt-player-one-token");
        token.size = size;
        database.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
      } finally {
        database.close();
      }
    };
    const wall = { id: "vtt-test-wall", type: "wall", x1: 150, y1: 0, x2: 150, y2: 200 };
    const windowSegment = { id: "vtt-test-window", type: "window", x1: 150, y1: 0, x2: 150, y2: 200 };
    const closedDoor = { id: "vtt-test-door", type: "door", x1: 150, y1: 0, x2: 150, y2: 200, open: false };
    const openDoor = { ...closedDoor, open: true };

    const blockedByWall = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 200, y: 100 },
    });
    assert.equal(blockedByWall.response.status, 409, blockedByWall.text);

    const blockedLongTeleport = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 350, y: 100 },
    });
    assert.equal(blockedLongTeleport.response.status, 409, blockedLongTeleport.text);

    await setTokenPosition(100, 100);
    await setTokenSize(80);
    const blockedByLargeToken = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 110, y: 100 },
    });
    assert.equal(blockedByLargeToken.response.status, 409, "larger individual tokens should use a larger collision radius");

    await setTokenSize(40);
    const allowedBySmallToken = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 110, y: 100 },
    });
    assert.equal(allowedBySmallToken.response.status, 200, allowedBySmallToken.text);

    await setTokenPosition(145, 100);
    const canMoveOutOfWallOverlap = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 120, y: 100 },
    });
    assert.equal(canMoveOutOfWallOverlap.response.status, 200, canMoveOutOfWallOverlap.text);

    await setSegments([windowSegment]);
    const blockedByWindow = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 200, y: 100 },
    });
    assert.equal(blockedByWindow.response.status, 409, blockedByWindow.text);

    await setSegments([closedDoor]);
    const blockedByDoor = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 200, y: 100 },
    });
    assert.equal(blockedByDoor.response.status, 409, blockedByDoor.text);

    await setSegments([openDoor]);
    const throughOpenDoor = await api.request(movePath, {
      method: "POST", cookie: playerOne.cookie, body: { x: 200, y: 100 },
    });
    assert.equal(throughOpenDoor.response.status, 200, throughOpenDoor.text);

    const cannotMoveOtherToken = await api.request(mapPath + "/tokens/vtt-player-two-token/move", {
      method: "POST", cookie: playerOne.cookie, body: { x: 180, y: 50 },
    });
    assert.equal(cannotMoveOtherToken.response.status, 403);
  });

  await t.test("enforces carrying capacity, coin weight, consumable effects and private enemy stats", async () => {
    const mapId = "vtt-collision-map";
    const mapPath = "/api/campaigns/" + campaignA + "/vtt/maps/" + mapId;
    const movementPath = mapPath + "/tokens/vtt-player-one-token/move";
    const now = new Date().toISOString();
    const character = {
      name: "Aventureiro Um",
      portraitImageId: null,
      species: "Humano",
      className: "Guerreiro",
      subclass: "",
      background: "",
      level: 1,
      experience: 0,
      hitPoints: { current: 10, maximum: 20, temporary: 0 },
      resource: { name: "Mana", current: 5, maximum: 10 },
      movementRange: 6,
      visionRange: 4,
      carryingCapacityKg: 5,
      abilities: { strength: 10, dexterity: 10, constitution: 10, intelligence: 10, wisdom: 10, charisma: 10 },
      entries: [],
    };
    const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      database.prepare(
        "INSERT OR REPLACE INTO campaign_characters (campaign_id, player_user_id, data_json, updated_at, level_up_requested) VALUES (?, ?, ?, ?, 0)",
      ).run(campaignA, playerOne.account.id, JSON.stringify(character), now);
      database.prepare(
        "INSERT OR REPLACE INTO campaign_wallets (campaign_id, player_user_id, balance_cp, updated_at) VALUES (?, ?, ?, ?)",
      ).run(campaignA, playerOne.account.id, 5000, now);
      const row = database.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
      const state = JSON.parse(row.state_json);
      state.grid = { enabled: false, size: 50 };
      state.segments = [];
      const playerToken = state.tokens.find((token) => token.id === "vtt-player-one-token");
      playerToken.x = 100;
      playerToken.y = 100;
      state.tokens.push({
        id: "vtt-test-enemy",
        entityType: "enemy",
        name: "Goblin de teste",
        x: 300,
        y: 300,
        color: "#8f625b",
        hitPoints: { current: 3, maximum: 12, temporary: 0 },
        resource: { name: "Mana", current: 2, maximum: 4 },
        inventoryText: "Adaga enferrujada",
      });
      database.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
    } finally {
      database.close();
    }

    const setCapacity = await api.request("/api/campaigns/" + campaignA + "/characters/" + playerOne.account.id + "/admin", {
      method: "PUT",
      cookie: master.cookie,
      body: { carryingCapacityKg: 1, movementRange: 6 },
    });
    assert.equal(setCapacity.response.status, 200, setCapacity.text);
    assert.equal(setCapacity.data.character.carryingCapacityKg, 1);

    const playerCannotChangeCapacity = await api.request("/api/campaigns/" + campaignA + "/character", {
      method: "PUT",
      cookie: playerOne.cookie,
      body: {
        name: "Aventureiro Um",
        carryingCapacityKg: 999,
        abilities: character.abilities,
        entries: [],
      },
    });
    assert.equal(playerCannotChangeCapacity.response.status, 200, playerCannotChangeCapacity.text);
    assert.equal(playerCannotChangeCapacity.data.character.carryingCapacityKg, 1,
      "the master-managed carrying capacity must not be overwritten by the player");

    const heavyItem = await api.request("/api/campaigns/" + campaignA + "/economy/players/" + playerOne.account.id + "/inventory", {
      method: "POST",
      cookie: master.cookie,
      body: { name: "Armadura pesada", category: "armor", quantity: 2, weightKg: 0.3 },
    });
    assert.equal(heavyItem.response.status, 201, heavyItem.text);
    const economy = await api.request("/api/campaigns/" + campaignA + "/economy", { cookie: playerOne.cookie });
    assert.equal(economy.response.status, 200);
    assert.equal(economy.data.carrying.inventoryWeightKg, 0.6);
    assert.equal(economy.data.carrying.coinWeightKg, 0.5);
    assert.equal(economy.data.carrying.totalWeightKg, 1.1);
    assert.equal(economy.data.carrying.overloaded, true);

    const exceedsOneThirdMovement = await api.request(movementPath, {
      method: "POST",
      cookie: playerOne.cookie,
      body: { x: 201, y: 100 },
    });
    assert.equal(exceedsOneThirdMovement.response.status, 409,
      "a six-cell movement should be reduced to two cells when overloaded");
    const withinOneThirdMovement = await api.request(movementPath, {
      method: "POST",
      cookie: playerOne.cookie,
      body: { x: 200, y: 100 },
    });
    assert.equal(withinOneThirdMovement.response.status, 200, withinOneThirdMovement.text);

    const grantPotion = async (body) => api.request("/api/campaigns/" + campaignA + "/economy/players/" + playerOne.account.id + "/inventory", {
      method: "POST",
      cookie: master.cookie,
      body,
    });
    const healPotion = await grantPotion({
      name: "Poção de cura",
      description: "Recupera vida.",
      category: "consumable",
      quantity: 1,
      weightKg: 0.05,
      effectType: "heal",
      effectValue: 5,
      effectDurationSeconds: 600,
    });
    assert.equal(healPotion.response.status, 201, healPotion.text);
    const speedPotion = await grantPotion({
      name: "Poção de velocidade",
      category: "consumable",
      quantity: 1,
      weightKg: 0.05,
      effectType: "speed",
      effectValue: 3,
      effectDurationSeconds: 600,
    });
    assert.equal(speedPotion.response.status, 201, speedPotion.text);
    const celerityPotion = await grantPotion({
      name: "Poção de celeridade",
      category: "consumable",
      quantity: 1,
      weightKg: 0.05,
      effectType: "celerity",
      effectValue: 50,
      effectDurationSeconds: 600,
    });
    assert.equal(celerityPotion.response.status, 201, celerityPotion.text);
    const strengthPotion = await grantPotion({
      name: "Poção de força",
      category: "consumable",
      quantity: 1,
      weightKg: 0.05,
      effectType: "strength",
      effectValue: 3,
      effectDurationSeconds: 600,
    });
    assert.equal(strengthPotion.response.status, 201, strengthPotion.text);

    const playerInventory = await api.request("/api/campaigns/" + campaignA + "/economy", { cookie: playerOne.cookie });
    const potionIdByName = Object.fromEntries(
      playerInventory.data.inventory.filter((item) => item.category === "consumable").map((item) => [item.name, item.id]),
    );
    assert.equal(Object.keys(potionIdByName).length, 4);
    const otherPlayerCannotUse = await api.request(
      "/api/campaigns/" + campaignA + "/economy/players/" + playerTwo.account.id + "/inventory/not-owned/use",
      { method: "POST", cookie: playerOne.cookie },
    );
    assert.equal(otherPlayerCannotUse.response.status, 403);

    const usedHeal = await api.request("/api/campaigns/" + campaignA + "/economy/players/" + playerOne.account.id + "/inventory/" + potionIdByName["Poção de cura"] + "/use", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(usedHeal.response.status, 200, usedHeal.text);
    const characterAfterHeal = await api.request("/api/campaigns/" + campaignA + "/characters", { cookie: playerOne.cookie });
    assert.equal(characterAfterHeal.response.status, 200);
    assert.equal(characterAfterHeal.data.character.hitPoints.current, 15);

    for (const itemId of [
      potionIdByName["Poção de velocidade"],
      potionIdByName["Poção de celeridade"],
      potionIdByName["Poção de força"],
    ]) {
      const used = await api.request("/api/campaigns/" + campaignA + "/economy/players/" + playerOne.account.id + "/inventory/" + itemId + "/use", {
        method: "POST",
        cookie: playerOne.cookie,
      });
      assert.equal(used.response.status, 200, used.text);
    }
    const enrichedEconomy = await api.request("/api/campaigns/" + campaignA + "/economy", { cookie: playerOne.cookie });
    assert.equal(enrichedEconomy.response.status, 200);
    assert.ok(enrichedEconomy.data.activeEffects.some((effect) => effect.effectType === "healing"));
    assert.ok(enrichedEconomy.data.activeEffects.some((effect) => effect.effectType === "speed" && effect.value === 3));
    assert.ok(enrichedEconomy.data.activeEffects.some((effect) => effect.effectType === "celerity" && effect.value === 50));
    assert.ok(enrichedEconomy.data.activeEffects.some((effect) => effect.effectType === "strength" && effect.value === 3));

    const databaseAfterPotions = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      const row = databaseAfterPotions.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
      const state = JSON.parse(row.state_json);
      const token = state.tokens.find((item) => item.id === "vtt-player-one-token");
      token.x = 100;
      token.y = 100;
      databaseAfterPotions.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
    } finally {
      databaseAfterPotions.close();
    }
    const buffedMovement = await api.request(movementPath, {
      method: "POST",
      cookie: playerOne.cookie,
      body: { x: 300, y: 100 },
    });
    assert.equal(buffedMovement.response.status, 200, buffedMovement.text,
      "speed and celerity increase movement after the overloaded one-third penalty");
    const buffedMovementTooFar = await api.request(movementPath, {
      method: "POST",
      cookie: playerOne.cookie,
      body: { x: 701, y: 100 },
    });
    assert.equal(buffedMovementTooFar.response.status, 409);
    assert.doesNotMatch(buffedMovementTooFar.text, /debug|allEffects|campaign_id|player_user_id/i);

    const playerMap = await api.request("/api/campaigns/" + campaignA + "/vtt/maps", { cookie: playerOne.cookie });
    assert.equal(playerMap.response.status, 200);
    const enemy = playerMap.data.maps.find((item) => item.id === mapId).state.tokens.find((token) => token.id === "vtt-test-enemy");
    assert.ok(enemy, "players should still see enemies on the map");
    assert.equal("hitPoints" in enemy, false, "enemy hit points must stay hidden from players");
    assert.equal("resource" in enemy, false, "enemy mana/resources must stay hidden from players");
    assert.equal("inventoryText" in enemy, false, "enemy inventory must stay hidden from players");
  });

  await t.test("persists fog of war so players receive the same revealed areas", async () => {
    const mapId = "vtt-collision-map";
    const mapsPath = "/api/campaigns/" + campaignA + "/vtt/maps";
    const mapPath = mapsPath + "/" + mapId;
    const masterMaps = await api.request(mapsPath, { cookie: master.cookie });
    assert.equal(masterMaps.response.status, 200);
    const map = masterMaps.data.maps.find((item) => item.id === mapId);
    assert.ok(map, "master should be able to load the VTT map");

    const fog = {
      enabled: true,
      strokes: [
        { id: "fog-test-reveal", mode: "reveal", radius: 70, points: [{ x: 80, y: 80 }, { x: 120, y: 80 }] },
        { id: "fog-test-hide", mode: "hide", radius: 30, points: [{ x: 100, y: 80 }] },
      ],
    };
    const mapScale = { enabled: false, size: 72, tokenSize: 58 };
    const updated = await api.request(mapPath, {
      method: "PATCH",
      cookie: master.cookie,
      body: { state: { ...map.state, grid: mapScale, fog } },
    });
    assert.equal(updated.response.status, 200, updated.text);
    assert.deepEqual(updated.data.map.state.fog, fog);
    assert.deepEqual(updated.data.map.state.grid, mapScale, "the map should persist its own grid and token dimensions");

    const playerMaps = await api.request(mapsPath, { cookie: playerOne.cookie });
    assert.equal(playerMaps.response.status, 200);
    const playerMap = playerMaps.data.maps.find((item) => item.id === mapId);
    assert.ok(playerMap, "published map should be visible to players");
    assert.deepEqual(playerMap.state.fog, fog, "players should receive persisted reveal and hide strokes");
    assert.deepEqual(playerMap.state.grid, mapScale, "players should receive the map's calibrated grid and token sizes");
  });

  await t.test("keeps walls, doors, windows and objects in image coordinates when grid is enabled", async () => {
    const mapId = "vtt-collision-map";
    const mapsPath = "/api/campaigns/" + campaignA + "/vtt/maps";
    const mapPath = mapsPath + "/" + mapId;
    const masterMaps = await api.request(mapsPath, { cookie: master.cookie });
    assert.equal(masterMaps.response.status, 200);
    const map = masterMaps.data.maps.find((item) => item.id === mapId);
    assert.ok(map);

    const staticObject = { id: "vtt-grid-test-object", type: "mechanism", name: "Mecanismo", x: 137, y: 163, active: false };
    const wall = { id: "vtt-grid-test-wall", type: "wall", x1: 149, y1: 13, x2: 237, y2: 101 };
    const door = { id: "vtt-grid-test-door", type: "door", x1: 281, y1: 47, x2: 281, y2: 129, open: false };
    const windowSegment = { id: "vtt-grid-test-window", type: "window", x1: 305, y1: 17, x2: 397, y2: 17 };
    const configured = await api.request(mapPath, {
      method: "PATCH",
      cookie: master.cookie,
      body: {
        state: {
          ...map.state,
          grid: { enabled: true, size: 64, tokenSize: 42 },
          objects: [...(map.state.objects ?? []), staticObject],
          segments: [...(map.state.segments ?? []), wall, door, windowSegment],
        },
      },
    });
    assert.equal(configured.response.status, 200, configured.text);
    const state = configured.data.map.state;
    assert.deepEqual(
      state.objects.find((item) => item.id === staticObject.id),
      staticObject,
      "placed objects must keep their exact image coordinates",
    );
    for (const segment of [wall, door, windowSegment]) {
      assert.deepEqual(
        state.segments.find((item) => item.id === segment.id),
        segment,
        "static segment coordinates must not be snapped to the grid",
      );
    }
  });

  await t.test("keeps hidden levers and secret doors private until discovery", async () => {
    const mapId = "vtt-collision-map";
    const mapsPath = "/api/campaigns/" + campaignA + "/vtt/maps";
    const mapPath = mapsPath + "/" + mapId;
    const masterMaps = await api.request(mapsPath, { cookie: master.cookie });
    assert.equal(masterMaps.response.status, 200);
    const existingMap = masterMaps.data.maps.find((item) => item.id === mapId);
    assert.ok(existingMap);

    const secretDoor = {
      id: "vtt-secret-door",
      type: "door",
      x1: 280,
      y1: 20,
      x2: 280,
      y2: 180,
      open: false,
      secret: true,
      revealed: false,
    };
    const nearby = existingMap.state.tokens.find(t => t.id === "vtt-player-one-token");
    const hiddenLever = {
      id: "vtt-hidden-lever",
      type: "lever",
      name: "Alavanca oculta",
      x: nearby.x + (nearby.x > 250 ? -30 : 30),
      y: nearby.y,
      active: false,
      hidden: true,
      revealed: false,
      linkedSegmentId: secretDoor.id,
    };
    const configured = await api.request(mapPath, {
      method: "PATCH",
      cookie: master.cookie,
      body: {
        state: {
          ...existingMap.state,
          segments: [...(existingMap.state.segments ?? []), secretDoor],
          objects: [...(existingMap.state.objects ?? []), hiddenLever],
        },
      },
    });
    assert.equal(configured.response.status, 200, configured.text);

    const hiddenPlayerMaps = await api.request(mapsPath, { cookie: playerOne.cookie });
    assert.equal(hiddenPlayerMaps.response.status, 200);
    let playerMap = hiddenPlayerMaps.data.maps.find((item) => item.id === mapId);
    assert.ok(playerMap);
    assert.equal((playerMap.state.objects ?? []).some((item) => item.id === hiddenLever.id), false,
      "unrevealed levers must not be sent to players");
    let playerDoor = playerMap.state.segments.find((item) => item.id === secretDoor.id);
    assert.equal(playerDoor.type, "wall", "an undiscovered secret door should be represented as a normal wall");
    assert.equal(playerDoor.displayAsWall, true, "the secret door should be sent with a wall-only appearance");
    assert.equal("secret" in playerDoor, false);
    assert.equal("revealed" in playerDoor, false);
    assert.equal("open" in playerDoor, false);

    const hiddenLeverAttempt = await api.request(mapPath + "/objects/" + hiddenLever.id + "/interact", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(hiddenLeverAttempt.response.status, 404, "players must not activate a hidden lever by guessing its ID");
    const hiddenDoorAttempt = await api.request(mapPath + "/segments/" + secretDoor.id + "/interact", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(hiddenDoorAttempt.response.status, 404, "players must not interact with an undiscovered secret door");

    const revealedLeverState = {
      ...configured.data.map.state,
      objects: configured.data.map.state.objects.map((item) =>
        item.id === hiddenLever.id ? { ...item, revealed: true } : item,
      ),
    };
    const revealLever = await api.request(mapPath, {
      method: "PATCH",
      cookie: master.cookie,
      body: { state: revealedLeverState },
    });
    assert.equal(revealLever.response.status, 200, revealLever.text);

    const revealedPlayerMaps = await api.request(mapsPath, { cookie: playerOne.cookie });
    assert.equal(revealedPlayerMaps.response.status, 200);
    playerMap = revealedPlayerMaps.data.maps.find((item) => item.id === mapId);
    const visibleLever = playerMap.state.objects.find((item) => item.id === hiddenLever.id);
    assert.ok(visibleLever, "the master should be able to reveal the lever");
    assert.equal("linkedSegmentId" in visibleLever, false, "the lever's hidden connection must not be exposed to players");

    const activated = await api.request(mapPath + "/objects/" + hiddenLever.id + "/interact", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(activated.response.status, 200, activated.text);
    assert.equal(activated.data.object.active, true);
    assert.equal("linkedSegmentId" in activated.data.object, false);

    const discoveredMaps = await api.request(mapsPath, { cookie: playerOne.cookie });
    assert.equal(discoveredMaps.response.status, 200);
    playerMap = discoveredMaps.data.maps.find((item) => item.id === mapId);
    playerDoor = playerMap.state.segments.find((item) => item.id === secretDoor.id);
    assert.equal(playerDoor.type, "door", "activating the lever should reveal the secret door to the game rules");
    assert.equal(playerDoor.open, true, "activating the lever should open the connected door");
    assert.equal(playerDoor.displayAsWall, true, "the discovered secret door must keep the same gray wall appearance");
    assert.equal("secret" in playerDoor, false);
    assert.equal("revealed" in playerDoor, false);
  });

  await t.test("manages reusable item catalog, ground visibility and player pickup", async () => {
    const mapId = "vtt-collision-map";
    const mapPath = "/api/campaigns/" + campaignA + "/vtt/maps/" + mapId;
    const catalogPath = "/api/campaigns/" + campaignA + "/economy/items";
    const groundPath = mapPath + "/ground-items";

    const playerCatalogDenied = await api.request(catalogPath, { cookie: playerOne.cookie });
    assert.equal(playerCatalogDenied.response.status, 404, "players must not read the master's private item catalog");

    const createdCatalogItem = await api.request(catalogPath, {
      method: "POST",
      cookie: master.cookie,
      body: {
        name: "Bomba de fumaça",
        description: "Uma pequena esfera que libera uma nuvem espessa.",
        category: "thrown",
        inventoryImageAssetId: catalogItemImageAssetId,
        mapImageAssetId: catalogItemMapAssetId,
      },
    });
    assert.equal(createdCatalogItem.response.status, 201, createdCatalogItem.text);
    const catalogItemId = createdCatalogItem.data.item.id;
    assert.equal(createdCatalogItem.data.item.category, "thrown");
    assert.ok(createdCatalogItem.data.item.inventoryImageUrl);
    assert.ok(createdCatalogItem.data.item.mapImageUrl);

    const catalogList = await api.request(catalogPath, { cookie: master.cookie });
    assert.equal(catalogList.response.status, 200);
    assert.ok(catalogList.data.items.some((item) => item.id === catalogItemId));

    const playerCannotPlaceItems = await api.request(groundPath, {
      method: "POST",
      cookie: playerOne.cookie,
      body: { catalogItemId, x: 250, y: 250, size: 60, visibleToPlayers: true },
    });
    assert.equal(playerCannotPlaceItems.response.status, 404);

    const placed = await api.request(groundPath, {
      method: "POST",
      cookie: master.cookie,
      body: { catalogItemId, x: 250, y: 250, size: 60, quantity: 2, visibleToPlayers: false },
    });
    assert.equal(placed.response.status, 201, placed.text);
    const groundItemId = placed.data.item.id;
    assert.equal(placed.data.item.visibleToPlayers, false);
    assert.equal(placed.data.item.quantity, 2);

    const hiddenPlayerItems = await api.request(groundPath, { cookie: playerOne.cookie });
    assert.equal(hiddenPlayerItems.response.status, 200);
    assert.equal(hiddenPlayerItems.data.items.some((item) => item.id === groundItemId), false);
    const hiddenArtDenied = await api.request(
      "/api/campaigns/" + campaignA + "/images/" + catalogItemMapAssetId,
      { cookie: playerTwo.cookie },
    );
    assert.equal(hiddenArtDenied.response.status, 404, "art belonging only to a hidden ground item must stay private");

    const publishGroundItem = await api.request(groundPath + "/" + groundItemId, {
      method: "PATCH",
      cookie: master.cookie,
      body: { visibleToPlayers: true, size: 72 },
    });
    assert.equal(publishGroundItem.response.status, 200, publishGroundItem.text);
    assert.equal(publishGroundItem.data.item.visibleToPlayers, true);
    assert.equal(publishGroundItem.data.item.size, 72);

    const playerItems = await api.request(groundPath, { cookie: playerOne.cookie });
    assert.equal(playerItems.response.status, 200);
    const visibleItem = playerItems.data.items.find((item) => item.id === groundItemId);
    assert.ok(visibleItem, "published ground items should be visible to players");
    assert.equal(visibleItem.name, "Bomba de fumaça");
    assert.ok(visibleItem.mapImageUrl);
    assert.ok(visibleItem.imageUrl);

    const catalogDeleteWhilePlaced = await api.request(catalogPath + "/" + catalogItemId, {
      method: "DELETE",
      cookie: master.cookie,
    });
    assert.equal(catalogDeleteWhilePlaced.response.status, 409,
      "an item with an available map copy cannot be deleted from the catalog");

    const mapArtAllowed = await api.request(
      "/api/campaigns/" + campaignA + "/images/" + catalogItemMapAssetId,
      { cookie: playerTwo.cookie },
    );
    assert.equal(mapArtAllowed.response.status, 200, "visible ground item artwork should be accessible to players");

    const cannotCollectFromFarAway = await api.request(groundPath + "/" + groundItemId + "/collect", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(cannotCollectFromFarAway.response.status, 409, "players must be close to the ground item before collecting it");

    const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      const row = database.prepare("SELECT state_json FROM campaign_vtt_maps WHERE id = ?").get(mapId);
      const state = JSON.parse(row.state_json);
      const token = state.tokens.find((item) => item.id === "vtt-player-one-token");
      token.x = 240;
      token.y = 250;
      database.prepare("UPDATE campaign_vtt_maps SET state_json = ? WHERE id = ?").run(JSON.stringify(state), mapId);
    } finally {
      database.close();
    }

    const collected = await api.request(groundPath + "/" + groundItemId + "/collect", {
      method: "POST",
      cookie: playerOne.cookie,
    });
    assert.equal(collected.response.status, 200, collected.text);
    assert.equal(collected.data.name, "Bomba de fumaça");
    assert.equal(collected.data.quantity, 2);

    const economy = await api.request("/api/campaigns/" + campaignA + "/economy", { cookie: playerOne.cookie });
    assert.equal(economy.response.status, 200);
    const inventoryCopy = economy.data.inventory.find((item) => item.id === collected.data.inventoryItemId);
    assert.ok(inventoryCopy, "collected items must be added to the player's existing inventory");
    assert.equal(inventoryCopy.category, "thrown");
    assert.equal(inventoryCopy.quantity, 2);
    assert.equal(inventoryCopy.imageAssetId, catalogItemImageAssetId);

    const afterPickup = await api.request(groundPath, { cookie: playerOne.cookie });
    assert.equal(afterPickup.response.status, 200);
    assert.equal(afterPickup.data.items.some((item) => item.id === groundItemId), false,
      "a collected item should disappear from the shared map");

    const collectedArtAllowed = await api.request(
      "/api/campaigns/" + campaignA + "/images/" + catalogItemImageAssetId,
      { cookie: playerOne.cookie },
    );
    assert.equal(collectedArtAllowed.response.status, 200, "the collected item's inventory art should follow the player's inventory permissions");
    const collectedArtDeniedToOtherPlayer = await api.request(
      "/api/campaigns/" + campaignA + "/images/" + catalogItemImageAssetId,
      { cookie: playerTwo.cookie },
    );
    assert.equal(collectedArtDeniedToOtherPlayer.response.status, 404);
    const collectedMapArtDeniedToOtherPlayer = await api.request(
      "/api/campaigns/" + campaignA + "/images/" + catalogItemMapAssetId,
      { cookie: playerTwo.cookie },
    );
    assert.equal(collectedMapArtDeniedToOtherPlayer.response.status, 404,
      "the loose map sprite should become private again after the item is collected");

    const catalogDeleteAfterPickup = await api.request(catalogPath + "/" + catalogItemId, {
      method: "DELETE",
      cookie: master.cookie,
    });
    assert.equal(catalogDeleteAfterPickup.response.status, 200,
      "after all map copies are collected, the master can remove the catalog definition");
  });

  await t.test("enforces quest visibility and objective assignment", async () => {
    const masterQuests = await api.request("/api/campaigns/" + campaignA + "/quests", {
      cookie: master.cookie,
    });
    assert.equal(masterQuests.response.status, 200);
    assert.deepEqual(
      new Set(masterQuests.data.quests.map((quest) => quest.id)),
      new Set(["quest-shared-active", "quest-selected-active", "quest-draft-hidden"]),
    );

    const firstPlayerQuests = await api.request("/api/campaigns/" + campaignA + "/quests", {
      cookie: playerOne.cookie,
    });
    assert.equal(firstPlayerQuests.response.status, 200);
    assert.deepEqual(firstPlayerQuests.data.quests.map((quest) => quest.id), ["quest-shared-active"]);

    const secondPlayerQuests = await api.request("/api/campaigns/" + campaignA + "/quests", {
      cookie: playerTwo.cookie,
    });
    assert.equal(secondPlayerQuests.response.status, 200);
    assert.deepEqual(
      new Set(secondPlayerQuests.data.quests.map((quest) => quest.id)),
      new Set(["quest-shared-active", "quest-selected-active"]),
    );

    const hiddenParticipation = await api.request(
      "/api/campaigns/" + campaignA + "/quests/quest-selected-active/participation",
      { method: "POST", cookie: playerOne.cookie, body: { action: "request_completion" } },
    );
    assert.equal(hiddenParticipation.response.status, 404);

    const assignedObjective = await api.request(
      "/api/campaigns/" + campaignA + "/quests/quest-shared-active/objectives/objective-player-one",
      { method: "PATCH", cookie: playerOne.cookie, body: { status: "in_progress" } },
    );
    assert.equal(assignedObjective.response.status, 200);

    const unassignedObjective = await api.request(
      "/api/campaigns/" + campaignA + "/quests/quest-shared-active/objectives/objective-player-one",
      { method: "PATCH", cookie: playerTwo.cookie, body: { status: "completed" } },
    );
    assert.equal(unassignedObjective.response.status, 403);
  });

  await t.test("enforces NPC visibility and keeps player notes private", async () => {
    const masterNpcs = await api.request("/api/campaigns/" + campaignA + "/npcs", {
      cookie: master.cookie,
    });
    assert.equal(masterNpcs.response.status, 200);
    assert.deepEqual(
      new Set(masterNpcs.data.npcs.map((npc) => npc.id)),
      new Set(["npc-shared", "npc-selected"]),
    );

    const firstPlayerNpcs = await api.request("/api/campaigns/" + campaignA + "/npcs", {
      cookie: playerOne.cookie,
    });
    assert.equal(firstPlayerNpcs.response.status, 200);
    assert.deepEqual(firstPlayerNpcs.data.npcs.map((npc) => npc.id), ["npc-shared"]);
    assert.deepEqual(
      firstPlayerNpcs.data.npcs[0].notes.map((note) => note.content),
      ["Observação do Jogador Um"],
    );

    const secondPlayerNpcs = await api.request("/api/campaigns/" + campaignA + "/npcs", {
      cookie: playerTwo.cookie,
    });
    assert.equal(secondPlayerNpcs.response.status, 200);
    assert.deepEqual(
      new Set(secondPlayerNpcs.data.npcs.map((npc) => npc.id)),
      new Set(["npc-shared", "npc-selected"]),
    );
    assert.deepEqual(
      secondPlayerNpcs.data.npcs.find((npc) => npc.id === "npc-shared").notes.map((note) => note.content),
      ["Observação do Jogador Dois"],
    );

    const playerCannotSaveHiddenNpcNote = await api.request(
      "/api/campaigns/" + campaignA + "/npcs/npc-selected/notes",
      { method: "PUT", cookie: playerOne.cookie, body: { content: "Não deveria salvar." } },
    );
    assert.equal(playerCannotSaveHiddenNpcNote.response.status, 404);

    const playerCanSaveVisibleNpcNote = await api.request(
      "/api/campaigns/" + campaignA + "/npcs/npc-selected/notes",
      { method: "PUT", cookie: playerTwo.cookie, body: { content: "Encontrei o contato." } },
    );
    assert.equal(playerCanSaveVisibleNpcNote.response.status, 200);

    const playerCannotCreateNpc = await api.request(
      "/api/campaigns/" + campaignA + "/npcs",
      { method: "POST", cookie: playerOne.cookie, body: { name: "NPC indevido" } },
    );
    assert.equal(playerCannotCreateNpc.response.status, 403);
  });

  await t.test("keeps journal entries private and enforces entry ownership", async () => {
    const masterJournal = await api.request("/api/campaigns/" + campaignA + "/journal", {
      cookie: master.cookie,
    });
    assert.equal(masterJournal.response.status, 200);
    assert.deepEqual(masterJournal.data.entries.map((entry) => entry.id), [masterJournalId]);

    const firstJournal = await api.request("/api/campaigns/" + campaignA + "/journal", {
      cookie: playerOne.cookie,
    });
    assert.deepEqual(new Set(firstJournal.data.entries.map((entry) => entry.id)), new Set([privateJournalId, masterJournalId]));

    const secondJournal = await api.request("/api/campaigns/" + campaignA + "/journal", {
      cookie: playerTwo.cookie,
    });
    assert.deepEqual(secondJournal.data.entries.map((entry) => entry.id), [otherPlayerJournalId]);

    const editAnotherPlayersEntry = await api.request(
      "/api/campaigns/" + campaignA + "/journal/" + otherPlayerJournalId,
      {
        method: "PUT",
        cookie: playerOne.cookie,
        body: {
          title: "Tentativa de alteração",
          content: "Não deveria funcionar",
          entryDate: "2026-12-04",
          visibility: "master",
        },
      },
    );
    assert.equal(editAnotherPlayersEntry.response.status, 404);

    const deleteAnotherPlayersEntry = await api.request(
      "/api/campaigns/" + campaignA + "/journal/" + otherPlayerJournalId,
      { method: "DELETE", cookie: playerOne.cookie },
    );
    assert.equal(deleteAnotherPlayersEntry.response.status, 404);

    const masterCannotCreatePlayerJournal = await api.request(
      "/api/campaigns/" + campaignA + "/journal",
      {
        method: "POST",
        cookie: master.cookie,
        body: {
          title: "Entrada indevida",
          content: "Não deveria funcionar",
          entryDate: "2026-12-04",
          visibility: "private",
        },
      },
    );
    assert.equal(masterCannotCreatePlayerJournal.response.status, 403);
  });

  await t.test("keeps campaign notes private and story planning master-only", async () => {
    const masterNotes = await api.request("/api/campaigns/" + campaignA + "/notes", {
      cookie: master.cookie,
    });
    assert.equal(masterNotes.response.status, 200);
    assert.deepEqual(new Set(masterNotes.data.notes.map((note) => note.authorId)), new Set([
      playerOne.account.id, playerTwo.account.id,
    ]));

    const firstNotes = await api.request("/api/campaigns/" + campaignA + "/notes", {
      cookie: playerOne.cookie,
    });
    assert.equal(firstNotes.response.status, 200);
    assert.deepEqual(firstNotes.data.notes.map((note) => note.authorId), [playerOne.account.id]);

    const secondNotes = await api.request("/api/campaigns/" + campaignA + "/notes", {
      cookie: playerTwo.cookie,
    });
    assert.deepEqual(secondNotes.data.notes.map((note) => note.authorId), [playerTwo.account.id]);

    const playerCannotSaveMasterNotes = await api.request(
      "/api/campaigns/" + campaignA + "/notes/save",
      { method: "POST", cookie: playerOne.cookie, body: {} },
    );
    assert.equal(playerCannotSaveMasterNotes.response.status, 403);

    const playerCannotChangeAutosave = await api.request(
      "/api/campaigns/" + campaignA + "/notes/autosave",
      { method: "PUT", cookie: playerOne.cookie, body: { intervalMinutes: 5 } },
    );
    assert.equal(playerCannotChangeAutosave.response.status, 403);

    const masterPlanning = await api.request("/api/campaigns/" + campaignA + "/planning", {
      cookie: master.cookie,
    });
    assert.equal(masterPlanning.response.status, 200);
    assert.equal(masterPlanning.data.arcs[0].privateNotes, "Plano oculto do mestre");

    const playerPlanning = await api.request("/api/campaigns/" + campaignA + "/planning", {
      cookie: playerOne.cookie,
    });
    assert.equal(playerPlanning.response.status, 404);
    const playerCannotCreateStoryArc = await api.request(
      "/api/campaigns/" + campaignA + "/planning/arcs",
      { method: "POST", cookie: playerOne.cookie, body: { title: "Arco indevido" } },
    );
    assert.equal(playerCannotCreateStoryArc.response.status, 404);

    const createdArc = await api.request(
      "/api/campaigns/" + campaignA + "/planning/arcs",
      {
        method: "POST",
        cookie: master.cookie,
        body: {
          title: "Investigação da cidade",
          description: "Pistas e personagens",
          status: "preparing",
          privateNotes: "Ritmo e revelações",
          links: [
            { type: "npc", id: "npc-shared" },
            { type: "quest", id: "quest-shared-active" },
          ],
        },
      },
    );
    assert.equal(createdArc.response.status, 201);

    const refreshedPlanning = await api.request("/api/campaigns/" + campaignA + "/planning", {
      cookie: master.cookie,
    });
    const newArc = refreshedPlanning.data.arcs.find((arc) => arc.id === createdArc.data.id);
    assert.ok(newArc);
    assert.deepEqual(
      new Set(newArc.links.map((link) => link.type + ":" + link.id)),
      new Set(["npc:npc-shared", "quest:quest-shared-active"]),
    );

    const createdSession = await api.request(
      "/api/campaigns/" + campaignA + "/planning/sessions",
      {
        method: "POST",
        cookie: master.cookie,
        body: {
          title: "Próxima sessão",
          arcId: createdArc.data.id,
          scheduledAt: "2026-12-15T20:00:00.000Z",
          agenda: "Visitar a cidade",
          privateNotes: "O informante está escondido",
          summary: "",
          nextSteps: "Apresentar a próxima pista",
        },
      },
    );
    assert.equal(createdSession.response.status, 201);
  });

  await t.test("registration reports malformed requests and accepts ordinary player details", async () => {
    const path = "/api/auth/register";
    const response = await fetch(baseUrl + path, {
      method: "POST", headers: { Origin: baseUrl, "Content-Type": "application/json" }, body: "{",
    });
    assert.equal(response.status, 400);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.match((await response.json()).error, /incompletos/);
    const body = { name: "Teste0", characterName: "NOX", role: "player", password: "test-123" };
    const created = await api.request(path, { method: "POST", body });
    assert.equal(created.response.status, 201);
    const duplicate = await api.request(path, { method: "POST", body });
    assert.equal(duplicate.response.status, 409);
    assert.match(duplicate.data.error, /Já existe/);
  });

  await t.test("lobby shares movement and persistent editor data only with campaign members", async () => {
    const clients=await Promise.all([master,playerOne,playerTwo].map(a=>connectSocket(baseUrl,a.cookie)));
    const [gm,one,two]=clients;
    const once=(s,event)=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error(event)),2500);
      s.once(event,value=>{clearTimeout(timer);resolve(value);});
    });
    async function request(s,event,data,result){
      const response=once(s,result);
      s.emit(event,data);
      return response;
    }
    try {
      await request(one,"lobby:join",campaignB,"lobby:error");
      for(const s of clients) await request(s,"lobby:join",campaignA,"lobby:state");
      const path="/api/campaigns/"+campaignA+"/sprites/"+playerOne.account.id;
      const assign=(user,skin)=>api.request(path,{method:"PUT",cookie:user.cookie,body:{skin}});
      assert.equal((await assign(playerOne,"nox")).response.status,403);
      assert.equal((await assign(master,"master")).response.status,400);
      const received=once(one,"lobby:skin");
      assert.equal((await assign(master,"nox")).response.status,200);
      assert.equal(await received,"nox");
      assert.equal((await request(one,"lobby:join",campaignA,"lobby:state")).skin,"nox");
      const pose={world:"outside",dir:"up",moving:true,skin:"nox",x:300,y:400};
      const seen=once(two,"lobby:pose");
      one.emit("lobby:move",{...pose,x:-1});
      one.emit("lobby:move",{...pose,skin:"master"});
      one.emit("lobby:move",{...pose,skin:"eryndor"});
      one.emit("lobby:move",{...pose,id:master.account.id});
      assert.deepEqual(await seen,{...pose,id:playerOne.account.id,name:"Aventureiro Um"});
      const changed = once(two,"lobby:pose");
      assert.equal((await assign(master,"eryndor")).response.status,200);
      assert.equal((await changed).skin,"eryndor");
      const maps={outside:[],house:[],library:[],forest:[],chapel:[]};
      const config={collisions:maps,occluders:maps,doors:maps,playerSpawn:{map:"outside",x:640,y:440},
        interactionPoints:{...maps,library:[{name:"Livros",menu:"library",x:310,y:250,radius:70}]}};
      await request(one,"lobby:save",config,"lobby:error");
      const saved=once(two,"lobby:config");
      gm.emit("lobby:save",config);
      assert.deepEqual(await saved,config);
      assert.equal((await request(two,"lobby:join",campaignB,"lobby:state")).config,null);
      const state=await request(two,"lobby:join",campaignA,"lobby:state");
      assert.deepEqual(state.config,config);
      assert.equal(state.players[0].id,playerOne.account.id);
      const left=once(two,"lobby:left");
      one.close();
      assert.equal(await left,playerOne.account.id);
    } finally {for(const s of clients) s.close();}
  });


  await t.test("rejects null and foreign origins on the invite endpoint", async () => {
    for (const origin of ["null", "https://other.example"]) {
      const result = await api.request("/mesa/entrar", {method:"POST",origin});
      assert.equal(result.response.status,403);
    }
  });

  await t.test("rejects cross-origin mutations and Socket.IO handshakes", async () => {
    const crossOriginMutation = await api.request(
      "/api/campaigns/" + campaignA + "/journal",
      {
        method: "POST",
        cookie: playerOne.cookie,
        origin: "http://attacker.example",
        body: {
          title: "Entrada de origem externa",
          content: "Não deve ser criada",
          entryDate: "2026-12-05",
          visibility: "private",
        },
      },
    );
    assert.equal(crossOriginMutation.response.status, 403);

    const missingOriginCrossSiteMutation = await api.request(
      "/api/campaigns/" + campaignA + "/journal",
      {
        method: "POST",
        cookie: playerTwo.cookie,
        origin: false,
        secFetchSite: "cross-site",
        body: {
          title: "Entrada sem origem",
          content: "Não deve ser criada",
          entryDate: "2026-12-05",
          visibility: "private",
        },
      },
    );
    assert.equal(missingOriginCrossSiteMutation.response.status, 403);

    await assert.rejects(
      connectSocket(baseUrl, playerOne.cookie, "http://attacker.example"),
    );
  });

  await t.test("keeps personal investigation boards scoped to their owner", async () => {
    const playerOneBoard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=personal",
      { cookie: playerOne.cookie },
    );
    assert.equal(playerOneBoard.response.status, 200);
    assert.deepEqual(playerOneBoard.data.cards.map((card) => card.id), ["personal-card-player-one"]);

    const playerTwoBoard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=personal",
      { cookie: playerTwo.cookie },
    );
    assert.deepEqual(playerTwoBoard.data.cards.map((card) => card.id), ["personal-card-player-two"]);

    const changedPlayerId = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=personal&playerId=" + playerTwo.account.id,
      { cookie: playerOne.cookie },
    );
    assert.equal(changedPlayerId.response.status, 400);

    const sharedBoard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=general",
      { cookie: playerOne.cookie },
    );
    assert.deepEqual(sharedBoard.data.cards.map((card) => card.id), ["general-card-player-two"]);

    const editAnotherPlayersCard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/general-card-player-two",
      {
        method: "PATCH",
        cookie: playerOne.cookie,
        body: { title: "Tentativa", content: "", kind: "clue", imageAssetId: null, sourceType: null, sourceId: null },
      },
    );
    assert.equal(editAnotherPlayersCard.response.status, 403);

    const deleteAnotherPlayersCard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/general-card-player-two",
      { method: "DELETE", cookie: playerOne.cookie },
    );
    assert.equal(deleteAnotherPlayersCard.response.status, 403);

    const editAnotherPlayersPersonalCard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/personal-card-player-two",
      {
        method: "PATCH",
        cookie: playerOne.cookie,
        body: { title: "Tentativa", content: "", kind: "note", imageAssetId: null, sourceType: null, sourceId: null },
      },
    );
    assert.equal(editAnotherPlayersPersonalCard.response.status, 403);

    const moveBeyondPreviousBounds = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/personal-card-player-one/position",
      {
        method: "PATCH",
        cookie: playerOne.cookie,
        body: { x: -12000, y: 7600 },
      },
    );
    assert.equal(moveBeyondPreviousBounds.response.status, 200, moveBeyondPreviousBounds.text);

    const firstMovedBoard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=personal",
      { cookie: playerOne.cookie },
    );
    assert.equal(firstMovedBoard.data.cards[0].x, -12000);
    assert.equal(firstMovedBoard.data.cards[0].y, 7600);

    const moveMuchFurther = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/personal-card-player-one/position",
      {
        method: "PATCH",
        cookie: playerOne.cookie,
        body: { x: 250000, y: -150000 },
      },
    );
    assert.equal(moveMuchFurther.response.status, 200, moveMuchFurther.text);

    const farMovedBoard = await api.request(
      "/api/campaigns/" + campaignA + "/investigation?board=personal",
      { cookie: playerOne.cookie },
    );
    assert.equal(farMovedBoard.data.cards[0].x, 250000);
    assert.equal(farMovedBoard.data.cards[0].y, -150000);

    const unsafeCoordinate = await api.request(
      "/api/campaigns/" + campaignA + "/investigation/cards/personal-card-player-one/position",
      {
        method: "PATCH",
        cookie: playerOne.cookie,
        body: { x: Number.MAX_SAFE_INTEGER + 1, y: 0 },
      },
    );
    assert.equal(unsafeCoordinate.response.status, 400);
  });

  await t.test("enforces resource-level access for direct image URLs", async () => {
    const fetchImage = async (imageId, cookie) => api.request(
      "/api/campaigns/" + campaignA + "/images/" + imageId,
      { cookie },
    );

    const privateNpcDeniedToUploader = await fetchImage(selectedNpcAssetId, playerOne.cookie);
    assert.equal(privateNpcDeniedToUploader.response.status, 404,
      "the uploader must not bypass a selected-player NPC restriction");
    assert.match(privateNpcDeniedToUploader.response.headers.get("cache-control") ?? "", /no-store/i);
    const privateNpcAllowedToSelectedPlayer = await fetchImage(selectedNpcAssetId, playerTwo.cookie);
    assert.equal(privateNpcAllowedToSelectedPlayer.response.status, 200);
    assert.match(privateNpcAllowedToSelectedPlayer.response.headers.get("cache-control") ?? "", /no-store/i);

    const sharedNpcForFirstPlayer = await fetchImage(sharedNpcAssetId, playerOne.cookie);
    const sharedNpcForSecondPlayer = await fetchImage(sharedNpcAssetId, playerTwo.cookie);
    assert.equal(sharedNpcForFirstPlayer.response.status, 200);
    assert.equal(sharedNpcForSecondPlayer.response.status, 200);

    const selectedQuestDenied = await fetchImage(selectedQuestAssetId, playerOne.cookie);
    assert.equal(selectedQuestDenied.response.status, 404);
    const selectedQuestAllowed = await fetchImage(selectedQuestAssetId, playerTwo.cookie);
    assert.equal(selectedQuestAllowed.response.status, 200);

    const draftQuestDenied = await fetchImage(draftQuestAssetId, playerOne.cookie);
    assert.equal(draftQuestDenied.response.status, 404);

    const orphanAllowedToUploader = await fetchImage(playerOrphanAssetId, playerOne.cookie);
    assert.equal(orphanAllowedToUploader.response.status, 200);
    const orphanDeniedToOtherPlayer = await fetchImage(playerOrphanAssetId, playerTwo.cookie);
    assert.equal(orphanDeniedToOtherPlayer.response.status, 404);

    const masterCanReadAllCampaignImages = await fetchImage(selectedNpcAssetId, master.cookie);
    assert.equal(masterCanReadAllCampaignImages.response.status, 200);
  });

  await t.test("enforces library visibility on both listing and direct download", async () => {
    const masterLibrary = await api.request("/api/campaigns/" + campaignA + "/library", {
      cookie: master.cookie,
    });
    assert.deepEqual(new Set(masterLibrary.data.files.map((file) => file.id)), new Set([
      privateFileId, selectedFileId, sharedFileId,
    ]));

    const firstLibrary = await api.request("/api/campaigns/" + campaignA + "/library", {
      cookie: playerOne.cookie,
    });
    assert.deepEqual(firstLibrary.data.files.map((file) => file.id), [sharedFileId]);

    const secondLibrary = await api.request("/api/campaigns/" + campaignA + "/library", {
      cookie: playerTwo.cookie,
    });
    assert.deepEqual(new Set(secondLibrary.data.files.map((file) => file.id)), new Set([
      selectedFileId, sharedFileId,
    ]));

    const download = async (fileId, cookie) => fetch(
      baseUrl + "/api/campaigns/" + campaignA + "/library/" + fileId + "/download",
      { headers: { Cookie: cookie } },
    );

    const privateDenied = await download(privateFileId, playerOne.cookie);
    assert.equal(privateDenied.status, 404);

    const selectedDenied = await download(selectedFileId, playerOne.cookie);
    assert.equal(selectedDenied.status, 404);

    const selectedAllowed = await download(selectedFileId, playerTwo.cookie);
    assert.equal(selectedAllowed.status, 200);
    assert.equal(await selectedAllowed.text(), "Conteúdo para jogador dois");

    const sharedAllowed = await download(sharedFileId, playerOne.cookie);
    assert.equal(sharedAllowed.status, 200);
    assert.equal(await sharedAllowed.text(), "Conteúdo para todos");

    const masterPrivateAllowed = await download(privateFileId, master.cookie);
    assert.equal(masterPrivateAllowed.status, 200);
    assert.equal(await masterPrivateAllowed.text(), "Conteúdo privado");
  });

  await t.test("imports a private map in one step and rejects unavailable backgrounds", async () => {
    const path = "/api/campaigns/" + campaignA + "/vtt/maps";
    const body = { name: "Ruínas", width: 1280, height: 720, backgroundAssetId: sharedNpcAssetId };
    const create = (cookie, data) => api.request(path, { method: "POST", cookie, body: data });
    assert.equal((await create(playerOne.cookie, body)).response.status, 404);
    assert.equal((await create(master.cookie, { ...body, backgroundAssetId: "missing" })).response.status, 400);
    const result = await create(master.cookie, body);
    assert.equal(result.response.status, 201, result.text);
    const map = result.data.map;
    assert.equal(map.published, false);
    const saved = (await api.request(path, { cookie: master.cookie })).data.maps.find(m => m.id === map.id);
    for (const key of Object.keys(body)) assert.equal(saved[key], body[key]);
    assert.ok(!(await api.request(path, { cookie: playerOne.cookie })).data.maps.some(m => m.id === map.id));
  });

  await t.test("organizes private regions, NPC possessions, stores and independent notebooks", async () => {
    const root="/api/campaigns/"+campaignA;
    const call=async(path,body,cookie=master.cookie,method=body?"POST":"GET")=>{
      const r=await api.request(root+path,{cookie,method,body:body??undefined});
      assert.ok(r.response.ok,path+" "+r.text);
      return r.data;
    };
    const player=playerOne.cookie;
    await call("/atlas",{action:"region",region:"Pinhal",visible:true,secrets:"Segredo",summary:"Floresta"});
    const publicView=await call("/atlas",null,player);
    assert.equal(publicView.regions[0].summary,"Floresta");
    assert.ok(!JSON.stringify(publicView).includes("Segredo"));
    const npc=await call("/npcs",{name:"Alva",occupation:"Guia",region:"Pinhal",accessLevel:"private"});
    assert.ok(!(await call("/npcs",null,player)).npcs.some(n=>n.id===npc.id));
    const item=(await call("/economy/items",{name:"Anel de luz",weightKg:0.4,saleCp:25,traits:"+2 visão"})).item;
    assert.equal(item.saleCp,25);
    await call("/atlas",{action:"item",id:item.id,mapId:"vtt-collision-map",region:"Pinhal"});
    await call("/atlas",{action:"assign",npcId:npc.id,id:item.id,purpose:"Bolso",quantity:1});
    const stock=(await call("/atlas")).stock[0];
    assert.equal((await api.request(root+"/atlas",{method:"POST",cookie:player,body:{action:"deliver",id:stock.id,playerId:playerOne.account.id}})).response.status,403);
    await call("/atlas",{action:"deliver",id:stock.id,playerId:playerOne.account.id});
    assert.equal((await call("/atlas")).stock.length,0);
    assert.equal((await call("/economy",null,player)).inventory.find(i=>i.name===item.name).traits,item.traits);
    const store=await call("/economy/stores",{name:"Bruma",region:"Pinhal"});
    await call("/atlas",{action:"store",id:store.id,region:"Pinhal",npcId:npc.id,mapId:"vtt-collision-map"});
    await call("/atlas",{action:"assign",npcId:npc.id,id:item.id,purpose:"Venda",quantity:1});
    await call("/atlas",{action:"offer",id:(await call("/atlas")).stock[0].id,storeId:store.id});
    assert.ok(!(await call("/economy",null,player)).stores.some(s=>s.id===store.id));
    await call("/economy/stores/"+store.id,{enabled:true},master.cookie,"PATCH");
    assert.ok(!(await call("/economy",null,player)).stores.find(s=>s.id===store.id).keeper);
    await call("/npcs/"+npc.id,{name:"Alva",accessLevel:"all",region:"Pinhal",occupation:"Guia"},master.cookie,"PATCH");
    assert.equal((await call("/economy",null,player)).stores.find(s=>s.id===store.id).keeper.name,"Alva");
    const limited=(await call("/economy")).shopItems.find(i=>i.storeId===store.id);
    assert.equal(limited.stock,1);
    assert.equal(limited.enabled,false);
    await call("/economy/shop/"+limited.id,{enabled:true},master.cookie,"PATCH");
    await call("/economy/shop/"+limited.id+"/purchase",{quantity:1},player);
    assert.ok(!(await call("/economy",null,player)).shopItems.some(i=>i.id===limited.id));
    assert.equal((await call("/economy")).shopItems.find(i=>i.id===limited.id).stock,0);
    await call("/economy/shop",{storeId:store.id,name:"Chave",priceGp:0.1,weightKg:0.2,saleCp:5,traits:"Runa"});
    const offer=(await call("/economy",null,player)).shopItems.find(i=>i.name==="Chave");
    await call("/economy/shop/"+offer.id+"/purchase",{quantity:1},player);
    assert.equal((await call("/economy",null,player)).inventory.find(i=>i.name==="Chave").saleCp,5);
    for(const notebook of ["Ruínas","Cais"]){
      await call("/investigation/notebooks",{name:notebook},player);
      await call("/investigation/cards",{boardType:"personal",notebook,title:notebook,kind:"note",content:"Uma pista"},player);
    }
    const getBoard=name=>call("/investigation?board=personal&notebook="+encodeURIComponent(name),null,player);
    const a=await getBoard("Ruínas"), b=await getBoard("Cais");
    assert.deepEqual(a.cards.map(c=>c.title),["Ruínas"]);
    assert.deepEqual(b.cards.map(c=>c.title),["Cais"]);
    assert.equal((await api.request(root+"/investigation?board=personal&notebook=Cais",{cookie:playerTwo.cookie})).response.status,404);
    assert.equal((await api.request(root+"/investigation/connections",{method:"POST",cookie:player,body:{boardType:"personal",notebook:"Cais",sourceCardId:a.cards[0].id,targetCardId:b.cards[0].id}})).response.status,404);
  });

  await t.test("creates consistent backups and restores the database with campaign assets", async () => {
    const anonymousCannotListBackups = await api.request("/api/backups");
    assert.equal(anonymousCannotListBackups.response.status, 401);
    assert.match(anonymousCannotListBackups.response.headers.get("cache-control") ?? "", /no-store/i);

    const playerCannotListBackups = await api.request("/api/backups", { cookie: playerOne.cookie });
    assert.equal(playerCannotListBackups.response.status, 403);

    const libraryDirectory = join(dataDirectory, "campaigns", campaignA, "assets", "library");
    const sharedFilePath = join(libraryDirectory, "shared.txt");
    const backupResponse = await api.request("/api/backups", {
      method: "POST",
      cookie: master.cookie,
      body: {},
    });
    assert.equal(backupResponse.response.status, 201, backupResponse.text);
    assert.equal(backupResponse.data.backup.campaignCount, 2);
    const backupId = backupResponse.data.backup.id;
    assert.match(backupResponse.data.backup.type, /manual/);

    const playerCannotRestore = await api.request("/api/backups/" + backupId + "/restore", {
      method: "POST",
      cookie: playerOne.cookie,
      body: {},
    });
    assert.equal(playerCannotRestore.response.status, 403);

    writeFileSync(sharedFilePath, "conteúdo alterado após o backup", "utf8");
    const mutateDatabase = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      mutateDatabase.prepare(
        "UPDATE campaign_notes SET content = ?, updated_at = ? WHERE campaign_id = ? AND author_user_id = ?",
      ).run("conteúdo posterior ao backup", new Date().toISOString(), campaignA, playerOne.account.id);
    } finally {
      mutateDatabase.close();
    }

    const restored = await api.request("/api/backups/" + backupId + "/restore", {
      method: "POST",
      cookie: master.cookie,
      body: {},
    });
    assert.equal(restored.response.status, 200, restored.text);
    assert.equal(restored.data.ok, true);
    assert.ok(restored.data.safetyBackupId);
    assert.equal(restored.data.campaignCount, 2);

    const restoredNotes = await api.request("/api/campaigns/" + campaignA + "/notes", {
      cookie: playerOne.cookie,
    });
    assert.equal(restoredNotes.response.status, 200);
    assert.equal(restoredNotes.data.notes[0].content, "Anotação privada um");
    assert.equal(readFileSync(sharedFilePath, "utf8"), "Conteúdo para todos");

    const backupList = await api.request("/api/backups", { cookie: master.cookie });
    assert.equal(backupList.response.status, 200);
    assert.ok(backupList.data.backups.some((item) => item.id === backupId && item.type === "manual"));
    assert.ok(backupList.data.backups.some((item) => item.id === restored.data.safetyBackupId && item.type === "pre-restore"));
  });

  await t.test("logout revokes only the selected HTTP and Socket.IO session", async () => {
    const secondLogin = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "Jogador Um", password: "correct-horse-123" },
    });
    assert.equal(secondLogin.response.status, 200);
    const secondCookie = secondLogin.response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(secondCookie);

    const firstSocket = await connectSocket(baseUrl, playerOne.cookie);
    const secondSocket = await connectSocket(baseUrl, secondCookie);

    try {
      const firstDisconnected = new Promise((resolve) => {
        firstSocket.once("disconnect", resolve);
      });
      const logout = await api.request("/api/auth/logout", {
        method: "POST",
        cookie: playerOne.cookie,
        body: {},
      });
      assert.equal(logout.response.status, 200);

      await Promise.race([
        firstDisconnected,
        delay(3_000).then(() => { throw new Error("The revoked session's socket did not disconnect."); }),
      ]);
      assert.equal(secondSocket.connected, true, "the other active session should remain connected");

      const revokedSession = await api.request("/api/auth/me", { cookie: playerOne.cookie });
      assert.equal(revokedSession.response.status, 401);

      const remainingSession = await api.request("/api/auth/me", { cookie: secondCookie });
      assert.equal(remainingSession.response.status, 200);
    } finally {
      firstSocket.close();
      secondSocket.close();
    }
  });

  await t.test("rejects and removes expired authentication sessions", async () => {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const database = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      database.prepare(
        "INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      ).run(tokenHash, playerTwo.account.id, expiredAt, expiredAt);
    } finally {
      database.close();
    }

    const expiredSession = await api.request("/api/auth/me", {
      cookie: "nordemval_session=" + token,
    });
    assert.equal(expiredSession.response.status, 401);
    assert.match(expiredSession.response.headers.get("cache-control") ?? "", /no-store/i);

    const verificationDatabase = new DatabaseSync(join(dataDirectory, "nordemval.sqlite"));
    try {
      const remaining = verificationDatabase.prepare(
        "SELECT 1 AS found FROM auth_sessions WHERE token_hash = ?",
      ).get(tokenHash);
      assert.equal(remaining, undefined, "expired session should be deleted after validation");
    } finally {
      verificationDatabase.close();
    }
  });

  await t.test("throttles repeated failed logins", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const denied = await api.request("/api/auth/login", {
        method: "POST",
        body: { name: "Jogador Dois", password: "wrong-password" },
      });
      assert.equal(denied.response.status, 401, "failed attempt " + (attempt + 1) + " should be rejected normally");
    }

    const throttled = await api.request("/api/auth/login", {
      method: "POST",
      body: { name: "Jogador Dois", password: "wrong-password" },
    });
    assert.equal(throttled.response.status, 429);
    assert.ok(Number(throttled.response.headers.get("retry-after")) > 0);
  });
});
