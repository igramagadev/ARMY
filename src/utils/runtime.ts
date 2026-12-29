import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import type { Client } from "discord.js";
import { settings } from "../config/settings.js";
import { dbVersion, outstanding, resolveDbPath, reconcileOperations } from "../database/db.js";
import { createLogger, securityEvent, alertOps } from "./logger.js";

const logger = createLogger("operations");
const logs = process.env.LOG_DIR || "data/logs";
const hour = 3600000;
let instance: DatabaseSync | undefined;

export function singleInstance(file = resolveDbPath()) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const lock = new DatabaseSync(file + ".instance");
  try { lock.exec("BEGIN IMMEDIATE"); } catch {
    lock.close();
    throw new Error("База уже обслуживается другим процессом или недоступна");
  }
  instance = lock;
}
export function releaseInstance() {
  instance?.close();
  instance = undefined;
}

export function monitor(client: Client) {
  fs.mkdirSync(logs,{recursive:true,mode:0o700});
  let previous = dbVersion();
  let lastBackup = 0;
  const started=Date.now();
  let disconnected = Date.now();
  let archiving = false;
  let lastWeekly = 0;
  const file = path.join(logs,"health.json");
  const startsFile = path.join(logs,"starts.json");
  let starts: number[] = [];
  try { starts = JSON.parse(fs.readFileSync(startsFile,"utf8")).filter((t:number)=>Date.now()-t<600000); } catch {}
  starts.push(Date.now());
  fs.writeFileSync(startsFile,JSON.stringify(starts),{mode:0o600});
  if (starts.length>=3) alertOps("restart_loop");
  function archive() {
    if (archiving) return;
    archiving = true;
    const { BACKUP_DIR, BACKUP_KEY_FILE } = process.env;
    execFile(process.execPath, ["scripts/archive.mjs",resolveDbPath()], {
      timeout:120000, env:{BACKUP_DIR,BACKUP_KEY_FILE}
    }, (error) => {
      archiving = false;
      if (error) {
        securityEvent("backup",{result:"failed"});
        logger.exception("Ошибка резервирования",error);
      } else {
        lastBackup = Date.now();
        securityEvent("backup",{result:"verified"});
      }
    });
  }
  const recovered = reconcileOperations();
  securityEvent("reconcile",{ recovered, pending:outstanding(0).length });
  function tick() {
    try {
      const now = Date.now();
      const ready = client.isReady() && client.guilds.cache.has(settings().guildId);
      if (ready) disconnected = now;
      if (now-disconnected>90000) alertOps("discord_unavailable");
      if (now-disconnected>240000) {
        securityEvent("restart",{reason:"discord_timeout"});
        process.exit(1);
      }
      const version = dbVersion();
      if (version!==previous) {
        securityEvent("external_db_commit",{actor:"unknown",before:previous,after:version});
        alertOps("external_db_commit");
        previous=version;
      }
      if (process.env.ARMY_STATE_DIR && now-lastWeekly>=3600000 && process.platform==="darwin") {
        lastWeekly=now;
        try {
          const report=JSON.parse(fs.readFileSync(path.join(process.env.ARMY_STATE_DIR,"weekly.json"),"utf8"));
          if (Object.values(report.checks).includes(false) || now-Date.parse(report.at)>9*24*hour)
            alertOps("weekly_check_failed");
        } catch { alertOps("weekly_check_missing"); }
      }
      const pending=outstanding(300000);
      if (pending.length) alertOps("operation_pending");
      if (now-(lastBackup||started)>2*hour) alertOps("backup_overdue");
      const health={pid:process.pid,at:now,ready,lastBackup,pending:pending.length};
      fs.writeFileSync(file+".tmp",JSON.stringify(health),{mode:0o600});
      fs.renameSync(file+".tmp",file);
    } catch (error) { logger.exception("Проверка состояния",error); }
  }
  archive();
  tick();
  const timers=[setInterval(tick,15000),setInterval(archive,hour)];
  return ()=>{ for (const timer of timers) clearInterval(timer); fs.rmSync(file,{force:true}); };
}
