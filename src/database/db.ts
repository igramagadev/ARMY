import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { settings } from "../config/settings.js";
import { asFlag, asId, sqlFlag, sqlId } from "../utils/ids.js";
import { createLogger, securityEvent } from "../utils/logger.js";
import type { ReportKind } from "../utils/reports.js";
import { nowIso, parseStoredTime } from "../utils/time.js";

const logger = createLogger("bot.database");

export class DatabaseCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseCheckError";
  }
}

export interface UserRecord {
  userId: string;
  nickname: string;
  staticId: string;
  rank: string;
  status: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  positionName: string;
  positionSince: string;
}

export interface ApplicationRecord {
  id: number;
  userId: string;
  userName: string;
  nickname: string;
  staticId: string;
  rank: string;
  method: string;
  status: string;
  reviewerId: string;
  reviewerName: string;
  messageId: string;
  docs: string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface PassRecord {
  id: number;
  userId: string;
  userName: string;
  identity: string;
  purpose: string;
  startsAt: string;
  endsAt: string;
  copyName: string;
  status: string;
  reviewerId: string;
  reviewerName: string;
  messageId: string;
  approvedMessageId: string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface StaffRequestRecord {
  id: number;
  messageId: string;
  targetId: string;
  targetMention: string;
  action: string;
  reason: string;
  oldRank: string;
  newRank: string;
  wantBl: boolean;
  blDuration: string;
  status: string;
  createdAt: string;
  submitterId: string;
  submitterMention: string;
  updatedAt: string;
}

export interface BlacklistRecord {
  userId: string;
  nickname: string;
  staticId: string;
  reason: string;
  addedById: string;
  addedByName: string;
  createdAt: string;
  expiresAt: string | null;
}

type Row = Record<string, unknown>;
type Connector = () => DatabaseSync;

let database: DatabaseSync | null = null;
let connector: Connector | null = null;

export function resolveDbPath(): string {
  const configured = (process.env.DATABASE_PATH ?? "").trim();
  if (configured) return configured;
  const preferred = path.join("data", "bot_database.db");
  const legacy = "bot_database.db";
  if (fs.existsSync(preferred) || !fs.existsSync(legacy)) return preferred;
  return legacy;
}

function connect(): DatabaseSync {
  if (connector) return connector();
  if (database) return database;
  const dbPath = resolveDbPath();
  fs.mkdirSync(path.dirname(dbPath) || ".", { recursive: true });
  const opened = new DatabaseSync(dbPath, { readBigInts: true });
  opened.exec("PRAGMA journal_mode=WAL");
  opened.exec("PRAGMA foreign_keys=ON");
  opened.exec("PRAGMA busy_timeout=5000");
  database = opened;
  return opened;
}

export function setDatabaseConnectorForTests(next: Connector | null): void {
  connector = next;
}

export function closeDatabase(): void {
  if (!database) return;
  database.close();
  database = null;
}

export function checkpointDb(): void {
  try {
    connect().exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    logger.error(`Ошибка checkpoint базы: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function rowsOf(statement: ReturnType<DatabaseSync["prepare"]>, ...params: SQLInputValue[]): Row[] {
  return statement.all(...params).map((row) => ({ ...(row as Row) }));
}

function one(statement: ReturnType<DatabaseSync["prepare"]>, ...params: SQLInputValue[]): Row | undefined {
  const row = statement.get(...params) as Row | undefined;
  return row ? { ...row } : undefined;
}

function optionalColumn(conn: DatabaseSync, sql: string): void {
  try {
    conn.exec(sql);
  } catch {}
}

export function initDb(): void {
  const conn = connect();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id INTEGER PRIMARY KEY,
      nickname TEXT NOT NULL,
      static_id TEXT NOT NULL,
      rank TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      nickname TEXT NOT NULL,
      static_id TEXT NOT NULL,
      rank TEXT NOT NULL,
      method TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      reviewer_id INTEGER,
      reviewer_name TEXT,
      message_id INTEGER,
      docs TEXT,
      reason TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS blacklist (
      user_id INTEGER PRIMARY KEY,
      nickname TEXT,
      static_id TEXT,
      reason TEXT,
      added_by_id INTEGER,
      added_by_name TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS audit_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      target_user_id INTEGER NOT NULL,
      target_user_name TEXT NOT NULL,
      target_static_id TEXT,
      target_rank TEXT,
      target_position TEXT,
      method TEXT,
      reason TEXT,
      performed_by_id INTEGER NOT NULL,
      performed_by_name TEXT NOT NULL,
      issued_roles TEXT,
      removed_roles TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS staff_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER,
      target_id INTEGER,
      target_mention TEXT,
      action TEXT,
      reason TEXT,
      old_rank TEXT,
      new_rank TEXT,
      want_bl BOOLEAN,
      bl_duration TEXT,
      status TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  optionalColumn(conn, "ALTER TABLE staff_requests ADD COLUMN submitter_id INTEGER");
  optionalColumn(conn, "ALTER TABLE staff_requests ADD COLUMN submitter_mention TEXT");
  optionalColumn(conn, "ALTER TABLE staff_requests ADD COLUMN updated_at TIMESTAMP");
  optionalColumn(conn, "ALTER TABLE users ADD COLUMN parent_id INTEGER");
  conn.exec(`
    CREATE TABLE IF NOT EXISTS user_tree (
      ancestor_id INTEGER NOT NULL,
      descendant_id INTEGER NOT NULL,
      depth INTEGER NOT NULL,
      PRIMARY KEY (ancestor_id, descendant_id)
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS record_tree (
      ancestor_user_id INTEGER NOT NULL,
      record_kind TEXT NOT NULL,
      record_id INTEGER NOT NULL,
      depth INTEGER NOT NULL,
      PRIMARY KEY (ancestor_user_id, record_kind, record_id)
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      question TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      message_id INTEGER,
      channel_id INTEGER,
      thread_id INTEGER,
      claimed_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMP,
      kind TEXT NOT NULL DEFAULT 'cpps'
    )
  `);
  optionalColumn(conn, "ALTER TABLE questions ADD COLUMN kind TEXT DEFAULT 'cpps'");
  optionalColumn(conn, "ALTER TABLE users ADD COLUMN position_name TEXT");
  optionalColumn(conn, "ALTER TABLE users ADD COLUMN service_since TEXT");
  conn.exec(`
    UPDATE users SET service_since = COALESCE(
      (SELECT a.created_at FROM audit_records a
       WHERE a.target_user_id = users.user_id AND a.action LIKE 'Принять%'
         AND a.id > COALESCE((SELECT MAX(d.id) FROM audit_records d
           WHERE d.target_user_id = users.user_id AND d.action = 'Уволить'), 0)
       ORDER BY a.id LIMIT 1),
      CASE WHEN NOT EXISTS (SELECT 1 FROM audit_records d
        WHERE d.target_user_id = users.user_id AND d.action = 'Уволить') THEN created_at END
    ) WHERE status = 'active' AND service_since IS NULL
  `);
  optionalColumn(conn, "ALTER TABLE users ADD COLUMN position_since TEXT");
  conn.exec(`
    CREATE TABLE IF NOT EXISTS reports (
      message_id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      accepted INTEGER NOT NULL,
      rejected INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS report_shots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      image_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS report_week_posts (
      week_start TEXT PRIMARY KEY,
      week_number INTEGER NOT NULL,
      vvk INTEGER NOT NULL,
      supplies INTEGER NOT NULL,
      posted_at TEXT NOT NULL
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS report_week_channels (
      week_start TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      PRIMARY KEY (week_start, channel_id)
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS report_achievements (
      user_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      reward INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, code)
    )
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS department_transfers (
      message_id TEXT PRIMARY KEY, applicant TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS transfer_pending ON department_transfers(applicant) WHERE state='pending';
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS department_applications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      reason TEXT NOT NULL,
      message_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS department_one_pending
      ON department_applications(user_id) WHERE status = 'pending';
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS external_ops (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, actor TEXT NOT NULL,
      started INTEGER NOT NULL, external_id TEXT, done INTEGER
    );
    CREATE INDEX IF NOT EXISTS ops_open ON external_ops(started) WHERE done IS NULL;
    CREATE TABLE IF NOT EXISTS service_forms (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, author TEXT NOT NULL,
      created INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS service_author ON service_forms(author, kind, created);
    CREATE INDEX IF NOT EXISTS service_state ON service_forms(state);
  `);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS passes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      identity TEXT NOT NULL,
      purpose TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      copy_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_id INTEGER,
      reviewer_name TEXT,
      message_id INTEGER,
      approved_message_id INTEGER,
      reason TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  conn.exec(`
    INSERT OR IGNORE INTO user_tree (ancestor_id, descendant_id, depth)
    SELECT user_id, user_id, 0 FROM users
  `);
  backfillRecordTree(conn);
  logger.info("База данных инициализирована");
}

function ensureSelf(conn: DatabaseSync, userId: string): void {
  conn.prepare(`
    INSERT OR IGNORE INTO user_tree (ancestor_id, descendant_id, depth)
    VALUES (?, ?, 0)
  `).run(sqlId(userId), sqlId(userId));
}

function isAncestor(conn: DatabaseSync, ancestorId: string, descendantId: string): boolean {
  const row = one(
    conn.prepare(`
      SELECT 1 AS found FROM user_tree
      WHERE ancestor_id = ? AND descendant_id = ? AND depth > 0
    `),
    sqlId(ancestorId),
    sqlId(descendantId),
  );
  return row != null;
}

function hasParent(conn: DatabaseSync, userId: string): boolean {
  const row = one(conn.prepare("SELECT parent_id FROM users WHERE user_id = ?"), sqlId(userId));
  if (row?.parent_id) return true;
  const ancestor = one(
    conn.prepare("SELECT 1 AS found FROM user_tree WHERE descendant_id = ? AND depth > 0"),
    sqlId(userId),
  );
  return ancestor != null;
}

function descendantIds(conn: DatabaseSync, userId: string): string[] {
  return rowsOf(conn.prepare("SELECT descendant_id FROM user_tree WHERE ancestor_id = ?"), sqlId(userId))
    .map((row) => asId(row.descendant_id));
}

function ancestorIds(conn: DatabaseSync, userId: string): string[] {
  return rowsOf(
    conn.prepare("SELECT ancestor_id FROM user_tree WHERE descendant_id = ? AND depth > 0"),
    sqlId(userId),
  ).map((row) => asId(row.ancestor_id));
}

function deletePairs(conn: DatabaseSync, ancestors: string[], descendants: string[]): void {
  if (ancestors.length === 0 || descendants.length === 0) return;
  const statement = conn.prepare("DELETE FROM user_tree WHERE ancestor_id = ? AND descendant_id = ?");
  for (const ancestorId of ancestors) {
    for (const descendantId of descendants) {
      statement.run(sqlId(ancestorId), sqlId(descendantId));
    }
  }
}

function linkParent(conn: DatabaseSync, userId: string, parentId: string): boolean {
  if (!userId || !parentId || userId === parentId) return false;
  ensureSelf(conn, userId);
  ensureSelf(conn, parentId);
  if (isAncestor(conn, userId, parentId)) return false;
  const descendants = descendantIds(conn, userId);
  const ancestors = ancestorIds(conn, userId);
  deletePairs(conn, ancestors, descendants);
  conn.prepare(`
    INSERT OR IGNORE INTO user_tree (ancestor_id, descendant_id, depth)
    SELECT sup.ancestor_id, sub.descendant_id, sup.depth + sub.depth + 1
    FROM user_tree AS sup
    JOIN user_tree AS sub
      ON sup.descendant_id = ? AND sub.ancestor_id = ?
  `).run(sqlId(parentId), sqlId(userId));
  conn.prepare(`
    INSERT INTO users (user_id, nickname, static_id, rank, status, parent_id, updated_at)
    VALUES (?, '—', '—', '—', 'pending', ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      parent_id = excluded.parent_id,
      updated_at = excluded.updated_at
  `).run(sqlId(userId), sqlId(parentId), nowIso());
  for (const descendantId of descendants) relinkRecords(conn, descendantId);
  return true;
}

function makeRoot(conn: DatabaseSync, userId: string): void {
  ensureSelf(conn, userId);
  const descendants = descendantIds(conn, userId);
  const ancestors = ancestorIds(conn, userId);
  deletePairs(conn, ancestors, descendants);
  conn.prepare("UPDATE users SET parent_id = NULL, updated_at = ? WHERE user_id = ?").run(nowIso(), sqlId(userId));
  for (const descendantId of descendants) relinkRecords(conn, descendantId);
}

function linkRecord(conn: DatabaseSync, kind: string, recordId: number | string, subjectUserId: string): void {
  if (!recordId || !subjectUserId) return;
  ensureSelf(conn, subjectUserId);
  const ancestors = rowsOf(
    conn.prepare("SELECT ancestor_id, depth FROM user_tree WHERE descendant_id = ?"),
    sqlId(subjectUserId),
  );
  const record = typeof recordId === "number" ? recordId : sqlId(recordId);
  conn.prepare("DELETE FROM record_tree WHERE record_kind = ? AND record_id = ?").run(kind, record);
  const insert = conn.prepare(`
    INSERT OR REPLACE INTO record_tree (ancestor_user_id, record_kind, record_id, depth)
    VALUES (?, ?, ?, ?)
  `);
  for (const row of ancestors) {
    insert.run(sqlId(asId(row.ancestor_id)), kind, record, row.depth as SQLInputValue);
  }
}

function relinkRecords(conn: DatabaseSync, userId: string): void {
  const applications = rowsOf(conn.prepare("SELECT id FROM applications WHERE user_id = ?"), sqlId(userId));
  const audits = rowsOf(conn.prepare("SELECT id FROM audit_records WHERE target_user_id = ?"), sqlId(userId));
  const requests = rowsOf(conn.prepare("SELECT id FROM staff_requests WHERE target_id = ?"), sqlId(userId));
  for (const row of applications) linkRecord(conn, "application", Number(row.id), userId);
  for (const row of audits) linkRecord(conn, "audit", Number(row.id), userId);
  for (const row of requests) linkRecord(conn, "request", Number(row.id), userId);
  if (one(conn.prepare("SELECT user_id FROM blacklist WHERE user_id = ?"), sqlId(userId))) {
    linkRecord(conn, "blacklist", userId, userId);
  }
}

function backfillRecordTree(conn: DatabaseSync): void {
  const subjects = rowsOf(conn.prepare(`
    SELECT user_id FROM applications
    UNION SELECT target_user_id AS user_id FROM audit_records
    UNION SELECT target_id AS user_id FROM staff_requests
    UNION SELECT user_id FROM blacklist
  `));
  for (const row of subjects) {
    const userId = asId(row.user_id);
    if (userId && userId !== "0") relinkRecords(conn, userId);
  }
}

export function linkUserParent(userId: string, parentId: string): boolean {
  if (settings().leaderId && userId === settings().leaderId) return true;
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const linked = linkParent(conn, userId, parentId);
    conn.exec("COMMIT");
    return linked;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка link_user_parent(${userId} -> ${parentId}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function releaseUser(userId: string): void {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const parent = one(conn.prepare("SELECT parent_id FROM users WHERE user_id = ?"), sqlId(userId));
    const parentId = parent?.parent_id ? asId(parent.parent_id) : "";
    const children = rowsOf(conn.prepare("SELECT user_id FROM users WHERE parent_id = ?"), sqlId(userId))
      .map((row) => asId(row.user_id));
    for (const childId of children) {
      if (parentId) linkParent(conn, childId, parentId);
      else makeRoot(conn, childId);
    }
    makeRoot(conn, userId);
    conn.prepare("UPDATE users SET status = ?, updated_at = ? WHERE user_id = ?").run("fired", nowIso(), sqlId(userId));
    conn.exec("COMMIT");
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка release_user(${userId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function commandRefusal(actorId: string, targetId: string, actorIsSs: boolean): string | null {
  if (settings().leaderId && actorId === settings().leaderId) actorIsSs = true;
  if (!actorId || !targetId) return "Сотрудник не найден в дереве подчинения.";
  if (actorId === targetId) return "Нельзя проводить действие над собой.";
  const conn = connect();
  try {
    if (isAncestor(conn, targetId, actorId)) {
      if (actorIsSs) return null;
      logger.info(`ОТКАЗ подчинения | actor=${actorId} target=${targetId} reason=ancestor`);
      return "Нельзя проводить действие над своим предком.";
    }
    if (isAncestor(conn, actorId, targetId)) return null;
    const statusRow = one(conn.prepare("SELECT status FROM users WHERE user_id = ?"), sqlId(targetId));
    const status = statusRow ? String(statusRow.status ?? "") : null;
    const linked = hasParent(conn, targetId);
    if (status === "active" && !linked) {
      if (actorIsSs) return null;
      logger.info(`ОТКАЗ подчинения | actor=${actorId} target=${targetId} reason=unlinked`);
      return "Сотрудник не входит в дерево подчинения. Действие доступно старшему составу.";
    }
    if (actorIsSs || !linked) return null;
    logger.info(`ОТКАЗ подчинения | actor=${actorId} target=${targetId} reason=not_subordinate`);
    return "Сотрудник вам не подчиняется.";
  } catch (error) {
    logger.error(`Ошибка command_refusal(${actorId}, ${targetId}): ${error instanceof Error ? error.message : String(error)}`);
    return "Не удалось проверить дерево подчинения.";
  }
}

export function countTreeNodes(): number {
  const row = one(connect().prepare("SELECT COUNT(*) AS total FROM user_tree"));
  return Number(row?.total ?? 0);
}

export function addOrUpdateUser(userId: string, nickname: string, staticId: string, rank: string, status: string): void {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    conn.prepare(`
      INSERT INTO users (user_id, nickname, static_id, rank, status, updated_at, service_since)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        nickname = excluded.nickname,
        static_id = excluded.static_id,
        rank = excluded.rank,
        service_since = CASE WHEN users.status = 'active' AND excluded.status = 'active'
          THEN users.service_since ELSE excluded.service_since END,
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(sqlId(userId), nickname, staticId, rank, status, nowIso(), status === "active" ? nowIso() : null);
    ensureSelf(conn, userId);
    applyPendingPosition(conn, userId);
    conn.exec("COMMIT");
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка add_or_update_user(${userId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function mapUser(row: Row): UserRecord {
  return {
    userId: asId(row.user_id),
    nickname: String(row.nickname ?? ""),
    staticId: String(row.static_id ?? ""),
    rank: String(row.rank ?? ""),
    status: String(row.status ?? ""),
    parentId: row.parent_id == null ? null : asId(row.parent_id),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    positionName: String(row.position_name ?? ""),
    positionSince: row.position_since == null ? "" : String(row.position_since),
  };
}

const pendingPositions = new Map<string, string>();

export function rememberPosition(userId: string, position: string | null): void {
  const name = (position ?? "").trim();
  try {
    const row = one(connect().prepare("SELECT position_name FROM users WHERE user_id = ?"), sqlId(userId));
    if (!row) {
      pendingPositions.set(userId, name);
      return;
    }
    if (String(row.position_name ?? "") === name) return;
    connect().prepare("UPDATE users SET position_name = ?, position_since = ? WHERE user_id = ?")
      .run(name, name ? nowIso() : null, sqlId(userId));
  } catch (error) {
    logger.error(`Ошибка remember_position(${userId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function applyPendingPosition(conn: DatabaseSync, userId: string): void {
  if (!pendingPositions.has(userId)) return;
  const name = pendingPositions.get(userId) ?? "";
  pendingPositions.delete(userId);
  const row = one(conn.prepare("SELECT position_name FROM users WHERE user_id = ?"), sqlId(userId));
  if (!row || String(row.position_name ?? "") === name) return;
  conn.prepare("UPDATE users SET position_name = ?, position_since = ? WHERE user_id = ?")
    .run(name, name ? nowIso() : null, sqlId(userId));
}

export function currentServiceStart(userId: string): Date | null {
  const row = one(connect().prepare("SELECT service_since FROM users WHERE user_id = ? AND status = 'active'"), sqlId(userId));
  return row?.service_since ? parseStoredTime(String(row.service_since)) : null;
}

export function getUser(userId: string): UserRecord | null {
  try {
    const row = one(connect().prepare("SELECT * FROM users WHERE user_id = ?"), sqlId(userId));
    return row ? mapUser(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_user(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function mapApplication(row: Row): ApplicationRecord {
  return {
    id: Number(row.id),
    userId: asId(row.user_id),
    userName: String(row.user_name ?? ""),
    nickname: String(row.nickname ?? ""),
    staticId: String(row.static_id ?? ""),
    rank: String(row.rank ?? ""),
    method: String(row.method ?? ""),
    status: String(row.status ?? ""),
    reviewerId: row.reviewer_id == null ? "" : asId(row.reviewer_id),
    reviewerName: String(row.reviewer_name ?? ""),
    messageId: row.message_id == null ? "" : asId(row.message_id),
    docs: String(row.docs ?? ""),
    reason: String(row.reason ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export function addApplication(
  userId: string,
  userName: string,
  nickname: string,
  staticId: string,
  rank: string,
  method: string,
  messageId: string,
  docs = "",
  reason = "",
): number {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      INSERT INTO applications
        (user_id, user_name, nickname, static_id, rank, method, message_id, docs, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sqlId(userId), userName, nickname, staticId, rank, method, sqlId(messageId), docs, reason);
    const id = Number(info.lastInsertRowid);
    linkRecord(conn, "application", id, userId);
    conn.exec("COMMIT");
    return id;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка add_application(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function claimApplication(messageId: string): ApplicationRecord | null {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      UPDATE applications
      SET status = 'processing', updated_at = ?
      WHERE message_id = ? AND status = 'pending'
    `).run(nowIso(), sqlId(messageId));
    if (Number(info.changes) !== 1) {
      conn.exec("COMMIT");
      return null;
    }
    const row = one(conn.prepare("SELECT * FROM applications WHERE message_id = ?"), sqlId(messageId));
    conn.exec("COMMIT");
    return row ? mapApplication(row) : null;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка claim_application(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function updateApplicationStatus(appId: number, status: string, reviewerId: string, reviewerName: string): void {
  try {
    const result=connect().prepare(`
      UPDATE applications
      SET status = ?, reviewer_id = ?, reviewer_name = ?, updated_at = ?
      WHERE id = ?
    `).run(status, reviewerId ? sqlId(reviewerId) : 0, reviewerName, nowIso(), appId);
    if (Number(result.changes)) securityEvent("decision",{kind:"application",record:appId,actor:reviewerId,status});
  } catch (error) {
    logger.error(`Ошибка update_application_status(${appId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getApplicationByMessageId(messageId: string): ApplicationRecord | null {
  try {
    const row = one(connect().prepare("SELECT * FROM applications WHERE message_id = ?"), sqlId(messageId));
    return row ? mapApplication(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_application_by_message_id(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function getUserLatestApplication(userId: string): { nickname: string; staticId: string; rank: string } | null {
  try {
    const row = one(connect().prepare(`
      SELECT nickname, static_id, rank FROM applications
      WHERE user_id = ?
      ORDER BY id DESC LIMIT 1
    `), sqlId(userId));
    if (!row) return null;
    return {
      nickname: String(row.nickname ?? ""),
      staticId: String(row.static_id ?? ""),
      rank: String(row.rank ?? ""),
    };
  } catch (error) {
    logger.error(`Ошибка get_user_latest_application(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function addToBlacklist(
  userId: string,
  nickname: string,
  staticId: string,
  reason: string,
  addedById: string,
  addedByName: string,
  expiresAt: string | null = null,
): void {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    conn.prepare(`
      INSERT INTO blacklist
        (user_id, nickname, static_id, reason, added_by_id, added_by_name, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        nickname = excluded.nickname,
        static_id = excluded.static_id,
        reason = excluded.reason,
        added_by_id = excluded.added_by_id,
        added_by_name = excluded.added_by_name,
        expires_at = excluded.expires_at
    `).run(sqlId(userId), nickname, staticId, reason, addedById ? sqlId(addedById) : 0, addedByName, expiresAt);
    linkRecord(conn, "blacklist", userId, userId);
    conn.exec("COMMIT");
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка add_to_blacklist(${userId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getLastPromotionTime(userId: string): Date | null {
  let conn: DatabaseSync;
  try {
    conn = connect();
  } catch (error) {
    logger.error(`Ошибка get_last_promotion_time(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(`promotion:${userId}`);
  }
  try {
    const row = one(conn.prepare(`
      SELECT created_at FROM audit_records
      WHERE target_user_id = ? AND action IN ('Повысить', 'Принять')
      ORDER BY created_at DESC LIMIT 1
    `), sqlId(userId));
    if (!row?.created_at) return null;
    const parsed = parseStoredTime(String(row.created_at));
    if (!parsed) throw new DatabaseCheckError(`promotion-time:${userId}`);
    return parsed;
  } catch (error) {
    if (error instanceof DatabaseCheckError) throw error;
    logger.error(`Ошибка get_last_promotion_time(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(`promotion:${userId}`);
  }
}

export function removeFromBlacklist(userId: string): void {
  try {
    connect().prepare("DELETE FROM blacklist WHERE user_id = ?").run(sqlId(userId));
  } catch (error) {
    logger.error(`Ошибка remove_from_blacklist(${userId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function blacklistActive(expiresAt: unknown): boolean {
  if (expiresAt == null || String(expiresAt).trim() === "") return true;
  const moment = parseStoredTime(String(expiresAt));
  if (!moment) return true;
  return moment.getTime() > Date.now();
}

export function isBlacklisted(userId: string): boolean {
  let conn: DatabaseSync;
  try {
    conn = connect();
  } catch (error) {
    logger.error(`Ошибка is_blacklisted(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(`blacklist:${userId}`);
  }
  try {
    const row = one(conn.prepare("SELECT expires_at FROM blacklist WHERE user_id = ?"), sqlId(userId));
    if (!row) return false;
    return blacklistActive(row.expires_at);
  } catch (error) {
    logger.error(`Ошибка is_blacklisted(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(`blacklist:${userId}`);
  }
}

const RECENT_SQL: Record<string, string> = {
  application: `
    SELECT created_at FROM applications
    WHERE user_id = ? AND method != 'Увольнение'
    ORDER BY id DESC LIMIT 100
  `,
  resignation: `
    SELECT created_at FROM applications
    WHERE user_id = ? AND method = 'Увольнение'
    ORDER BY id DESC LIMIT 100
  `,
  staff: `
    SELECT created_at FROM staff_requests
    WHERE submitter_id = ?
    ORDER BY id DESC LIMIT 100
  `,
  pass: `
    SELECT created_at FROM passes
    WHERE user_id = ?
    ORDER BY id DESC LIMIT 100
  `,
};

export function countRecent(kind: string, userId: string, hours = 24): number {
  const sql = RECENT_SQL[kind];
  if (!sql) throw new Error(kind);
  let conn: DatabaseSync;
  try {
    conn = connect();
  } catch (error) {
    logger.error(`Ошибка count_recent(${kind}, ${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(kind);
  }
  let found: Row[];
  try {
    found = rowsOf(conn.prepare(sql), sqlId(userId));
  } catch (error) {
    logger.error(`Ошибка count_recent(${kind}, ${userId}): ${error instanceof Error ? error.message : String(error)}`);
    throw new DatabaseCheckError(kind);
  }
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  let total = 0;
  for (const row of found) {
    const moment = parseStoredTime(String(row.created_at ?? ""));
    if (moment && moment.getTime() >= cutoff) total += 1;
  }
  return total;
}

function mapPass(row: Row): PassRecord {
  return {
    id: Number(row.id),
    userId: asId(row.user_id),
    userName: String(row.user_name ?? ""),
    identity: String(row.identity ?? ""),
    purpose: String(row.purpose ?? ""),
    startsAt: String(row.starts_at ?? ""),
    endsAt: String(row.ends_at ?? ""),
    copyName: String(row.copy_name ?? ""),
    status: String(row.status ?? ""),
    reviewerId: row.reviewer_id == null ? "" : asId(row.reviewer_id),
    reviewerName: String(row.reviewer_name ?? ""),
    messageId: row.message_id == null ? "" : asId(row.message_id),
    approvedMessageId: row.approved_message_id == null ? "" : asId(row.approved_message_id),
    reason: String(row.reason ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export function addPass(input: {
  userId: string;
  userName: string;
  identity: string;
  purpose: string;
  startsAt: string;
  endsAt: string;
  copyName: string;
  messageId: string;
}): number {
  try {
    const stamp = nowIso();
    const info = connect().prepare(`
      INSERT INTO passes
        (user_id, user_name, identity, purpose, starts_at, ends_at, copy_name, status, message_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      sqlId(input.userId),
      input.userName,
      input.identity,
      input.purpose,
      input.startsAt,
      input.endsAt,
      input.copyName,
      sqlId(input.messageId),
      stamp,
      stamp,
    );
    return Number(info.lastInsertRowid);
  } catch (error) {
    logger.error(`Ошибка add_pass(${input.userId}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function deletePass(id: number): void {
  try {
    connect().prepare("DELETE FROM passes WHERE id = ?").run(id);
  } catch (error) {
    logger.error(`Ошибка delete_pass(${id}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function claimPass(messageId: string): PassRecord | null {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      UPDATE passes
      SET status = 'processing', updated_at = ?
      WHERE message_id = ? AND status = 'pending'
    `).run(nowIso(), sqlId(messageId));
    if (Number(info.changes) !== 1) {
      conn.exec("COMMIT");
      return null;
    }
    const row = one(conn.prepare("SELECT * FROM passes WHERE message_id = ?"), sqlId(messageId));
    conn.exec("COMMIT");
    return row ? mapPass(row) : null;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка claim_pass(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function updatePassStatus(id: number, status: string, reviewerId: string, reviewerName: string, reason = ""): void {
  try {
    const result=connect().prepare(`
      UPDATE passes
      SET status = ?, reviewer_id = ?, reviewer_name = ?, reason = ?, updated_at = ?
      WHERE id = ?
    `).run(status, reviewerId ? sqlId(reviewerId) : 0, reviewerName, reason, nowIso(), id);
    if (Number(result.changes)) securityEvent("decision",{kind:"pass",record:id,actor:reviewerId,status});
  } catch (error) {
    logger.error(`Ошибка update_pass_status(${id}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function setPassApprovedMessage(id: number, messageId: string): void {
  try {
    connect().prepare("UPDATE passes SET approved_message_id = ?, updated_at = ? WHERE id = ?").run(sqlId(messageId), nowIso(), id);
  } catch (error) {
    logger.error(`Ошибка set_pass_approved_message(${id}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getPassByMessageId(messageId: string): PassRecord | null {
  try {
    const row = one(connect().prepare("SELECT * FROM passes WHERE message_id = ?"), sqlId(messageId));
    return row ? mapPass(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_pass_by_message_id(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function reopenStuckClaims(maxAgeMinutes: number | null = 15): [number, number, number] {
  const cutoff = maxAgeMinutes == null ? null : Date.now() - maxAgeMinutes * 60 * 1000;
  const conn = connect();
  try {
    const appIds: number[] = [];
    for (const row of rowsOf(conn.prepare("SELECT id, updated_at FROM applications WHERE status = 'processing'"))) {
      const moment = parseStoredTime(row.updated_at == null ? null : String(row.updated_at));
      if (cutoff == null || moment == null || moment.getTime() <= cutoff) appIds.push(Number(row.id));
    }
    const requestIds: number[] = [];
    for (const row of rowsOf(conn.prepare("SELECT id, updated_at, created_at FROM staff_requests WHERE status = 'processing'"))) {
      const moment = parseStoredTime(row.updated_at == null ? null : String(row.updated_at))
        ?? parseStoredTime(row.created_at == null ? null : String(row.created_at));
      if (cutoff == null || moment == null || moment.getTime() <= cutoff) requestIds.push(Number(row.id));
    }
    const passIds: number[] = [];
    for (const row of rowsOf(conn.prepare("SELECT id, updated_at FROM passes WHERE status = 'processing'"))) {
      const moment = parseStoredTime(row.updated_at == null ? null : String(row.updated_at));
      if (cutoff == null || moment == null || moment.getTime() <= cutoff) passIds.push(Number(row.id));
    }
    const stamp = nowIso();
    const updateApp = conn.prepare("UPDATE applications SET status = 'pending', updated_at = ? WHERE id = ?");
    for (const id of appIds) updateApp.run(stamp, id);
    const updateRequest = conn.prepare("UPDATE staff_requests SET status = 'pending', updated_at = ? WHERE id = ?");
    for (const id of requestIds) updateRequest.run(stamp, id);
    const updatePass = conn.prepare("UPDATE passes SET status = 'pending', updated_at = ? WHERE id = ?");
    for (const id of passIds) updatePass.run(stamp, id);
    return [appIds.length, requestIds.length, passIds.length];
  } catch (error) {
    logger.error(`Ошибка reopen_stuck_claims: ${error instanceof Error ? error.message : String(error)}`);
    return [0, 0, 0];
  }
}

function mapBlacklist(row: Row): BlacklistRecord {
  return {
    userId: asId(row.user_id),
    nickname: String(row.nickname ?? ""),
    staticId: String(row.static_id ?? ""),
    reason: String(row.reason ?? ""),
    addedById: row.added_by_id == null ? "" : asId(row.added_by_id),
    addedByName: String(row.added_by_name ?? ""),
    createdAt: String(row.created_at ?? ""),
    expiresAt: row.expires_at == null || String(row.expires_at) === "" ? null : String(row.expires_at),
  };
}

export function listExpiredBlacklist(): BlacklistRecord[] {
  try {
    const found = rowsOf(connect().prepare(`
      SELECT * FROM blacklist
      WHERE expires_at IS NOT NULL AND expires_at != ''
    `));
    return found.filter((row) => !blacklistActive(row.expires_at)).map(mapBlacklist);
  } catch (error) {
    logger.error(`Ошибка list_expired_blacklist: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export function getBlacklist(): BlacklistRecord[] {
  try {
    return rowsOf(connect().prepare(`
      SELECT user_id, nickname, static_id, reason, added_by_name, created_at, expires_at
      FROM blacklist
      ORDER BY created_at DESC
    `)).map(mapBlacklist);
  } catch (error) {
    logger.error(`Ошибка get_blacklist: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export interface AuditInput {
  action: string;
  targetUserId: string;
  targetUserName: string;
  targetStaticId?: string;
  targetRank?: string;
  targetPosition?: string;
  method?: string;
  reason?: string;
  performedById: string;
  performedByName: string;
  issuedRoles?: string;
  removedRoles?: string;
}

export function addAuditRecord(input: AuditInput): boolean {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      INSERT INTO audit_records
        (action, target_user_id, target_user_name, target_static_id,
         target_rank, target_position, method, reason,
         performed_by_id, performed_by_name, issued_roles, removed_roles)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.action,
      sqlId(input.targetUserId),
      input.targetUserName,
      input.targetStaticId ?? "",
      input.targetRank ?? "",
      input.targetPosition ?? "",
      input.method ?? "",
      input.reason ?? "",
      input.performedById ? sqlId(input.performedById) : 0,
      input.performedByName,
      input.issuedRoles ?? "",
      input.removedRoles ?? "",
    );
    linkRecord(conn, "audit", Number(info.lastInsertRowid), input.targetUserId);
    conn.exec("COMMIT");
    securityEvent("personnel_decision", { actor:input.performedById, target:input.targetUserId, action:input.action, record:String(info.lastInsertRowid) });
    return true;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка add_audit_record: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function mapStaff(row: Row): StaffRequestRecord {
  return {
    id: Number(row.id),
    messageId: row.message_id == null ? "" : asId(row.message_id),
    targetId: row.target_id == null ? "" : asId(row.target_id),
    targetMention: String(row.target_mention ?? ""),
    action: String(row.action ?? ""),
    reason: String(row.reason ?? ""),
    oldRank: String(row.old_rank ?? ""),
    newRank: String(row.new_rank ?? ""),
    wantBl: asFlag(row.want_bl),
    blDuration: String(row.bl_duration ?? ""),
    status: String(row.status ?? ""),
    createdAt: String(row.created_at ?? ""),
    submitterId: row.submitter_id == null ? "" : asId(row.submitter_id),
    submitterMention: String(row.submitter_mention ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export interface StaffRequestInput {
  messageId: string;
  targetId: string;
  targetMention: string;
  action: string;
  reason: string;
  oldRank: string;
  newRank: string;
  wantBl: boolean | null;
  blDuration: string | null;
  submitterId?: string;
  submitterMention?: string;
}

export function addStaffRequest(input: StaffRequestInput): number {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      INSERT INTO staff_requests
        (message_id, target_id, target_mention, action, reason,
         old_rank, new_rank, want_bl, bl_duration, status,
         submitter_id, submitter_mention)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      sqlId(input.messageId),
      sqlId(input.targetId),
      input.targetMention,
      input.action,
      input.reason,
      input.oldRank,
      input.newRank || "",
      sqlFlag(Boolean(input.wantBl)),
      input.blDuration || "",
      input.submitterId ? sqlId(input.submitterId) : 0,
      input.submitterMention ?? "",
    );
    const id = Number(info.lastInsertRowid);
    linkRecord(conn, "request", id, input.targetId);
    conn.exec("COMMIT");
    return id;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка add_staff_request(${input.targetId}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function getStaffRequestByMessageId(messageId: string): StaffRequestRecord | null {
  try {
    const row = one(connect().prepare("SELECT * FROM staff_requests WHERE message_id = ?"), sqlId(messageId));
    return row ? mapStaff(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_staff_request_by_message_id(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function claimStaffRequest(messageId: string): StaffRequestRecord | null {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      UPDATE staff_requests
      SET status = 'processing', updated_at = ?
      WHERE message_id = ? AND status = 'pending'
    `).run(nowIso(), sqlId(messageId));
    if (Number(info.changes) !== 1) {
      conn.exec("COMMIT");
      return null;
    }
    const row = one(conn.prepare("SELECT * FROM staff_requests WHERE message_id = ?"), sqlId(messageId));
    conn.exec("COMMIT");
    return row ? mapStaff(row) : null;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка claim_staff_request(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function updateStaffRequestStatus(messageId: string, status: string, actor="system"): void {
  try {
    const result=connect().prepare("UPDATE staff_requests SET status = ?, updated_at = ? WHERE message_id = ?")
      .run(status, nowIso(), sqlId(messageId));
    if (Number(result.changes)) securityEvent("decision",{kind:"staff",record:messageId,actor:actor,status});
  } catch (error) {
    logger.error(`Ошибка update_staff_request_status(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface QuestionRecord {
  id: number;
  userId: string;
  question: string;
  kind: string;
  status: string;
  messageId: string;
  channelId: string;
  threadId: string;
  claimedBy: string;
  createdAt: string;
}

function mapQuestion(row: Row): QuestionRecord {
  return {
    id: Number(row.id ?? 0),
    userId: asId(row.user_id),
    question: String(row.question ?? ""),
    kind: String(row.kind ?? "cpps") || "cpps",
    status: String(row.status ?? ""),
    messageId: asId(row.message_id),
    channelId: asId(row.channel_id),
    threadId: asId(row.thread_id),
    claimedBy: asId(row.claimed_by),
    createdAt: String(row.created_at ?? ""),
  };
}

export function addQuestion(input: { userId: string; question: string; kind: string; channelId: string }): number {
  try {
    const info = connect().prepare(`
      INSERT INTO questions (user_id, question, kind, status, message_id, channel_id, created_at)
      VALUES (?, ?, ?, 'open', NULL, ?, ?)
    `).run(sqlId(input.userId), input.question, input.kind, sqlId(input.channelId), nowIso());
    return Number(info.lastInsertRowid);
  } catch (error) {
    logger.error(`Ошибка add_question(${input.userId}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function setQuestionMessage(id: number, messageId: string): boolean {
  try {
    const info = connect().prepare("UPDATE questions SET message_id = ? WHERE id = ? AND status = 'open'").run(sqlId(messageId), id);
    return Number(info.changes) === 1;
  } catch (error) {
    logger.error(`Ошибка set_question_message(${id}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function deleteQuestion(id: number): void {
  try {
    connect().prepare("DELETE FROM questions WHERE id = ?").run(id);
  } catch (error) {
    logger.error(`Ошибка delete_question(${id}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getActiveQuestion(userId: string): QuestionRecord | null {
  try {
    const row = one(connect().prepare(`
      SELECT * FROM questions
      WHERE user_id = ? AND status IN ('open', 'claimed')
      ORDER BY id DESC
      LIMIT 1
    `), sqlId(userId));
    return row ? mapQuestion(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_active_question(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function getQuestionByMessageId(messageId: string): QuestionRecord | null {
  try {
    const row = one(connect().prepare("SELECT * FROM questions WHERE message_id = ?"), sqlId(messageId));
    return row ? mapQuestion(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_question_by_message_id(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function getQuestionById(id: number): QuestionRecord | null {
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const row = one(connect().prepare("SELECT * FROM questions WHERE id = ?"), id);
    return row ? mapQuestion(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_question_by_id(${id}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function getQuestionByThreadId(threadId: string): QuestionRecord | null {
  if (!threadId) return null;
  try {
    const row = one(connect().prepare("SELECT * FROM questions WHERE thread_id = ?"), sqlId(threadId));
    return row ? mapQuestion(row) : null;
  } catch (error) {
    logger.error(`Ошибка get_question_by_thread_id(${threadId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function claimQuestion(messageId: string, claimedBy: string, threadId: string): QuestionRecord | null {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const info = conn.prepare(`
      UPDATE questions
      SET status = 'claimed', claimed_by = ?, thread_id = ?
      WHERE message_id = ? AND status = 'open'
    `).run(sqlId(claimedBy), sqlId(threadId), sqlId(messageId));
    if (Number(info.changes) !== 1) {
      conn.exec("COMMIT");
      return null;
    }
    const row = one(conn.prepare("SELECT * FROM questions WHERE message_id = ?"), sqlId(messageId));
    conn.exec("COMMIT");
    return row ? mapQuestion(row) : null;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка claim_question(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function closeQuestion(id: number): boolean {
  try {
    const info = connect().prepare(`
      UPDATE questions
      SET status = 'closed', closed_at = ?
      WHERE id = ? AND status = 'claimed'
    `).run(nowIso(), id);
    return Number(info.changes) === 1;
  } catch (error) {
    logger.error(`Ошибка close_question(${id}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function consumeStaffBlacklist(messageId: string): StaffRequestRecord | null {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const row = one(conn.prepare(`
      SELECT * FROM staff_requests
      WHERE message_id = ? AND status = 'approved' AND want_bl = 1
    `), sqlId(messageId));
    if (!row) {
      conn.exec("ROLLBACK");
      return null;
    }
    const info = conn.prepare(`
      UPDATE staff_requests
      SET want_bl = 0, updated_at = ?
      WHERE message_id = ? AND status = 'approved' AND want_bl = 1
    `).run(nowIso(), sqlId(messageId));
    if (Number(info.changes) !== 1) {
      conn.exec("ROLLBACK");
      return null;
    }
    conn.exec("COMMIT");
    return mapStaff(row);
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка consume_staff_blacklist(${messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function listShotHashes(): string[] {
  try {
    return rowsOf(connect().prepare("SELECT image_hash FROM report_shots")).map((row) => String(row.image_hash ?? ""));
  } catch (error) {
    logger.error(`Ошибка list_shot_hashes: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export function storeReport(input: {
  messageId: string;
  userId: string;
  kind: ReportKind;
  hashes: string[];
  rejected: number;
  points?: number;
}): { status: "saved"; saved: string[]; duplicates: string[] } | { status: "duplicate-message" } | { status: "error" } {
  const conn = connect();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const existing = one(conn.prepare("SELECT 1 AS found FROM reports WHERE message_id = ?"), sqlId(input.messageId));
    if (existing) {
      conn.exec("COMMIT");
      return { status: "duplicate-message" };
    }
    const saved: string[] = [];
    const duplicates: string[] = [];
    const createdAt = nowIso();
    for (const hash of input.hashes) {
      const taken = one(conn.prepare("SELECT 1 AS found FROM report_shots WHERE image_hash = ?"), hash);
      if (taken) {
        duplicates.push(hash);
        continue;
      }
      conn.prepare(`
        INSERT INTO report_shots (message_id, user_id, kind, image_hash, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(sqlId(input.messageId), sqlId(input.userId), input.kind, hash, createdAt);
      saved.push(hash);
    }
    if (input.points !== undefined && duplicates.length) {
      conn.exec("ROLLBACK");
      return { status: "saved", saved: [], duplicates };
    }
    conn.prepare(`
      INSERT INTO reports (message_id, user_id, kind, accepted, rejected, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(sqlId(input.messageId), sqlId(input.userId), input.kind, input.points ?? saved.length, input.rejected + duplicates.length, createdAt);
    conn.exec("COMMIT");
    return { status: "saved", saved, duplicates };
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    logger.error(`Ошибка store_report(${input.messageId}): ${error instanceof Error ? error.message : String(error)}`);
    return { status: "error" };
  }
}

export function countShotsInRange(kind: ReportKind, since: string, until: string | null): number {
  try {
    const row = until
      ? one(connect().prepare(`
        SELECT SUM(accepted) AS total FROM reports
        WHERE kind = ? AND created_at >= ? AND created_at < ?
      `), kind, since, until)
      : one(connect().prepare(`
        SELECT SUM(accepted) AS total FROM reports
        WHERE kind = ? AND created_at >= ?
      `), kind, since);
    return Number(row?.total ?? 0);
  } catch (error) {
    logger.error(`Ошибка count_shots_in_range(${kind}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function nextReportWeekNumber(): number {
  try {
    const row = one(connect().prepare("SELECT COUNT(*) AS total FROM report_week_posts"));
    return Number(row?.total ?? 0) + 1;
  } catch (error) {
    logger.error(`Ошибка next_report_week: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export function weekSummaryPosted(weekStart: string): boolean {
  try {
    return one(connect().prepare("SELECT 1 AS found FROM report_week_posts WHERE week_start = ?"), weekStart) != null;
  } catch (error) {
    logger.error(`Ошибка week_summary_posted: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}

export function weekChannelPosted(weekStart: string, channelId: string): boolean {
  return one(connect().prepare(
    "SELECT 1 AS found FROM report_week_channels WHERE week_start = ? AND channel_id = ?",
  ), weekStart, channelId) != null;
}

export function saveWeekChannel(weekStart: string, channelId: string): void {
  connect().prepare(
    "INSERT OR IGNORE INTO report_week_channels (week_start, channel_id) VALUES (?, ?)",
  ).run(weekStart, channelId);
}

export function saveWeekSummary(weekStart: string, weekNumber: number, vvk: number, supplies: number): boolean {
  try {
    const info = connect().prepare(`
      INSERT INTO report_week_posts (week_start, week_number, vvk, supplies, posted_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(weekStart, weekNumber, vvk, supplies, nowIso());
    return Number(info.changes) === 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE") || message.includes("constraint")) return false;
    logger.error(`Ошибка save_week_summary: ${message}`);
    return false;
  }
}

export function countShots(userId: string, kind: ReportKind, since: string | null): number {
  try {
    const row = since
      ? one(connect().prepare(`
        SELECT SUM(accepted) AS total FROM reports
        WHERE user_id = ? AND kind = ? AND created_at >= ?
      `), sqlId(userId), kind, since)
      : one(connect().prepare(`
        SELECT SUM(accepted) AS total FROM reports
        WHERE user_id = ? AND kind = ?
      `), sqlId(userId), kind);
    return Number(row?.total ?? 0);
  } catch (error) {
    logger.error(`Ошибка count_shots(${userId}): ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

export function grantAchievement(userId: string, code: string, reward: number): boolean {
  try {
    const info = connect().prepare(`
      INSERT INTO report_achievements (user_id, code, reward, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sqlId(userId), code, reward, nowIso());
    return Number(info.changes) === 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE") || message.includes("constraint")) return false;
    logger.error(`Ошибка grant_achievement(${userId}, ${code}): ${message}`);
    return false;
  }
}

export interface DepartmentApplication {
  id: string;
  userId: string;
  destination: string;
  reason: string;
  messageId: string | null;
  status: string;
}

export function createDepartmentApplication(id: string, userId: string, destination: string, reason: string): boolean {
  const result = connect().prepare(`
    INSERT INTO department_applications (id, user_id, destination, reason) VALUES (?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(id, userId, destination, reason);
  return Number(result.changes) === 1;
}

export function bindDepartmentApplication(id: string, messageId: string): void {
  connect().prepare("UPDATE department_applications SET message_id = ? WHERE id = ?").run(messageId, id);
}

export function getDepartmentApplication(id: string): DepartmentApplication | null {
  const row = one(connect().prepare("SELECT * FROM department_applications WHERE id = ?"), id);
  return row ? {
    id,
    userId: String(row.user_id),
    destination: String(row.destination),
    reason: String(row.reason),
    messageId: row.message_id == null ? null : String(row.message_id),
    status: String(row.status),
  } : null;
}

export function finishDepartmentApplication(id: string, status: "approved" | "rejected" | "cancelled", reviewerId: string): void {
  const result=connect().prepare(`
    UPDATE department_applications SET status = ?, reviewer_id = ? WHERE id = ? AND status = 'pending'
  `).run(status, reviewerId, id);
  if (Number(result.changes)) securityEvent("decision",{kind:"department",record:id,actor:reviewerId,status});
}

export type FormKind = "stock" | "audit" | "ic" | "ooc" | "timeOff" | "plates" | "ticket";
export interface ServiceForm {
  id: string;
  kind: FormKind;
  author: string;
  created: number;
  state: "pending" | "approved" | "rejected" | "scheduled" | "active" | "finished";
  body: string;
  roles: string[];
  users: string[];
  items?: string;
  start?: number;
  end?: number;
  nickname?: string | null;
  leaveNick?: string;
  hadRole?: boolean;
  reviewer?: string;
  auditId?: string;
  issuedAt?: number;
  cooldownResetAt?: number;
  ticketInfo?: { name: string; number: string; rank: string; days: number };
  ticketIssuer?: string;
}

export function storeServiceForm(form: ServiceForm): void {
  connect().prepare(`INSERT INTO service_forms(id,kind,author,created,state,data) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data`)
    .run(form.id, form.kind, form.author, form.created, form.state, JSON.stringify(form));
}

export function serviceForm(id: string): ServiceForm | null {
  const row = one(connect().prepare("SELECT data FROM service_forms WHERE id=?"), id);
  return row ? JSON.parse(String(row.data)) : null;
}

export function liveLeaves(): ServiceForm[] {
  return rowsOf(connect().prepare("SELECT data FROM service_forms WHERE state IN ('active','scheduled') ORDER BY created"))
    .map(row => JSON.parse(String(row.data)));
}

export function latestForm(author: string, kind: FormKind): ServiceForm | null {
  const row = one(connect().prepare("SELECT data FROM service_forms WHERE author=? AND kind=? ORDER BY created DESC LIMIT 1"), author, kind);
  return row ? JSON.parse(String(row.data)) : null;
}

export interface Transfer {
  userId: string;
  source: string;
  destination: string;
  name: string;
  certificateNumber: string;
  rank: string;
  recipientIds: string[];
  outgoing?: string;
  incoming?: string;
  rejectedBy?: string;
  state: "pending" | "approved" | "rejected" | "obsolete";
}

export function getTransfer(messageId: string): Transfer | null {
  const row = one(connect().prepare("SELECT data FROM department_transfers WHERE message_id=?"),messageId);
  return row ? JSON.parse(String(row.data)) : null;
}

export function pendingTransfer(userId: string): string | null {
  const row = one(connect().prepare("SELECT message_id FROM department_transfers WHERE applicant=? AND state='pending'"),userId);
  return row ? String(row.message_id) : null;
}

export function saveTransfer(messageId: string, transfer: Transfer) {
  connect().prepare(`INSERT INTO department_transfers(message_id,applicant,state,data) VALUES(?,?,?,?)
    ON CONFLICT(message_id) DO UPDATE SET state=excluded.state,data=excluded.data
    WHERE department_transfers.state='pending'`).run(messageId,transfer.userId,transfer.state,JSON.stringify(transfer));
}

export function lastStockIssue(author: string): number {
  const row = one(connect().prepare(`
    SELECT MAX(COALESCE(json_extract(data, '$.issuedAt'), created)) AS issued
    FROM service_forms
    WHERE author=? AND kind IN ('stock','audit') AND state='approved'
      AND json_extract(data, '$.cooldownResetAt') IS NULL
  `), author);
  return Number(row?.issued ?? 0);
}

export function lastNatoIssue(author: string): number {
  const rows = rowsOf(connect().prepare(`SELECT data FROM service_forms
    WHERE author=? AND kind IN ('audit','stock') AND state='approved'`), author);
  let latest = 0;
  for (const row of rows) {
    const form: ServiceForm = JSON.parse(String(row.data));
    if (/натик/iu.test(form.items ?? form.body)) latest = Math.max(latest, form.issuedAt ?? form.created);
  }
  return latest;
}

export function dbVersion() {
  return Number(one(connect().prepare("PRAGMA data_version"))?.data_version);
}
export function beginOperation(id:string,kind:"stock"|"ticket"|"transfer"|"application",target:string,actor:string) {
  const result=connect().prepare("INSERT OR IGNORE INTO external_ops(id,kind,target,actor,started) VALUES(?,?,?,?,?)")
    .run(id,kind,target,actor,Date.now());
  if (!Number(result.changes)) return false;
  securityEvent("operation_started",{id,kind,target,actor});
  return true;
}
export function operationSent(id:string,external:string) {
  connect().prepare("UPDATE external_ops SET external_id=? WHERE id=? AND done IS NULL").run(external,id);
  securityEvent("operation_sent",{id,external});
}
export function completeOperation(id:string) {
  const result=connect().prepare("UPDATE external_ops SET done=? WHERE id=? AND done IS NULL").run(Date.now(),id);
  if (Number(result.changes)) securityEvent("operation_done",{id});
}
export function outstanding(age:number) {
  return rowsOf(connect().prepare("SELECT * FROM external_ops WHERE done IS NULL AND started<=?"),Date.now()-age);
}
export function reconcileOperations() {
  let recovered=0;
  for (const op of outstanding(0)) {
    const id=String(op.id);
    if (!op.external_id) continue;
    const record=id.slice(id.indexOf(":")+1);
    if (op.kind==="stock" || op.kind==="ticket") {
      const form=serviceForm(record);
      if (form && form.kind===op.kind && form.author===op.target && !form.auditId &&
          (form.kind==="stock" ? form.state==="pending" : form.state==="approved" && form.reviewer===op.actor)) {
        form.auditId=String(op.external_id);
        form.issuedAt=Number(op.started);
        form.state="approved";
        form.reviewer=String(op.actor);
        storeServiceForm(form);
        securityEvent("receipt_recovered",{id,record:form.auditId});
      }
    }
    const confirmed=op.kind==="transfer" ? getTransfer(record)?.state==="approved"
      : op.kind==="application" ? getDepartmentApplication(record)?.status==="approved"
      : serviceForm(record)?.auditId===op.external_id;
    if (confirmed) {completeOperation(id);recovered++;}
  }
  return recovered;
}

export function operationPending(id:string) {
  return !!one(connect().prepare("SELECT 1 FROM external_ops WHERE id=? AND done IS NULL"),id);
}

export function operationFailed(id:string,error:unknown) {
  const status=Number((error as {status?:number}|null)?.status);
  if ([400,401,403,404,413].includes(status)) {
    const deleted=connect().prepare("DELETE FROM external_ops WHERE id=? AND external_id IS NULL AND done IS NULL").run(id);
    if (Number(deleted.changes)) {
      securityEvent("operation_refused",{id,status});
      return;
    }
  }
  securityEvent("operation_uncertain",{id});
}
