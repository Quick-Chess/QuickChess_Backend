/**
 * The Insights numbers from the database (GitHub issue #106): totals and series over accounts
 * and saved games, and the 5-minute snapshots of the live numbers.
 *
 * Only counts, shares and timings come out of here: never an id, name or email. Every query is
 * bounded by time (indexes users_created_at_idx, games_started_at_idx), except the account total.
 *
 * Tests replace it with an in-memory one (setInsightsRepository); the snapshots are also kept in
 * memory when the server runs on the shared test database (insight-snapshots.ts).
 */
import { asc, gte, lt, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { insightSnapshots, type InsightSnapshotRow } from '../db/schema/index.js';
import type { GameEndReason } from '../game/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface InsightTotals {
  accounts: { total: number; new24h: number; new7d: number; new30d: number };
  /** Games started (both players in) and saved. */
  games: { last24h: number; last7d: number; last30d: number };
  /** Players who played at least one saved game. */
  activePlayers: { last24h: number; last7d: number; last30d: number };
  /** Active in the last 7 days AND played before that. */
  returningPlayers7d: number;
  /** The last 30 days. */
  results30d: { white: number; black: number; draw: number };
  endReasons30d: Partial<Record<GameEndReason, number>>;
  /** Over the last 30 days' games with at least one move; null without such games. */
  length30d: {
    averageMoves: number;
    medianMoves: number;
    averageMinutes: number;
    medianMinutes: number;
  } | null;
  /** Games of the last 30 days that were a rematch of an earlier one. */
  rematches30d: number;
}

/**
 * One time step: `start` is its first second (Unix seconds). Steps follow the viewer's clock:
 * with an offset of +330 minutes a day starts at midnight in India, not in London.
 */
export interface ActivityBucket {
  start: number;
  games: number;
  signups: number;
  activePlayers: number;
}

/**
 * Saved bot games of one opponent (character and level) since a time (#95): counts and sums, the
 * service turns them into rates and averages. Aborted games are in `games` and `aborted`.
 */
export interface BotOpponentTotals {
  /** null: a game without a named character (before #141). */
  characterId: string | null;
  /** null: a custom Elo. */
  level: number | null;
  games: number;
  aborted: number;
  playerWins: number;
  botWins: number;
  draws: number;
  hintsUsed: number;
  takebacks: number;
  /** Games marked Assisted (a takeback or a hint was used). */
  assisted: number;
}

export interface BotGameTotals {
  byOpponent: BotOpponentTotals[];
  /** Bot games started per day (on the viewer's clock); empty days left out. */
  perDay: { start: number; games: number }[];
}

export type BucketSize = 'hour' | 'day';
export const BUCKET_SECONDS: Record<BucketSize, number> = { hour: 3_600, day: 86_400 };

export type NewInsightSnapshot = InsightSnapshotRow;

export interface InsightsRepository {
  getTotals(now: Date): Promise<InsightTotals>;
  /**
   * Games, sign-ups and active players per hour or day since `from`, in steps that start on
   * the viewer's clock (`utcOffsetMinutes` ahead of UTC); empty steps are left out.
   */
  getActivity(from: Date, bucket: BucketSize, utcOffsetMinutes: number): Promise<ActivityBucket[]>;
  /** Bot games started since `from`, by opponent and per day (GET /admin/bots, #95). */
  getBotGames(from: Date, utcOffsetMinutes: number): Promise<BotGameTotals>;
}

export interface InsightSnapshotsRepository {
  insertSnapshot(snapshot: NewInsightSnapshot): Promise<void>;
  /** Oldest first. */
  listSnapshots(from: Date): Promise<InsightSnapshotRow[]>;
  /** Returns how many were deleted. */
  deleteSnapshotsBefore(before: Date): Promise<number>;
}

// ── Postgres ─────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

async function rows(query: ReturnType<typeof sql>): Promise<Row[]> {
  const result = await getDb().execute(query);
  return result.rows as Row[];
}

const int = (value: unknown): number => Number(value ?? 0);
const decimal = (value: unknown): number => Number(value ?? 0);

/** Both seats of every saved game since `from`, one row per known player. */
const seatsSince = (from: Date) => sql`
  select white_user_id as player, started_at from games
    where started_at >= ${from} and white_user_id is not null
  union all
  select black_user_id as player, started_at from games
    where started_at >= ${from} and black_user_id is not null`;

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresInsightsRepository: InsightsRepository = {
  async getTotals(now) {
    const day = new Date(now.getTime() - DAY_MS);
    const week = new Date(now.getTime() - 7 * DAY_MS);
    const month = new Date(now.getTime() - 30 * DAY_MS);

    const [accounts, games, reasons, players, returning] = await Promise.all([
      rows(sql`
        select count(*)::int as total,
          count(*) filter (where created_at >= ${day})::int as new24h,
          count(*) filter (where created_at >= ${week})::int as new7d,
          count(*) filter (where created_at >= ${month})::int as new30d
        from users`),
      rows(sql`
        select count(*) filter (where started_at >= ${day})::int as last24h,
          count(*) filter (where started_at >= ${week})::int as last7d,
          count(*)::int as last30d,
          count(*) filter (where winner = 'white')::int as white,
          count(*) filter (where winner = 'black')::int as black,
          count(*) filter (where winner is null)::int as draw,
          count(*) filter (where rematch_of is not null)::int as rematches,
          count(*) filter (where move_count > 0)::int as played,
          avg(move_count) filter (where move_count > 0)::float8 as avg_moves,
          (percentile_cont(0.5) within group (order by move_count)
            filter (where move_count > 0))::float8 as median_moves,
          (avg(extract(epoch from ended_at - started_at)) filter (where move_count > 0) / 60)::float8
            as avg_minutes,
          (percentile_cont(0.5) within group (order by extract(epoch from ended_at - started_at))
            filter (where move_count > 0) / 60)::float8 as median_minutes
        from games where started_at >= ${month}`),
      rows(sql`
        select end_reason, count(*)::int as total from games
        where started_at >= ${month} group by end_reason`),
      rows(sql`
        select count(distinct player) filter (where started_at >= ${day})::int as last24h,
          count(distinct player) filter (where started_at >= ${week})::int as last7d,
          count(distinct player)::int as last30d
        from (${seatsSince(month)}) seats`),
      rows(sql`
        select count(*)::int as total from (
          select distinct player from (${seatsSince(week)}) seats
        ) recent
        where exists (
          select 1 from games g
          where (g.white_user_id = recent.player or g.black_user_id = recent.player)
            and g.started_at < ${week}
        )`),
    ]);

    const a = accounts[0] ?? {};
    const g = games[0] ?? {};
    const p = players[0] ?? {};
    const endReasons30d: Partial<Record<GameEndReason, number>> = {};
    for (const row of reasons) endReasons30d[row.end_reason as GameEndReason] = int(row.total);

    return {
      accounts: {
        total: int(a.total),
        new24h: int(a.new24h),
        new7d: int(a.new7d),
        new30d: int(a.new30d),
      },
      games: { last24h: int(g.last24h), last7d: int(g.last7d), last30d: int(g.last30d) },
      activePlayers: { last24h: int(p.last24h), last7d: int(p.last7d), last30d: int(p.last30d) },
      returningPlayers7d: int(returning[0]?.total),
      results30d: { white: int(g.white), black: int(g.black), draw: int(g.draw) },
      endReasons30d,
      length30d:
        int(g.played) === 0
          ? null
          : {
              averageMoves: decimal(g.avg_moves),
              medianMoves: decimal(g.median_moves),
              averageMinutes: decimal(g.avg_minutes),
              medianMinutes: decimal(g.median_minutes),
            },
      rematches30d: int(g.rematches),
    };
  },

  async getActivity(from, bucket, utcOffsetMinutes) {
    const step = BUCKET_SECONDS[bucket];
    const offset = utcOffsetMinutes * 60;
    const bucketOf = (column: ReturnType<typeof sql>) =>
      sql`(floor((extract(epoch from ${column}) + ${offset}) / ${step}) * ${step} - ${offset})::bigint`;
    const [games, signups, players] = await Promise.all([
      rows(sql`
        select ${bucketOf(sql`started_at`)} as start, count(*)::int as total
        from games where started_at >= ${from} group by 1`),
      rows(sql`
        select ${bucketOf(sql`created_at`)} as start, count(*)::int as total
        from users where created_at >= ${from} group by 1`),
      rows(sql`
        select ${bucketOf(sql`started_at`)} as start, count(distinct player)::int as total
        from (${seatsSince(from)}) seats group by 1`),
    ]);
    const byStart = new Map<number, ActivityBucket>();
    const at = (start: unknown) => {
      const key = int(start);
      let entry = byStart.get(key);
      if (!entry) {
        entry = { start: key, games: 0, signups: 0, activePlayers: 0 };
        byStart.set(key, entry);
      }
      return entry;
    };
    for (const row of games) at(row.start).games = int(row.total);
    for (const row of signups) at(row.start).signups = int(row.total);
    for (const row of players) at(row.start).activePlayers = int(row.total);
    return [...byStart.values()].sort((x, y) => x.start - y.start);
  },

  async getBotGames(from, utcOffsetMinutes) {
    const step = BUCKET_SECONDS.day;
    const offset = utcOffsetMinutes * 60;
    const [opponents, days] = await Promise.all([
      rows(sql`
        select bot_character_id, bot_level,
          count(*)::int as games,
          count(*) filter (where end_reason = 'aborted')::int as aborted,
          count(*) filter (where winner is not null and winner <> bot_color)::int as player_wins,
          count(*) filter (where winner = bot_color)::int as bot_wins,
          count(*) filter (where winner is null and end_reason <> 'aborted')::int as draws,
          coalesce(sum(hints_used), 0)::int as hints,
          coalesce(sum(takeback_count), 0)::int as takebacks,
          count(*) filter (where assisted)::int as assisted
        from games where started_at >= ${from} and bot_color is not null
        group by bot_character_id, bot_level`),
      rows(sql`
        select (floor((extract(epoch from started_at) + ${offset}) / ${step}) * ${step} - ${offset})::bigint
            as start,
          count(*)::int as total
        from games where started_at >= ${from} and bot_color is not null group by 1 order by 1`),
    ]);
    return {
      byOpponent: opponents.map((row) => ({
        characterId: (row.bot_character_id as string | null) ?? null,
        level: row.bot_level === null || row.bot_level === undefined ? null : int(row.bot_level),
        games: int(row.games),
        aborted: int(row.aborted),
        playerWins: int(row.player_wins),
        botWins: int(row.bot_wins),
        draws: int(row.draws),
        hintsUsed: int(row.hints),
        takebacks: int(row.takebacks),
        assisted: int(row.assisted),
      })),
      perDay: days.map((row) => ({ start: int(row.start), games: int(row.total) })),
    };
  },
};

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresSnapshotsRepository: InsightSnapshotsRepository = {
  async insertSnapshot(snapshot) {
    await getDb().insert(insightSnapshots).values(snapshot).onConflictDoNothing();
  },
  listSnapshots(from) {
    return getDb()
      .select()
      .from(insightSnapshots)
      .where(gte(insightSnapshots.takenAt, from))
      .orderBy(asc(insightSnapshots.takenAt));
  },
  async deleteSnapshotsBefore(before) {
    const deleted = await getDb()
      .delete(insightSnapshots)
      .where(lt(insightSnapshots.takenAt, before))
      .returning({ takenAt: insightSnapshots.takenAt });
    return deleted.length;
  },
};

/** Snapshots in this server's memory: on the shared test database, and in tests. */
export function createMemorySnapshotsRepository(): InsightSnapshotsRepository {
  let saved: InsightSnapshotRow[] = [];
  return {
    async insertSnapshot(snapshot) {
      if (saved.some((s) => s.takenAt.getTime() === snapshot.takenAt.getTime())) return;
      saved.push(snapshot);
      saved.sort((x, y) => x.takenAt.getTime() - y.takenAt.getTime());
    },
    async listSnapshots(from) {
      return saved.filter((s) => s.takenAt >= from);
    },
    async deleteSnapshotsBefore(before) {
      const kept = saved.filter((s) => s.takenAt >= before);
      const deleted = saved.length - kept.length;
      saved = kept;
      return deleted;
    },
  };
}

let repository: InsightsRepository = postgresInsightsRepository;
let snapshots: InsightSnapshotsRepository = postgresSnapshotsRepository;

/** Swap in another implementation (tests). */
export function setInsightsRepository(replacement: InsightsRepository): void {
  repository = replacement;
}

/** Swap the snapshot store: memory on the shared test database (insight-snapshots.ts), tests. */
export function setInsightSnapshotsRepository(replacement: InsightSnapshotsRepository): void {
  snapshots = replacement;
}

export const getInsightsRepository = (): InsightsRepository => repository;
export const getInsightSnapshotsRepository = (): InsightSnapshotsRepository => snapshots;
