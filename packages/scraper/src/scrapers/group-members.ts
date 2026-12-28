import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { load, type CheerioAPI } from 'cheerio'
import type {
  User,
  UserStats,
  Giveaway,
  UserGroupData,
  GamePrice,
  UserGiveawaysStats,
  SteamIdMap,
  SteamIdMapEntry,
  SteamPlayData,
  NoStatsReason,
} from '../types/steamgifts.js'
import { steamChecker, type GamePlayData } from '../api/fetch-steam-data.js'
import { delay, isRateLimitedHtml } from '../utils/common.js'
import { logError } from '../utils/log-error.js'
import { isGamePlayed } from '../utils/played.js'
import { GiveawayPointsManager } from '../api/fetch-proof-of-play.js'
import type { GiveawayData } from '../api/fetch-proof-of-play.js'
import {
  DEADLINE_WARNING_DAYS,
  daysUntilDeadline,
  isUnfulfilledRequiredPlay,
} from '../../../website/api/_lib/required-play.js'
import { summarizePlayEvidence } from '../../../website/api/_lib/play-evidence.js'

const debug = (...args: any[]) => {
  if (process.env.DEBUG) {
    console.log(...args)
  }
}

/**
 * Earliest evidence of group membership for this user — min over:
 *   • the previously stored stats.first_seen_at (so a stamp survives)
 *   • giveaways_created[].created_timestamp
 *   • giveaways_won[].end_timestamp (no created stored on wins)
 *   • getUserEntries()[steam_id][].joined_at (entries on group GAs)
 *
 * All inputs are unix seconds. Returns null if the user has no traces yet
 * and no prior stamp (caller should stamp at detection time in that case).
 */
function computeFirstSeenAt(user: User): number | null {
  let earliest: number | null = null
  const consider = (ts: number | null | undefined) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return
    if (earliest === null || ts < earliest) earliest = ts
  }

  consider(user.stats?.first_seen_at)
  for (const g of user.giveaways_created ?? []) consider(g.created_timestamp)
  for (const g of user.giveaways_won ?? []) consider(g.end_timestamp)
  for (const e of getUserEntries()[user.steam_id] ?? []) consider(e.joined_at)

  return earliest
}

/**
 * SG profile pages show contributor level either in a prominent header badge
 * (.featured__contributor-level) or as a "Contributor Level" row in the
 * .featured__table sidebar. Either format yields a number like "5" or "5.21".
 */
function parseContributorLevel($: CheerioAPI): number | null {
  const headerText = $('.featured__contributor-level').first().text().trim()
  const headerMatch = headerText.match(/([0-9]+(?:\.[0-9]+)?)/)
  if (headerMatch) {
    const n = parseFloat(headerMatch[1])
    if (Number.isFinite(n)) return n
  }

  let level: number | null = null
  $('.featured__table__row').each((_, el) => {
    const $row = $(el)
    const label = $row.find('.featured__table__row__left').text().trim().toLowerCase()
    if (label !== 'contributor level') return
    const valueText = $row.find('.featured__table__row__right').text().trim()
    const m = valueText.match(/([0-9]+(?:\.[0-9]+)?)/)
    if (m) {
      const n = parseFloat(m[1])
      if (Number.isFinite(n)) level = n
    }
  })
  return level
}

/**
 * SG profile pages list "Registered" in the .featured__table sidebar with a
 * <span data-timestamp="..."> containing the exact unix-seconds value.
 */
function parseRegisteredAt($: CheerioAPI): number | null {
  let registeredAt: number | null = null
  $('.featured__table__row').each((_, el) => {
    const $row = $(el)
    const label = $row.find('.featured__table__row__left').text().trim()
    if (label.toLowerCase() !== 'registered') return
    const ts = parseInt(
      $row.find('.featured__table__row__right span[data-timestamp]').first().attr('data-timestamp') || '',
      10,
    )
    if (Number.isFinite(ts) && ts > 0) registeredAt = ts
  })
  return registeredAt
}

/**
 * SG profile pages list "Last Online" in the .featured__table sidebar with a
 * <span data-timestamp="..."> containing the exact unix-seconds value — except
 * for users who are online at fetch time, whose cell is just
 * <span class="featured__online-now">Online Now</span> with no timestamp;
 * those resolve to the fetch time itself.
 */
function parseLastOnlineAt($: CheerioAPI): number | null {
  let lastOnlineAt: number | null = null
  $('.featured__table__row').each((_, el) => {
    const $row = $(el)
    const label = $row.find('.featured__table__row__left').text().trim()
    if (label.toLowerCase() !== 'last online') return
    const $right = $row.find('.featured__table__row__right')
    if ($right.find('.featured__online-now').length > 0) {
      lastOnlineAt = Math.floor(Date.now() / 1000)
      return
    }
    const ts = parseInt(
      $right.find('span[data-timestamp]').first().attr('data-timestamp') || '',
      10,
    )
    if (Number.isFinite(ts) && ts > 0) lastOnlineAt = ts
  })
  return lastOnlineAt
}

/**
 * The generated JSON files are read lazily and memoized, never at module
 * scope: importing this module must not touch the filesystem, so it can be
 * imported by tests (and by any consumer that only wants a pure helper)
 * without the data files being present.
 */
function loadJsonOnce<T>(path: string, label: string, fallback: T): () => T {
  let cached: T | undefined
  return () => {
    if (cached !== undefined) return cached
    try {
      cached = JSON.parse(readFileSync(path, 'utf-8')) as T
    } catch (error) {
      console.warn(`⚠️  Could not load ${label}: ${error}`)
      cached = fallback
    }
    return cached
  }
}

const getGameData = loadJsonOnce<GamePrice[]>(
  '../website/public/data/game_data.json',
  'game data file',
  [],
)

let giveawayDataOverride: Giveaway[] | null = null
const loadGiveawayData = loadJsonOnce<{ giveaways?: Giveaway[] }>(
  '../website/public/data/giveaways.json',
  'giveaway file',
  {},
)
const getGiveawayData = (): Giveaway[] =>
  giveawayDataOverride ?? loadGiveawayData().giveaways ?? []

// Raw format: { "ga_link": [{ steam_id, joined_at }] }
// Pivoted to: { "steam_id": [{ link, joined_at }] }
const loadRawUserEntries = loadJsonOnce<
  Record<string, { steam_id: string; joined_at: string }[]>
>('../website/public/data/user_entries.json', 'user entries file', {})

let userEntriesCache: Record<
  string,
  { link: string; joined_at: number }[]
> | null = null
function getUserEntries(): Record<
  string,
  { link: string; joined_at: number }[]
> {
  if (userEntriesCache) return userEntriesCache
  const pivoted: Record<string, { link: string; joined_at: number }[]> = {}
  for (const [gaLink, entries] of Object.entries(loadRawUserEntries())) {
    for (const entry of entries) {
      if (!pivoted[entry.steam_id]) pivoted[entry.steam_id] = []
      pivoted[entry.steam_id].push({
        link: gaLink,
        joined_at: Number(entry.joined_at),
      })
    }
  }
  userEntriesCache = pivoted
  return pivoted
}

const IDLE_GAMES_WHITELIST = [
  251150, // The Legend of Heroes: Trails in the Sky
  1174180, // Red Dead Redemption 2
  1901370, // Ib
]

// ---------- Steam play-data fetching policy ----------

export type PlaytimeMode = 'daily' | 'all'

export interface UpdatePlayDataOptions {
  /** Which slice of the win history this run is responsible for. */
  mode?: PlaytimeMode
  /** Hard wall-clock cap for the run (minutes). null = no cap. */
  budgetMinutes?: number | null
}

/**
 * How stale a win has to be before we refetch it — regardless of win age,
 * since recent wins still gain playtime and old ones occasionally do too
 * (e.g. a replay months later).
 *
 * Deliberately shorter than the daily cron period. At a full 24 h, a win
 * checked during yesterday's run is still minutes short of the threshold when
 * today's run builds its queue, so its owner scores zero pending wins, drops
 * out of the queue entirely, and isn't looked at again until the day after.
 * That left half the group two days stale at any moment. The four-hour margin
 * absorbs cron drift in both directions.
 *
 * Projection against today's data (~120 users × ~2000 wins, ~1.3 s/win):
 *   • Full daily refresh: ~2000 calls, ≈ 42 min
 *   • Steam quota: ~2 % of the 100 k/day per-key limit
 *
 * Tiered staleness (1d / 7d / 30d by age) used to live here; it made
 * recently-played-after-a-long-gap wins look untouched for weeks.
 * yannbz / DOOM was the case that surfaced it.
 */
const REFRESH_AFTER_MS = 20 * 60 * 60 * 1000

export function resolvePlaytimeMode(): PlaytimeMode {
  const raw = process.env.PLAYTIME_MODE?.toLowerCase()
  if (raw === 'daily' || raw === 'all') return raw
  // Legacy values map to the closest current mode so old workflows still work.
  if (raw === 'fresh' || raw === 'medium' || raw === 'backfill') return 'daily'
  if (process.env.FETCH_ALL_STEAM_DATA === 'true') return 'all'
  return 'daily'
}

function resolveBudgetMinutes(): number | null {
  const raw = process.env.PLAYTIME_BUDGET_MINUTES
  if (!raw) return null
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

// ---------- Leaver-classification plausibility guard ----------

export interface LeaverGuardOptions {
  /** Absolute override for the drop threshold (env LEAVER_GUARD_MAX_DROP). */
  maxDropOverride?: number | null
  /** Disables the guard entirely (env SKIP_LEAVER_GUARD=1). */
  disabled?: boolean
}

export interface LeaverGuardResult {
  /** True when the scrape looks unreliable and leaver classification should be skipped. */
  guarded: boolean
  previousCount: number
  scrapedCount: number
  drop: number
  threshold: number
}

/**
 * A Cloudflare block that survives fetchPage's retries can still leave
 * pagination short of the real member list (see the pagination hard-error
 * below for the more common case). This is a second line of defense: even
 * if a truncated list slips through, comparing its size against the
 * previous roster catches the same failure mode before anyone gets
 * misclassified as having left.
 *
 * The threshold scales with roster size (5%, floor of 3) so it stays tight
 * for a ~130-member group without tripping on ordinary single-digit
 * attrition between runs.
 */
export function evaluateLeaverGuard(
  previousCount: number,
  scrapedCount: number,
  options: LeaverGuardOptions = {},
): LeaverGuardResult {
  const drop = previousCount - scrapedCount
  const threshold =
    options.maxDropOverride != null && Number.isFinite(options.maxDropOverride)
      ? options.maxDropOverride
      : Math.max(3, Math.ceil(previousCount * 0.05))
  const guarded = !options.disabled && drop > threshold
  return { guarded, previousCount, scrapedCount, drop, threshold }
}

function resolveLeaverGuardOptions(): LeaverGuardOptions {
  const disabled = process.env.SKIP_LEAVER_GUARD === '1'
  const raw = process.env.LEAVER_GUARD_MAX_DROP
  const parsed = raw != null && raw !== '' ? Number(raw) : null
  return {
    disabled,
    maxDropOverride: parsed != null && Number.isFinite(parsed) ? parsed : null,
  }
}

const STEAM_GROUP_MEMBERS_XML_URL =
  'https://steamcommunity.com/groups/TheGiveawaysClub/memberslistxml/?xml=1'

/**
 * Extracts every steamID64 from the Steam group's members XML feed. The feed
 * is a single unauthenticated page, so no pagination or cookie handling is
 * needed.
 */
export function parseSteamGroupMemberIds(xml: string): Set<string> {
  const ids = new Set<string>()
  const regex = /<steamID64>(\d+)<\/steamID64>/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(xml))) {
    ids.add(match[1])
  }
  return ids
}

type PersistedField =
  | 'kicked_pending_sync'
  | 'kick_detected_at'
  | 'last_played_at'
  | 'registered_at'
  | 'contributor_level'
  | 'last_online_at'
  | 'last_online_checked_at'

/**
 * Member fields the SteamGifts roster scrape never sees: kick-sync state and
 * play recency come from the kick-sync and Steam playtime passes, and the SG
 * profile metadata comes from the per-profile fetches that run after the
 * roster merge. Merging a fresh scrape over an existing record must copy them
 * across.
 */
const PERSISTED_FIELDS: readonly PersistedField[] = [
  'kicked_pending_sync',
  'kick_detected_at',
  'last_played_at',
  'registered_at',
  'contributor_level',
  'last_online_at',
  'last_online_checked_at',
]

/** The subset of {@link PERSISTED_FIELDS} that comes from an SG profile page. */
const SG_PROFILE_FIELDS: readonly PersistedField[] = [
  'registered_at',
  'contributor_level',
  'last_online_at',
  'last_online_checked_at',
]

export function pickPersistedFields(
  existing: User,
): Pick<User, PersistedField> {
  const out: Pick<User, PersistedField> = {}
  for (const key of PERSISTED_FIELDS) {
    if (existing[key] !== undefined) {
      Object.assign(out, { [key]: existing[key] })
    }
  }
  return out
}

/**
 * Merge a freshly scraped roster entry over the stored record for the same
 * member. Fields the roster scrape cannot see (kick-sync state, play recency,
 * SG profile metadata, Steam identity, per-win history) come from the stored
 * record, except SG profile metadata the scraped entry already carries, which
 * is newer.
 */
export function mergeWithExisting(user: User, existingUser: User): User {
  const persisted = pickPersistedFields(existingUser)
  for (const key of SG_PROFILE_FIELDS) {
    if (user[key] != null) delete persisted[key]
  }
  return {
    ...user,
    ...persisted,
    steam_id: existingUser.steam_id,
    steam_profile_url: existingUser.steam_profile_url,
    steam_profile_is_private: existingUser.steam_profile_is_private,
    country_code: existingUser.country_code,
    giveaways_won: existingUser.giveaways_won?.map((game) => ({
      ...game,
      steam_play_data: game.steam_play_data,
    })),
    giveaways_created: existingUser.giveaways_created,
    stats: {
      ...user.stats,
      fcv_sent_count: existingUser.stats?.fcv_sent_count || 0,
      rcv_sent_count: existingUser.stats?.rcv_sent_count || 0,
      ncv_sent_count: existingUser.stats?.ncv_sent_count || 0,
      fcv_received_count: existingUser.stats?.fcv_received_count || 0,
      rcv_received_count: existingUser.stats?.rcv_received_count || 0,
      ncv_received_count: existingUser.stats?.ncv_received_count || 0,
      fcv_gift_difference: existingUser.stats?.fcv_gift_difference || 0,
      giveaway_ratio: existingUser.stats?.giveaway_ratio || 0,
    },
  }
}

/**
 * The ex-member record a roster entry belongs to, if it has been in the group
 * before. Real Steam IDs match by key. Records filed under a synthetic
 * `username:` key (no Steam ID was ever resolved) match by username,
 * case-insensitively. This is the same rule the rejoin pass uses to retire
 * ex-member records.
 */
export function findRejoinedExMember(
  exMembers: Record<string, User>,
  username: string,
  steamId: string,
): User | undefined {
  if (!steamId.startsWith('username:') && exMembers[steamId]) {
    return exMembers[steamId]
  }
  const wanted = username.toLowerCase()
  for (const [key, exMember] of Object.entries(exMembers)) {
    if (key.startsWith('username:') && exMember.username.toLowerCase() === wanted) {
      return exMember
    }
  }
  return undefined
}

/**
 * Rebuild a member who returns to the group from their ex-member record, so
 * their per-win Steam data and play recency survive the absence. State that
 * only described the departure or the old membership (leave timestamp,
 * kick-sync flags) is dropped; `first_seen_at` is kept so the join date does
 * not restart.
 */
export function restoreRejoinedMember(user: User, exMember: User): User {
  const {
    left_at_timestamp: _leftAt,
    kicked_pending_sync: _kickedPending,
    kick_detected_at: _kickDetectedAt,
    ...returning
  } = exMember
  const merged = mergeWithExisting(user, returning)
  return {
    ...merged,
    // Values a later pass already resolved for the scraped entry are not
    // erased by an ex-member record that never had them.
    steam_profile_url: returning.steam_profile_url ?? user.steam_profile_url,
    country_code: returning.country_code ?? user.country_code,
    stats: {
      ...merged.stats,
      first_seen_at:
        exMember.stats?.first_seen_at ?? Math.floor(Date.now() / 1000),
    },
  }
}

/** Reads the ex-members record (keyed by Steam ID, or `username:<name>`). */
function loadExMembersRecord(filename: string): Record<string, User> {
  if (!existsSync(filename)) return {}
  try {
    return JSON.parse(readFileSync(filename, 'utf-8')).users || {}
  } catch (error) {
    console.warn(`⚠️  Could not load ex-members file: ${error}`)
    return {}
  }
}

export interface KickSyncGuardResult {
  guarded: boolean
  sgRosterSize: number
  steamGroupSize: number
}

/**
 * Mirrors `evaluateLeaverGuard`'s spirit for the Steam-group-XML side: if the
 * feed comes back truncated or blocked, it can look like a mass kick when
 * really the request just failed to return the full list. Guard whenever the
 * Steam group looks like fewer than half the current SG roster.
 */
export function evaluateKickSyncGuard(
  sgRosterSize: number,
  steamGroupSize: number,
): KickSyncGuardResult {
  const guarded = steamGroupSize < sgRosterSize / 2
  return { guarded, sgRosterSize, steamGroupSize }
}

export interface KickSyncDecision {
  username: string
  action: 'flag' | 'clear'
}

/**
 * Pure diff between the current SG roster and the Steam group's member list.
 * Users with a synthetic (`username:`-prefixed) steam_id are skipped — we
 * have no real Steam ID to look up in the Steam group feed for them.
 */
export function computeKickSyncDecisions(
  users: Array<Pick<User, 'username' | 'steam_id' | 'kicked_pending_sync'>>,
  steamGroupIds: Set<string>,
): KickSyncDecision[] {
  const decisions: KickSyncDecision[] = []
  for (const user of users) {
    if (!user.steam_id || user.steam_id.startsWith('username:')) continue
    const inSteamGroup = steamGroupIds.has(user.steam_id)
    if (!inSteamGroup && !user.kicked_pending_sync) {
      decisions.push({ username: user.username, action: 'flag' })
    } else if (inSteamGroup && user.kicked_pending_sync) {
      decisions.push({ username: user.username, action: 'clear' })
    }
  }
  return decisions
}

const STEAM_GROUP_XML_ATTEMPTS = 4
const STEAM_GROUP_XML_BACKOFF_MS = 15_000

/**
 * Fetches and parses the Steam group's member list. Steam rate-limits this
 * feed (HTTP 429) intermittently for shared CI runner IPs, so transient
 * failures are retried with a growing backoff before giving up. Returns null
 * (rather than throwing) once every attempt fails so the caller can skip the
 * kick-sync pass entirely instead of acting on bad data.
 */
export async function fetchSteamGroupMemberIds(
  fetchImpl: typeof fetch = fetch,
  attempts = STEAM_GROUP_XML_ATTEMPTS,
): Promise<Set<string> | null> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(STEAM_GROUP_MEMBERS_XML_URL, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const xml = await response.text()
      return parseSteamGroupMemberIds(xml)
    } catch (error) {
      lastError = error
      if (attempt < attempts) {
        const waitMs = STEAM_GROUP_XML_BACKOFF_MS * attempt
        console.warn(
          `⚠️  Steam group member list fetch failed (attempt ${attempt}/${attempts}): ${
            error instanceof Error ? error.message : error
          } — retrying in ${waitMs / 1000}s`,
        )
        await delay(waitMs)
      }
    }
  }
  console.warn(
    `⚠️  Could not fetch Steam group member list after ${attempts} attempts, skipping kick-sync detection:`,
    lastError,
  )
  return null
}

type WonGame = NonNullable<User['giveaways_won']>[number]

/**
 * Decide whether a single win should be (re-)fetched.
 *
 *   `all`   → always
 *   `daily` → missing data, or last_checked older than REFRESH_AFTER_MS.
 */
export function shouldFetchWin(won: WonGame, mode: PlaytimeMode): boolean {
  if (mode === 'all') return true
  if (won.steam_play_data == null) return true
  const lastChecked = won.steam_play_data.last_checked ?? 0
  return Date.now() - lastChecked >= REFRESH_AFTER_MS
}

/** Exclude recent wins and giveaways Steam cannot identify from the backlog. */
export function countStaleWins(
  users: Map<string, User>,
  giveaways: Map<string, Giveaway>,
  now: number,
): number {
  const cutoff = now - 7 * 86_400_000
  let stale = 0
  for (const user of users.values()) {
    if (!user.steam_id || user.steam_id.startsWith('username:')) continue
    for (const win of user.giveaways_won ?? []) {
      const ga = giveaways.get(win.link)
      if (win.unreleased || ga?.deleted || (!ga?.app_id && !ga?.package_id)) continue
      if (win.end_timestamp * 1000 < cutoff && (win.steam_play_data?.last_checked ?? 0) < cutoff) {
        stale++
      }
    }
  }
  return stale
}

/**
 * Does this snapshot actually prove the member touched the game?
 *
 * Deliberately ignores `has_no_available_stats`: that flag also covers
 * `no_steam_stats`, where the library was read fine and playtime is real but
 * the game simply exposes no achievements. Treating the flag as "no evidence"
 * would discard genuine playtime for every achievement-less game. Every result
 * that truly saw nothing carries zeros anyway, so the numbers are the test.
 */
function hasPlayEvidence(data?: SteamPlayData | GamePlayData): boolean {
  if (!data) return false
  return data.playtime_minutes > 0 || data.achievements_unlocked > 0
}

/**
 * Results that carry no information about the member's library: the library
 * read failed or came back empty, or the package could not be resolved to any
 * app. They look like "owns nothing" but say nothing about it.
 */
const UNREADABLE_REASONS: ReadonlySet<NoStatsReason | undefined> =
  new Set<NoStatsReason | undefined>(['library_unavailable', 'package_delisted'])

/**
 * Results that tell us nothing about how much the member had played before:
 * the three unreadable-or-absent states. A later readable pull rising from one
 * of these is the first real measurement, not play since the last check.
 */
const NO_BASELINE_REASONS: ReadonlySet<NoStatsReason | undefined> =
  new Set<NoStatsReason | undefined>([
    'library_unavailable',
    'package_delisted',
    'not_in_library',
  ])

/**
 * Whether a stored snapshot is a real playtime measurement that a later pull
 * can be compared against.
 */
export function hasPlaytimeBaseline(previous?: SteamPlayData): boolean {
  if (!previous) return false
  return !NO_BASELINE_REASONS.has(previous.no_stats_reason)
}

/** Stored snapshot kept as-is, stamped so the UI can tell it is stale. */
function keepPrevious(prev: SteamPlayData): GamePlayData {
  // `is_playtime_private` isn't persisted on the stored snapshot, so re-derive
  // it the same way aggregatePlayData does.
  return {
    ...prev,
    is_playtime_private:
      prev.playtime_minutes === 0 && prev.achievements_unlocked > 0,
    stats_hidden_at: Date.now(),
  }
}

/**
 * Merge a fresh Steam pull over what we already recorded, treating evidence as
 * monotonic — the same invariant `generate-challenge-data.ts` applies to
 * challenge progress.
 *
 * Steam stops reporting a library when the member flips their game-details
 * privacy, and `GetOwnedGames` also comes back empty on a transient API
 * failure; both surface here as `library_unavailable` with zero playtime. Left
 * to overwrite, one bad pull erases hours we had already proven and the member
 * reads as a 0% never-played hoarder forever after. So a pull carrying no
 * evidence never replaces a snapshot that had some, and playtime/achievements
 * only ever ratchet up. A snapshot that proves ownership or an achievement
 * list without any play is protected from an unreadable pull in the same way,
 * since the pull would otherwise flip it to "not owned, 0 achievements".
 */
export function mergePlayData(
  previous: SteamPlayData | undefined,
  fresh: GamePlayData,
): GamePlayData {
  if (!previous) return fresh
  const prev = previous

  // A recorded achievement total matters even before the first unlock.
  // Let the normal merge below retain it on a playtime-only refresh.
  const missingAchievements =
    prev.achievements_total > 0 && fresh.no_stats_reason === 'no_steam_stats'
  if (!hasPlayEvidence(prev) && !missingAchievements) {
    const provesLibraryState = prev.owned || prev.achievements_total > 0
    if (provesLibraryState && UNREADABLE_REASONS.has(fresh.no_stats_reason)) {
      return keepPrevious(prev)
    }
    return fresh
  }

  // The fresh pull can't see the library — keep everything we already knew.
  if (!hasPlayEvidence(fresh) && !missingAchievements) return keepPrevious(prev)

  // Both readable: floor each metric at its high-water mark. Playtime can only
  // grow in reality, so a drop means a partial read, not a member un-playing.
  const merged: GamePlayData = { ...fresh }
  const playtimeFloored = prev.playtime_minutes > fresh.playtime_minutes
  const achievementsFloored =
    prev.achievements_unlocked > fresh.achievements_unlocked
  if (playtimeFloored) {
    merged.playtime_minutes = prev.playtime_minutes
    merged.playtime_formatted = prev.playtime_formatted
  }

  // A floored metric means the fresh read was incomplete, so its other
  // figures cannot be trusted either: a package that resolved fewer of its
  // games also reports smaller achievement totals and a shorter breakdown.
  if (playtimeFloored || achievementsFloored) {
    merged.owned = fresh.owned || prev.owned
    merged.achievements_unlocked = Math.max(
      prev.achievements_unlocked,
      fresh.achievements_unlocked,
    )
    merged.achievements_total = Math.max(
      prev.achievements_total,
      fresh.achievements_total,
    )
    merged.achievements_percentage =
      merged.achievements_total > 0
        ? Number(
            (
              (merged.achievements_unlocked / merged.achievements_total) *
              100
            ).toFixed(1),
          )
        : 0
    if (
      prev.games_breakdown &&
      (!fresh.games_breakdown ||
        fresh.games_breakdown.length < prev.games_breakdown.length)
    ) {
      merged.games_breakdown = prev.games_breakdown
    }
  }

  // Library read fine but the achievement list did not this time (fresh
  // reports none where one was recorded): carry the recorded progress and the
  // flags that described it rather than the fresh "no stats" markers.
  if (fresh.achievements_total === 0 && prev.achievements_total > 0) {
    merged.achievements_unlocked = prev.achievements_unlocked
    merged.achievements_total = prev.achievements_total
    merged.achievements_percentage = prev.achievements_percentage
    merged.has_no_available_stats = prev.has_no_available_stats
    merged.no_stats_reason = prev.no_stats_reason
    if (merged.has_no_available_stats === undefined)
      delete merged.has_no_available_stats
    if (merged.no_stats_reason === undefined) delete merged.no_stats_reason
  }

  // HLTB length isn't available here; `applyPlayedThresholds` re-derives this
  // for every win once the game data is joined in.
  merged.never_played = !isGamePlayed(merged)
  return merged
}

/**
 * Re-derive `never_played` for every stored win against the play thresholds,
 * this time with the game's HLTB main-story length in hand.
 *
 * Steam pulls are budgeted, so most wins are not refetched on a given run;
 * sweeping all of them keeps one definition of "played" across the dataset
 * including games that expose playtime but no achievement stats.
 */
export function applyPlayedThresholds(
  users: Map<string, User>,
  giveaways: Giveaway[],
): number {
  const gameDataByKey = new Map<string, GamePrice>()
  for (const game of getGameData()) {
    if (game.app_id) gameDataByKey.set(`app/${game.app_id}`, game)
    if (game.package_id) gameDataByKey.set(`sub/${game.package_id}`, game)
  }

  const hltbByLink = new Map<string, number | null>()
  for (const giveaway of giveaways) {
    const game =
      (giveaway.app_id
        ? gameDataByKey.get(`app/${giveaway.app_id}`)
        : undefined) ??
      (giveaway.package_id
        ? gameDataByKey.get(`sub/${giveaway.package_id}`)
        : undefined)
    hltbByLink.set(giveaway.link, game?.hltb_main_story_hours ?? null)
  }

  let changed = 0
  for (const user of users.values()) {
    for (const won of user.giveaways_won ?? []) {
      const play = won.steam_play_data
      if (!play) continue
      if (play.has_no_available_stats && play.no_stats_reason !== 'no_steam_stats') continue
      const neverPlayed = !isGamePlayed(play, hltbByLink.get(won.link))
      if (play.never_played !== neverPlayed) {
        play.never_played = neverPlayed
        changed++
      }
    }
  }
  return changed
}

function countPendingWins(
  user: User,
  giveawayByLink: Map<string, Giveaway>,
  mode: PlaytimeMode,
): number {
  if (!user.giveaways_won?.length) return 0
  let n = 0
  for (const w of user.giveaways_won) {
    const ga = giveawayByLink.get(w.link)
    if (!ga?.app_id && !ga?.package_id) continue
    if (shouldFetchWin(w, mode)) n++
  }
  return n
}

/**
 * When was the member's stalest pending win last looked at? 0 means a win has
 * never been checked, which is the strongest claim on the run's budget.
 */
export function oldestPendingCheck(
  user: User,
  giveawayByLink: Map<string, Giveaway>,
  mode: PlaytimeMode,
): number {
  let oldest = Number.POSITIVE_INFINITY
  for (const w of user.giveaways_won ?? []) {
    const ga = giveawayByLink.get(w.link)
    if (!ga?.app_id && !ga?.package_id) continue
    if (!shouldFetchWin(w, mode)) continue
    oldest = Math.min(oldest, w.steam_play_data?.last_checked ?? 0)
  }
  return oldest === Number.POSITIVE_INFINITY ? 0 : oldest
}

// ---------------------------------------------------

// getGameInfo receives a giveaway link, then finds the HLTB data for the game
// and returns the game data
const getGameInfo = (link: string) => {
  const giveawayData = getGiveawayData().find((g) => g.link === link)
  const gameData = getGameData().find(
    (g) =>
      (g.app_id && g.app_id === giveawayData?.app_id) ||
      (g.package_id && g.package_id === giveawayData?.package_id),
  )
  return gameData
}

function calculateAchievementPercentages(giveaways: User['giveaways_won']) {
  const games = (giveaways || []).filter(
    (g) =>
      g.steam_play_data?.achievements_percentage !== undefined &&
      g.steam_play_data?.achievements_percentage !== null &&
      g.steam_play_data?.achievements_unlocked !== undefined &&
      g.steam_play_data?.achievements_total !== undefined,
  )

  if (games.length === 0) {
    return { averagePercentage: 0, totalPercentage: 0 }
  }

  // Average percentage per game
  const sumPercentages = games.reduce(
    (acc, g) => acc + (g.steam_play_data?.achievements_percentage || 0),
    0,
  )
  const averagePercentage = sumPercentages / games.length

  // True total percentage (weighted by achievements)
  const { totalEarned, totalPossible } = games.reduce(
    (acc, g) => {
      acc.totalEarned += g.steam_play_data?.achievements_unlocked || 0
      acc.totalPossible += g.steam_play_data?.achievements_total || 0
      return acc
    },
    { totalEarned: 0, totalPossible: 0 },
  )
  const totalPercentage =
    totalPossible > 0 ? (totalEarned / totalPossible) * 100 : 0

  // Return both, rounded to 2 decimals
  return {
    averagePercentage: Number(averagePercentage.toFixed(2)),
    totalPercentage: Number(totalPercentage.toFixed(2)),
  }
}

export class SteamGiftsUserFetcher {
  private readonly baseUrl = 'https://www.steamgifts.com'
  private readonly startUrl = '/group/WlYTQ/thegiveawaysclub/users'

  private buildSteamGiftsHeaders(): Record<string, string> {
    const cookie = process.env.SG_COOKIE
    const accessToken = process.env.SG_TOKEN

    return {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(accessToken ? { 'X-Access-Token': accessToken } : {}),
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    }
  }

  private async fetchPage(
    path: string,
    retryCount: number = 0,
  ): Promise<string> {
    const url = this.baseUrl + path
    console.log(`📄 Fetching: ${url}`)

    const response = await fetch(url, {
      method: 'GET',
      headers: this.buildSteamGiftsHeaders(),
    })

    // Read the body up front: a Cloudflare block can arrive with a 403/503 or even a
    // 2xx status, so detection has to look at the HTML, not just response.ok/status.
    const html = await response.text()
    const rateLimited =
      response.status === 429 ||
      response.status === 403 ||
      response.status === 503 ||
      response.statusText.includes('Too Many Requests') ||
      isRateLimitedHtml(html)

    if (rateLimited) {
      const errorMessage = `Rate limited fetching ${url}`
      console.log(`⚠️  Rate limit exceeded, retrying: ${url}`)
      if (retryCount < 3) {
        await delay(10000)
        return await this.fetchPage(path, retryCount + 1)
      }
      const error = new Error(errorMessage)
      logError(error, errorMessage)
      throw error
    }

    if (!response.ok) {
      const errorMessage = `Failed to fetch ${url}: ${response.statusText}`
      const error = new Error(errorMessage)
      logError(error, errorMessage)
      throw error
    }

    return html
  }

  private parseUsers(html: string): User[] {
    const $ = load(html)
    const users: User[] = []

    $('.table__row-outer-wrap').each((_, el) => {
      try {
        const $row = $(el)
        const $innerWrap = $row.find('.table__row-inner-wrap')

        // Get username and profile URL
        const $userLink = $innerWrap.find('.table__column__heading')
        const username = $userLink.text().trim()
        const profile_url = $userLink.attr('href') || ''

        // Get avatar URL from background-image style
        const $avatar = $innerWrap.find('.table_image_avatar')
        const avatarStyle = $avatar.attr('style') || ''
        const avatarMatch = avatarStyle.match(/background-image:url\((.*?)\)/)
        const avatar_url = avatarMatch ? avatarMatch[1] : ''

        // Get all columns (skip the first one which is the avatar/user info)
        const $columns = $innerWrap.find('.table__column--width-small')

        if ($columns.length >= 4 && username) {
          // Parse sent data (e.g., "5.0 ($279.95)")
          const sentText = $columns.eq(0).text().trim()
          const sentMatch = sentText.match(/([0-9.]+)\s*\(\$([0-9.,]+)\)/)
          const total_sent_count = sentMatch ? parseFloat(sentMatch[1]) : 0
          const total_sent_value = sentMatch
            ? parseFloat(sentMatch[2].replace(/,/g, ''))
            : 0

          // Parse received data (e.g., "0.0 ($0.00)")
          const receivedText = $columns.eq(1).text().trim()
          const receivedMatch = receivedText.match(
            /([0-9.]+)\s*\(\$([0-9.,]+)\)/,
          )
          const total_received_count = receivedMatch
            ? parseFloat(receivedMatch[1])
            : 0
          const total_received_value = receivedMatch
            ? parseFloat(receivedMatch[2].replace(/,/g, ''))
            : 0

          // Parse gift difference (e.g., "+5.0")
          const giftDiffText = $columns.eq(2).text().trim()
          const total_gift_difference =
            parseFloat(giftDiffText.replace(/[+$,]/g, '')) || 0

          // Parse value difference (e.g., "+$279.95")
          const valueDiffText = $columns.eq(3).text().trim()
          const total_value_difference =
            parseFloat(valueDiffText.replace(/[+$,]/g, '')) || 0

          users.push({
            username,
            profile_url,
            avatar_url,
            steam_id: '', // Populated later by fetchUserSteamInfo or synthetic key
            stats: {
              total_sent_count,
              total_sent_value,
              total_received_count,
              total_received_value,
              total_gift_difference,
              total_value_difference,
              // Initialize CV-specific and ratio stats to 0, will be calculated later
              fcv_sent_count: 0,
              rcv_sent_count: 0,
              ncv_sent_count: 0,
              fcv_received_count: 0,
              rcv_received_count: 0,
              ncv_received_count: 0,
              fcv_gift_difference: 0,
              real_total_sent_value: 0,
              real_total_received_value: 0,
              real_total_value_difference: 0,
              real_total_sent_count: 0,
              real_total_received_count: 0,
              real_total_gift_difference: 0,
              giveaway_ratio: 0,
              shared_sent_count: 0,
              shared_received_count: 0,
              giveaways_created: 0,
              giveaways_with_no_entries: 0,
              last_giveaway_created_at: null,
              last_giveaway_won_at: null,
            },
          })
        }
      } catch (error) {
        console.warn(`⚠️  Error parsing user row:`, error)
      }
    })

    return users
  }

  private getNextPage(html: string): string | null {
    const $ = load(html)
    const $pagination = $('.pagination__navigation')
    const $last = $pagination
      .find('a')
      .filter((_, a) => $(a).text().includes('Last'))

    if ($last.length) {
      const $next = $pagination
        .find('a')
        .filter((_, a) => $(a).text().includes('Next'))
      if ($next.length) {
        return $next.attr('href') || null
      }
    }

    return null
  }

  public async fetchUserSteamInfo(
    user: User,
  ): Promise<{
    steam_id: string | null
    steam_profile_url: string | null
    registered_at: number | null
    contributor_level: number | null
    last_online_at: number | null
  }> {
    try {
      const html = await this.fetchPage(user.profile_url)
      const $ = load(html)

      // Look for Steam profile link
      const $steamLink = $('a[href*="steamcommunity.com"]').filter((_, el) => {
        const href = $(el).attr('href') || ''
        return (
          href.includes('steamcommunity.com/profiles/') ||
          href.includes('steamcommunity.com/id/')
        )
      })

      let steam_id: string | null = null
      let steam_profile_url: string | null = null

      if ($steamLink.length > 0) {
        steam_profile_url = $steamLink.attr('href') || null
        if (steam_profile_url) {
          const steamIdMatch = steam_profile_url.match(/profiles\/(\d+)/)
          if (steamIdMatch) {
            steam_id = steamIdMatch[1]
          }
        }
      }

      const registered_at = parseRegisteredAt($)
      const contributor_level = parseContributorLevel($)
      const last_online_at = parseLastOnlineAt($)

      return {
        steam_id,
        steam_profile_url,
        registered_at,
        contributor_level,
        last_online_at,
      }
    } catch (error) {
      const errorMessage = `Error fetching Steam info for ${user.username}`
      console.warn(`⚠️  ${errorMessage}:`, error)
      logError(error, errorMessage)
      return {
        steam_id: null,
        steam_profile_url: null,
        registered_at: null,
        contributor_level: null,
        last_online_at: null,
      }
    }
  }

  public async calculateStats(
    user: User,
    giveaways: Giveaway[],
  ): Promise<UserGiveawaysStats> {
    const giveawayMap = new Map(giveaways.map((g) => [g.link, g]))

    // Deleted and ended-with-no-entries giveaways stay in the user's arrays
    // so they remain inspectable, but they must not count toward any stat.
    // Entries carry `deleted` going forward; fall back to the full giveaway
    // for data written before the flag was propagated.
    const isDeleted = (g: { link: string; deleted?: boolean }) =>
      g.deleted === true || giveawayMap.get(g.link)?.deleted === true
    const nowSec = Date.now() / 1000
    const nonDeletedCreated = (user.giveaways_created ?? []).filter(
      (g) => !isDeleted(g),
    )
    const countingCreated = nonDeletedCreated.filter(
      (g) => !(g.end_timestamp < nowSec && (g.entries ?? 0) === 0),
    )
    const countingWon = (user.giveaways_won ?? []).filter((g) => !isDeleted(g))

    const userStats: Omit<
      UserGiveawaysStats,
      | 'total_sent_count'
      | 'total_sent_value'
      | 'total_received_count'
      | 'total_received_value'
      | 'total_gift_difference'
      | 'total_value_difference'
    > = {
      fcv_sent_count: 0,
      rcv_sent_count: 0,
      ncv_sent_count: 0,
      fcv_received_count: 0,
      rcv_received_count: 0,
      ncv_received_count: 0,
      fcv_gift_difference: 0,
      giveaway_ratio: 0,
      // Add new stats for real values
      real_total_sent_value: 0,
      real_total_received_value: 0,
      real_total_value_difference: 0,
      real_total_sent_count: 0,
      real_total_received_count: 0,
      real_total_gift_difference: 0,
      // Initialize shared giveaway counts
      shared_sent_count: 0,
      shared_received_count: 0,
      giveaways_created: 0,
      giveaways_with_no_entries: 0,
      // Initialize last activity timestamps
      last_giveaway_created_at: countingCreated.length
        ? Math.max(...countingCreated.map((g) => g.created_timestamp))
        : null,
      last_giveaway_won_at: countingWon.length
        ? Math.max(...countingWon.map((g) => g.end_timestamp))
        : null,
      first_seen_at: computeFirstSeenAt(user),
    }

    // Build game price lookup from the memoized game-data file
    const gamePriceMap = new Map<string, GamePrice>()
    for (const game of getGameData()) {
      if (game.app_id) {
        gamePriceMap.set(`app/${game.app_id}`, game)
      }
      if (game.package_id) {
        gamePriceMap.set(`sub/${game.package_id}`, game)
      }
    }
    const pointsManager = GiveawayPointsManager.getInstance()
    const decreasedRatioCache = new Map<
      string,
      import('../api/fetch-proof-of-play').DecreasedRatioData[]
    >()
    const getDecreasedRatiosForGiveaway = async (
      id: string,
    ): Promise<import('../api/fetch-proof-of-play').DecreasedRatioData[]> => {
      if (decreasedRatioCache.has(id)) return decreasedRatioCache.get(id) || []
      const rows = (await pointsManager.getDecreasedRatioById(id)) || []
      decreasedRatioCache.set(id, rows)
      return rows
    }

    // Count sent giveaways by CV status and calculate real values. The
    // no-entries stat deliberately uses the wider non-deleted set — those
    // giveaways are excluded from every other count.
    if (nonDeletedCreated.length) {
      const giveawaysWithNoEntriesCount = nonDeletedCreated.filter(
        (giveaway) => 'had_winners' in giveaway && !giveaway.had_winners,
      ).length

      userStats.giveaways_created = countingCreated.length
      userStats.giveaways_with_no_entries = giveawaysWithNoEntriesCount ?? 0

      for (const createdGiveaway of countingCreated) {
        if (!createdGiveaway.had_winners) {
          continue
        }

        // Track shared giveaways
        if (createdGiveaway.is_shared) {
          userStats.shared_sent_count +=
            createdGiveaway.winners?.filter((w) => w.activated).length ?? 0
          continue
        }

        const fullGiveaway = giveawayMap.get(createdGiveaway.link)
        if (!fullGiveaway) {
          continue
        }

        const giveawayId = createdGiveaway.link.split('/')[0]
        const decreasedRatios = await getDecreasedRatiosForGiveaway(giveawayId)

        createdGiveaway.winners?.forEach((winner) => {
          if (!winner.activated) return

          let gamePrice: GamePrice | undefined
          if (fullGiveaway.app_id) {
            gamePrice = gamePriceMap.get(`app/${fullGiveaway.app_id}`)
          } else if (fullGiveaway.package_id) {
            gamePrice = gamePriceMap.get(`sub/${fullGiveaway.package_id}`)
          }

          const decreasedRatioMatch = winner.name
            ? decreasedRatios.find(
                (r) =>
                  r.winner.toLowerCase().trim() ===
                  winner.name!.toLowerCase().trim(),
              )
            : undefined

          if (decreasedRatioMatch) {
            console.log(
              `⚠️  Freebie ratio match found for ${createdGiveaway.name} and winner ${winner.name}: giftWeight: ${decreasedRatioMatch.giftWeight} winWeight: ${decreasedRatioMatch.winWeight}`,
            )
          }

          const weight = Math.min(1, decreasedRatioMatch?.giftWeight || 1)

          switch (createdGiveaway.cv_status) {
            case 'FULL_CV':
              userStats.fcv_sent_count += weight
              userStats.real_total_sent_count += weight
              if (gamePrice) {
                const finalValue = (gamePrice.price_usd_full / 100) * weight
                debug(
                  `Adding Full CV value for ${createdGiveaway.name}: ${finalValue}`,
                )
                userStats.real_total_sent_value += Number(finalValue.toFixed(2))
              }
              break
            case 'REDUCED_CV':
              userStats.rcv_sent_count += weight
              if (gamePrice) {
                userStats.real_total_sent_value += Number(
                  ((gamePrice.price_usd_reduced / 100) * weight).toFixed(2),
                ) // Convert cents to dollars and round to 2 decimals
              }
              break
            case 'NO_CV':
              userStats.ncv_sent_count += weight
              // No value added for NO_CV games
              break
          }
        })
      }

      debug(`Total sent value: ${userStats.real_total_sent_value}`)
    }

    // Count received giveaways by CV status and calculate real values
    if (user.giveaways_won) {
      let fcvWonWithoutIPlayedBroWeighted = 0
      for (const wonGiveaway of countingWon) {
        // Track shared giveaways
        if (wonGiveaway.is_shared) {
          userStats.shared_received_count++
          continue
        }

        const fullGiveaway = giveawayMap.get(wonGiveaway.link)
        if (!fullGiveaway) {
          continue
        }

        let gamePrice: GamePrice | undefined
        if (fullGiveaway.app_id) {
          gamePrice = gamePriceMap.get(`app/${fullGiveaway.app_id}`)
        } else if (fullGiveaway.package_id) {
          gamePrice = gamePriceMap.get(`sub/${fullGiveaway.package_id}`)
        }

        const giveawayId = wonGiveaway.link.split('/')[0]
        const decreasedRatios = await getDecreasedRatiosForGiveaway(giveawayId)
        const weightEntry = decreasedRatios.find(
          (r) =>
            r.winner.toLowerCase().trim() ===
            user.username.toLowerCase().trim(),
        )
        const weight = Math.min(1, weightEntry?.winWeight || 1)

        switch (wonGiveaway.cv_status) {
          case 'FULL_CV':
            userStats.real_total_received_count += weight
            userStats.fcv_received_count += weight
            if (gamePrice) {
              userStats.real_total_received_value += Number(
                ((gamePrice.price_usd_full / 100) * weight).toFixed(2),
              ) // Convert cents to dollars and round to 2 decimals
            }
            if (!wonGiveaway.i_played_bro) {
              fcvWonWithoutIPlayedBroWeighted += weight
            }
            break
          case 'REDUCED_CV':
            userStats.rcv_received_count += weight
            if (gamePrice) {
              userStats.real_total_received_value += Number(
                ((gamePrice.price_usd_reduced / 100) * weight).toFixed(2),
              ) // Convert cents to dollars and round to 2 decimals
            }
            break
          case 'NO_CV':
            userStats.ncv_received_count += weight
            // No value added for NO_CV games
            break
        }
      }
      userStats.fcv_gift_difference =
        userStats.fcv_sent_count - userStats.fcv_received_count

      userStats.giveaway_ratio =
        userStats.fcv_sent_count - fcvWonWithoutIPlayedBroWeighted / 3
    }

    // Calculate real value differences
    userStats.real_total_value_difference = Number(
      (
        userStats.real_total_sent_value - userStats.real_total_received_value
      ).toFixed(2),
    )
    userStats.real_total_gift_difference = Number(
      (
        userStats.real_total_sent_count - userStats.real_total_received_count
      ).toFixed(2),
    )

    // Round weighted stats to 2 decimals where applicable
    const round2 = (n: number) => Number(n.toFixed(2))
    userStats.fcv_sent_count = round2(userStats.fcv_sent_count)
    userStats.rcv_sent_count = round2(userStats.rcv_sent_count)
    userStats.ncv_sent_count = round2(userStats.ncv_sent_count)
    userStats.fcv_received_count = round2(userStats.fcv_received_count)
    userStats.rcv_received_count = round2(userStats.rcv_received_count)
    userStats.ncv_received_count = round2(userStats.ncv_received_count)
    userStats.real_total_sent_count = round2(userStats.real_total_sent_count)
    userStats.real_total_received_count = round2(
      userStats.real_total_received_count,
    )
    userStats.fcv_gift_difference = round2(userStats.fcv_gift_difference)
    userStats.real_total_sent_value = round2(userStats.real_total_sent_value)
    userStats.real_total_received_value = round2(
      userStats.real_total_received_value,
    )
    userStats.real_total_value_difference = round2(
      userStats.real_total_value_difference,
    )
    userStats.real_total_gift_difference = round2(
      userStats.real_total_gift_difference,
    )
    userStats.giveaway_ratio = round2(userStats.giveaway_ratio ?? 0)

    // Calculate achievement percentages
    const wonGiveawaysWithAchievements = countingWon.filter(
      (g) =>
        g.steam_play_data?.achievements_percentage !== undefined &&
        g.steam_play_data?.achievements_percentage !== null,
    )

    if (wonGiveawaysWithAchievements.length > 0) {
      const allAchievementsData = calculateAchievementPercentages(
        wonGiveawaysWithAchievements,
      )
      userStats.total_achievements_percentage = Math.round(
        allAchievementsData.totalPercentage,
      )
      userStats.average_achievements_percentage = Math.round(
        allAchievementsData.averagePercentage,
      )

      const realWonGiveawaysWithAchievements =
        wonGiveawaysWithAchievements.filter(
          (g) => !g.is_shared && g.cv_status === 'FULL_CV',
        )

      const realAchievementsData = calculateAchievementPercentages(
        realWonGiveawaysWithAchievements,
      )

      userStats.real_total_achievements_percentage = Math.round(
        realAchievementsData.totalPercentage,
      )
      userStats.real_average_achievements_percentage = Math.round(
        realAchievementsData.averagePercentage,
      )

      const hasMissingAchievementsData = wonGiveawaysWithAchievements.some(
        (g) => g.steam_play_data?.has_no_available_stats,
      )

      userStats.has_missing_achievements_data = hasMissingAchievementsData
    }

    return userStats as UserGiveawaysStats
  }

  public async updateSteamPlayData(
    users: Map<string, User>,
    giveaways: Giveaway[],
    options: UpdatePlayDataOptions = {},
  ): Promise<void> {
    const mode = options.mode ?? resolvePlaytimeMode()
    const budgetMinutes = options.budgetMinutes ?? resolveBudgetMinutes()
    const startTime = Date.now()
    const budgetMs =
      budgetMinutes != null ? budgetMinutes * 60_000 : Number.POSITIVE_INFINITY

    console.log(
      `🎮 Updating Steam play data — mode=${mode}` +
        (budgetMinutes != null ? `, budget=${budgetMinutes}min` : ''),
    )

    let steamCheckedCount = 0
    let steamErrorCount = 0
    let steamSkippedCount = 0
    let noStatsAvailableCount = 0

    const giveawayByLink = new Map(giveaways.map((g) => [g.link, g]))

    // Queue every candidate user whose wins need attention under this mode's
    // policy, longest-unchecked first so the member whose data has gone
    // stalest is served before one refreshed yesterday. Backlog size only
    // breaks ties: ordering by it alone is effectively a fixed order (a
    // member's win count barely moves), so once a run starts stopping partway
    // down the queue, the same tail never gets reached again.
    type ScoredUser = { user: User; pendingCount: number; oldestCheck: number }
    const scoredUsers: ScoredUser[] = []
    for (const user of users.values()) {
      if (!user.steam_id || user.steam_id.startsWith('username:')) continue
      if (!user.giveaways_won?.length) continue
      const pendingCount = countPendingWins(user, giveawayByLink, mode)
      if (pendingCount === 0) continue
      const oldestCheck = oldestPendingCheck(user, giveawayByLink, mode)
      scoredUsers.push({ user, pendingCount, oldestCheck })
    }
    scoredUsers.sort(
      (a, b) => a.oldestCheck - b.oldestCheck || b.pendingCount - a.pendingCount,
    )

    const totalUsers = scoredUsers.length
    let processedUsers = 0
    let budgetHit = false

    for (const { user, pendingCount } of scoredUsers) {
      if (Date.now() - startTime > budgetMs) {
        budgetHit = true
        break
      }
      processedUsers++
      const username = user.username
      console.log(
        `[${processedUsers}/${totalUsers}] 🎮 ${username} (${pendingCount} pending)`,
      )

      try {
        const visibility = await steamChecker.checkProfileVisibility(
          user.steam_id,
        )
        user.steam_profile_is_private = !visibility.is_public
      } catch (error) {
        // A failed request says nothing about the profile: leave
        // `steam_profile_is_private` as stored and retry this member next run.
        const errorMessage = `Error checking profile visibility for ${user.username} (${user.steam_id})`
        console.warn(`⚠️  ${errorMessage}:`, error)
        logError(error, errorMessage)
        continue
      }

      if (user.steam_profile_is_private) {
        console.log(`🙈 Skipping ${username} (profile is private)`)
        users.set(username, user)
        continue
      }

      let userUpdated = false
      let playedSinceLastCheck = false
      const updatedGiveawaysWon = [...user.giveaways_won!]

      // Within a user: missing-data wins first, then by most-recent end
      // timestamp. Same idea — squeeze the most valuable work first.
      const targets = updatedGiveawaysWon
        .map((w, idx) => ({ w, idx }))
        .filter(({ w }) => {
          const ga = giveawayByLink.get(w.link)
          if (!ga?.app_id && !ga?.package_id) return false
          return shouldFetchWin(w, mode)
        })
        .sort((a, b) => {
          const aMissing = a.w.steam_play_data == null ? 1 : 0
          const bMissing = b.w.steam_play_data == null ? 1 : 0
          if (aMissing !== bMissing) return bMissing - aMissing
          return b.w.end_timestamp - a.w.end_timestamp
        })

      for (const { idx } of targets) {
        if (Date.now() - startTime > budgetMs) {
          budgetHit = true
          break
        }
        const wonGame = updatedGiveawaysWon[idx]
        const giveaway = giveawayByLink.get(wonGame.link)!

        if (
          wonGame.steam_play_data?.has_no_available_stats &&
          wonGame.steam_play_data?.last_checked &&
          Date.now() - wonGame.steam_play_data.last_checked <
            2 * 24 * 60 * 60 * 1000
        ) {
          noStatsAvailableCount++
          continue
        }

        try {
          debug(`Checking Steam data for ${username}: ${wonGame.name}`)
          const gamePlayData = await steamChecker.getGamePlayData(
            user.steam_id,
            giveaway.app_id ?? giveaway.package_id!,
            giveaway.package_id ? 'sub' : 'app',
            wonGame.name,
          )

          if (gamePlayData) {
            // A pull that can't read the library must not erase playtime we
            // already proved — merge over the previous snapshot instead of
            // replacing it.
            const mergedPlayData = mergePlayData(
              wonGame.steam_play_data,
              gamePlayData,
            )

            // Total playtime never decreases, so any rise since the last
            // snapshot means the member actually played this game recently.
            // The first measurement of a win has nothing to compare against,
            // so it never counts as recent play.
            if (
              hasPlaytimeBaseline(wonGame.steam_play_data) &&
              mergedPlayData.playtime_minutes >
                wonGame.steam_play_data!.playtime_minutes
            ) {
              playedSinceLastCheck = true
            }

            let isPotentiallyIdling =
              wonGame.steam_play_data?.is_potentially_idling

            const isWhitelisted = IDLE_GAMES_WHITELIST.includes(
              giveaway.app_id ?? giveaway.package_id!,
            )

            if (isPotentiallyIdling && isWhitelisted) {
              isPotentiallyIdling = undefined
            } else if (mergedPlayData.achievements_total === 0) {
              isPotentiallyIdling = undefined
            } else if (
              !isWhitelisted &&
              !isPotentiallyIdling &&
              mergedPlayData.achievements_total > 0 &&
              mergedPlayData.achievements_unlocked === 0 &&
              mergedPlayData.playtime_minutes > 180
            ) {
              isPotentiallyIdling = true
            }

            if (
              isPotentiallyIdling &&
              mergedPlayData.achievements_total > 0 &&
              mergedPlayData.achievements_unlocked > 0
            ) {
              isPotentiallyIdling = false
            }

            // The idling flag is recomputed above from the merged figures; a
            // snapshot kept from the previous pull must not smuggle its old
            // flag back in once that logic has cleared it.
            const { is_potentially_idling: _staleIdling, ...mergedFields } =
              mergedPlayData as GamePlayData & {
                is_potentially_idling?: boolean
              }

            updatedGiveawaysWon[idx] = {
              ...wonGame,
              steam_play_data: {
                ...mergedFields,
                last_checked: Date.now(),
                ...(isPotentiallyIdling !== undefined && {
                  is_potentially_idling: isPotentiallyIdling,
                }),
              },
            }
            userUpdated = true
            steamCheckedCount++
          } else {
            console.log(
              `⚠️  No valid Steam data returned for ${username}: ${wonGame.name}`,
            )
            steamErrorCount++
          }

          await delay(1000)
        } catch (error) {
          const errorMessage = `Error checking Steam data for ${username}/${wonGame.name}`
          console.warn(`⚠️  ${errorMessage}:`, error)
          logError(error, errorMessage)
          steamErrorCount++
          await delay(1000)
        }
      }

      if (userUpdated) {
        users.set(username, {
          ...user,
          giveaways_won: updatedGiveawaysWon,
          ...(playedSinceLastCheck && { last_played_at: Date.now() }),
        })
      }

      if (budgetHit) break
    }

    // Tally anything still pending across the rest of the queue so the
    // run summary makes the leftover work obvious.
    if (budgetHit) {
      for (let i = processedUsers; i < scoredUsers.length; i++) {
        steamSkippedCount += scoredUsers[i].pendingCount
      }
      console.log(
        `⏲️  Budget exhausted after ${processedUsers}/${totalUsers} users — ${steamSkippedCount} wins deferred to next run`,
      )
    }

    const rescored = applyPlayedThresholds(users, giveaways)

    console.log(`🎮 Steam data update complete (mode=${mode}):`)
    console.log(`  • Played re-scored:   ${rescored}`)
    console.log(`  • Users processed:    ${processedUsers}/${totalUsers}`)
    console.log(`  • Wins checked:       ${steamCheckedCount}`)
    console.log(`  • Wins deferred:      ${steamSkippedCount}`)
    console.log(`  • No stats available: ${noStatsAvailableCount}`)
    console.log(`  • Errors:             ${steamErrorCount}`)
    const stale = countStaleWins(users, giveawayByLink, Date.now())
    if (steamErrorCount || stale) {
      console.warn(
        `::warning title=Steam playtime::${steamErrorCount} lookup errors, ${stale} released wins missing a check for over 7 days`,
      )
    }
  }

  public async enrichUsersWithGiveaways(
    existingUsers: Map<string, User>,
    giveaways: Giveaway[],
  ): Promise<void> {
    console.log(`\n🎁 Enriching users with giveaway data...`)

    const pointsManager = GiveawayPointsManager.getInstance()
    const allPointsData = await pointsManager.getAllGiveaways()
    // Create a map of arrays to store multiple entries per giveaway ID
    const pointsMap = new Map<string, GiveawayData[]>()
    allPointsData.forEach((pointData) => {
      const entries = pointsMap.get(pointData.id) || []
      entries.push(pointData)
      pointsMap.set(pointData.id, entries)
    })

    // Load steam_id_map for previous username lookups (points data uses usernames)
    const steamIdMapPath = '../website/public/data/steam_id_map.json'
    const steamIdMapForEnrich: SteamIdMap = existsSync(steamIdMapPath)
      ? JSON.parse(readFileSync(steamIdMapPath, 'utf-8'))
      : {}

    let enrichedCount = 0
    const now = Date.now() / 1000 // Current timestamp in seconds
    const totalUsers = existingUsers.size

    // Pre-build lookup maps for O(1) access instead of O(giveaways) per user
    const gameDataByKey = new Map<string, GamePrice>()
    for (const game of getGameData()) {
      if (game.app_id) gameDataByKey.set(`app/${game.app_id}`, game)
      if (game.package_id) gameDataByKey.set(`sub/${game.package_id}`, game)
    }
    const gameDataFor = (giveaway: Giveaway): GamePrice | undefined =>
      (giveaway.app_id ? gameDataByKey.get(`app/${giveaway.app_id}`) : undefined) ??
      (giveaway.package_id
        ? gameDataByKey.get(`sub/${giveaway.package_id}`)
        : undefined)

    const giveawaysByCreator = new Map<string, Giveaway[]>()
    const giveawaysByWinner = new Map<string, Giveaway[]>()
    for (const giveaway of giveaways) {
      // Creator map
      const creatorGiveaways = giveawaysByCreator.get(giveaway.creator) || []
      creatorGiveaways.push(giveaway)
      giveawaysByCreator.set(giveaway.creator, creatorGiveaways)

      // Winner map (keyed by winner steam_id)
      if (giveaway.winners) {
        for (const winner of giveaway.winners) {
          if (winner.name && winner.status === 'received') {
            const winnerGiveaways = giveawaysByWinner.get(winner.name) || []
            winnerGiveaways.push(giveaway)
            giveawaysByWinner.set(winner.name, winnerGiveaways)
          }
        }
      }
    }

    // Process each user
    for (const [username, user] of existingUsers) {
      enrichedCount++
      // Get all giveaways created by this user (creator is now steam_id)
      const userGiveaways = giveawaysByCreator.get(user.steam_id) || []

      const giveawaysWon: NonNullable<User['giveaways_won']> = []
      const giveawaysCreated: NonNullable<User['giveaways_created']> = []

      // Create a map of existing won games to preserve Steam data
      const existingWonGames = new Map(
        user.giveaways_won?.map((game) => [game.link, game]) || [],
      )

      // Find giveaways won by this user via pre-built winner map (O(1) lookup)
      const wonGiveawaysList = giveawaysByWinner.get(user.steam_id) || []
      for (const giveaway of wonGiveawaysList) {
        const winner = giveaway.winners!.find(w => w.name === user.steam_id && w.status === 'received')
        if (winner) {
              const giveawayId = giveaway.link.split('/')[0]
              const pointsDataEntries = pointsMap.get(giveawayId) || []
              // Find the specific entry for this winner (points data uses usernames)
              // Try current username first, then previous usernames
              const usernames = [username]
              const mapEntry = steamIdMapForEnrich[user.steam_id]
              if (mapEntry) {
                for (const prev of mapEntry.previous) {
                  usernames.push(prev.username)
                }
              }
              const pointsData = pointsDataEntries.find((entry) => {
                const entryWinner = entry.winner?.toLowerCase().trim()
                return usernames.some((n) => n.toLowerCase().trim() === entryWinner)
              })

              // using this to debug, running via generate-members-data script
              if (process.env.DEBUG === 'true') {
                debug(`Points data for ${giveaway.name}:`, pointsData)
              }

              // Get existing game data to preserve Steam data
              const existingGame = existingWonGames.get(giveaway.link)

              // Release status travels with the win so the Discord handlers
              // and the UI can honour it without loading game_data.json.
              // Stamped only while unreleased, so it clears itself on the
              // first run after the game comes out.
              const gameInfo = gameDataFor(giveaway)

              const giveawayData: NonNullable<User['giveaways_won']>[0] = {
                name: giveaway.name,
                link: giveaway.link,
                cv_status: giveaway.cv_status || 'FULL_CV',
                status: winner.status,
                end_timestamp: giveaway.end_timestamp,
                required_play: giveaway.required_play || false,
                is_shared: giveaway.is_shared || false,
                ...(gameInfo?.coming_soon === true && {
                  unreleased: true,
                  release_date: gameInfo.release_date ?? null,
                }),
                // Deleted GAs stay in the array for inspection but are
                // excluded from every stat in calculateStats.
                ...(giveaway.deleted && {
                  deleted: true,
                  deleted_reason: giveaway.deleted_reason,
                }),
                // Preserve existing Steam data if it exists
                steam_play_data: existingGame?.steam_play_data,
              }

              if (pointsData) {
                if (pointsData.ipbStatus) {
                  giveawayData.ipb_sheet_status = pointsData.ipbStatus
                }
                if (pointsData.playRequirements?.status) {
                  giveawayData.required_play_sheet_status =
                    pointsData.playRequirements.status
                }

                if (pointsData.completedIplayBro) {
                  giveawayData.i_played_bro =
                    pointsData.completedIplayBro ?? false
                }

                if (
                  pointsData.playRequirements &&
                  !pointsData.playRequirements.ignoreRequirements
                ) {
                  giveawayData.required_play = true
                  giveawayData.required_play_meta = {
                    requirements_met:
                      pointsData.playRequirements.playRequirementsMet ?? false,
                    deadline_in_months:
                      pointsData.playRequirements.deadlineInMonths,
                    ...(pointsData.playRequirements.deadline && {
                      deadline: pointsData.playRequirements.deadline,
                    }),
                    ...(pointsData.playRequirements.additionalNotes && {
                      additional_notes:
                        pointsData.playRequirements.additionalNotes,
                    }),
                  }
                } else if (
                  pointsData.playRequirements &&
                  pointsData.playRequirements.ignoreRequirements
                ) {
                  // The sheet marks the requirement not applicable ("NA", "N/A", …).
                  giveawayData.required_play = false
                }
              }

              giveawaysWon.push(giveawayData)
        }
      }

      // Find giveaways created by this user via pre-built creator map (O(1) lookup)
      for (const giveaway of userGiveaways) {
          const giveawayCreated: NonNullable<User['giveaways_created']>[0] = {
            name: giveaway.name,
            link: giveaway.link,
            cv_status: giveaway.cv_status || 'FULL_CV',
            entries: giveaway.entry_count,
            copies: giveaway.copies,
            created_timestamp: giveaway.created_timestamp,
            end_timestamp: giveaway.end_timestamp,
            required_play: giveaway.required_play || false,
            is_shared: giveaway.is_shared || false,
            // Deleted GAs stay in the array for inspection but are
            // excluded from every stat in calculateStats.
            ...(giveaway.deleted && {
              deleted: true,
              deleted_reason: giveaway.deleted_reason,
            }),
          }

          const giveawayId = giveaway.link.split('/')[0]
          const pointsDataEntries = pointsMap.get(giveawayId) || []

          // For created giveaways, check if any winner has completed the requirements
          const anyWinnerCompletedIPlayBro = pointsDataEntries.some(
            (entry) => entry.completedIplayBro,
          )
          const anyWinnerMetRequirements = pointsDataEntries.some(
            (entry) => entry.playRequirements?.playRequirementsMet,
          )

          if (pointsDataEntries.length > 0) {
            // Take the first entry for deadline info since it should be the same for all winners
            const firstEntry = pointsDataEntries[0]

            if (firstEntry.completedIplayBro !== undefined) {
              giveawayCreated.i_played_bro = anyWinnerCompletedIPlayBro
            }

            if (firstEntry.playRequirements) {
              giveawayCreated.required_play_meta = {
                requirements_met: anyWinnerMetRequirements,
                deadline: firstEntry.playRequirements.deadline,
                deadline_in_months:
                  firstEntry.playRequirements.deadlineInMonths,
                additional_notes: firstEntry.playRequirements.additionalNotes,
              }
            }
          }

          // Only set had_winners if the giveaway has ended
          if (giveaway.end_timestamp < now) {
            giveawayCreated.had_winners = giveaway.hasWinners || false
          }

          // Add winner details if there are winners
          if (giveaway.winners && giveaway.winners.length > 0) {
            giveawayCreated.winners = giveaway.winners.map((winner) => ({
              name: winner.name,
              winner_username: winner.winner_username,
              status: winner.status,
              activated: winner.name !== null && winner.status === 'received',
            }))
          }

          giveawaysCreated.push(giveawayCreated)
      }

      // Update user with giveaway information
      const updatedUser: User = {
        ...user,
        giveaways_won: giveawaysWon.length > 0 ? giveawaysWon : undefined,
        giveaways_created:
          giveawaysCreated.length > 0 ? giveawaysCreated : undefined,
        // Preserve Steam-related data
        steam_id: user.steam_id,
        steam_profile_url: user.steam_profile_url,
        steam_profile_is_private: user.steam_profile_is_private,
        country_code: user.country_code,
      }

      // Calculate user stats
      const userStats = await this.calculateStats(updatedUser, giveaways)
      updatedUser.stats = {
        ...updatedUser.stats,
        ...userStats,
      }

      existingUsers.set(username, updatedUser)

      const wonCount = giveawaysWon.length
      const createdCount = giveawaysCreated.length
      console.log(
        `[${enrichedCount}/${totalUsers}] ✅ ${username}: ${wonCount} won, ${createdCount} created`,
      )
    }

    console.log(`📊 Enriched ${enrichedCount} users with giveaway data`)
  }

  /**
   * Loads existing users from file (keyed by steam_id) and returns a Map keyed by username
   * for internal processing (matching against HTML-scraped data which uses usernames).
   */
  private loadExistingUsers(filename: string): Map<string, User> {
    const userMap = new Map<string, User>()

    if (existsSync(filename)) {
      try {
        const data = readFileSync(filename, 'utf-8')
        const existingData: UserGroupData = JSON.parse(data)

        // File is keyed by steam_id, but we build Map by username for merging
        const userList = Object.values(existingData.users)

        for (const user of userList) {
          userMap.set(user.username, user)
        }

        console.log(`📁 Loaded ${userList.length} existing users`)
        if (existingData.lastUpdated) {
          console.log(
            `📅 Last updated: ${new Date(
              existingData.lastUpdated,
            ).toLocaleString()}`,
          )
        }
      } catch (error) {
        console.warn(`⚠️  Could not load existing file: ${error}`)
      }
    } else {
      console.log('📄 No existing file found, starting fresh')
    }

    return userMap
  }

  private async _fetchAllUsersFromPages(): Promise<User[]> {
    const allScrapedUsers: User[] = []
    let currentPath: string | null = this.startUrl
    let pagesFetched = 0

    console.log('📄 Fetching all user pages...')
    while (currentPath) {
      let html: string
      try {
        html = await this.fetchPage(currentPath)
        pagesFetched++
      } catch (error) {
        // fetchPage already retries 403/429/503 up to 3 times before
        // throwing, so a throw here means the block persisted. Silently
        // ending pagination at that point would hand back a truncated
        // member list indistinguishable from a real end-of-list, and
        // downstream logic would misclassify the missing members as
        // having left the group. Fail the run instead.
        const errorMessage = `Failed to fetch page ${pagesFetched + 1} while scraping group members: ${this.baseUrl}${currentPath}`
        console.error(`❌ ${errorMessage}:`, error)
        logError(error, errorMessage)
        throw new Error(
          `${errorMessage} (fetched ${allScrapedUsers.length} users across ${pagesFetched} pages before failing): ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      const usersOnPage = this.parseUsers(html)
      if (usersOnPage.length === 0) {
        console.log('📭 No more users found.')
        break
      }

      allScrapedUsers.push(...usersOnPage)
      console.log(
        `   ... found ${usersOnPage.length} users on page ${pagesFetched}. Total: ${allScrapedUsers.length}`,
      )

      // Get next page
      currentPath = this.getNextPage(html)

      if (currentPath) {
        // Add delay to avoid rate limiting
        await delay(1000)
      }
    }
    console.log(
      `✅ Fetched a total of ${allScrapedUsers.length} users from ${pagesFetched} pages this run.`,
    )
    return allScrapedUsers
  }

  public calculateUserWarnings(user: User, giveaways: Giveaway[]): string[] {
    let warnings: string[] = []
    const unplayedRequiredPlayGiveaways =
      user.giveaways_won?.filter(isUnfulfilledRequiredPlay) ?? []
    if (unplayedRequiredPlayGiveaways.length >= 2) {
      warnings.push('unplayed_required_play_giveaways')

      // Only entries in giveaways that are still OPEN count as a violation:
      // an entry in an ended giveaway can no longer be withdrawn, so flagging
      // it would keep the warning alive long after there's nothing to act on.
      const nowSec = Date.now() / 1000
      const openEnteredGiveaways = (getUserEntries()[user.steam_id] || [])
        .map((g) => giveaways.find((ga) => ga.link === g.link))
        .filter(
          (g): g is Giveaway => g !== undefined && g.end_timestamp > nowSec,
        )

      if (unplayedRequiredPlayGiveaways.length === 2) {
        if (openEnteredGiveaways.some((g) => g.required_play)) {
          warnings.push('illegal_entered_required_play_giveaways')
        }
      } else if (
        unplayedRequiredPlayGiveaways.length >= 3 &&
        openEnteredGiveaways.length > 0
      ) {
        warnings.push('illegal_entered_any_giveaways')
      }
    }

    const gamesThatNeedRequirePlayReview = user.giveaways_won?.filter((g) => {
      const gameData = getGameInfo(g.link)

      const hasHalfAchievements =
        g.steam_play_data?.achievements_percentage &&
        g.steam_play_data?.achievements_percentage >= 50
      const hasPotentiallyCompletedMainStory =
        g.steam_play_data?.playtime_minutes &&
        g.steam_play_data?.playtime_minutes >=
          (gameData?.hltb_main_story_hours || 0) * 0.9 * 60

      // console.log({
      //   playData: g.steam_play_data,
      //   gameData,
      //   hltbCalculated: (gameData?.hltb_main_story_hours || 0) * 0.9 * 60,
      // })
      const hasOver15HoursPlaytime =
        g.steam_play_data?.playtime_minutes &&
        g.steam_play_data?.playtime_minutes >= 15 * 60

      const shouldReview =
        hasHalfAchievements ||
        hasPotentiallyCompletedMainStory ||
        hasOver15HoursPlaytime

      return isUnfulfilledRequiredPlay(g) && shouldReview
    })

    if (
      gamesThatNeedRequirePlayReview?.length &&
      gamesThatNeedRequirePlayReview.length > 0
    ) {
      warnings.push('required_plays_need_review')
    }

    // Add warning for play required wins with less than 15 days remaining
    const oneDayMs = 24 * 60 * 60 * 1000
    const unfulfilledRequiredPlayDays = unplayedRequiredPlayGiveaways.map((g) =>
      daysUntilDeadline(g),
    )

    const hasSoonExpiringRequiredPlays = unfulfilledRequiredPlayDays.some(
      (daysRemaining) =>
        daysRemaining >= 0 && daysRemaining < DEADLINE_WARNING_DAYS,
    )
    const hasExpiredRequiredPlays = unfulfilledRequiredPlayDays.some(
      (daysRemaining) => daysRemaining < 0,
    )

    if (hasSoonExpiringRequiredPlays) {
      warnings.push('required_play_deadline_within_15_days')
    }
    if (hasExpiredRequiredPlays) {
      warnings.push('required_play_deadline_expired')
    }

    // --- "Needs attention" signals for member outreach ---
    const nowMs = Date.now()
    const monthsAgoMs = (months: number) => nowMs - months * 30 * oneDayMs
    const monthsAgoSec = (months: number) => monthsAgoMs(months) / 1000

    // Members are only worth surfacing once they've been around long enough to
    // have acted differently. `first_seen_at` is a best-effort join proxy; when
    // it's missing we don't have grounds to suppress, so we let the check run.
    const firstSeenMs = user.stats.first_seen_at
      ? user.stats.first_seen_at * 1000
      : null
    const establishedForMonths = (months: number) =>
      firstSeenMs == null || firstSeenMs <= monthsAgoMs(months)

    // Play rate: share of won games with readable Steam stats that the member
    // actually played. Wins whose stats are unreadable (private profile, failed
    // library read, delisted package) and unreleased games are not evidence
    // either way, so they stay out of the rate and out of the win-count
    // thresholds. "I played, bro" / proof-of-play attestations count as played
    // regardless of Steam data (played elsewhere, private profile...).
    const playSummary = summarizePlayEvidence(user.giveaways_won ?? [])
    const readableWins = playSummary.played + playSummary.unplayed
    const playPercentage =
      playSummary.rate === null ? null : Math.round(playSummary.rate * 100)

    if (playPercentage !== null && establishedForMonths(2)) {
      if (readableWins > 2 && playPercentage === 0) {
        warnings.push('zero_play_rate_with_wins')
      } else if (
        readableWins >= 5 &&
        playPercentage > 0 &&
        playPercentage <= 20
      ) {
        warnings.push('low_play_rate_many_wins')
      }
    }

    // Hasn't played anything in 4+ months yet is still joining/winning GAs.
    const lastPlayedMs = user.last_played_at ?? null
    if (lastPlayedMs != null && lastPlayedMs < monthsAgoMs(4)) {
      const recentEntries = getUserEntries()[user.steam_id] || []
      const joinedRecently = recentEntries.some(
        (e) => e.joined_at >= monthsAgoSec(2),
      )
      const wonRecently =
        user.stats.last_giveaway_won_at != null &&
        user.stats.last_giveaway_won_at >= monthsAgoSec(2)
      if (joinedRecently || wonRecently) {
        warnings.push('inactive_play_but_active')
      }
    }

    // Hasn't created a giveaway in the past 6 months (established members only).
    const lastCreatedSec = user.stats.last_giveaway_created_at ?? null
    if (
      establishedForMonths(6) &&
      (lastCreatedSec == null || lastCreatedSec < monthsAgoSec(6))
    ) {
      warnings.push('no_giveaway_created_in_6_months')
    }

    // TODO: Maybe bring this back.
    // const isPotentiallyIdlingGames = user.giveaways_won?.some(
    //   (g) =>
    //     g.steam_play_data?.is_potentially_idling &&
    //     g.steam_play_data?.is_potentially_idling === true
    // )
    // if (isPotentiallyIdlingGames) {
    //   warnings.push('potentially_idling_games')
    // }

    return warnings
  }

  public async fetchUsers(
    filename: string = '../website/public/data/group_users.json',
    usersList?: User[],
  ): Promise<User[]> {
    try {
      // Load existing users
      const existingUsers = this.loadExistingUsers(filename)
      const previousRosterCount = existingUsers.size

      console.log('🚀 Fetching group users...')

      let allScrapedUsers: User[] = usersList ?? []
      if (!usersList) {
        allScrapedUsers = await this._fetchAllUsersFromPages()
      }

      const leaverGuard = evaluateLeaverGuard(
        previousRosterCount,
        allScrapedUsers.length,
        resolveLeaverGuardOptions(),
      )
      if (leaverGuard.guarded) {
        console.warn(
          `🚨 LEAVER GUARD TRIPPED: scraped ${leaverGuard.scrapedCount} members vs a previous roster of ${leaverGuard.previousCount} ` +
            `(dropped ${leaverGuard.drop}, threshold ${leaverGuard.threshold}). This looks like a truncated scrape ` +
            `(e.g. a Cloudflare block cutting pagination short), not real departures. Skipping leaver classification ` +
            `for this run — no one will be moved to ex_members.json; members that WERE scraped still get updated normally. ` +
            `Set LEAVER_GUARD_MAX_DROP=<n> to override the threshold, or SKIP_LEAVER_GUARD=1 to disable this check entirely.`,
        )
      }

      let newUsersCount = 0
      let updatedUsersCount = 0
      let steamInfoFetched = 0

      // Build a lookup from username → steam_id using existing data AND
      // the steam_id_map (which tracks previous usernames) so we can match
      // scraped users even if they changed their name
      const usernameToSteamId = new Map<string, string>()
      for (const [, user] of existingUsers) {
        usernameToSteamId.set(user.username, user.steam_id)
      }
      // Also load previous usernames from steam_id_map so renamed users can be matched
      const steamIdMapPath = '../website/public/data/steam_id_map.json'
      if (existsSync(steamIdMapPath)) {
        try {
          const steamIdMap: SteamIdMap = JSON.parse(readFileSync(steamIdMapPath, 'utf-8'))
          for (const [steamId, entry] of Object.entries(steamIdMap)) {
            // Map the current name (in case existing data is stale)
            if (!usernameToSteamId.has(entry.current)) {
              usernameToSteamId.set(entry.current, steamId)
            }
            // Map all previous names
            for (const prev of entry.previous) {
              if (!usernameToSteamId.has(prev.username)) {
                usernameToSteamId.set(prev.username, steamId)
              }
            }
          }
        } catch {}
      }

      // Track current group members by steam_id to identify removed users
      const currentGroupSteamIds = new Set<string>()

      // Build a reverse lookup: steam_id → old username in existingUsers
      const steamIdToOldUsername = new Map<string, string>()
      for (const [username, user] of existingUsers) {
        steamIdToOldUsername.set(user.steam_id, username)
      }

      // Returning members are restored from this record instead of being
      // created fresh, which would drop their per-win Steam data when the
      // rejoin pass below retires their ex-member entry.
      const exMembersFilename = '../website/public/data/ex_members.json'
      const exMembersRecord = loadExMembersRecord(exMembersFilename)
      const newUsernames = new Set<string>()

      for (const user of allScrapedUsers) {
        // Look up existing steam_id for this username, or generate a synthetic one
        const steamId = usernameToSteamId.get(user.username) || `username:${user.username}`
        if (!user.steam_id) {
          (user as any).steam_id = steamId
        }
        currentGroupSteamIds.add(steamId)

        if (existingUsers.has(user.username)) {
          // Known user — same username as before
          updatedUsersCount++
          console.log(`🔄 Updated: ${user.username}`)
          const existingUser = existingUsers.get(user.username)!
          existingUsers.set(user.username, mergeWithExisting(user, existingUser))
        } else {
          // Username not found — check if this is a renamed user by steam_id
          const oldUsername = steamId.startsWith('username:')
            ? undefined
            : steamIdToOldUsername.get(steamId)

          if (oldUsername && existingUsers.has(oldUsername)) {
            // Renamed user — transfer all data from old entry
            const existingUser = existingUsers.get(oldUsername)!
            console.log(`🔀 Renamed: ${oldUsername} → ${user.username}`)
            existingUsers.delete(oldUsername)
            existingUsers.set(user.username, mergeWithExisting(user, existingUser))
            // Also update the currentGroupSteamIds with the real steam_id
            currentGroupSteamIds.add(existingUser.steam_id)
            updatedUsersCount++
          } else {
            const exMember = findRejoinedExMember(
              exMembersRecord,
              user.username,
              steamId,
            )
            if (exMember) {
              console.log(`🔄 Returning: ${user.username}`)
              const restored = restoreRejoinedMember(user, exMember)
              existingUsers.set(user.username, restored)
              currentGroupSteamIds.add(restored.steam_id)
              updatedUsersCount++
            } else {
              // Genuinely new user — stamp first_seen_at at detection so users
              // with no activity yet still get a sensible "member since" date.
              // computeFirstSeenAt will later lower it if older activity surfaces.
              newUsersCount++
              newUsernames.add(user.username)
              console.log(`➕ New: ${user.username}`)
              existingUsers.set(user.username, {
                ...user,
                stats: {
                  ...user.stats,
                  first_seen_at: Math.floor(Date.now() / 1000),
                },
              })
            }
          }
        }
      }

      // Temporarily track removed users — we'll reconcile after Steam info fetch
      // in case any "removed" user is actually a rename we couldn't detect yet.
      // Skipped entirely when the leaver guard tripped above: an unreliable
      // scrape must not classify anyone as having left.
      let removedUsers: User[] = []
      if (!leaverGuard.guarded) {
        for (const [username, user] of existingUsers) {
          if (!currentGroupSteamIds.has(user.steam_id)) {
            const userWithTimestamp = {
              ...user,
              left_at_timestamp: Date.now(),
            }
            existingUsers.delete(username)
            removedUsers.push(userWithTimestamp)
          }
        }
      }

      if (removedUsers.length > 0) {
        console.log(
          `🗑️  Tentatively removed ${removedUsers.length} users: ${removedUsers
            .map((u) => u.username)
            .join(', ')}`,
        )
      }

      // Augment users with Steam info if they don't have it (skip if env flag is set)
      const skipSteamApi = process.env.SKIP_STEAM_API === 'true'

      if (skipSteamApi) {
        console.log(
          `\n🚫 Skipping Steam profile fetching (SKIP_STEAM_API=true)`,
        )
      } else {
        console.log(`\n🔍 Checking for missing Steam information...`)
        const usersNeedingSteamInfo = Array.from(existingUsers.values()).filter(
          (user) =>
            (!user.steam_id || user.steam_id.startsWith('username:')) &&
            !user.steam_profile_url,
        )

        if (usersNeedingSteamInfo.length > 0) {
          console.log(
            `📋 Found ${usersNeedingSteamInfo.length} users without Steam info`,
          )

          let steamInfoCounter = 0
          for (const user of usersNeedingSteamInfo) {
            steamInfoCounter++
            try {
              console.log(
                `[${steamInfoCounter}/${usersNeedingSteamInfo.length}] 🔍 Fetching Steam info for: ${user.username}`,
              )
              const steamInfo = await this.fetchUserSteamInfo(user)

              if (steamInfo.steam_id || steamInfo.steam_profile_url) {
                const updatedUser = {
                  ...user,
                  steam_id: steamInfo.steam_id || user.steam_id,
                  steam_profile_url: steamInfo.steam_profile_url,
                  ...(steamInfo.registered_at != null && {
                    registered_at: steamInfo.registered_at,
                  }),
                  ...(steamInfo.contributor_level != null && {
                    contributor_level: steamInfo.contributor_level,
                  }),
                  ...(steamInfo.last_online_at != null && {
                    last_online_at: steamInfo.last_online_at,
                  }),
                }
                existingUsers.set(user.username, updatedUser)
                steamInfoFetched++
              } else if (
                steamInfo.registered_at != null ||
                steamInfo.contributor_level != null ||
                steamInfo.last_online_at != null
              ) {
                // No Steam profile linked, but we still got SG profile metadata
                existingUsers.set(user.username, {
                  ...user,
                  ...(steamInfo.registered_at != null && {
                    registered_at: steamInfo.registered_at,
                  }),
                  ...(steamInfo.contributor_level != null && {
                    contributor_level: steamInfo.contributor_level,
                  }),
                  ...(steamInfo.last_online_at != null && {
                    last_online_at: steamInfo.last_online_at,
                  }),
                })

                if (steamInfo.steam_id) {
                  // console.log(
                  //   `✅ ${user.username} -> Steam ID: ${steamInfo.steam_id}`
                  // )
                } else {
                  // console.log(
                  //   `✅ ${user.username} -> Steam profile found (custom URL)`
                  // )
                }
              } else {
                // console.log(`❌ ${user.username} -> No Steam profile found`)
              }

              // Add delay to avoid rate limiting
              await delay(400)
            } catch (error) {
              console.warn(`⚠️  Error processing ${user.username}:`, error)
            }
          }
        } else {
          console.log(
            `✅ All users already have Steam info or no Steam profiles`,
          )
        }

        // Backfill SG profile metadata (registered_at, contributor_level) for
        // users who already had Steam info from a prior run (so we skipped the
        // profile fetch above) but pre-date these fields. One-time cost;
        // subsequent runs see no candidates. Level may change over time, so
        // re-fetch if missing entirely — for level refresh, see the periodic
        // refresh logic in updateProfileMetadata (out of scope for this pass).
        const usersNeedingProfileMeta = Array.from(
          existingUsers.values(),
        ).filter(
          (user) =>
            (user.registered_at == null || user.contributor_level == null) &&
            user.profile_url,
        )

        if (usersNeedingProfileMeta.length > 0) {
          console.log(
            `📋 Found ${usersNeedingProfileMeta.length} users missing SG profile metadata — backfilling`,
          )
          let metaCounter = 0
          for (const user of usersNeedingProfileMeta) {
            metaCounter++
            try {
              console.log(
                `[${metaCounter}/${usersNeedingProfileMeta.length}] 📅 Fetching SG profile metadata for: ${user.username}`,
              )
              const info = await this.fetchUserSteamInfo(user)
              const patch: Partial<User> = {}
              if (info.registered_at != null) patch.registered_at = info.registered_at
              if (info.contributor_level != null) patch.contributor_level = info.contributor_level
              if (info.last_online_at != null) patch.last_online_at = info.last_online_at
              if (Object.keys(patch).length > 0) {
                existingUsers.set(user.username, { ...user, ...patch })
              }
              await delay(400)
            } catch (error) {
              console.warn(`⚠️  Error backfilling ${user.username}:`, error)
            }
          }
        }

        // Refresh last_online_at (and opportunistically registered_at /
        // contributor_level, since the fetch sees the same page anyway) for
        // every user whose profile hasn't been checked in the last 20 hours.
        // The members job runs every 8h, so this yields an effectively daily
        // refresh without refetching all ~150 profiles every run.
        const REFRESH_INTERVAL_MS = 20 * 60 * 60 * 1000
        const usersNeedingLastOnlineRefresh = Array.from(
          existingUsers.values(),
        ).filter(
          (user) =>
            user.profile_url &&
            (user.last_online_checked_at == null ||
              Date.now() - user.last_online_checked_at > REFRESH_INTERVAL_MS),
        )

        if (usersNeedingLastOnlineRefresh.length > 0) {
          console.log(
            `📋 Found ${usersNeedingLastOnlineRefresh.length} users due for a "last online" refresh`,
          )
          let refreshCounter = 0
          let refreshedCount = 0
          for (const user of usersNeedingLastOnlineRefresh) {
            refreshCounter++
            try {
              console.log(
                `[${refreshCounter}/${usersNeedingLastOnlineRefresh.length}] 🕒 Refreshing last online for: ${user.username}`,
              )
              const info = await this.fetchUserSteamInfo(user)
              // fetchUserSteamInfo swallows fetch errors and returns nulls, so
              // a successfully parsed last_online_at is the only reliable
              // success signal. Stamp last_online_checked_at only then — a
              // rate-limited or blocked fetch stays unstamped and the next
              // run retries instead of skipping the user for 20h.
              const patch: Partial<User> = {}
              if (info.last_online_at != null) {
                patch.last_online_at = info.last_online_at
                patch.last_online_checked_at = Date.now()
                refreshedCount++
              }
              if (info.registered_at != null) patch.registered_at = info.registered_at
              if (info.contributor_level != null) patch.contributor_level = info.contributor_level
              if (Object.keys(patch).length > 0) {
                existingUsers.set(user.username, { ...user, ...patch })
              }
              await delay(400)
            } catch (error) {
              console.warn(`⚠️  Error refreshing last online for ${user.username}:`, error)
            }
          }
          console.log(
            `✅ Refreshed "last online" for ${refreshedCount}/${usersNeedingLastOnlineRefresh.length} users`,
          )
        }

        const usersNeedingCountryCodeInfo = Array.from(
          existingUsers.values(),
        ).filter((user) => user.country_code === undefined)

        if (usersNeedingCountryCodeInfo.length > 0) {
          console.log(
            `📋 Found ${usersNeedingCountryCodeInfo.length} users without country code info`,
          )
          for (const user of usersNeedingCountryCodeInfo) {
            if (user.steam_id) {
              const countryCode = await steamChecker.getPlayerCountryCode(
                user.steam_id,
              )
              existingUsers.set(user.username, {
                ...user,
                country_code: countryCode,
              })
              console.log(`✅ ${user.username} -> Country code: ${countryCode}`)
              await delay(400)
            } else {
              console.log(
                `❌ ${user.username} -> No Steam ID. Skipping fetching country code`,
              )
            }
          }
        }
      }

      // After Steam info fetch, reconcile: check if any "removed" user is
      // actually a renamed user whose steam_id now matches a current member
      if (removedUsers.length > 0) {
        const currentSteamIds = new Map<string, string>()
        for (const [username, user] of existingUsers) {
          if (user.steam_id && !user.steam_id.startsWith('username:')) {
            currentSteamIds.set(user.steam_id, username)
          }
        }

        const reconciledUsers: User[] = []
        const stillRemoved: User[] = []

        for (const removed of removedUsers) {
          const matchingCurrentUsername = currentSteamIds.get(removed.steam_id)
          if (matchingCurrentUsername) {
            // This "removed" user is actually a rename — merge their data
            const currentUser = existingUsers.get(matchingCurrentUsername)!
            console.log(`🔀 Late rename detected: ${removed.username} → ${matchingCurrentUsername}`)
            existingUsers.set(matchingCurrentUsername, mergeWithExisting(currentUser, removed))
            reconciledUsers.push(removed)
          } else {
            stillRemoved.push(removed)
          }
        }

        if (reconciledUsers.length > 0) {
          console.log(`✅ Reconciled ${reconciledUsers.length} renamed user(s)`)
        }
        removedUsers = stillRemoved
      }

      // Now save ex-members with final accurate removed list
      // Backfill first_seen_at for ex-members that pre-date the field.
      let exMembersBackfilled = 0
      for (const [steamId, exUser] of Object.entries(exMembersRecord)) {
        if (exUser.stats?.first_seen_at != null) continue
        const firstSeenAt = computeFirstSeenAt(exUser)
        if (firstSeenAt == null) continue
        exMembersRecord[steamId] = {
          ...exUser,
          stats: { ...exUser.stats, first_seen_at: firstSeenAt },
        }
        exMembersBackfilled++
      }
      if (exMembersBackfilled > 0) {
        console.log(`📅 Backfilled first_seen_at on ${exMembersBackfilled} ex-members`)
      }

      // Remove any ex-members who have rejoined (by real steam_id or username for synthetic IDs)
      let rejoinedCount = 0
      const currentUsernameBySteamId = new Map<string, string>()
      const currentUsernameByLowercase = new Map<string, string>()
      for (const u of existingUsers.values()) {
        currentUsernameBySteamId.set(u.steam_id, u.username)
        currentUsernameByLowercase.set(u.username.toLowerCase(), u.username)
      }
      for (const steamId of Object.keys(exMembersRecord)) {
        const exMember = exMembersRecord[steamId]
        const bySteamId = currentUsernameBySteamId.get(steamId)
        const byUsername = steamId.startsWith('username:')
          ? currentUsernameByLowercase.get(exMember.username.toLowerCase())
          : undefined
        const currentUsername = bySteamId ?? byUsername
        if (currentUsername !== undefined) {
          console.log(`🔄 Rejoined: ${exMember.username}`)
          // A member created fresh this run whose Steam ID was only resolved
          // after the roster merge still needs their history back.
          if (newUsernames.has(currentUsername)) {
            existingUsers.set(
              currentUsername,
              restoreRejoinedMember(
                existingUsers.get(currentUsername)!,
                exMember,
              ),
            )
          }
          delete exMembersRecord[steamId]
          rejoinedCount++
        }
      }
      if (rejoinedCount > 0) {
        console.log(`✅ Removed ${rejoinedCount} rejoined users from ex-members`)
      }

      const reliableRemoved = removedUsers.filter((u) => {
        if (u.steam_id.startsWith('username:')) {
          console.log(`⚠️  Skipping ex-member with synthetic ID: ${u.username} (no real steam_id)`)
          return false
        }
        return true
      })

      if (reliableRemoved.length > 0) {
        console.log(
          `🗑️  Confirmed ${reliableRemoved.length} users left the group: ${reliableRemoved
            .map((u) => u.username)
            .join(', ')}`,
        )
        for (const user of reliableRemoved) {
          exMembersRecord[user.steam_id] = user
        }
      }

      if (reliableRemoved.length > 0 || rejoinedCount > 0 || exMembersBackfilled > 0) {
        writeFileSync(
          exMembersFilename,
          JSON.stringify(
            {
              lastUpdated: Date.now(),
              users: exMembersRecord,
            },
            null,
            2,
          ),
        )
        console.log(`💾 Ex-members saved to ${exMembersFilename}`)
      }

      // Reload giveaway data in case it was updated by an earlier pipeline step
      try {
        giveawayDataOverride = JSON.parse(
          readFileSync('../website/public/data/giveaways.json', 'utf-8'),
        ).giveaways as Giveaway[]
        console.log(
          `📁 Loaded ${giveawayDataOverride.length} giveaways for user enrichment`,
        )
      } catch (error) {
        console.warn(`⚠️  Could not reload giveaway file: ${error}`)
      }

      const giveaways = getGiveawayData()
      if (giveaways.length > 0) {
        await this.enrichUsersWithGiveaways(existingUsers, giveaways)

        // Update Steam play data for won games (skip if env flag is set)
        const skipSteamApi = process.env.SKIP_STEAM_API === 'true'
        const skipSteamPlaytime = process.env.SKIP_STEAM_PLAYTIME === 'true'
        if (skipSteamApi) {
          console.log('🚫 Skipping Steam API calls (SKIP_STEAM_API=true)')
        } else if (skipSteamPlaytime) {
          console.log(
            '🚫 Skipping Steam playtime update (SKIP_STEAM_PLAYTIME=true)',
          )
        } else {
          await this.updateSteamPlayData(existingUsers, giveaways)
        }
      }

      // Detect members kicked from the Steam group who haven't synced off
      // SteamGifts yet (SG group membership lags the Steam group).
      console.log(`\n☠️ Checking Steam group membership for kick-sync detection...`)
      const steamGroupIds = await fetchSteamGroupMemberIds()
      if (steamGroupIds) {
        const kickSyncGuard = evaluateKickSyncGuard(
          existingUsers.size,
          steamGroupIds.size,
        )
        if (kickSyncGuard.guarded) {
          console.warn(
            `🚨 KICK-SYNC GUARD TRIPPED: Steam group XML returned ${kickSyncGuard.steamGroupSize} members vs an SG roster of ${kickSyncGuard.sgRosterSize} ` +
              `— this looks like a truncated or blocked response, not a real drop in Steam group membership. Skipping kick-sync detection for this run.`,
          )
        } else {
          const decisions = computeKickSyncDecisions(
            Array.from(existingUsers.values()),
            steamGroupIds,
          )
          for (const decision of decisions) {
            const user = existingUsers.get(decision.username)!
            if (decision.action === 'flag') {
              console.log(`☠️ Kicked (pending SG sync): ${user.username}`)
              existingUsers.set(decision.username, {
                ...user,
                kicked_pending_sync: true,
                kick_detected_at: user.kick_detected_at ?? Date.now(),
              })
            } else {
              console.log(`✅ Back in Steam group: ${user.username}`)
              const { kicked_pending_sync, kick_detected_at, ...rest } = user
              existingUsers.set(decision.username, rest as User)
            }
          }
          if (decisions.length === 0) {
            console.log(`✅ No kick-sync changes detected`)
          }
        }
      }

      // Convert map back to array and sort by username (alphabetically)
      const allUsers = Array.from(existingUsers.values())
      allUsers.sort((a, b) => a.username.localeCompare(b.username))

      // Display statistics
      const stats: UserStats = {
        totalUsers: allUsers.length,
        newUsers: newUsersCount,
        updatedUsers: updatedUsersCount,
        pagesFetched: 0, // This is no longer tracked in the main function
      }

      this.displayStats(stats, steamInfoFetched, removedUsers.length)

      // Convert user array to a record keyed by steam_id for saving
      const usersRecord: Record<string, User> = {}
      for (const user of allUsers) {
        const warnings = this.calculateUserWarnings(user, giveaways)

        if (warnings.length > 0) {
          console.log(
            `🔍 ${user.username} has warnings: ${warnings.join(', ')}`,
          )
          user.warnings = warnings
        } else if (user.warnings) {
          user.warnings = undefined
        }

        usersRecord[user.steam_id] = user
      }

      // Save to file with lastUpdated timestamp
      const userGroupData: UserGroupData = {
        lastUpdated: Date.now(),
        users: usersRecord,
      }
      writeFileSync(filename, JSON.stringify(userGroupData, null, 2))
      console.log(`\n💾 Users saved to ${filename}`)

      // Generate steam_id → username history lookup map (includes ex-members)
      const steamIdMapFilename = '../website/public/data/steam_id_map.json'
      let steamIdMap: SteamIdMap = {}
      if (existsSync(steamIdMapFilename)) {
        try {
          steamIdMap = JSON.parse(readFileSync(steamIdMapFilename, 'utf-8'))
        } catch {}
      }

      const updateSteamIdMap = (map: SteamIdMap, steamId: string, username: string) => {
        if (!map[steamId]) {
          map[steamId] = { current: username, previous: [] }
        } else if (map[steamId].current !== username) {
          map[steamId].previous.push({ username: map[steamId].current, changed_at: new Date().toISOString() })
          map[steamId].current = username
        }
      }

      for (const user of allUsers) {
        updateSteamIdMap(steamIdMap, user.steam_id, user.username)
      }
      // For ex-members, only add them if they don't already exist in the map.
      // Never update `current` from ex-member data — active members are the
      // source of truth for the current username.
      const exMembersPath = '../website/public/data/ex_members.json'
      if (existsSync(exMembersPath)) {
        try {
          const exData = JSON.parse(readFileSync(exMembersPath, 'utf-8'))
          for (const user of Object.values(exData.users || {}) as User[]) {
            if (user.steam_id && !steamIdMap[user.steam_id]) {
              steamIdMap[user.steam_id] = { current: user.username, previous: [] }
            }
          }
        } catch {}
      }
      writeFileSync(steamIdMapFilename, JSON.stringify(steamIdMap, null, 2))
      console.log(`💾 Steam ID map saved to ${steamIdMapFilename}`)

      return allUsers
    } catch (error) {
      console.error('❌ Error fetching users:', error)
      throw error
    }
  }

  private displayStats(
    stats: UserStats,
    steamInfoFetched: number = 0,
    removedUsers: number = 0,
  ): void {
    console.log(`\n📊 User Fetching Summary:`)
    console.log(`  • Total users: ${stats.totalUsers}`)
    console.log(`  • New users: ${stats.newUsers}`)
    console.log(`  • Updated users: ${stats.updatedUsers}`)

    if (steamInfoFetched > 0) {
      console.log(`  • Steam info fetched: ${steamInfoFetched}`)
    }

    if (removedUsers > 0) {
      console.log(`  • Removed users: ${removedUsers}`)
    }

    console.log(`\n📈 Additional Stats:`)
    console.log(`  • Data source: HTML scraping`)
    console.log(`  • Rate limiting: 3 seconds between requests`)
  }
}

export const groupMemberScraper = new SteamGiftsUserFetcher()
