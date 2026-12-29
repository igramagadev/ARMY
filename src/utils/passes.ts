const STAMP = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/;

export function parsePassStamp(value: string): Date | null {
  const match = STAMP.exec(value.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || hour > 23 || minute > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

export function permitLines(identity: string, purpose: string, starts: string, ends: string): [string, string] {
  return [identity, `${purpose} с ${starts} по ${ends}`];
}
