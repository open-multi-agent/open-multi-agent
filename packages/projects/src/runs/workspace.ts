/**
 * Working folders for worklines.
 *
 * A non-code project gives each workline `outputs/<id>/`. A code project gives
 * each workline its own git worktree under the project's
 * `.oma/worktrees/<id>/`, on its own branch `oma/<project>/<id>`, started from
 * the commit the repository was on when the run started. The person's own
 * checkout, its branch, and its uncommitted changes are never touched: every
 * command runs with `git -C <repo> worktree ...` or inside the worktree.
 */
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'

/** Folders the run machinery puts into a working folder: installed skills and plugins. Never part of a workline's changes. */
export const INSTALLED_DIRS: readonly string[] = ['.claude/skills', '.agents/skills', '.oma']

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError'
}

export function worklineBranch(projectId: string, worklineId: string): string {
  return `oma/${projectId.slice(0, 8)}/${worklineId}`
}

/** The commit `repo` is on, which every workline branch starts from. */
export async function baseCommit(repo: string): Promise<string> {
  try {
    return (await git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  } catch (error) {
    throw new WorkspaceError(`${repo} is not a git repository with at least one commit: ${(error as Error).message}`)
  }
}

/**
 * Make sure the worktree at `path` exists on `branch`. A worktree left by an
 * earlier attempt is reused with its work; a branch without a worktree gets
 * one; otherwise a new branch starts at `startPoint`.
 */
export async function prepareWorktree(options: { repo: string; path: string; branch: string; startPoint: string }): Promise<void> {
  const { repo, path, branch, startPoint } = options
  try {
    if (await isDirectory(path)) {
      const current = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
      if (current === branch) return
      throw new WorkspaceError(`${path} exists but is on "${current}", not "${branch}".`)
    }
    // Drop records of worktrees whose folders were deleted, so their branches can be checked out again.
    await git(repo, ['worktree', 'prune'])
    if (await branchExists(repo, branch)) await git(repo, ['worktree', 'add', path, branch])
    else await git(repo, ['worktree', 'add', '-b', branch, path, startPoint])
  } catch (error) {
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError(`Could not prepare the worktree for ${branch}: ${(error as Error).message}`)
  }
}

/** The branch head, or `undefined` when the branch does not exist. */
export async function branchHead(repo: string, branch: string): Promise<string | undefined> {
  try {
    return (await git(repo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).trim()
  } catch {
    return undefined
  }
}

/**
 * Commit everything the workline changed in its worktree, leaving out installed
 * skills and plugins, so dependents branching from it see the work. Returns the
 * new commit, or `undefined` when nothing changed.
 */
export async function commitWorkline(path: string, message: string): Promise<string | undefined> {
  await git(path, ['add', '-A', '--', '.', ...INSTALLED_DIRS.map((dir) => `:(exclude)${dir}`)])
  try {
    await git(path, ['diff', '--cached', '--quiet'])
    return undefined
  } catch {
    // staged changes
  }
  const identity = (await gitOptional(path, ['config', 'user.email'])) ? [] : ['-c', 'user.name=OMA Projects', '-c', 'user.email=oma-projects@localhost']
  await git(path, [...identity, 'commit', '--no-verify', '-q', '-m', message])
  return (await git(path, ['rev-parse', 'HEAD'])).trim()
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await branchHead(repo, branch)) !== undefined
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function gitOptional(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return (await git(cwd, args)).trim() || undefined
  } catch {
    return undefined
  }
}

/** Run git in `cwd`. Variables that would point git at another repository are removed. */
export function git(cwd: string, args: readonly string[]): Promise<string> {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[key]
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { env, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim()))
      else resolve(stdout)
    })
  })
}
