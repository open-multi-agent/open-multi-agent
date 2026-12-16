import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cleanAgentEnv } from '../src/env.js'
import { agentEnv, agentInvocation, findExecutable, searchDirs, type DiscoveryFs } from '../src/index.js'

/** A fake file tree: `files` are executable files, every parent of one is a directory. */
function fakeFs(files: string[], platform: NodeJS.Platform): DiscoveryFs {
  const p = platform === 'win32' ? path.win32 : path.posix
  const norm = (f: string) => (platform === 'win32' ? p.normalize(f).toLowerCase() : p.normalize(f))
  const fileSet = new Set(files.map(norm))
  const dirs = new Set<string>()
  for (const file of files) {
    for (let dir = p.dirname(file); dir !== p.dirname(dir); dir = p.dirname(dir)) dirs.add(norm(dir))
  }
  return {
    exists: (f) => fileSet.has(norm(f)) || dirs.has(norm(f)),
    listDirs: (dir) => {
      const prefix = norm(dir) + p.sep
      const names = new Set<string>()
      for (const d of dirs) if (d.startsWith(prefix) && !d.slice(prefix.length).includes(p.sep)) names.add(d.slice(prefix.length))
      // Return the original spelling of each child.
      return [...names].map((n) => {
        for (const file of files) {
          const rel = p.relative(dir, file).split(p.sep)[0]
          if (rel.toLowerCase() === n.toLowerCase()) return rel
        }
        return n
      })
    },
    isExecutableFile: (f, plat, pathExt) => fileSet.has(norm(f)) && (plat !== 'win32' || pathExt.includes(p.extname(f).toLowerCase())),
  }
}

const HOME = '/Users/me'
const SHORT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

describe('findExecutable on macOS and Linux', () => {
  const posix = (files: string[], env: NodeJS.ProcessEnv = { PATH: SHORT_PATH }) => ({
    env,
    platform: 'darwin' as const,
    home: HOME,
    fs: fakeFs(files, 'darwin'),
  })

  it('finds agents in nvm, fnm, Homebrew, and ~/.local/bin under the short PATH Finder gives an app', () => {
    const options = posix([
      `${HOME}/.nvm/versions/node/v20.11.0/bin/claude`,
      `${HOME}/.local/share/fnm/node-versions/v22.1.0/installation/bin/codex`,
      '/opt/homebrew/bin/dsh',
    ])
    expect(findExecutable('claude', options).executable).toEqual({ path: `${HOME}/.nvm/versions/node/v20.11.0/bin/claude`, source: 'tool-dir', viaCmd: false })
    expect(findExecutable('codex', options).executable?.path).toBe(`${HOME}/.local/share/fnm/node-versions/v22.1.0/installation/bin/codex`)
    expect(findExecutable('dsh', options).executable?.path).toBe('/opt/homebrew/bin/dsh')
    expect(findExecutable('claude', posix([`${HOME}/.local/bin/claude`])).executable?.path).toBe(`${HOME}/.local/bin/claude`)
  })

  it('searches the override first, then PATH, then the toolchain folders', () => {
    const files = ['/custom/claude', '/on-path/claude', `${HOME}/.local/bin/claude`]
    const withOverride = posix(files, { PATH: `/on-path:${SHORT_PATH}`, CLAUDE_BIN: '/custom/claude' })
    expect(findExecutable('claude', withOverride).executable).toEqual({ path: '/custom/claude', source: 'env', viaCmd: false })
    const withoutOverride = posix(files, { PATH: `/on-path:${SHORT_PATH}` })
    expect(findExecutable('claude', withoutOverride).executable).toEqual({ path: '/on-path/claude', source: 'path', viaCmd: false })
    expect(findExecutable('claude', posix(files)).executable?.source).toBe('tool-dir')
  })

  it('skips an override that is not an executable file and says so', () => {
    const result = findExecutable('codex', posix(['/opt/homebrew/bin/codex'], { PATH: SHORT_PATH, CODEX_BIN: '/nowhere/codex' }))
    expect(result.executable?.path).toBe('/opt/homebrew/bin/codex')
    expect(result.ignoredOverride).toEqual({ variable: 'CODEX_BIN', value: '/nowhere/codex' })
  })

  it('expands ~ in the override', () => {
    const result = findExecutable('dsh', posix([`${HOME}/tools/dsh`], { PATH: SHORT_PATH, DSH_BIN: '~/tools/dsh' }))
    expect(result.executable).toEqual({ path: `${HOME}/tools/dsh`, source: 'env', viaCmd: false })
  })

  it('prefers the newest Node version when several have the agent', () => {
    const options = posix([`${HOME}/.nvm/versions/node/v18.20.0/bin/codex`, `${HOME}/.nvm/versions/node/v22.3.0/bin/codex`, `${HOME}/.nvm/versions/node/v20.9.0/bin/codex`])
    expect(findExecutable('codex', options).executable?.path).toBe(`${HOME}/.nvm/versions/node/v22.3.0/bin/codex`)
  })

  it('ignores relative PATH entries and reports nothing when the agent is absent', () => {
    const options = posix(['bin/claude'], { PATH: `bin:.:${SHORT_PATH}` })
    expect(searchDirs(options).some((d) => !path.posix.isAbsolute(d.dir))).toBe(false)
    expect(findExecutable('claude', options)).toEqual({ executable: null })
  })

  it('lists PATH folders before toolchain folders, each once', () => {
    const dirs = searchDirs(posix([], { PATH: `/opt/homebrew/bin:${SHORT_PATH}:/usr/bin` }))
    expect(dirs[0]).toEqual({ dir: '/opt/homebrew/bin', source: 'path' })
    expect(dirs.filter((d) => d.dir === '/usr/bin')).toHaveLength(1)
    expect(dirs.filter((d) => d.dir === '/opt/homebrew/bin')).toHaveLength(1)
    expect(dirs.find((d) => d.dir === `${HOME}/.local/bin`)?.source).toBe('tool-dir')
  })
})

describe('findExecutable on Windows', () => {
  const WIN_HOME = 'C:\\Users\\me'
  const APPDATA = 'C:\\Users\\me\\AppData\\Roaming'
  const LOCALAPPDATA = 'C:\\Users\\me\\AppData\\Local'
  const win = (files: string[], env: NodeJS.ProcessEnv) => ({ env, platform: 'win32' as const, home: WIN_HOME, fs: fakeFs(files, 'win32') })
  const baseEnv = { Path: 'C:\\Windows\\system32;C:\\Windows', PATHEXT: '.COM;.EXE;.BAT;.CMD', AppData: APPDATA, LocalAppData: LOCALAPPDATA }

  it('finds an npm global shim in %APPDATA%\\npm and marks it for cmd.exe', () => {
    const files = [`${APPDATA}\\npm\\codex`, `${APPDATA}\\npm\\codex.cmd`, `${APPDATA}\\npm\\codex.ps1`]
    expect(findExecutable('codex', win(files, baseEnv)).executable).toEqual({ path: `${APPDATA}\\npm\\codex.cmd`, source: 'tool-dir', viaCmd: true })
  })

  it('finds scoop shims, the native installer in .local\\bin, and fnm installs', () => {
    expect(findExecutable('dsh', win([`${WIN_HOME}\\scoop\\shims\\dsh.exe`], baseEnv)).executable).toEqual({
      path: `${WIN_HOME}\\scoop\\shims\\dsh.exe`,
      source: 'tool-dir',
      viaCmd: false,
    })
    expect(findExecutable('claude', win([`${WIN_HOME}\\.local\\bin\\claude.exe`], baseEnv)).executable?.path).toBe(`${WIN_HOME}\\.local\\bin\\claude.exe`)
    const fnm = `${LOCALAPPDATA}\\fnm\\node-versions\\v22.1.0\\installation\\codex.cmd`
    expect(findExecutable('codex', win([fnm], baseEnv)).executable).toEqual({ path: fnm, source: 'tool-dir', viaCmd: true })
  })

  it('reads Path, PATHEXT, and override variables case-insensitively', () => {
    const files = ['D:\\tools\\claude.exe', 'D:\\override\\claude.cmd']
    const onPath = findExecutable('claude', win(files, { ...baseEnv, Path: 'D:\\tools;C:\\Windows' }))
    expect(onPath.executable).toEqual({ path: 'D:\\tools\\claude.exe', source: 'path', viaCmd: false })
    const overridden = findExecutable('claude', win(files, { ...baseEnv, Claude_Bin: 'D:\\override\\claude.cmd' }))
    expect(overridden.executable).toEqual({ path: 'D:\\override\\claude.cmd', source: 'env', viaCmd: true })
  })

  it('accepts quoted Path entries', () => {
    const result = findExecutable('codex', win(['C:\\Program Files\\nodejs\\codex.cmd'], { ...baseEnv, Path: '"C:\\Program Files\\nodejs";C:\\Windows' }))
    expect(result.executable).toEqual({ path: 'C:\\Program Files\\nodejs\\codex.cmd', source: 'path', viaCmd: true })
  })

  it('tries extensions in PATHEXT order and never runs an extensionless file', () => {
    const files = ['D:\\tools\\codex', 'D:\\tools\\codex.cmd', 'D:\\tools\\codex.exe']
    const env = { ...baseEnv, Path: 'D:\\tools', PATHEXT: '.EXE;.CMD' }
    expect(findExecutable('codex', win(files, env)).executable?.path).toBe('D:\\tools\\codex.exe')
    expect(findExecutable('codex', win(['D:\\tools\\codex'], env)).executable).toBeNull()
  })

  it('does not search Homebrew or other POSIX system folders', () => {
    const dirs = searchDirs(win([], baseEnv)).map((d) => d.dir)
    expect(dirs).not.toContain('/opt/homebrew/bin')
    expect(dirs).toContain(`${APPDATA}\\npm`)
    expect(dirs).toContain(`${WIN_HOME}\\scoop\\shims`)
  })
})

describe('agentInvocation', () => {
  it('starts a Windows .cmd shim through cmd.exe and stops %VAR% expansion', () => {
    const invocation = agentInvocation({ path: 'C:\\Users\\First Last\\AppData\\Roaming\\npm\\codex.cmd' }, ['exec', '100% %OPENAI_API_KEY%'], { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, 'win32')
    expect(invocation).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Users\\First Last\\AppData\\Roaming\\npm\\codex.cmd" exec "100"^%" "^%"OPENAI_API_KEY"^%"""'],
      windowsVerbatimArguments: true,
    })
  })

  it('refuses a line break or NUL in a Windows .cmd shim argument, which cmd.exe would treat as the end of the command', () => {
    for (const arg of ['C:\\data\r\nwhoami', 'C:\\data\nwhoami', 'C:\\data\rwhoami', 'C:\\data\0']) {
      let error: NodeJS.ErrnoException | undefined
      try {
        agentInvocation({ path: 'C:\\npm\\claude.cmd' }, ['--add-dir', arg], {}, 'win32')
      } catch (e) {
        error = e as NodeJS.ErrnoException
      }
      expect(error?.code).toBe('ERR_INVALID_ARG_VALUE')
      expect(error?.message).toMatch(/cannot contain a line break or NUL/)
    }
    expect(() => agentInvocation({ path: 'C:\\npm\\claude\r\n.cmd' }, [], {}, 'win32')).toThrow(/line break or NUL/)
    // Without cmd.exe in between, the argument reaches the program as one argument.
    expect(agentInvocation({ path: 'C:\\tools\\claude.exe' }, ['a\nb'], {}, 'win32')).toEqual({ command: 'C:\\tools\\claude.exe', args: ['a\nb'] })
  })

  it('passes executables straight through elsewhere', () => {
    expect(agentInvocation({ path: 'C:\\tools\\codex.exe' }, ['exec'], {}, 'win32')).toEqual({ command: 'C:\\tools\\codex.exe', args: ['exec'] })
    expect(agentInvocation({ path: '/opt/homebrew/bin/codex.cmd' }, ['exec'], {}, 'darwin')).toEqual({ command: '/opt/homebrew/bin/codex.cmd', args: ['exec'] })
  })
})

describe('cleanAgentEnv', () => {
  it('removes a host Claude Code session but keeps the user\'s own Claude Code configuration', () => {
    const inside = cleanAgentEnv({
      CLAUDECODE: '1',
      CLAUDE_CODE_SIMPLE: '1',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe',
      HOME: '/h',
    })
    expect(inside.env).toEqual({
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe',
      HOME: '/h',
    })
    expect(inside.removed).toEqual(['CLAUDECODE', 'CLAUDE_CODE_SIMPLE'])
  })

  it('changes nothing outside a host session, as when the app starts from Finder', () => {
    const outside = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000', ANTHROPIC_BASE_URL: 'https://gateway.example', HOME: '/h' }
    expect(cleanAgentEnv(outside)).toEqual({ env: outside, removed: [] })
  })
})

describe('agentEnv', () => {
  it('drops the host Claude Code session and puts the agent folder first on PATH', () => {
    const env = agentEnv(
      { path: `${HOME}/.nvm/versions/node/v22.3.0/bin/codex` },
      { PATH: SHORT_PATH, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', OPENAI_API_KEY: 'sk-test' },
      { platform: 'darwin', home: HOME, fs: fakeFs([], 'darwin') },
    )
    expect(env.CLAUDECODE).toBeUndefined()
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBe('sk-test')
    const dirs = env.PATH!.split(':')
    expect(dirs.slice(0, 5)).toEqual([`${HOME}/.nvm/versions/node/v22.3.0/bin`, '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    expect(dirs).toContain('/opt/homebrew/bin')
    expect(new Set(dirs).size).toBe(dirs.length)
  })

  it('keeps the Windows Path variable name', () => {
    const env = agentEnv({ path: 'C:\\npm\\codex.cmd' }, { Path: 'C:\\Windows' }, { platform: 'win32', home: 'C:\\Users\\me', fs: fakeFs([], 'win32') })
    expect(env.PATH).toBeUndefined()
    expect(env.Path!.split(';').slice(0, 2)).toEqual(['C:\\npm', 'C:\\Windows'])
  })
})
