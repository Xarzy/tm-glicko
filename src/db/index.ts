import { createClient, type Transaction } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { inArray, isNotNull, isNull, asc, sql, eq, and, or, gt, gte, lte } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { retryDatabaseCall } from './retry';
import * as schema from './schema';
import {
  cotdDaysTable,
  playerRatingStateTable,
  challengeLeaderboardsTable,
  dailyUpdateRunsTable,
  playerDisplayNamesTable,
  playerRatingHistoryTable,
  type RatingMode,
  type SelectPlayerRatingState,
  type SelectDailyUpdateRun,
  type InsertCotdDay,
  type SelectCotdDay,
  type InsertChallengeLeaderboard,
  type InsertPlayerRatingHistory,
  MIN_RANKED_COTDS,
  COTD_DIVISION_SIZE,
} from './schema.ts';

export const LEADERBOARD_CONFIDENCE_MULTIPLIER = 0.5;

export function leaderboardScore(rating: number, rd: number): number {
  return rating - rd * LEADERBOARD_CONFIDENCE_MULTIPLIER;
}

const libsqlUrl = process.env.LIBSQL_URL;
if (libsqlUrl && !/^(libsql|https?):\/\//i.test(libsqlUrl)) {
  throw new Error('LIBSQL_URL must use the libsql://, https://, or http:// protocol.');
}
const dbUrl = libsqlUrl || `file:${(process.env.DB_FILE_NAME || 'local.db').replace(/^file:/, '')}`;
const authToken = process.env.LIBSQL_AUTH_TOKEN || process.env.LIBSQL_TOKEN;
const client = createClient({
  url: dbUrl,
  ...(authToken ? { authToken } : {}),
});

const retryableClientMethods = new Set([
  'execute',
  'batch',
  'migrate',
  'executeMultiple',
  'sync',
  'commit',
  'rollback',
]);

function withDatabaseRetries<T extends object>(target: T, operationPrefix: string): T {
  return new Proxy(target, {
    get(clientTarget, property) {
      const method = Reflect.get(clientTarget, property, clientTarget);
      if (typeof method !== 'function') return method;

      const operationName = `${operationPrefix}.${String(property)}`;
      if (property === 'transaction') {
        return (...args: unknown[]) =>
          retryDatabaseCall(operationName, async () => {
            const transaction = await Reflect.apply(method, clientTarget, args) as Transaction;
            return withDatabaseRetries(transaction, 'transaction');
          });
      }

      if (retryableClientMethods.has(String(property))) {
        return (...args: unknown[]) =>
          retryDatabaseCall(operationName, () => Reflect.apply(method, clientTarget, args));
      }

      return method.bind(clientTarget);
    },
  });
}

const retryingClient = withDatabaseRetries(client, 'client');

if (!libsqlUrl) {
  await retryingClient.execute('PRAGMA journal_mode = WAL;');
}

export const db = drizzle(retryingClient, { schema });
const CHUNK_SIZE = 1000;

function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const DEFAULT_STATE: Omit<SelectPlayerRatingState, 'accountId' | 'mode' | 'updatedAt'> = {
  rating: 1500,
  rd: 350,
  vol: 0.06,
  matchCount: 0,
  peakRating: 1500,
  previousRating: null,
  lastProcessedCupId: null,
  lastRatedAt: null,
  lastFetchedAt: null,
};

export async function getPlayerRatingState(
  accountId: string,
  mode: RatingMode
): Promise<SelectPlayerRatingState> {
  try {
    const result = await db.query.playerRatingStateTable.findFirst({
      where: and(eq(playerRatingStateTable.accountId, accountId), eq(playerRatingStateTable.mode, mode)),
    });
    if (result) return result;
    return { accountId, mode, ...DEFAULT_STATE, updatedAt: new Date() };
  } catch (error) {
    console.error(error);
    return { accountId, mode, ...DEFAULT_STATE, updatedAt: new Date() };
  }
}

export async function getPlayerRatingStateIfExists(
  accountId: string,
  mode: RatingMode,
): Promise<SelectPlayerRatingState | undefined> {
  return db.query.playerRatingStateTable.findFirst({
    where: and(eq(playerRatingStateTable.accountId, accountId), eq(playerRatingStateTable.mode, mode)),
  });
}

export async function getEligiblePeakRating(accountId: string, mode: RatingMode): Promise<number | null> {
  const result = await db.get<{ peakRating: number | null }>(sql`
    WITH eligible_history AS (
      SELECT
        ${playerRatingHistoryTable.rating} AS rating,
        row_number() OVER (
          ORDER BY ${playerRatingHistoryTable.cotdDate} ASC, ${playerRatingHistoryTable.id} ASC
        ) AS completed_cotds
      FROM ${playerRatingHistoryTable}
      WHERE ${playerRatingHistoryTable.accountId} = ${accountId}
        AND ${playerRatingHistoryTable.mode} = ${mode}
        AND ${playerRatingHistoryTable.isFlagged} = 0
    )
    SELECT max(rating) AS peakRating
    FROM eligible_history
    WHERE completed_cotds >= ${MIN_RANKED_COTDS}
  `);

  return result?.peakRating ?? null;
}

export async function upsertPlayerRatingState(
  accountId: string,
  mode: RatingMode,
  state: Omit<SelectPlayerRatingState, 'accountId' | 'mode' | 'updatedAt'>
): Promise<SelectPlayerRatingState | undefined> {
  try {
    const result = await db.insert(playerRatingStateTable)
      .values({ accountId, mode, ...state, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [playerRatingStateTable.accountId, playerRatingStateTable.mode],
        set: { ...state, updatedAt: new Date() },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error(error);
    return undefined;
  }
}

export async function getRatingRank(
  mode: RatingMode,
  accountId: string,
  rating: number,
): Promise<{ rank: number; total: number }> {
  try {
    const result = await db.get<{ ahead: number; total: number }>(sql`SELECT
      (
        SELECT count(*)
        FROM ${playerRatingStateTable}
        WHERE ${playerRatingStateTable.mode} = ${mode}
          AND ${playerRatingStateTable.lastProcessedCupId} IS NOT NULL
          AND ${playerRatingStateTable.matchCount} >= ${MIN_RANKED_COTDS}
          AND (
            ${playerRatingStateTable.rating} > ${rating}
            OR (
              ${playerRatingStateTable.rating} = ${rating}
              AND ${playerRatingStateTable.accountId} < ${accountId}
            )
          )
      ) AS ahead,
      (
        SELECT count(*)
        FROM ${playerRatingStateTable}
        WHERE ${playerRatingStateTable.mode} = ${mode}
          AND ${playerRatingStateTable.lastProcessedCupId} IS NOT NULL
          AND ${playerRatingStateTable.matchCount} >= ${MIN_RANKED_COTDS}
      ) AS total
    `);

    return {
      rank: (result?.ahead ?? 0) + 1,
      total: result?.total ?? 0,
    };
  } catch (error) {
    console.error(error);
    return { rank: 0, total: 0 };
  }
}

export async function getPlayerRatingStateByRank(
  mode: RatingMode,
  rank: number
): Promise<{ state: SelectPlayerRatingState; total: number } | null> {
  try {
    const totalResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(playerRatingStateTable)
      .where(and(
        eq(playerRatingStateTable.mode, mode),
        isNotNull(playerRatingStateTable.lastProcessedCupId),
        gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
      ));

    const total = totalResult[0]?.count ?? 0;
    if (rank < 1 || rank > total) return null;

    const row = await db.query.playerRatingStateTable.findFirst({
      where: and(
        eq(playerRatingStateTable.mode, mode),
        isNotNull(playerRatingStateTable.lastProcessedCupId),
        gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
      ),
      orderBy: [
        sql`${playerRatingStateTable.rating} DESC`,
        asc(playerRatingStateTable.accountId),
      ],
      offset: rank - 1,
    });

    if (!row) return null;
    return { state: row, total };
  } catch (error) {
    console.error('[getPlayerRatingStateByRank] error:', error);
    return null;
  }
}

export async function getEligibleRatingPlayerCount(mode: RatingMode = 'qualifying'): Promise<number> {
  const result = await db
    .select({ count: sql<number>`count(*)` })
    .from(playerRatingStateTable)
    .where(and(
      eq(playerRatingStateTable.mode, mode),
      isNotNull(playerRatingStateTable.lastProcessedCupId),
      gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
    ));
  return result[0]?.count ?? 0;
}

export async function getPlayerRatingStatesByRankRange(
  mode: RatingMode,
  from: number,
  limit: number,
): Promise<{ states: SelectPlayerRatingState[]; total: number }> {
  if (!Number.isInteger(from) || from < 1 || !Number.isInteger(limit) || limit < 1) {
    throw new Error('Rank range must use positive integer start and limit values.');
  }

  const eligibleStates = and(
    eq(playerRatingStateTable.mode, mode),
    isNotNull(playerRatingStateTable.lastProcessedCupId),
    gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
  );
  const rows = await db
    .select({
      accountId: playerRatingStateTable.accountId,
      mode: playerRatingStateTable.mode,
      rating: playerRatingStateTable.rating,
      rd: playerRatingStateTable.rd,
      vol: playerRatingStateTable.vol,
      matchCount: playerRatingStateTable.matchCount,
      peakRating: playerRatingStateTable.peakRating,
      previousRating: playerRatingStateTable.previousRating,
      lastProcessedCupId: playerRatingStateTable.lastProcessedCupId,
      lastRatedAt: playerRatingStateTable.lastRatedAt,
      lastFetchedAt: playerRatingStateTable.lastFetchedAt,
      updatedAt: playerRatingStateTable.updatedAt,
      total: sql<number>`(
        SELECT count(*)
        FROM ${playerRatingStateTable}
        WHERE ${eligibleStates}
      )`,
    })
    .from(playerRatingStateTable)
    .where(eligibleStates)
    .orderBy(
      sql`${playerRatingStateTable.rating} DESC`,
      asc(playerRatingStateTable.accountId),
    )
    .limit(limit)
    .offset(from - 1);

  return {
    states: rows.map(({ total: _total, ...state }) => state),
    total: rows.length > 0 ? rows[0]!.total : 0,
  };
}

export async function getRecentCotdDivisionSamples(cupLimit = 30): Promise<
  { rating: number; rank: number; fieldSize: number }[]
> {
  if (!Number.isInteger(cupLimit) || cupLimit < 1) {
    throw new Error('COTD history limit must be a positive integer.');
  }

  const cups = await db
    .select({
      cupId: cotdDaysTable.cupId,
      fieldSize: cotdDaysTable.cardinal,
    })
    .from(cotdDaysTable)
    .where(and(isNotNull(cotdDaysTable.cardinal), gt(cotdDaysTable.cardinal, 0), isNotNull(cotdDaysTable.processedAt)))
    .orderBy(sql`${cotdDaysTable.startDate} DESC`)
    .limit(cupLimit);

  if (cups.length === 0) return [];

  const fieldSizeByCup = new Map(cups.map(cup => [cup.cupId, cup.fieldSize!]));
  const historyRows = await db
    .select({
      cupId: playerRatingHistoryTable.cupId,
      rating: playerRatingHistoryTable.rating,
      rank: playerRatingHistoryTable.rank,
    })
    .from(playerRatingHistoryTable)
    .where(and(
      eq(playerRatingHistoryTable.mode, 'qualifying'),
      eq(playerRatingHistoryTable.isFlagged, false),
      isNotNull(playerRatingHistoryTable.rank),
      inArray(playerRatingHistoryTable.cupId, cups.map(cup => cup.cupId)),
    ));

  return historyRows.flatMap(row => {
    const fieldSize = fieldSizeByCup.get(row.cupId);
    return fieldSize && row.rank !== null
      ? [{ rating: row.rating, rank: row.rank, fieldSize }]
      : [];
  });
}

export async function insertCotdDaysIfNew(days: InsertCotdDay[]) {
  if (days.length === 0) return;
  await db.insert(cotdDaysTable).values(days).onConflictDoNothing();
}

export async function getPendingCotdDays(limit: number): Promise<SelectCotdDay[]> {
  return db.select().from(cotdDaysTable)
    .where(isNull(cotdDaysTable.processedAt))
    .orderBy(asc(cotdDaysTable.startDate))
    .limit(limit);
}

export async function getCupsNeedingLeaderboards(): Promise<SelectCotdDay[]> {
  return db
    .select()
    .from(cotdDaysTable)
    .where(
      sql`${cotdDaysTable.qualifierChallengeId} IS NULL OR NOT EXISTS (
        SELECT 1 FROM ${challengeLeaderboardsTable}
        WHERE ${challengeLeaderboardsTable.challengeId} = ${cotdDaysTable.qualifierChallengeId}
      ) OR EXISTS (
        SELECT 1 FROM ${challengeLeaderboardsTable}
        WHERE ${challengeLeaderboardsTable.challengeId} = ${cotdDaysTable.qualifierChallengeId}
        AND ${challengeLeaderboardsTable.score} IS NULL
      )`
    )
    .orderBy(asc(cotdDaysTable.startDate));
}

export async function getCotdDayById(cupId: number): Promise<SelectCotdDay | undefined> {
  return db.query.cotdDaysTable.findFirst({
    where: eq(cotdDaysTable.cupId, cupId),
  });
}

export async function getRecentProcessedCotdDays(limit = 20): Promise<SelectCotdDay[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('COTD page size must be an integer between 1 and 100.');
  }

  return db.select().from(cotdDaysTable)
    .where(and(isNotNull(cotdDaysTable.processedAt), gt(cotdDaysTable.cardinal, 0)))
    .orderBy(sql`${cotdDaysTable.startDate} DESC`)
    .limit(limit);
}

export async function getLatestProcessedCotdAt(): Promise<Date | null> {
  const [latest] = await db.select({ processedAt: cotdDaysTable.processedAt })
    .from(cotdDaysTable)
    .where(and(isNotNull(cotdDaysTable.processedAt), gt(cotdDaysTable.cardinal, 0)))
    .orderBy(sql`${cotdDaysTable.processedAt} DESC`)
    .limit(1);
  return latest?.processedAt ?? null;
}

export async function startDailyUpdateRun(): Promise<number> {
  const [run] = await db.insert(dailyUpdateRunsTable)
    .values({ status: 'running', startedAt: new Date() })
    .returning({ id: dailyUpdateRunsTable.id });
  if (!run || run.id === undefined) throw new Error('Could not create daily update run record.');
  return run.id;
}

export async function finishDailyUpdateRun(
  id: number,
  status: 'succeeded' | 'failed',
): Promise<void> {
  const result = await db.update(dailyUpdateRunsTable)
    .set({ status, completedAt: new Date() })
    .where(and(eq(dailyUpdateRunsTable.id, id), eq(dailyUpdateRunsTable.status, 'running')));
  if (result.rowsAffected !== 1) {
    throw new Error(`Could not finish active daily update run ${id}.`);
  }
}

export async function getDailyUpdateStatus(): Promise<{
  latestRun: SelectDailyUpdateRun | null;
  lastSuccessfulRun: SelectDailyUpdateRun | null;
}> {
  const [latestRun] = await db.select().from(dailyUpdateRunsTable)
    .orderBy(sql`${dailyUpdateRunsTable.startedAt} DESC`)
    .limit(1);
  const [lastSuccessfulRun] = await db.select().from(dailyUpdateRunsTable)
    .where(eq(dailyUpdateRunsTable.status, 'succeeded'))
    .orderBy(sql`${dailyUpdateRunsTable.completedAt} DESC`)
    .limit(1);
  return {
    latestRun: latestRun ?? null,
    lastSuccessfulRun: lastSuccessfulRun
      ? { ...lastSuccessfulRun, status: 'succeeded' as const }
      : null,
  };
}

export async function getCachedPlayerDisplayNames(accountIds: string[]): Promise<Map<string, string>> {
  if (accountIds.length === 0) return new Map();
  const names = new Map<string, string>();
  const uniqueAccountIds = [...new Set(accountIds)];
  for (let i = 0; i < uniqueAccountIds.length; i += CHUNK_SIZE) {
    const rows = await db.select({
      accountId: playerDisplayNamesTable.accountId,
      displayName: playerDisplayNamesTable.displayName,
    })
      .from(playerDisplayNamesTable)
      .where(inArray(playerDisplayNamesTable.accountId, uniqueAccountIds.slice(i, i + CHUNK_SIZE)));
    for (const row of rows) names.set(row.accountId, row.displayName);
  }
  return names;
}

export async function getPlayerDisplayNameAccountIds(): Promise<Set<string>> {
  const rows = await db.select({ accountId: playerDisplayNamesTable.accountId })
    .from(playerDisplayNamesTable);
  return new Set(rows.map(row => row.accountId));
}

export async function savePlayerDisplayNames(names: { accountId: string; displayName: string }[]): Promise<void> {
  if (names.length === 0) return;
  const updatedAt = new Date();
  const rows = names.map(({ accountId, displayName }) => ({
    accountId,
    displayName,
    normalizedName: displayName.trim().toLowerCase(),
    updatedAt,
  }));
  await db.transaction(async tx => {
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      await tx.insert(playerDisplayNamesTable).values(rows.slice(i, i + CHUNK_SIZE))
        .onConflictDoUpdate({
          target: playerDisplayNamesTable.accountId,
          set: {
            displayName: sql`excluded.display_name`,
            normalizedName: sql`excluded.normalized_name`,
            updatedAt: sql`excluded.updated_at`,
          },
        });
    }
  });
}

export async function findAccountIdByDisplayName(displayName: string): Promise<string | null> {
  const normalizedName = displayName.trim().toLowerCase();
  if (!normalizedName) return null;
  const [row] = await db.select({ accountId: playerDisplayNamesTable.accountId })
    .from(playerDisplayNamesTable)
    .where(eq(playerDisplayNamesTable.normalizedName, normalizedName))
    .orderBy(asc(playerDisplayNamesTable.accountId))
    .limit(1);
  return row?.accountId ?? null;
}

export async function searchPlayerDisplayNames(
  query: string,
  limit: number,
): Promise<{ accountId: string; displayName: string; rating: number; rank: number }[]> {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length < 2 || !Number.isInteger(limit) || limit < 1 || limit > 10) return [];
  const higherRatedState = alias(playerRatingStateTable, 'higher_rated_state');
  return db.select({
    accountId: playerDisplayNamesTable.accountId,
    displayName: playerDisplayNamesTable.displayName,
    rating: playerRatingStateTable.rating,
    rank: sql<number>`1 + (
      SELECT count(*)
      FROM ${playerRatingStateTable} AS ${higherRatedState}
      WHERE ${higherRatedState.mode} = 'qualifying'
        AND ${higherRatedState.lastProcessedCupId} IS NOT NULL
        AND ${higherRatedState.matchCount} >= ${MIN_RANKED_COTDS}
        AND (
          ${higherRatedState.rating} > ${playerRatingStateTable.rating}
          OR (
            ${higherRatedState.rating} = ${playerRatingStateTable.rating}
            AND ${higherRatedState.accountId} < ${playerRatingStateTable.accountId}
          )
        )
    )`,
  })
    .from(playerDisplayNamesTable)
    .innerJoin(playerRatingStateTable, eq(
      playerRatingStateTable.accountId,
      playerDisplayNamesTable.accountId,
    ))
    .where(and(
      eq(playerRatingStateTable.mode, 'qualifying'),
      isNotNull(playerRatingStateTable.lastProcessedCupId),
      gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
      sql`instr(${playerDisplayNamesTable.normalizedName}, ${normalizedQuery}) > 0`,
    ))
    .orderBy(sql`${playerRatingStateTable.rating} DESC`, asc(playerRatingStateTable.accountId))
    .limit(limit);
}

export async function getAllPlayerAccountIds(): Promise<string[]> {
  const [leaderboardRows, stateRows, historyRows] = await Promise.all([
    db.selectDistinct({ accountId: challengeLeaderboardsTable.player })
      .from(challengeLeaderboardsTable),
    db.selectDistinct({ accountId: playerRatingStateTable.accountId })
      .from(playerRatingStateTable),
    db.selectDistinct({ accountId: playerRatingHistoryTable.accountId })
      .from(playerRatingHistoryTable),
  ]);
  return [...new Set([
    ...leaderboardRows.map(row => row.accountId),
    ...stateRows.map(row => row.accountId),
    ...historyRows.map(row => row.accountId),
  ])].sort();
}

export async function getCotdResults(cupId: number, limit = 100): Promise<
  { player: string; rank: number; score: number | null }[]
> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('COTD result page size must be an integer between 1 and 100.');
  }

  const day = await getCotdDayById(cupId);
  if (!day?.qualifierChallengeId) return [];

  return db.select({
    player: challengeLeaderboardsTable.player,
    rank: challengeLeaderboardsTable.rank,
    score: challengeLeaderboardsTable.score,
  })
    .from(challengeLeaderboardsTable)
    .where(eq(challengeLeaderboardsTable.challengeId, day.qualifierChallengeId))
    .orderBy(asc(challengeLeaderboardsTable.rank))
    .limit(limit);
}

export async function getCotdDivisionStrengths(
  cupId: number,
  initialRating: number,
): Promise<{ division: number; participantCount: number; averageRating: number }[]> {
  if (!Number.isFinite(initialRating)) {
    throw new Error('Initial qualifying rating must be a finite number.');
  }

  const day = await getCotdDayById(cupId);
  if (!day?.qualifierChallengeId) return [];

  const division = sql<number>`CAST((${challengeLeaderboardsTable.rank} - 1) / ${COTD_DIVISION_SIZE} AS INTEGER) + 1`;
  return db.select({
    division,
    participantCount: sql<number>`count(*)`,
    averageRating: sql<number>`avg(coalesce((
      SELECT ${playerRatingHistoryTable.rating}
      FROM ${playerRatingHistoryTable}
      WHERE ${playerRatingHistoryTable.accountId} = ${challengeLeaderboardsTable.player}
        AND ${playerRatingHistoryTable.mode} = 'qualifying'
        AND ${playerRatingHistoryTable.cotdDate} < ${day.cotdDate}
      ORDER BY ${playerRatingHistoryTable.cotdDate} DESC, ${playerRatingHistoryTable.id} DESC
      LIMIT 1
    ), ${initialRating}))`,
  })
    .from(challengeLeaderboardsTable)
    .where(and(
      eq(challengeLeaderboardsTable.challengeId, day.qualifierChallengeId),
      gt(challengeLeaderboardsTable.rank, 0),
    ))
    .groupBy(division)
    .orderBy(asc(division));
}

export async function setQualifierChallengeId(cupId: number, challengeId: number) {
  await db.update(cotdDaysTable).set({ qualifierChallengeId: challengeId }).where(eq(cotdDaysTable.cupId, cupId));
}

export async function markCotdDayProcessed(cupId: number, cardinal: number) {
  await db.update(cotdDaysTable).set({ processedAt: new Date(), cardinal }).where(eq(cotdDaysTable.cupId, cupId));
}

export async function getStatesForAccounts(accountIds: string[]): Promise<Map<string, SelectPlayerRatingState>> {
  if (accountIds.length === 0) return new Map();
  const deduped = Array.from(new Set(accountIds));
  const map = new Map<string, SelectPlayerRatingState>();

  for (let i = 0; i < deduped.length; i += CHUNK_SIZE) {
    const chunk = deduped.slice(i, i + CHUNK_SIZE);
    const rows = await db
      .select()
      .from(playerRatingStateTable)
      .where(
        and(inArray(playerRatingStateTable.accountId, chunk), eq(playerRatingStateTable.mode, 'qualifying'))
      );

    for (const r of rows) map.set(r.accountId, r);
  }

  return map;
}

export async function cotdDateExists(cotdDate: string): Promise<boolean> {
  const row = await db.query.cotdDaysTable.findFirst({ where: eq(cotdDaysTable.cotdDate, cotdDate) });
  return !!row;
}

export async function batchUpsertRatingStates(
  updates: (Omit<SelectPlayerRatingState, 'updatedAt'>)[]
) {
  const READ_CHUNK_SIZE = 1000;
  if (updates.length === 0) return;
  const now = new Date();
  console.log("batching " + updates.length + " states to the database - batchUpsertRatingStates");
  await db.transaction(async (tx) => {
    for (let i = 0; i < updates.length; i += READ_CHUNK_SIZE) {
      const chunk = updates.slice(i, i + READ_CHUNK_SIZE).map(u => ({ ...u, updatedAt: now }));
      await tx.insert(playerRatingStateTable).values(chunk).onConflictDoUpdate({
        target: [playerRatingStateTable.accountId, playerRatingStateTable.mode],
        set: {
          rating: sql`excluded.rating`,
          rd: sql`excluded.rd`,
          vol: sql`excluded.vol`,
          matchCount: sql`excluded.match_count`,
          peakRating: sql`excluded.peak_rating`,
          previousRating: sql`excluded.previous_rating`,
          lastProcessedCupId: sql`excluded.last_processed_cup_id`,
          lastRatedAt: sql`excluded.last_rated_at`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
    }
  });
}

// Faster than UPSERT on SQLite during bulk recomputation.
// Since we only recompute and write `mode='qualifying'`, this safely
// preserves other modes.
// (Deprecated placeholder) Kept only to avoid breaking imports during refactors.
// We'll use delete+insert in the recalc script for better SQLite performance.
export async function batchReplaceRatingStates(
  updates: (Omit<SelectPlayerRatingState, 'updatedAt'>)[]
) {
  // eslint-disable-next-line no-console
  console.warn('batchReplaceRatingStates is deprecated; use delete+insert via recalc flush instead.');
  await batchUpsertRatingStates(updates as any);
}

export async function getChallengeLeaderboard(
  challengeId: number,
): Promise<{ player: string; rank: number; score: number | null }[]> {
  const rows = await db.select({
    player: challengeLeaderboardsTable.player,
    rank: challengeLeaderboardsTable.rank,
    score: challengeLeaderboardsTable.score,
  })
    .from(challengeLeaderboardsTable)
    .where(eq(challengeLeaderboardsTable.challengeId, challengeId))
    .orderBy(asc(challengeLeaderboardsTable.rank));

  return rows;
}

export async function saveChallengeLeaderboard(
  challengeId: number,
  results: { player: string; rank: number; score?: number | null }[]
) {
  if (results.length === 0) return;
  const rows: InsertChallengeLeaderboard[] = results.map(r => ({
    challengeId,
    player: r.player,
    rank: r.rank,
    score: r.score ?? null,
  }));

  await db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      await tx.insert(challengeLeaderboardsTable).values(chunk).onConflictDoUpdate({
        target: [challengeLeaderboardsTable.challengeId, challengeLeaderboardsTable.player],
        set: {
          rank: sql`excluded.rank`,
          score: sql`excluded.score`,
        },
      });
    }
  });
}

export async function batchInsertRatingHistory(entries: InsertPlayerRatingHistory[]) {
  if (entries.length === 0) return;
  await db.transaction(async (tx) => {
    for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
      const chunk = entries.slice(i, i + CHUNK_SIZE);
      await tx.insert(playerRatingHistoryTable).values(chunk);
    }
  });
}

export async function getRatingHistoryForAccounts(
  accountIds: string[],
  mode: RatingMode = 'qualifying'
): Promise<{ accountId: string; cotdDate: string; rating: number; cupId: number }[]> {
  if (accountIds.length === 0) return [];
  const PAGE_SIZE = 1000;
  const uniqueAccountIds = Array.from(new Set(accountIds));
  const histories: { accountId: string; cotdDate: string; rating: number; cupId: number }[][] =
    Array.from({ length: uniqueAccountIds.length }, () => []);
  let nextAccountIndex = 0;

  const loadAccountHistory = async (accountId: string) => {
    const accountHistory: {
      accountId: string;
      cotdDate: string;
      rating: number;
      cupId: number;
    }[] = [];
    let lastDate: string | undefined;
    let lastId: number | undefined;

    while (true) {
      const cursor = lastDate === undefined || lastId === undefined
        ? undefined
        : or(
          gt(playerRatingHistoryTable.cotdDate, lastDate),
          and(
            eq(playerRatingHistoryTable.cotdDate, lastDate),
            gt(playerRatingHistoryTable.id, lastId)
          )
        );
      const page = await db
        .select({
          id: playerRatingHistoryTable.id,
          accountId: playerRatingHistoryTable.accountId,
          cotdDate: playerRatingHistoryTable.cotdDate,
          rating: playerRatingHistoryTable.rating,
          cupId: playerRatingHistoryTable.cupId,
        })
        .from(playerRatingHistoryTable)
        .innerJoin(
          playerRatingStateTable,
          and(
            eq(playerRatingStateTable.accountId, playerRatingHistoryTable.accountId),
            eq(playerRatingStateTable.mode, mode),
            gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
          ),
        )
        .where(
          and(
            eq(playerRatingHistoryTable.accountId, accountId),
            eq(playerRatingHistoryTable.mode, mode),
            eq(playerRatingHistoryTable.isFlagged, false),
            cursor
          )
        )
        .orderBy(asc(playerRatingHistoryTable.cotdDate), asc(playerRatingHistoryTable.id))
        .limit(PAGE_SIZE);

      accountHistory.push(...page.map(({ id: _id, ...row }) => row));
      if (page.length < PAGE_SIZE) break;

      lastDate = page[page.length - 1].cotdDate;
      lastId = page[page.length - 1].id;
    }
    return accountHistory;
  };

  const workers = Array.from({ length: Math.min(4, uniqueAccountIds.length) }, async () => {
    while (nextAccountIndex < uniqueAccountIds.length) {
      const accountIndex = nextAccountIndex++;
      histories[accountIndex] = await loadAccountHistory(uniqueAccountIds[accountIndex]);
    }
  });
  await Promise.all(workers);

  return histories.flat().sort((a, b) => a.cotdDate.localeCompare(b.cotdDate));
}

export async function getRecentEligibleRatingHistory(
  accountId: string,
  limit = 120,
  mode: RatingMode = 'qualifying',
  sinceDate: string | null = null,
  untilDate: string | null = null,
): Promise<{ cupId: number; cotdDate: string; name: string; cardinal: number | null; rank: number | null; rating: number; ratingChange: number | null }[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('Rating history limit must be an integer between 1 and 500.');
  }
  if ((sinceDate !== null && !isValidDateOnly(sinceDate))
    || (untilDate !== null && !isValidDateOnly(untilDate))) {
    throw new Error('Rating history date bounds must use valid YYYY-MM-DD dates.');
  }
  if (sinceDate && untilDate && sinceDate > untilDate) {
    throw new Error('Rating history start date must be on or before the end date.');
  }

  const eligibleHistory = db.$with('eligible_history').as(
    db.select({
      id: playerRatingHistoryTable.id,
      cupId: playerRatingHistoryTable.cupId,
      cotdDate: playerRatingHistoryTable.cotdDate,
      rank: playerRatingHistoryTable.rank,
      rating: playerRatingHistoryTable.rating,
      previousRating: sql<number | null>`lag(${playerRatingHistoryTable.rating}) over (
        order by ${playerRatingHistoryTable.cotdDate} asc, ${playerRatingHistoryTable.id} asc
      )`.as('previous_rating'),
      completedCotds: sql<number>`row_number() over (
        order by ${playerRatingHistoryTable.cotdDate} asc, ${playerRatingHistoryTable.id} asc
      )`.as('completed_cotds'),
    })
      .from(playerRatingHistoryTable)
      .innerJoin(
        playerRatingStateTable,
        and(
          eq(playerRatingStateTable.accountId, playerRatingHistoryTable.accountId),
          eq(playerRatingStateTable.mode, mode),
          isNotNull(playerRatingStateTable.lastProcessedCupId),
          gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
        ),
      )
      .where(and(
        eq(playerRatingHistoryTable.accountId, accountId),
        eq(playerRatingHistoryTable.mode, mode),
        eq(playerRatingHistoryTable.isFlagged, false),
      ))
  );
  const rows = await db.with(eligibleHistory).select({
    cupId: eligibleHistory.cupId,
    cotdDate: eligibleHistory.cotdDate,
    name: cotdDaysTable.name,
    cardinal: cotdDaysTable.cardinal,
    rank: eligibleHistory.rank,
    rating: eligibleHistory.rating,
    previousRating: eligibleHistory.previousRating,
  })
    .from(eligibleHistory)
    .innerJoin(cotdDaysTable, eq(cotdDaysTable.cupId, eligibleHistory.cupId))
    .where(and(
      gte(eligibleHistory.completedCotds, MIN_RANKED_COTDS),
      sinceDate ? gte(eligibleHistory.cotdDate, sinceDate) : undefined,
      untilDate ? lte(eligibleHistory.cotdDate, untilDate) : undefined,
    ))
    .orderBy(sql`${eligibleHistory.cotdDate} DESC`, sql`${eligibleHistory.id} DESC`)
    .limit(limit);

  return rows.reverse().map(({ previousRating, rating, ...row }) => ({
    ...row,
    rating,
    ratingChange: previousRating === null ? null : rating - previousRating,
  }));
}

export async function getPlayerCotdResults(
  accountId: string,
  limit = 10,
  offset = 0,
): Promise<{
  results: {
    cupId: number;
    cotdDate: string;
    name: string;
    rank: number | null;
    rating: number;
    ratingChange: number | null;
  }[];
  total: number;
}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('COTD history page size must be an integer between 1 and 100.');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('COTD history offset must be a non-negative safe integer.');
  }

  const eligibleHistory = db.$with('eligible_cotd_history').as(
    db.select({
      id: playerRatingHistoryTable.id,
      cupId: playerRatingHistoryTable.cupId,
      cotdDate: playerRatingHistoryTable.cotdDate,
      rank: playerRatingHistoryTable.rank,
      rating: playerRatingHistoryTable.rating,
      previousRating: sql<number | null>`lag(${playerRatingHistoryTable.rating}) over (
        order by ${playerRatingHistoryTable.cotdDate} asc, ${playerRatingHistoryTable.id} asc
      )`.as('previous_rating'),
      completedCotds: sql<number>`row_number() over (
        order by ${playerRatingHistoryTable.cotdDate} asc, ${playerRatingHistoryTable.id} asc
      )`.as('completed_cotds'),
    })
      .from(playerRatingHistoryTable)
      .innerJoin(
        playerRatingStateTable,
        and(
          eq(playerRatingStateTable.accountId, playerRatingHistoryTable.accountId),
          eq(playerRatingStateTable.mode, 'qualifying'),
          isNotNull(playerRatingStateTable.lastProcessedCupId),
          gte(playerRatingStateTable.matchCount, MIN_RANKED_COTDS),
        ),
      )
      .where(and(
        eq(playerRatingHistoryTable.accountId, accountId),
        eq(playerRatingHistoryTable.mode, 'qualifying'),
        eq(playerRatingHistoryTable.isFlagged, false),
      ))
  );
  const [countRows, pageRows] = await Promise.all([
    db.with(eligibleHistory).select({
      total: sql<number>`count(*)`,
    })
      .from(eligibleHistory)
      .innerJoin(cotdDaysTable, eq(cotdDaysTable.cupId, eligibleHistory.cupId))
      .where(gte(eligibleHistory.completedCotds, MIN_RANKED_COTDS)),
    db.with(eligibleHistory).select({
      cupId: eligibleHistory.cupId,
      cotdDate: eligibleHistory.cotdDate,
      name: cotdDaysTable.name,
      rank: eligibleHistory.rank,
      rating: eligibleHistory.rating,
      previousRating: eligibleHistory.previousRating,
    })
      .from(eligibleHistory)
      .innerJoin(cotdDaysTable, eq(cotdDaysTable.cupId, eligibleHistory.cupId))
      .where(gte(eligibleHistory.completedCotds, MIN_RANKED_COTDS))
      .orderBy(sql`${eligibleHistory.cotdDate} DESC`, sql`${eligibleHistory.id} DESC`)
      .limit(limit)
      .offset(offset),
  ]);
  return {
    results: pageRows.map(({ previousRating, rating, ...result }) => ({
      ...result,
      rating,
      ratingChange: previousRating === null ? null : rating - previousRating,
    })),
    total: countRows[0]?.total ?? 0,
  };
}

export async function getDuelCupResults(
  firstAccountId: string,
  secondAccountId: string,
  limit = 20,
  offset = 0,
  sinceDate: string | null = null,
  untilDate: string | null = null,
): Promise<{
  results: { cupId: number; cotdDate: string; name: string; firstRank: number; secondRank: number }[];
  total: number;
  firstWins: number;
  secondWins: number;
  draws: number;
}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Duel result page size must be an integer between 1 and 100.');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Duel result offset must be a non-negative safe integer.');
  }
  if (sinceDate !== null && !isValidDateOnly(sinceDate)) {
    throw new Error('Duel start date must use YYYY-MM-DD format.');
  }
  if (untilDate !== null && !isValidDateOnly(untilDate)) {
    throw new Error('Duel end date must use YYYY-MM-DD format.');
  }
  if (sinceDate && untilDate && sinceDate > untilDate) {
    throw new Error('Duel start date must be on or before the end date.');
  }

  const firstHistory = alias(playerRatingHistoryTable, 'first_history');
  const secondHistory = alias(playerRatingHistoryTable, 'second_history');
  const dateFilters = [
    sinceDate ? gte(firstHistory.cotdDate, sinceDate) : undefined,
    untilDate ? lte(firstHistory.cotdDate, untilDate) : undefined,
  ];

  const [countRows, pageRows] = await Promise.all([
    db.select({
      total: sql<number>`count(*)`,
      firstWins: sql<number>`coalesce(sum(case when ${firstHistory.rank} < ${secondHistory.rank} then 1 else 0 end), 0)`,
      secondWins: sql<number>`coalesce(sum(case when ${secondHistory.rank} < ${firstHistory.rank} then 1 else 0 end), 0)`,
      draws: sql<number>`coalesce(sum(case when ${firstHistory.rank} = ${secondHistory.rank} then 1 else 0 end), 0)`,
    })
      .from(firstHistory)
      .innerJoin(secondHistory, and(
        eq(secondHistory.cupId, firstHistory.cupId),
        eq(secondHistory.mode, 'qualifying'),
        eq(secondHistory.accountId, secondAccountId),
        isNotNull(secondHistory.rank),
      ))
      .innerJoin(cotdDaysTable, eq(cotdDaysTable.cupId, firstHistory.cupId))
      .where(and(
        eq(firstHistory.accountId, firstAccountId),
        eq(firstHistory.mode, 'qualifying'),
        isNotNull(firstHistory.rank),
        isNotNull(cotdDaysTable.processedAt),
        ...dateFilters,
      )),
    db.select({
      cupId: firstHistory.cupId,
      cotdDate: firstHistory.cotdDate,
      name: cotdDaysTable.name,
      firstRank: firstHistory.rank,
      secondRank: secondHistory.rank,
    })
      .from(firstHistory)
      .innerJoin(secondHistory, and(
        eq(secondHistory.cupId, firstHistory.cupId),
        eq(secondHistory.mode, 'qualifying'),
        eq(secondHistory.accountId, secondAccountId),
        isNotNull(secondHistory.rank),
      ))
      .innerJoin(cotdDaysTable, eq(cotdDaysTable.cupId, firstHistory.cupId))
      .where(and(
        eq(firstHistory.accountId, firstAccountId),
        eq(firstHistory.mode, 'qualifying'),
        isNotNull(firstHistory.rank),
        isNotNull(cotdDaysTable.processedAt),
        ...dateFilters,
      ))
      .orderBy(sql`${cotdDaysTable.startDate} DESC`, sql`${firstHistory.cupId} DESC`)
      .limit(limit)
      .offset(offset),
  ]);
  const counts = countRows[0];
  return {
    results: pageRows.flatMap(row => row.firstRank !== null && row.secondRank !== null
      ? [{ ...row, firstRank: row.firstRank, secondRank: row.secondRank }]
      : []),
    total: counts?.total ?? 0,
    firstWins: counts?.firstWins ?? 0,
    secondWins: counts?.secondWins ?? 0,
    draws: counts?.draws ?? 0,
  };
}
