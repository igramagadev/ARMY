const locks = new Map<string, { locked: boolean; queue: Array<() => void> }>();
const cooldowns = new Map<string, number>();

function prune(): void {
  const now = performance.now();
  for (const [key, seen] of cooldowns) {
    if (now - seen > 3_600_000) cooldowns.delete(key);
  }
  if (locks.size > 500) {
    for (const [key, lock] of locks) {
      if (!lock.locked && lock.queue.length === 0) locks.delete(key);
    }
  }
}

function getLock(key: string): { locked: boolean; queue: Array<() => void> } {
  prune();
  let lock = locks.get(key);
  if (!lock) {
    lock = { locked: false, queue: [] };
    locks.set(key, lock);
  }
  return lock;
}

export async function tryLock(key: string, timeoutMs = 50): Promise<(() => void) | null> {
  const lock = getLock(key);
  if (!lock.locked) {
    lock.locked = true;
    return () => release(key, lock);
  }
  const acquired = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      const index = lock.queue.indexOf(grant);
      if (index >= 0) lock.queue.splice(index, 1);
      resolve(false);
    }, timeoutMs);
    const grant = () => {
      clearTimeout(timer);
      resolve(true);
    };
    lock.queue.push(grant);
  });
  if (!acquired) return null;
  return () => release(key, lock);
}

function release(key: string, lock: { locked: boolean; queue: Array<() => void> }): void {
  const next = lock.queue.shift();
  if (next) {
    next();
    return;
  }
  lock.locked = false;
  if (locks.get(key) === lock && !lock.locked) locks.delete(key);
}

export function checkCooldown(userId: string, action: string, cooldownSeconds: number): number | null {
  prune();
  const now = performance.now();
  const key = `${userId}:${action}`;
  const last = cooldowns.get(key) ?? -Infinity;
  const remainingMs = cooldownSeconds * 1000 - (now - last);
  if (remainingMs > 0) return remainingMs / 1000;
  cooldowns.set(key, now);
  return null;
}
