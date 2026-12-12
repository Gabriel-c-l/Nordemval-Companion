import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const installed = "C:/Program Files (x86)/cloudflared/cloudflared.exe";
const binary = process.platform === "win32" && existsSync(installed) ? installed : "cloudflared";

export async function invitedEmails(): Promise<string[]> {
  const version = spawnSync(binary, ["--version"], { encoding: "utf8", windowsHide: true });
  if (version.error || version.status !== 0) {
    throw new Error("Instale o cloudflared com winget install -e --id Cloudflare.cloudflared e reabra o PowerShell.");
  }
  const match = (version.stdout + version.stderr).match(/\b(\d{4})\.(\d+)\.(\d+)\b/);
  if (!match || +match[1] < 2026 || (+match[1] === 2026 && (+match[2] < 9 || (+match[2] === 9 && +match[3] < 2)))) {
    throw new Error("A proteção por e-mail exige cloudflared 2026.9.2 ou posterior. Atualize com winget upgrade -e --id Cloudflare.cloudflared.");
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const line = await rl.question("E-mails dos jogadores autorizados pela Cloudflare (separe por vírgula): ");
    const emails = [...new Set(line.split(",").map(value => value.trim()))];
    if (emails.some(email => !/^[a-z0-9_+.][a-z0-9_.+-]*@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email))) {
      throw new Error("Informe apenas endereços de e-mail individuais válidos. Nenhum túnel foi aberto.");
    }
    return emails;
  } finally {
    rl.close();
  }
}

export function openTunnel(port: number, access: {emails:string[]} | {code:string}) {
  const emails = "emails" in access ? access.emails : [];
  if ("emails" in access && !emails.length) throw new Error("A sessão requer pelo menos um convidado.");
  const url = "http://127.0.0.1:" + port;
  console.log("Mestre: abra http://localhost:" + port + " neste PC.");
  console.log("Compartilhe apenas o link https://…trycloudflare.com com os convidados. Ctrl+C encerra a sessão.");
  if ("code" in access) {
    console.log("Modo por convite sem PIN de e-mail. O link abre a tela do código. Envie o código em privado.");
    console.log("Código da mesa: " + access.code);
  }
  const child = spawn(binary, ["tunnel", "--url", url, ...emails.flatMap(email => ["--allowed-mail", email])],
    { windowsHide: true, stdio: ["ignore", "inherit", "code" in access ? "pipe" : "inherit"] });
  if ("code" in access) {
    // Repeat the invite after cloudflared prints its connection checks.
    let log = "";
    child.stderr?.on("data", chunk => {
      process.stderr.write(chunk);
      log = (log + chunk.toString()).slice(-16384);
      const link = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i)?.[0];
      if (link && log.includes("Registered tunnel connection")) {
        console.log("\nLink da mesa: " + link + "\nCódigo privado: " + access.code);
        log = "";
      }
    });
  }
  const stop = () => { if (child.exitCode === null && !child.killed) child.kill(); };
  process.once("exit", stop);
  process.once("SIGINT", () => { stop(); process.exit(0); });
  process.once("SIGTERM", () => { stop(); process.exit(0); });
  child.once("error", error => { console.error(error.message); process.exit(1); });
  child.once("exit", code => {
    console.log("O túnel foi encerrado.");
    process.exit(code ?? 1);
  });
}
