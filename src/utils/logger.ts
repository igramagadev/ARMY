import fs from "node:fs";
import path from "node:path";
import { redact, reportDeveloperError } from "./devlog.js";

const LOG_DIR = process.env.LOG_DIR?.trim() || path.join("data", "logs");
const LOG_FILE = path.join(LOG_DIR, "bot.log");
const LOG_MAX_BYTES = 5_000_000;
const LOG_BACKUP_COUNT = 5;

let ready = false;

const runId = crypto.randomUUID();
const environment = process.env.NODE_ENV || "production";
const version = "2.0.0";
const lastAlerts = new Map<string,number>();
export function alertOps(code:string) {
  const now=Date.now();
  if (now-(lastAlerts.get(code)??0)<900000) return;
  lastAlerts.set(code,now);
  const eventId=crypto.randomUUID();
  securityEvent("alert",{code,eventId});
  reportDeveloperError("security",code,eventId);
}

function rotate(file = LOG_FILE): void {
  try {
    const stat = fs.statSync(file);
    if (stat.size < LOG_MAX_BYTES) return;
  } catch {
    return;
  }
  const oldest = `${file}.${LOG_BACKUP_COUNT}`;
  fs.rmSync(oldest, { force: true });
  for (let index = LOG_BACKUP_COUNT - 1; index >= 1; index -= 1) {
    const from = `${file}.${index}`;
    const to = `${file}.${index + 1}`;
    if (fs.existsSync(from)) fs.renameSync(from, to);
  }
  fs.renameSync(file, `${file}.1`);
}

function write(level: string, name: string, message: string): void {
  message = redact(message);
  const eventId=crypto.randomUUID();
  const line = `[${new Date().toISOString()}] ${level} ${name} [${environment}/${version}/${runId}/${eventId}] ${message}`;
  if (level === "ERROR") {
    console.error(line);
    reportDeveloperError(name, "application_error",eventId);
  } else console.log(line);
  try {
    if (!ready) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      ready = true;
    }
    rotate();
    fs.appendFileSync(LOG_FILE, `${line}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ERROR bot.logger: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  exception(message: string, error?: unknown): void;
}

export function createLogger(name: string): Logger {
  return {
    info(message) {
      write("INFO", name, message);
    },
    warn(message) {
      write("WARNING", name, message);
    },
    error(message) {
      write("ERROR", name, message);
    },
    exception(message, error) {
      const detail = error instanceof Error ? (error.stack ?? error.message) : error ? String(error) : "";
      write("ERROR", name, detail ? `${message}\n${detail}` : message);
    },
  };
}

const denials = new Map<string,number[]>();
export function logAccess(action: string, actorId: string, allowed: boolean, targetId = "0", detail = ""): void {
  if (!allowed) {
    const now=Date.now();
    const recent=(denials.get(actorId)??[]).filter(t=>now-t<300000);
    recent.push(now);
    if(recent.length>=5) alertOps("access_denied_burst");
    denials.set(actorId,recent.slice(-5));
    if(denials.size>1000) denials.delete(denials.keys().next().value!);
  }
  securityEvent("access", { action, actorId, allowed, targetId });
  createLogger("bot.access").info(
    `action=${action} allowed=${allowed ? 1 : 0} actor=${actorId} target=${targetId} detail=${detail}`,
  );
}

export function securityEvent(event: string, fields: Record<string, string | boolean | number | null | undefined>) {
  try {
    const file = path.join(LOG_DIR, "security.jsonl");
    fs.mkdirSync(LOG_DIR, {recursive:true, mode:0o700});
    rotate(file);
    const record = JSON.stringify({ at:new Date().toISOString(), environment, version, runId, event, ...fields });
    const data=redact(record)+"\n";
    fs.appendFileSync(file,data,{mode:0o600});
    const mirror=process.env.SECURITY_LOG_DIR;
    if (mirror && path.resolve(mirror)!==path.resolve(LOG_DIR)) {
      fs.mkdirSync(mirror,{recursive:true,mode:0o700});
      const destination=path.join(mirror,"security.jsonl");
      rotate(destination);
      fs.appendFileSync(destination,data,{mode:0o600});
    }
  } catch (error) {
    console.error("Не удалось записать журнал безопасности", error);
    reportDeveloperError("security","log_write_failed",crypto.randomUUID());
  }
}
