import { z, type RefinementCtx } from 'zod'
import { parseUnreleasedEntries, type UnreleasedEntries } from './apply-plan.js'
import { bumpVersion, type VersionBump } from './semver.js'

const singleLine = z.string().trim().min(3).max(800).refine(
  value => !/[\r\n]/.test(value),
  'must be a single line',
)

const bumpSchema = z.enum(['none', 'patch', 'minor', 'major'])

const policyBumpOverrideSchema = z.object({
  from: bumpSchema,
  to: bumpSchema,
  reason: singleLine,
})

/**
 * Deterministic bump-class overrides applied after the planner answered.
 *
 * Written by code only: model output never carries this field. It lets the
 * independent reviewer tell a repository-policy correction apart from a plan
 * that contradicts itself, and lets the workflow log name the class that was
 * actually reviewed.
 */
export const policyNormalizationSchema = z.object({
  createOmaAppBump: policyBumpOverrideSchema.optional(),
})

export type PolicyNormalization = z.infer<typeof policyNormalizationSchema>

export const packageVersionsSchema = z.object({
  core: z.string(),
  otel: z.string(),
  createOmaApp: z.string(),
})

export type PackageVersions = z.infer<typeof packageVersionsSchema>

export const releaseCommitSchema = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  subject: z.string(),
  body: z.string(),
})

export type ReleaseCommit = z.infer<typeof releaseCommitSchema>

export const changedFileSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
})

export type ChangedFile = z.infer<typeof changedFileSchema>

export const releaseEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string(),
  baseTag: z.string(),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  versions: packageVersionsSchema,
  commits: z.array(releaseCommitSchema),
  changedFiles: z.array(changedFileSchema),
  changelogUnreleased: z.string(),
  workspaceChanges: z.object({
    core: z.boolean(),
    otel: z.boolean(),
    createOmaApp: z.boolean(),
    docs: z.boolean(),
    workflows: z.boolean(),
  }),
})

export type ReleaseEvidence = z.infer<typeof releaseEvidenceSchema>

export const changelogSectionsSchema = z.object({
  breakingChanges: z.array(singleLine).max(12),
  added: z.array(singleLine).max(20),
  changed: z.array(singleLine).max(20),
  fixed: z.array(singleLine).max(20),
  security: z.array(singleLine).max(12),
  compatibility: z.array(singleLine).max(12),
})

export type ChangelogSections = z.infer<typeof changelogSectionsSchema>

// `changelog` last, for the reason given on `releaseProposalSchema`. This is the
// role whose 2026-09-04 run failed the same way.
export const changeAnalysisSchema = z.object({
  releaseRecommended: z.boolean(),
  recommendedCoreBump: bumpSchema,
  recommendedCreateOmaAppBump: bumpSchema,
  recommendedOtelBump: bumpSchema,
  rationale: z.array(singleLine).min(1).max(12),
  changelog: changelogSectionsSchema,
})

export type ChangeAnalysis = z.infer<typeof changeAnalysisSchema>

export const compatibilityAnalysisSchema = z.object({
  risk: z.enum(['low', 'medium', 'high']),
  breaking: z.boolean(),
  recommendedCoreBump: bumpSchema,
  issues: z.array(singleLine).max(12),
  migrationNotes: z.array(singleLine).max(12),
  rationale: z.array(singleLine).min(1).max(12),
})

export type CompatibilityAnalysis = z.infer<typeof compatibilityAnalysisSchema>

// `changelog` is declared last on purpose. The schema reaches the model as JSON
// Schema, whose property order it follows, and `changelog` is the only nested
// object here. Declared in the middle, the model has to close it before the next
// root-level field after roughly five thousand characters of dense content, and
// twice it did not: the 2026-09-11 planner run emitted `risks` and `rationale`
// inside `changelog` and then ran out of matching brackets. Last, there is no
// following root field to confuse it with and the tail is a plain `]}}`.
const releaseProposalBaseSchema = z.object({
  decision: z.enum(['release', 'none']),
  coreBump: bumpSchema,
  createOmaAppBump: bumpSchema,
  otelBump: bumpSchema,
  summary: singleLine,
  risks: z.array(singleLine).max(12),
  rationale: z.array(singleLine).min(1).max(12),
  changelog: changelogSectionsSchema,
})

function refineReleaseProposal(
  proposal: z.infer<typeof releaseProposalBaseSchema>,
  context: RefinementCtx,
): void {
  if (proposal.decision === 'none') {
    for (const [name, bump] of [
      ['coreBump', proposal.coreBump],
      ['createOmaAppBump', proposal.createOmaAppBump],
      ['otelBump', proposal.otelBump],
    ] as const) {
      if (bump !== 'none') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: 'must be none when decision is none',
        })
      }
    }
  }

  if (proposal.decision === 'release') {
    if (proposal.coreBump === 'none') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['coreBump'],
        message: 'a release must increment core',
      })
    }
    if (proposal.createOmaAppBump === 'none') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['createOmaAppBump'],
        message: 'a core release must increment create-oma-app',
      })
    }
    if (proposal.changelog.breakingChanges.length > 0 && proposal.coreBump === 'patch') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['coreBump'],
        message: 'breaking changes cannot ship as a patch release',
      })
    }
  }
}

/**
 * Model-facing schema. Property order is load-bearing; see the comment above.
 * The planner answers with {@link releaseProposalSchemaFor}, which adds the
 * rules that depend on this run's `## Unreleased` entries.
 */
export const releaseProposalSchema = releaseProposalBaseSchema.superRefine(refineReleaseProposal)

/**
 * Changelog rules that depend on what `## Unreleased` already holds.
 *
 * The planner's changelog is appended to the reviewed Unreleased entries rather
 * than replacing them (see `insertReleaseEntry`). A release whose Unreleased
 * section already has entries is therefore complete without planner entries,
 * and a breaking change written under Unreleased rules out a patch just as a
 * planner-written one does.
 */
function unreleasedIssues(
  proposal: z.infer<typeof releaseProposalBaseSchema>,
  unreleased: UnreleasedEntries,
): Array<{ readonly path: 'changelog' | 'coreBump'; readonly message: string }> {
  if (proposal.decision !== 'release') return []
  const issues: Array<{ readonly path: 'changelog' | 'coreBump'; readonly message: string }> = []
  const plannerEntries = Object.values(proposal.changelog)
    .reduce((total, entries) => total + entries.length, 0)
  if (plannerEntries === 0 && Object.keys(unreleased).length === 0) {
    issues.push({
      path: 'changelog',
      message: 'a release must contain at least one changelog entry, and ## Unreleased has none',
    })
  }
  if (unreleased.breakingChanges !== undefined && proposal.coreBump === 'patch') {
    issues.push({
      path: 'coreBump',
      message: 'breaking changes cannot ship as a patch release, and ## Unreleased lists breaking changes',
    })
  }
  return issues
}

/**
 * The planner's output schema for one run: {@link releaseProposalSchema} plus
 * the rules that depend on this run's `## Unreleased` entries, so a violation
 * gets OMA's in-run correction instead of failing the run after review.
 *
 * Parsing Unreleased here also fails the run before any model call when the
 * section holds something that cannot be carried into a release verbatim.
 */
export function releaseProposalSchemaFor(evidence: ReleaseEvidence) {
  const unreleased = parseUnreleasedEntries(evidence.changelogUnreleased)
  return releaseProposalSchema.superRefine((proposal, context) => {
    for (const issue of unreleasedIssues(proposal, unreleased)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message })
    }
  })
}

/**
 * Internal proposal shape: the model-facing schema plus the deterministic
 * policy record.
 *
 * Only code parses with this one. The planner's `outputSchema` stays
 * `releaseProposalSchema`, so `policyNormalization` can never become model
 * output; `normalizeReleaseProposal` attaches it after the planner answers and
 * before the independent reviewer reads the plan.
 */
export const releaseProposalWithPolicySchema = releaseProposalBaseSchema
  .extend({ policyNormalization: policyNormalizationSchema.optional() })
  .superRefine(refineReleaseProposal)

export type ReleaseProposal = z.infer<typeof releaseProposalWithPolicySchema>

export const releaseReviewSchema = z.object({
  verdict: z.enum(['approve', 'reject']),
  issues: z.array(singleLine).max(20),
  rationale: z.array(singleLine).min(1).max(12),
})

export type ReleaseReview = z.infer<typeof releaseReviewSchema>

export interface ReleasePlan {
  readonly schemaVersion: 1
  readonly baseTag: string
  readonly baseSha: string
  readonly headSha: string
  readonly releaseDate: string
  readonly currentVersions: PackageVersions
  readonly nextVersions: PackageVersions
  readonly bumps: {
    readonly core: Exclude<VersionBump, 'none'>
    readonly otel: Exclude<VersionBump, 'none'> | null
    readonly createOmaApp: Exclude<VersionBump, 'none'>
  }
  readonly summary: string
  /**
   * The planner's entries only. The release section renders them after the
   * reviewed `## Unreleased` entries, which come from CHANGELOG.md verbatim.
   */
  readonly changelog: ChangelogSections
  readonly risks: readonly string[]
  readonly rationale: readonly string[]
  readonly review: ReleaseReview
}

export type ReleaseDecision =
  | { readonly status: 'none'; readonly proposal: ReleaseProposal; readonly review: ReleaseReview }
  | { readonly status: 'rejected'; readonly proposal: ReleaseProposal; readonly review: ReleaseReview }
  | { readonly status: 'release'; readonly plan: ReleasePlan; readonly proposal: ReleaseProposal; readonly review: ReleaseReview }

/**
 * Map core's bump to the create-oma-app bump for a core-only release.
 *
 * create-oma-app is still 0.x, so its minor position carries the "breaking"
 * signal: a core major (breaking) bumps create minor; any non-breaking core
 * bump (minor/patch) bumps create patch. This replaces the old "mirror core's
 * level" policy, which inflated create's minor position on every non-breaking
 * core release.
 */
function createOmaAppBumpForCoreOnly(coreBump: VersionBump): Exclude<VersionBump, 'none'> {
  return coreBump === 'major' ? 'minor' : 'patch'
}

/** Why deterministic policy overrode the planner's scaffolder class. */
function createOmaAppOverrideReason(coreBump: VersionBump): string {
  return coreBump === 'major'
    ? 'Deterministic policy maps a breaking (major) core release to a create-oma-app minor bump because its 0.x minor position carries the breaking signal.'
    : 'Deterministic policy maps a non-breaking core release to a create-oma-app patch bump: packages/create-oma-app did not change, so only its core template pins move.'
}

/**
 * Apply repository-owned bump policy before a proposal reaches review.
 *
 * When the override actually changes the planner's answer, the proposal carries
 * a `policyNormalization` record. Without it the reviewer sees a structured
 * class that differs from prose the planner wrote about the same change, and
 * has rejected the plan as self-contradictory (2026-10-23).
 */
export function normalizeReleaseProposal(
  evidence: ReleaseEvidence,
  proposalInput: unknown,
): ReleaseProposal {
  const proposal = releaseProposalWithPolicySchema.parse(proposalInput)
  if (proposal.decision !== 'release' || evidence.workspaceChanges.createOmaApp) {
    return proposal
  }
  const createOmaAppBump = createOmaAppBumpForCoreOnly(proposal.coreBump)
  if (proposal.createOmaAppBump === createOmaAppBump) {
    return proposal
  }
  return {
    ...proposal,
    createOmaAppBump,
    policyNormalization: {
      ...proposal.policyNormalization,
      createOmaAppBump: {
        from: proposal.createOmaAppBump,
        to: createOmaAppBump,
        reason: createOmaAppOverrideReason(proposal.coreBump),
      },
    },
  }
}

export function buildReleaseDecision(
  evidence: ReleaseEvidence,
  proposalInput: unknown,
  reviewInput: unknown,
  releaseDate = new Date().toISOString().slice(0, 10),
): ReleaseDecision {
  const proposal = normalizeReleaseProposal(evidence, proposalInput)
  const review = releaseReviewSchema.parse(reviewInput)

  if (review.verdict === 'reject') return { status: 'rejected', proposal, review }
  if (proposal.decision === 'none') return { status: 'none', proposal, review }

  const [unreleasedIssue] = unreleasedIssues(proposal, parseUnreleasedEntries(evidence.changelogUnreleased))
  if (unreleasedIssue) {
    throw new Error(`The release plan's ${unreleasedIssue.path} is invalid: ${unreleasedIssue.message}.`)
  }

  if (!evidence.workspaceChanges.core) {
    throw new Error('The planner requested a core release, but no file that ships in @open-multi-agent/core changed since the last tag.')
  }
  if (evidence.workspaceChanges.otel && proposal.otelBump === 'none') {
    throw new Error('A file that ships in @open-multi-agent/otel changed, so the release plan must increment it.')
  }
  if (!evidence.workspaceChanges.otel && proposal.otelBump !== 'none') {
    throw new Error('No file that ships in @open-multi-agent/otel changed, so the release plan must not increment it.')
  }

  const coreBump = requireBump(proposal.coreBump, 'core')
  const proposedCreateOmaAppBump = requireBump(proposal.createOmaAppBump, 'create-oma-app')
  // A core release always changes create-oma-app's template pins. When the
  // scaffolder workspace had no merged changes of its own, that mechanical pin
  // bump follows core's breaking nature: a core major bumps create minor (its
  // 0.x minor position = breaking), any non-breaking core bump bumps create
  // patch.
  const createOmaAppBump = evidence.workspaceChanges.createOmaApp
    ? proposedCreateOmaAppBump
    : createOmaAppBumpForCoreOnly(coreBump)
  const otelBump = proposal.otelBump === 'none' ? null : proposal.otelBump

  return {
    status: 'release',
    proposal,
    review,
    plan: {
      schemaVersion: 1,
      baseTag: evidence.baseTag,
      baseSha: evidence.baseSha,
      headSha: evidence.headSha,
      releaseDate,
      currentVersions: evidence.versions,
      nextVersions: {
        core: bumpVersion(evidence.versions.core, coreBump),
        otel: otelBump === null
          ? evidence.versions.otel
          : bumpVersion(evidence.versions.otel, otelBump),
        createOmaApp: bumpVersion(evidence.versions.createOmaApp, createOmaAppBump),
      },
      bumps: {
        core: coreBump,
        otel: otelBump,
        createOmaApp: createOmaAppBump,
      },
      summary: proposal.summary,
      changelog: proposal.changelog,
      risks: proposal.risks,
      rationale: proposal.rationale,
      review,
    },
  }
}

function requireBump(
  bump: VersionBump,
  packageName: string,
): Exclude<VersionBump, 'none'> {
  if (bump === 'none') throw new Error(`${packageName} requires a version increment.`)
  return bump
}
