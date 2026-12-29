export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export function parseStoredTime(value: string | null | undefined): Date | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text)) {
    return new Date(`${text.replace(" ", "T")}Z`);
  }
  const aware = /(?:Z|[+-]\d{2}:\d{2})$/.test(text);
  if (!aware && text.includes("T")) {
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
    if (!match) return null;
    return new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function localDateStamp(date = new Date()): string {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}.${month}.${date.getFullYear()}`;
}

export const MSK = 3 * 60 * 60 * 1000;

export function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

function mskWall(now: Date): Date {
  return new Date(now.getTime() + MSK);
}

export function mskStartOfDay(now = new Date()): Date {
  const wall = mskWall(now);
  wall.setUTCHours(0, 0, 0, 0);
  return new Date(wall.getTime() - MSK);
}

export function mskStartOfWeek(now = new Date()): Date {
  const wall = mskWall(now);
  const shift = wall.getUTCDay() === 0 ? 6 : wall.getUTCDay() - 1;
  wall.setUTCDate(wall.getUTCDate() - shift);
  wall.setUTCHours(0, 0, 0, 0);
  return new Date(wall.getTime() - MSK);
}

export function mskStartOfMonth(now = new Date()): Date {
  const wall = mskWall(now);
  wall.setUTCDate(1);
  wall.setUTCHours(0, 0, 0, 0);
  return new Date(wall.getTime() - MSK);
}

export function weekCloseWindow(now = new Date()): Date | null {
  const wall = mskWall(now);
  const day = wall.getUTCDay();
  const hour = wall.getUTCHours();
  if (day === 0 && hour >= 23) return mskStartOfWeek(now);
  if (day === 1 && hour < 12) return new Date(mskStartOfWeek(now).getTime() - 7 * 24 * 60 * 60 * 1000);
  return null;
}

export function promotionCooldownDeadline(lastPromo: Date, rank: string, ranks: string[], now = new Date()): Date | null {
  const lowest = ranks[0]?.trim().toLocaleLowerCase("ru") ?? "";
  if (lowest && rank.trim().toLocaleLowerCase("ru") === lowest) return null;
  const lastMsk = new Date(lastPromo.getTime() + MSK);
  const nowMsk = new Date(now.getTime() + MSK);
  const midnight = new Date(lastMsk);
  midnight.setUTCDate(midnight.getUTCDate() + 1);
  midnight.setUTCHours(0, 0, 0, 0);
  if (nowMsk.getTime() >= midnight.getTime()) return null;
  return new Date(midnight.getTime() - MSK);
}
