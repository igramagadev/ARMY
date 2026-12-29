export function asId(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("Идентификатор не помещается в число JavaScript");
    }
    return String(value);
  }
  if (value == null) return "";
  return String(value);
}

export function sqlId(value: string | bigint): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

export function sqlFlag(value: boolean): number {
  return value ? 1 : 0;
}

export function asFlag(value: unknown): boolean {
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return Boolean(value);
}
