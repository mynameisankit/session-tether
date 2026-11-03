import type { Knex } from 'knex';
import type { PruneResult } from '../../type.js';

// Bound each statement's parameters for SQLite installations with lower limits.
const CLEANUP_BATCH_SIZE = 500;

function familyTokens(tx: Knex.Transaction) {
  return tx('refresh_tokens as t')
    .select('t.token_hash')
    .where('t.family_id', tx.ref('f.token_hash'));
}

function expiredFamily(tx: Knex.Transaction, expiredBefore: string) {
  return (query: Knex.QueryBuilder) => query
    .whereNull('f.revoked_at')
    // Empty families have no timestamp from which retention can be measured.
    .whereExists(familyTokens(tx))
    .whereNotExists(familyTokens(tx).where('t.expiresAt', '>', expiredBefore));
}

export async function findPrunableFamilyIds(tx: Knex.Transaction, inactiveBefore: number): Promise<string[]> {
  const expiredBefore = new Date(inactiveBefore).toISOString();
  const families = await tx('session_families as f')
    .select<{ token_hash: string }[]>('f.token_hash')
    .where(query => query
      .where('f.revoked_at', '<=', inactiveBefore)
      .orWhere(expiredFamily(tx, expiredBefore)));

  return families.map(family => family.token_hash);
}

async function deleteFamilyBatch(tx: Knex.Transaction, familyIds: readonly string[]): Promise<PruneResult> {
  const deletedTokens = await tx('refresh_tokens').whereIn('family_id', familyIds).delete();
  const deletedFamilies = await tx('session_families').whereIn('token_hash', familyIds).delete();
  return { deletedFamilies, deletedTokens };
}

export function deleteSessionFamiliesInBatches(tx: Knex.Transaction, familyIds: readonly string[]): Promise<PruneResult> {
  const batches = Array.from(
    { length: Math.ceil(familyIds.length / CLEANUP_BATCH_SIZE) },
    (_, index) => familyIds.slice(index * CLEANUP_BATCH_SIZE, (index + 1) * CLEANUP_BATCH_SIZE),
  );

  // Process batches sequentially on the transaction's connection.
  return batches.reduce(async (pendingTotals, batch) => {
    const totals = await pendingTotals;
    const deleted = await deleteFamilyBatch(tx, batch);
    return {
      deletedFamilies: totals.deletedFamilies + deleted.deletedFamilies,
      deletedTokens: totals.deletedTokens + deleted.deletedTokens,
    };
  }, Promise.resolve({ deletedFamilies: 0, deletedTokens: 0 }));
}
