export function isWithinReuseGrace(consumedAt: number | null, now: number, reuseGraceTTL: number): boolean {
  return consumedAt !== null
    && Number.isSafeInteger(consumedAt)
    && consumedAt <= now
    && now - consumedAt < reuseGraceTTL;
}

export function isTokenExpired(expiresAt: string, now: number): boolean {
  const expiration = new Date(expiresAt).getTime();
  return !Number.isFinite(expiration) || expiration <= now;
}
