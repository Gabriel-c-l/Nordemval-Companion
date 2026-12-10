import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Application, Request, RequestHandler } from "express";
import { DatabaseSync } from "node:sqlite";
import type { Account } from "../auth/auth.js";

type CampaignFolder = {
  id: string;
  name: string;
  folder_name: string;
  storage_path: string | null;
};

type BackupType = "manual" | "automatic" | "pre-restore";

type BackupManifest = {
  format: "nordemval-backup";
  version: 1;
  id: string;
  createdAt: string;
  type: BackupType;
  database: "database.sqlite";
  schemaSignature: string;
  campaigns: Array<{
    id: string;
    name: string;
    folderName: string;
    relativePath: string;
  }>;
};

type BackupDependencies = {
  database: DatabaseSync;
  dataDirectory: string;
  requireAuth: RequestHandler;
  getAccount: (request: Request) => Account;
  getCampaignFolderPath: (campaign: CampaignFolder) => string;
  afterRestore: () => void;
};

type BackupSummary = {
  id: string;
  createdAt: string;
  type: BackupType;
  campaignCount: number;
};

const BACKUP_FORMAT = "nordemval-backup";
const BACKUP_VERSION = 1;
const BACKUP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sqlIdentifier(value: string): string {
  return '"' + value.replace(/"/g, '""') + '"';
}

function sqlLiteral(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

function ensureSafeTree(path: string): void {
  const details = lstatSync(path);
  if (details.isSymbolicLink()) throw new Error("O backup contém um link simbólico não permitido.");
  if (details.isDirectory()) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      ensureSafeTree(join(path, entry.name));
    }
  } else if (!details.isFile()) {
    throw new Error("O backup contém um tipo de arquivo não suportado.");
  }
}

function copyDirectory(source: string, destination: string): void {
  ensureSafeTree(source);
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Não é possível copiar links simbólicos para um backup.");
    if (entry.isDirectory()) copyDirectory(sourcePath, destinationPath);
    else if (entry.isFile()) copyFileSync(sourcePath, destinationPath);
    else throw new Error("A campanha contém um arquivo que não pode ser incluído no backup.");
  }
}

function readSchema(database: DatabaseSync, schemaName: "main" | "backup_source" = "main"): Array<{ type: string; name: string; sql: string | null }> {
  return database.prepare(
    "SELECT type, name, sql FROM " + schemaName + ".sqlite_schema " +
    "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all() as Array<{ type: string; name: string; sql: string | null }>;
}

function getSchemaSignature(database: DatabaseSync, schemaName: "main" | "backup_source" = "main"): string {
  return createHash("sha256").update(JSON.stringify(readSchema(database, schemaName))).digest("hex");
}

function integrityCheck(database: DatabaseSync): void {
  const result = database.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
  if (result.length !== 1 || result[0]?.integrity_check !== "ok") {
    throw new Error("O banco de dados do backup não passou na verificação de integridade.");
  }
  const foreignKeyIssues = database.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeyIssues.length > 0) {
    throw new Error("O banco de dados do backup contém referências inconsistentes.");
  }
}

function readManifest(backupDirectory: string): BackupManifest {
  const manifestPath = join(backupDirectory, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<BackupManifest>;
  if (
    manifest.format !== BACKUP_FORMAT ||
    manifest.version !== BACKUP_VERSION ||
    typeof manifest.id !== "string" ||
    manifest.id !== basename(backupDirectory) ||
    !BACKUP_ID_PATTERN.test(manifest.id) ||
    typeof manifest.createdAt !== "string" ||
    (manifest.type !== "manual" && manifest.type !== "automatic" && manifest.type !== "pre-restore") ||
    manifest.database !== "database.sqlite" ||
    typeof manifest.schemaSignature !== "string" ||
    !Array.isArray(manifest.campaigns)
  ) {
    throw new Error("O manifesto do backup está inválido ou pertence a outra versão.");
  }
  return manifest as BackupManifest;
}

export function registerBackupRoutes(app: Application, dependencies: BackupDependencies): void {
  const { database, dataDirectory, requireAuth, getAccount, getCampaignFolderPath, afterRestore } = dependencies;
  const backupRoot = resolve(dataDirectory, "backups");

  function assertMaster(request: Request): Account | null {
    const account = getAccount(request);
    return account.role === "master" ? account : null;
  }

  function backupDirectory(id: string): string {
    if (!BACKUP_ID_PATTERN.test(id)) throw new Error("Identificador de backup inválido.");
    return join(backupRoot, id);
  }

  function listBackups(): BackupSummary[] {
    if (!existsSync(backupRoot)) return [];
    const results: BackupSummary[] = [];
    for (const entry of readdirSync(backupRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const directory = join(backupRoot, entry.name);
      try {
        const manifest = readManifest(directory);
        results.push({
          id: manifest.id,
          createdAt: manifest.createdAt,
          type: manifest.type,
          campaignCount: manifest.campaigns.length,
        });
      } catch {
        // Incomplete backups are intentionally hidden from the restore list.
      }
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function createBackup(type: BackupType): BackupSummary {
    mkdirSync(backupRoot, { recursive: true });
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const directory = backupDirectory(id);
    const databasePath = join(directory, "database.sqlite");
    mkdirSync(join(directory, "campaigns"), { recursive: true });

    try {
      integrityCheck(database);
      const signature = getSchemaSignature(database);
      database.exec("VACUUM INTO " + sqlLiteral(databasePath));

      const campaigns = database.prepare(
        "SELECT id, name, folder_name, storage_path FROM campaigns ORDER BY id",
      ).all() as CampaignFolder[];
      const manifestCampaigns: BackupManifest["campaigns"] = [];

      for (const campaign of campaigns) {
        const sourceDirectory = resolve(getCampaignFolderPath(campaign));
        const relativePath = join("campaigns", campaign.id);
        const destinationDirectory = resolve(directory, relativePath);
        const backupPrefix = resolve(backupRoot) + sep;
        if (sourceDirectory === resolve(backupRoot) || sourceDirectory.startsWith(backupPrefix)) {
          throw new Error("Uma pasta de campanha está dentro da pasta reservada aos backups.");
        }
        if (!existsSync(sourceDirectory)) {
          if (campaign.storage_path) {
            throw new Error("A pasta da campanha \"" + campaign.name + "\" não foi encontrada. O backup foi cancelado.");
          }
          mkdirSync(sourceDirectory, { recursive: true });
        }
        if (!lstatSync(sourceDirectory).isDirectory()) {
          throw new Error("O caminho da campanha \"" + campaign.name + "\" não é uma pasta válida.");
        }
        copyDirectory(sourceDirectory, destinationDirectory);
        manifestCampaigns.push({
          id: campaign.id,
          name: campaign.name,
          folderName: campaign.folder_name,
          relativePath,
        });
      }

      const manifest: BackupManifest = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        id,
        createdAt,
        type,
        database: "database.sqlite",
        schemaSignature: signature,
        campaigns: manifestCampaigns,
      };
      writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
      return { id, createdAt, type, campaignCount: manifestCampaigns.length };
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  function pruneBackups(type: BackupType, keep: number): void {
    const matching = listBackups().filter((item) => item.type === type);
    for (const item of matching.slice(keep)) {
      rmSync(backupDirectory(item.id), { recursive: true, force: true });
    }
  }

  function replaceDatabaseContents(snapshotPath: string, expectedSignature: string): void {
    let attached = false;
    try {
      database.exec("ATTACH DATABASE " + sqlLiteral(snapshotPath) + " AS backup_source");
      attached = true;
      const liveSignature = getSchemaSignature(database, "main");
      const snapshotSignature = getSchemaSignature(database, "backup_source");
      if (liveSignature !== expectedSignature || snapshotSignature !== expectedSignature) {
        throw new Error("O esquema deste backup não corresponde à versão atual do Nordemval. Nenhum dado foi alterado.");
      }

      const tables = readSchema(database, "backup_source")
        .filter((item) => item.type === "table")
        .map((item) => item.name);
      database.exec("PRAGMA foreign_keys = OFF");
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const table of tables) {
          database.exec("DELETE FROM main." + sqlIdentifier(table));
        }
        for (const table of tables) {
          database.exec(
            "INSERT INTO main." + sqlIdentifier(table) +
            " SELECT * FROM backup_source." + sqlIdentifier(table),
          );
        }
        const violations = database.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) throw new Error("A restauração produziria referências inconsistentes.");
        database.exec("COMMIT");
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* The transaction may already be closed. */ }
        throw error;
      } finally {
        database.exec("PRAGMA foreign_keys = ON");
      }
    } finally {
      if (attached) database.exec("DETACH DATABASE backup_source");
    }
  }

  function restoreBackup(id: string): { safetyBackupId: string; campaignCount: number } {
    const directory = backupDirectory(id);
    if (!existsSync(directory) || !lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
      throw new Error("Backup não encontrado.");
    }
    ensureSafeTree(directory);
    const manifest = readManifest(directory);
    const snapshotPath = join(directory, manifest.database);
    if (!existsSync(snapshotPath) || !lstatSync(snapshotPath).isFile()) {
      throw new Error("O arquivo de banco de dados deste backup está ausente.");
    }

    const snapshot = new DatabaseSync(snapshotPath);
    let snapshotCampaigns: CampaignFolder[];
    try {
      integrityCheck(snapshot);
      if (getSchemaSignature(snapshot) !== manifest.schemaSignature) {
        throw new Error("A assinatura do banco de dados não corresponde ao manifesto do backup.");
      }
      snapshotCampaigns = snapshot.prepare(
        "SELECT id, name, folder_name, storage_path FROM campaigns ORDER BY id",
      ).all() as CampaignFolder[];
    } finally {
      snapshot.close();
    }

    if (snapshotCampaigns.length !== manifest.campaigns.length) {
      throw new Error("O manifesto não contém todas as pastas de campanha deste backup.");
    }

    const rootPrefix = resolve(backupRoot) + sep;
    const swaps: Array<{ target: string; stage: string; previous: string; oldMoved: boolean; newMoved: boolean }> = [];
    const restoreToken = randomUUID();
    const targets = snapshotCampaigns.map((campaign) => {
      const entry = manifest.campaigns.find((item) => item.id === campaign.id);
      if (!entry || entry.folderName !== campaign.folder_name || entry.relativePath !== join("campaigns", campaign.id)) {
        throw new Error("O manifesto das campanhas está inconsistente.");
      }
      const source = resolve(directory, entry.relativePath);
      const sourcePrefix = resolve(directory) + sep;
      if (!source.startsWith(sourcePrefix) || !existsSync(source) || !lstatSync(source).isDirectory()) {
        throw new Error("A pasta de uma campanha está ausente ou fora do backup.");
      }
      ensureSafeTree(source);
      const target = resolve(getCampaignFolderPath(campaign));
      if (target === resolve(dataDirectory) || target === resolve(backupRoot) || target.startsWith(rootPrefix)) {
        throw new Error("O caminho de destino de uma campanha não é seguro para restauração.");
      }
      return { campaign, source, target };
    });

    for (let index = 0; index < targets.length; index += 1) {
      for (let other = index + 1; other < targets.length; other += 1) {
        const left = targets[index].target;
        const right = targets[other].target;
        if (left === right || left.startsWith(right + sep) || right.startsWith(left + sep)) {
          throw new Error("Duas campanhas apontam para pastas sobrepostas. A restauração foi cancelada.");
        }
      }
    }

    // A current-state backup is always created before replacing any campaign data.
    const safetyBackup = createBackup("pre-restore");
    pruneBackups("pre-restore", 5);

    try {
      for (const item of targets) {
        mkdirSync(dirname(item.target), { recursive: true });
        const stage = item.target + ".nordemval-stage-" + restoreToken;
        const previous = item.target + ".nordemval-before-" + restoreToken;
        const swap = { target: item.target, stage, previous, oldMoved: false, newMoved: false };
        swaps.push(swap);

        rmSync(stage, { recursive: true, force: true });
        copyDirectory(item.source, stage);

        if (existsSync(item.target)) {
          const targetStats = lstatSync(item.target);
          if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
            throw new Error("O destino da campanha \"" + item.campaign.name + "\" não é uma pasta segura.");
          }
          renameSync(item.target, previous);
          swap.oldMoved = true;
        }
        renameSync(stage, item.target);
        swap.newMoved = true;
      }

      replaceDatabaseContents(join(directory, manifest.database), manifest.schemaSignature);
    } catch (error) {
      for (const swap of swaps.reverse()) {
        try {
          if (swap.newMoved) rmSync(swap.target, { recursive: true, force: true });
          if (swap.oldMoved && existsSync(swap.previous)) renameSync(swap.previous, swap.target);
          rmSync(swap.stage, { recursive: true, force: true });
        } catch (rollbackError) {
          console.error("Falha ao reverter uma pasta durante a restauração:", rollbackError);
        }
      }
      throw error;
    }

    for (const swap of swaps) {
      try {
        if (swap.oldMoved) rmSync(swap.previous, { recursive: true, force: true });
        rmSync(swap.stage, { recursive: true, force: true });
      } catch (error) {
        console.error("Falha ao limpar uma pasta antiga após a restauração:", error);
      }
    }
    try { afterRestore(); } catch (error) {
      console.error("A restauração foi concluída, mas a atualização das sessões falhou:", error);
    }
    return { safetyBackupId: safetyBackup.id, campaignCount: targets.length };
  }

  const noStore: RequestHandler = (_request, response, next) => {
    response.setHeader("Cache-Control", "private, no-store");
    next();
  };

  app.get("/api/backups", noStore, requireAuth, (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    if (!assertMaster(request)) {
      response.status(403).json({ error: "Somente o Mestre pode consultar os backups do servidor." });
      return;
    }
    response.setHeader("Cache-Control", "private, no-store");
    response.json({
      backups: listBackups(),
      directory: backupRoot,
      automaticIntervalHours: Math.max(1, Number(process.env.NORDEMVAL_BACKUP_INTERVAL_HOURS ?? 24) || 24),
    });
  });

  app.post("/api/backups", noStore, requireAuth, (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    if (!assertMaster(request)) {
      response.status(403).json({ error: "Somente o Mestre pode criar backups do servidor." });
      return;
    }
    try {
      const backup = createBackup("manual");
      pruneBackups("manual", 10);
      response.status(201).json({ backup, message: "Backup concluído com sucesso." });
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "Não foi possível criar o backup." });
    }
  });

  app.post("/api/backups/:backupId/restore", noStore, requireAuth, (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    if (!assertMaster(request)) {
      response.status(403).json({ error: "Somente o Mestre pode restaurar backups do servidor." });
      return;
    }
    try {
      const result = restoreBackup(String(request.params.backupId));
      response.json({
        ok: true,
        ...result,
        message: "Restauração concluída. As sessões conectadas serão atualizadas.",
      });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível restaurar este backup." });
    }
  });

  if (process.env.NODE_ENV !== "test") {
    const intervalHours = Math.max(1, Math.min(168, Number(process.env.NORDEMVAL_BACKUP_INTERVAL_HOURS ?? 24) || 24));
    const retention = Math.max(1, Math.min(90, Number(process.env.NORDEMVAL_BACKUP_RETENTION ?? 14) || 14));
    const runAutomaticBackup = (): void => {
      try {
        const mostRecent = listBackups().find((item) => item.type === "automatic");
        if (mostRecent && Date.now() - Date.parse(mostRecent.createdAt) < intervalHours * 60 * 60 * 1000) return;
        createBackup("automatic");
        pruneBackups("automatic", retention);
      } catch (error) {
        console.error("Falha no backup automático do Nordemval:", error);
      }
    };
    const startupTimer = setTimeout(runAutomaticBackup, 15_000);
    startupTimer.unref();
    const timer = setInterval(runAutomaticBackup, Math.min(intervalHours * 60 * 60 * 1000, 60 * 60 * 1000));
    timer.unref();
  }
}
