// Looks for a newer release of the desktop app on GitHub. The first version
// only tells the person a new version exists and where to download it; it
// never downloads or installs anything. Nothing here imports Electron.

/** Desktop releases are tagged `projects-v<version>`, apart from the npm packages' tags. */
export const RELEASE_TAG_PREFIX = 'projects-v'
export const RELEASE_REPOSITORY = 'open-multi-agent/open-multi-agent'

export type UpdateStatus = 'available' | 'up_to_date' | 'unknown'

/** What the update check found. The UI reads it through `window.omaDesktop.getUpdate()`. */
export interface UpdateCheck {
  /** `unknown` when the check failed or has not finished; the UI then shows nothing. */
  readonly status: UpdateStatus
  readonly currentVersion: string
  /** Newest published desktop release, or `null` when none was found. */
  readonly latestVersion: string | null
  /** Release page to download it from; always on `https://github.com/`. */
  readonly releaseUrl: string | null
  /** ISO time the check finished. */
  readonly checkedAt: string
  /** Why the check failed, for a details view or the log. */
  readonly error?: string
}

export interface CheckForUpdateOptions {
  readonly currentVersion: string
  readonly repository?: string
  readonly fetch?: typeof globalThis.fetch
  /** Default 10 s. */
  readonly timeoutMs?: number
  readonly now?: () => Date
}

interface GithubRelease {
  readonly tag_name?: unknown
  readonly html_url?: unknown
  readonly draft?: unknown
  readonly prerelease?: unknown
}

/** Never throws: a failed check is `unknown`, so it cannot get in the way of starting the app. */
export async function checkForUpdate(options: CheckForUpdateOptions): Promise<UpdateCheck> {
  const now = options.now ?? (() => new Date())
  const repository = options.repository ?? RELEASE_REPOSITORY
  const base = { currentVersion: options.currentVersion, latestVersion: null, releaseUrl: null }
  try {
    const response = await (options.fetch ?? globalThis.fetch)(`https://api.github.com/repos/${repository}/releases?per_page=50`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'OMA-Projects-Desktop' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    })
    if (!response.ok) throw new Error(`GitHub answered ${response.status}.`)
    const releases = (await response.json()) as unknown
    if (!Array.isArray(releases)) throw new Error('GitHub did not answer with a list of releases.')
    const latest = newestRelease(releases as GithubRelease[])
    if (latest === undefined) return { ...base, status: 'up_to_date', checkedAt: now().toISOString() }
    const newer = compareVersions(latest.version, options.currentVersion) > 0
    return {
      status: newer ? 'available' : 'up_to_date',
      currentVersion: options.currentVersion,
      latestVersion: latest.version,
      releaseUrl: latest.url,
      checkedAt: now().toISOString(),
    }
  } catch (error) {
    return { ...base, status: 'unknown', checkedAt: now().toISOString(), error: error instanceof Error ? error.message : String(error) }
  }
}

function newestRelease(releases: readonly GithubRelease[]): { version: string; url: string } | undefined {
  let best: { version: string; url: string } | undefined
  for (const release of releases) {
    if (release.draft === true || release.prerelease === true) continue
    if (typeof release.tag_name !== 'string' || !release.tag_name.startsWith(RELEASE_TAG_PREFIX)) continue
    if (typeof release.html_url !== 'string' || !release.html_url.startsWith('https://github.com/')) continue
    const version = release.tag_name.slice(RELEASE_TAG_PREFIX.length)
    if (parseVersion(version) === undefined) continue
    if (best === undefined || compareVersions(version, best.version) > 0) best = { version, url: release.html_url }
  }
  return best
}

interface ParsedVersion {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly string[]
}

function parseVersion(version: string): ParsedVersion | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (!match) return undefined
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4]?.split('.') ?? [] }
}

/** Semantic-version order: negative when `a` is older than `b`. A version that does not parse is older than any that does. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === undefined || right === undefined) return left === undefined ? (right === undefined ? 0 : -1) : 1
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i]
  }
  // A release outranks its prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) return right.prerelease.length - left.prerelease.length
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i]
    const y = right.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) return Number(x) - Number(y)
    if (xNum !== yNum) return xNum ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}
