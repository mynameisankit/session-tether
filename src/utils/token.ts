import { randomBytes, createHash } from 'node:crypto';

/** Create a token from 32 random bytes, encoded as URL-safe base64. */
export const createToken = (): string => randomBytes(32).toString('base64url');

/** Hash a token before saving it. Use hashPassword for passwords. */
export const hashToken = (value: string): string => createHash('sha256').update(value).digest('hex');
