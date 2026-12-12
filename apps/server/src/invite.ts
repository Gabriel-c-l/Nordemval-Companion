import { randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Express, type Response } from "express";

const cookie = "__Host-nordemval_invite";
const form = (failed: boolean) => `<!doctype html>
<html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Convite · Nordemval</title>
<style>
body{margin:0;background:#14121b;color:#efe0c8;font:17px/1.5 system-ui;display:grid;min-height:100dvh;place-items:center}
main{width:min(80vw,390px);background:#211d26;padding:28px;border:1px solid #ad8957}
h1{font:32px Georgia;color:#f1cd96;margin:10px 0}small{letter-spacing:.18em;color:#dbc097}
input,button{box-sizing:border-box;width:100%;padding:12px;font:inherit;margin-top:10px;border:1px solid #bf9a61}
input{background:#14131d;color:white}button{background:#dfbc83;color:#201925;cursor:pointer}b{color:#ffa998}
</style><main><small>NORDEMVAL</small><h1>Convite para a mesa</h1>
<p>Cole o código que o mestre enviou para esta sessão. Em seguida, entre com sua conta do jogo.</p>
${failed ? '<p role="alert"><b>Código inválido. Confira o convite mais recente.</b></p>' : ''}
<form method="post" action="/mesa/entrar"><label>Código da mesa
<input name="code" type="password" autocomplete="off" maxlength="64" required></label>
<button>Continuar</button></form></main></html>`;

export function createInvite() {
  const code = randomBytes(12).toString("hex");
  const token = randomBytes(32).toString("hex");
  const accepts = (header = "") => header.split(";").some(part => part.trim() === cookie + "=" + token);
  function install(app: Express) {
    app.use((_req, res, next) => {
      res.setHeader("Cache-Control", "private, no-store");
      next();
    });
    const policy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";
    function showInvite(res: Response, failed: boolean) {
      // no-referrer makes browsers send Origin: null on native form POSTs.
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Content-Security-Policy", policy);
      res.status(failed ? 403 : 200).send(form(failed));
    }
    app.post("/mesa/entrar", express.urlencoded({extended:false,limit:"1kb"}), (req,res) => {
      const entered = req.body?.code;
      const value = typeof entered === "string" ? Buffer.from(entered.trim().toLowerCase()) : Buffer.alloc(0);
      if (value.length !== code.length || !timingSafeEqual(value, Buffer.from(code))) {
        showInvite(res, true);
        return;
      }
      res.cookie(cookie, token, {httpOnly:true, secure:true, sameSite:"lax", path:"/"});
      res.redirect(303,"/");
    });
    app.use((req,res,next)=>{
      if (accepts(req.headers.cookie)) return next();
      if (req.method === "GET" && req.path === "/") {
        showInvite(res, false);
        return;
      }
      res.status(401).json({error:"Abra o link atual da mesa e informe o código do mestre."});
    });
  }
  return {code, accepts, install};
}
