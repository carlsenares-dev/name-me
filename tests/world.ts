import type { On, PluginOptions, PromptOrigin } from 'claude-code'
import { mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'

// A small Claude Code in memory, beneath the plugin: files, environment, session, clock, processes, the
// built-in /rename, and the record a real one keeps of the running session.

export const TOOL = 'mcp__name-me__name_session'

type Source = 'derived' | 'auto' | 'hook' | 'user' | 'collision'

export type Setup = {
  platform?: 'macos' | 'linux' | 'windows'
  env?: Record<string, string>
  /** Full path to text. */
  files?: Record<string, string>
  /** Process ids that still run. */
  running?: number[]
  /** False when no process can be started. */
  canStartProcesses?: boolean
  options?: PluginOptions
  isInteractive?: boolean
  /** The session's title at the start, from a person; by default Claude Code made one up. */
  title?: string
}

export type World = {
  /** The files as they stand, by full path. */
  files: Map<string, string>
  /** The plugin's own files: name in the folder `session-names`, and text. */
  kept: () => Record<string, string>
  /** What the built-in /rename was asked for, in order. */
  renames: string[]
  /** Lines shown in the conversation. */
  shown: string[]
  /** Commands started, by argument list. */
  processes: string[][]
  registered: string[]
  clock: MockClock
  /** The running session. Changing it by `change` also writes the record. */
  session: { id: string; title: string; source: Source; status: 'idle' | 'busy' | 'waiting' }
  change: (fields: Partial<World['session']>) => void
  /** Full path of the record. */
  record: string
  /** What the built-in /rename does; by default it gives the session the name. */
  rename: (name: string) => void | Promise<void>
  /** Gives the session a title. */
  retitle: (title: string, source?: Source) => void
  /** What a hook in the person's settings does when a session starts. */
  settingsHook: () => void
  /** Files read, by full path. */
  reads: string[]
  /** Hears each read once its answer is settled. */
  afterRead: (path: string) => void
  /** What file calls fail with, by path, or by kind of call and path: `remove /home/x`. None by default. */
  failing: Map<string, string>
  name: (topic: unknown, agentId?: string) => Promise<string>
  /** A prompt: a reply starts. */
  prompt: (hooksTake?: number) => Promise<void>
  /** Another session in this process: started, resumed, or a new one after a /clear, which keeps the title. */
  open: (source: 'startup' | 'resume' | 'clear' | 'fork', id: string, title?: string, titleSource?: Source) => Promise<void>
  /** A reply's end, and by default the time until everything it set off is done. */
  endReply: (reason?: 'answer' | 'aborted' | 'error', agentId?: string, wait?: number) => Promise<void>
  /** A reply's end when the next prompt was already waiting: the session is idle for a moment only. */
  endReplyWithPromptWaiting: (hooksTake?: number) => Promise<void>
  /** Someone else than the plugin runs /rename: the person, unless told otherwise. */
  renamedBy: (name: string, origin?: PromptOrigin) => Promise<void>
}

export const NAMES = '/home/ann/.claude/session-names'
export const SESSIONS = '/home/ann/.claude/sessions'

export function scenario(title: string, setup: Setup, body: (world: World, $: Engine) => Promise<void>): void {
  test(title, { options: setup.options ?? {} }, async ($, on) => {
    const world = build($, on, setup)
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: setup.isInteractive ?? true })
    await world.clock.advance(1000)
    // The plugin's own look at the start is over; what counts is what comes now.
    world.reads.length = 0
    await body(world, $)
  })
}

function build($: Engine, on: On, setup: Setup): World {
  const platform = setup.platform ?? 'linux'
  const files = new Map(Object.entries(setup.files ?? {}))
  const failing = new Map<string, string>()
  const separator = platform === 'windows' ? '\\' : '/'
  const clock = mock.clock(on)
  mock.env(on, setup.env ?? { HOME: '/home/ann' })

  const home = platform === 'windows' ? setup.env?.USERPROFILE : setup.env?.HOME ?? '/home/ann'
  const config = setup.env?.CLAUDE_CONFIG_DIR?.replace(/[\\/]$/, '') ?? [home, '.claude'].join(separator)

  const world: World = {
    files,
    kept: () => {
      const folder = [config, 'session-names', ''].join(separator)
      const own = [...files].filter(([path]) => path.startsWith(folder))
      return Object.fromEntries(own.map(([path, text]) => [path.slice(folder.length), text]))
    },
    failing,
    renames: [],
    shown: [],
    processes: [],
    registered: [],
    clock,
    session: { id: 'session-1', title: 'work-3f', source: 'derived', status: 'idle' },
    record: [config, 'sessions', '1.json'].join(separator),
    settingsHook: () => {},
    reads: [],
    afterRead: () => {},
    change: fields => {
      Object.assign(world.session, fields)
      const { id, title, source, status } = world.session
      const record = { pid: 1, sessionId: id, name: title, nameSource: source, status, updatedAt: clock.now() + 1 }
      files.set(world.record, JSON.stringify(record))
    },
    retitle: (title, source = 'user') => world.change({ title, source }),
    rename: name => world.retitle(name),
    name: async (topic, agentId) => {
      const answer = await $.tool.call({ tool: TOOL, topic, ...(agentId === undefined ? {} : { agentId }) } as never)
      return String(answer.deny ?? answer.text ?? answer.result)
    },
    prompt: async (hooksTake = 0) => {
      world.change({ status: 'busy' })
      await $.classic.UserPromptSubmit({ session_id: world.session.id, prompt: 'hi', ...reportedTitle() })
      if (hooksTake > 0) await clock.advance(hooksTake)
      await $.turn.start({ turnId: 'turn', text: 'hi' })
    },
    open: async (source, id, title = world.session.title, titleSource = world.session.source) => {
      const sessionId = world.session.id
      // The same process goes on with another conversation, or a new process starts.
      const isSameProcess = source === 'clear' || (source === 'resume' && id !== sessionId)
      if (isSameProcess) await $.session.end({ reason: source, sessionId, resume: { id: sessionId } })
      world.change({ id, title, source: titleSource, status: 'idle' })
      if (!isSameProcess) await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
      await $.classic.SessionStart({ session_id: id, source, ...reportedTitle() })
      await clock.advance(1000)
    },
    endReply: async (reason = 'answer', agentId, wait = 1000) => {
      await completeTurn(reason, agentId)
      if (agentId === undefined) world.change({ status: 'idle' })
      if (wait > 0) await clock.advance(wait)
    },
    endReplyWithPromptWaiting: async hooksTake => {
      await completeTurn('answer')
      world.change({ status: 'idle' })
      await clock.advance(20)
      await world.prompt(hooksTake)
      await clock.advance(1000)
    },
    renamedBy: async (name, origin = { kind: 'composer' }) => {
      await $.command.run({
        command: 'rename',
        args: name,
        origin,
        presentation: { isFullscreen: false, columns: 80 },
      })
    },
  }
  world.change(setup.title === undefined ? {} : { title: setup.title, source: 'user' })

  /** Claude Code leaves an automatic title out of what it tells hooks. */
  function reportedTitle() {
    const { title, source } = world.session
    return source === 'auto' || source === 'derived' ? {} : { session_title: title }
  }

  async function completeTurn(reason: 'answer' | 'aborted' | 'error', agentId?: string) {
    await $.turn.complete({
      answer: '',
      durationMs: 1,
      isAborted: reason === 'aborted',
      turnId: 'turn',
      reason,
      ...(agentId === undefined ? {} : { agentId }),
    })
  }

  // The engine resolves a path the way the system does that runs the tests, before a hook sees it. Another
  // system's path comes out changed; this gives it back as the plugin wrote it.
  const written = (path: string) =>
    platform === 'windows' ? path.replace(/^.*?(?=[A-Za-z]:\\)/, '') : path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
  const refuse = (call: string, path: string) => {
    const reason = failing.get(path) ?? failing.get(`${call} ${path}`)
    return reason === undefined ? undefined : { deny: reason }
  }
  const missing = (path: string) => ({ deny: `${path} failed: ENOENT` })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: world.session.id }))
  on('session.info', () => ({ value: { transcriptPath: '', platform, state: { status: world.session.status } } }))
  on('tool.register', (_, e) => {
    world.registered.push(e.name)
    return { value: { tool: TOOL } }
  })
  on('classic.SessionStart', () => {
    world.settingsHook()
    return {}
  })
  on('classic.UserPromptSubmit', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.offer', () => ({ isOffered: true }))
  on('ui.log', (_, e) => {
    if (e.to !== 'debug') world.shown.push(e.text)
    return { value: undefined }
  })
  on('command.run', { command: 'rename' }, async (_, e) => {
    world.renames.push(e.args)
    await world.rename(e.args)
    // What /rename tells a plugin: nothing as text, a note for the model.
    return { context: [`The user named this session "${e.args}".`] }
  })

  on('fs.read', (_, e) => {
    const path = written(e.path)
    const text = files.get(path)
    world.reads.push(path)
    world.afterRead(path)
    return refuse('read', path) ?? (text === undefined ? missing(path) : { value: text })
  })
  on('fs.write', (_, e) => {
    const path = written(e.path)
    const refusal = refuse('write', path)
    if (refusal) return refusal
    files.set(path, e.text)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    const path = written(e.path)
    return refuse('remove', path) ?? (files.delete(path) ? { value: undefined } : missing(path))
  })
  on('fs.exists', (_, e) => {
    const path = written(e.path)
    return { value: files.has(path) || [...files.keys()].some(file => file.startsWith(path + separator)) }
  })
  on('fs.list', (_, e) => {
    const path = written(e.path)
    const names = [...files.keys()].filter(file => file.startsWith(path + separator)).map(file => file.slice(path.length + 1))
    if (names.length === 0) return refuse('list', path) ?? missing(path)
    return refuse('list', path) ?? { value: names.map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }
  })

  on('process.run', (_, e) => {
    if (setup.canStartProcesses === false) return { deny: 'spawn failed: ENOENT' }
    world.processes.push([...e.argv])
    const pid = Number(e.argv.join(' ').match(/\d+(?!.*\d)/)?.[0])
    const isRunning = setup.running?.includes(pid) ?? false
    const stdout = platform === 'windows' ? (isRunning ? `"claude.exe","${pid}","Console","1","9 K"` : 'INFO: none') : ''
    return {
      value: { exitCode: isRunning ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })

  return world
}
