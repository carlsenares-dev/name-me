import type { CommandRunResult, On, SessionInfo, TurnCompleteReason } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

// What the plugin promises, checked only through Claude Code's events, its commands and the files. The simulated
// Claude Code here is separate from the one in `world.ts`, so that a wrong assumption there can't hide a fault.

const TOOL = 'mcp__name-me__name_session'
const AGENT = 'background-agent'
const CONFIG = '/config'
const HOME_DIR = '/home/example'
const PROFILE = 'C:\\Users\\example'
const WINDOWS_ROOT = 'C:\\Windows'
const LIVE_PID = 1234
const DEAD_PID = 1235
const UNCHECKABLE_PID = 1236
// This is an observation window on the virtual clock, not a required timer delay.
const OBSERVATION_MS = 60_000

type NameSource = 'derived' | 'auto' | 'hook' | 'user' | 'collision'
type HostOptions = {
  platform?: 'macos' | 'windows'
  env?: Record<string, string>
  config?: string
}

function host($: Engine, on: On, options: HostOptions = {}) {
  const { platform = 'macos', config = CONFIG, env = { CLAUDE_CONFIG_DIR: CONFIG, HOME: HOME_DIR } } = options
  const separator = platform === 'windows' ? '\\' : '/'
  const path = (...parts: string[]) => parts.join(separator)
  // The runner uses its own OS to resolve absolute paths before the test hook.
  // Recover a Windows drive path from the POSIX cwd that the runner prepends, and on Windows a POSIX path from
  // the drive and the backslashes it gets there.
  const filePath = (file: string) => platform === 'windows'
    ? /^\/.*\/([a-z]:\\.*)$/i.exec(file)?.[1] ?? file
    : file.replace(/^[a-z]:/i, '').replaceAll('\\', '/')
  const files = new Map<string, string>()
  const folders = new Set([config])
  const registrations: { name: string; inputSchema: Record<string, unknown> }[] = []
  const renames: string[] = []
  const shown: string[] = []
  const processes: (readonly string[])[] = []
  const listed: string[] = []
  const clock = mock.clock(on)
  let sessionId = 'original-session'
  let turnNumber = 0
  let status: 'idle' | 'busy' = 'idle'
  let fullDisk = false

  function put(file: string, text: string) {
    files.set(file, text)
    folders.add(file.slice(0, file.lastIndexOf(separator)))
  }

  const nameFile = (kind: 'wanted' | 'applied', id = sessionId) =>
    path(config, 'session-names', `${id}.${kind}`)
  const recordFile = (file: string) => path(config, 'sessions', `${file}.json`)

  function record(name: string, nameSource: NameSource, id = sessionId, pid = LIVE_PID) {
    put(recordFile(id), JSON.stringify({ pid, sessionId: id, name, nameSource }))
  }

  let rename = (name: string, id: string): CommandRunResult | Promise<CommandRunResult> => {
    record(name, 'hook', id)
    return { text: `Session renamed to: ${name}` }
  }

  if (platform === 'windows') {
    const variables = new Map(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]))
    on('env.get', (_, e) => ({ value: variables.get(e.name.toLowerCase()) }))
  } else {
    mock.env(on, env)
  }
  on('session.id', () => ({ value: sessionId }))
  on('session.info', () => ({ value: { platform, transcriptPath: '', state: { status } } satisfies SessionInfo }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('classic.SessionEnd', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text, origin: e.origin }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.register', (_, e) => {
    registrations.push(e)
    return { value: { tool: TOOL } }
  })
  on('tool.offer', () => ({ isOffered: true }))
  on('tool.run', { tool: TOOL }, () => ({ result: 'The tool call reached the host.' }))
  on('tool.call', { tool: TOOL }, (_, e, next) => next(e))

  const missing = (file: string) => ({ deny: `ENOENT: ${file}` })
  const info = (file: string) => ({
    kind: folders.has(file) ? 'dir' as const : 'file' as const,
    size: new TextEncoder().encode(files.get(file) ?? '').length,
    mtimeMs: clock.now(),
    isLink: false,
  })
  on('fs.exists', (_, e) => ({ value: files.has(filePath(e.path)) || folders.has(filePath(e.path)) }))
  on('fs.stat', (_, e) => {
    const file = filePath(e.path)
    return files.has(file) || folders.has(file) ? { value: info(file) } : missing(file)
  })
  on('fs.list', (_, e) => {
    const folder = filePath(e.path)
    listed.push(folder)
    if (!folders.has(folder)) return missing(folder)
    const prefix = folder + separator
    return { value: [...files.keys(), ...folders]
      .filter(file => file.startsWith(prefix) && !file.slice(prefix.length).includes(separator))
      .map(file => ({ name: file.slice(prefix.length), ...info(file) })) }
  })
  on('fs.read', (_, e) => {
    const file = filePath(e.path)
    const value = files.get(file)
    if (value === undefined) return missing(file)
    // The test kit applies read ranges to the bottom hook's answer.
    return { value }
  })
  on('fs.write', (_, e) => {
    if (fullDisk) return { deny: 'No space left on device' }
    put(filePath(e.path), e.text)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    files.delete(filePath(e.path))
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    const from = filePath(e.from)
    const value = files.get(from)
    if (value === undefined) return missing(from)
    if (fullDisk) return { deny: 'No space left on device' }
    put(filePath(e.to), value)
    files.delete(from)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    processes.push(e.argv)
    const windows = e.argv[0] === `${WINDOWS_ROOT}\\System32\\tasklist.exe`
    const unix = e.argv.includes('-0')
    const pid = [LIVE_PID, DEAD_PID, UNCHECKABLE_PID].find(
      value => e.argv.some(arg => arg === String(value) || arg === `PID eq ${value}`),
    )
    if ((!windows && !unix) || pid === UNCHECKABLE_PID || pid === undefined) {
      return { deny: 'Process status unavailable' }
    }
    const stdout = windows && pid === LIVE_PID ? `"claude.exe","${pid}","Console","1","1 K"` : ''
    return { value: {
      exitCode: windows || pid === LIVE_PID ? 0 : 1,
      stdout,
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    } }
  })
  on('command.run', (_, e) => {
    if (e.command !== 'rename') return {}
    if (e.origin.kind !== 'plugin') {
      record(e.args, 'user')
      return { text: `Session renamed to: ${e.args}` }
    }
    renames.push(e.args)
    return rename(e.args, sessionId)
  })
  on('ui.toast', (_, e) => {
    shown.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    if (e.to === 'transcript') shown.push(e.text)
    return { value: undefined }
  })
  on('ui.notice', (_, e) => {
    if (e.text) shown.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    if (e.text) shown.push(e.text)
    return { value: undefined }
  })
  const transcript = mock.session(on)

  // The running-session record follows the title: a person's, a hook's, or one the host made up.
  function showTitle(title: string | null, hookTitle?: string) {
    if (hookTitle) record(hookTitle, 'hook')
    else if (title) record(title, 'user')
    else record('work-1a', 'derived')
  }

  async function begin(title: string | null = '', isInteractive = true) {
    showTitle(title)
    const result = await $.classic.SessionStart({
      source: 'startup', session_id: sessionId, session_title: title ?? undefined,
    })
    if (result.sessionTitle) showTitle(title, result.sessionTitle)
    await $.session.start({ cwd: config, surface: isInteractive ? 'terminal' : null, isInteractive })
  }

  async function prompt(title: string, text = 'Continue the work') {
    if (title) showTitle(title)
    const result = await $.classic.UserPromptSubmit({
      prompt: text, source: 'user', session_id: sessionId, session_title: title,
    })
    if (result.sessionTitle) showTitle(title, result.sessionTitle)
  }

  async function startTurn(title = '') {
    status = 'busy'
    await prompt(title)
    await $.turn.start({ turnId: `reply-${++turnNumber}`, text: 'Continue the work' })
  }

  async function endTurn(reason: TurnCompleteReason = 'answer', agentId?: string) {
    const answer = reason === 'answer' ? 'Done' : ''
    const fields = {
      answer, agentId, durationMs: 1, isAborted: reason === 'aborted', turnId: `reply-${turnNumber}`,
    }
    const result = await $.turn.complete(reason === 'refusal'
      ? { ...fields, reason, refusal: { category: null, explanation: null } }
      : { ...fields, reason })
    if (result.text && result.text !== answer) shown.push(result.text)
    if (agentId === undefined) status = 'idle'
  }

  const observe = () => clock.advance(OBSERVATION_MS)

  async function manual(name: string) {
    const command = { command: 'rename', args: name }
    const origin = { kind: 'composer' } as const
    await $.command.run({ ...command, origin, presentation: { isFullscreen: false, columns: 80 } })
    await $.prompt.submit({
      text: `/rename ${name}`, command: { name: command.command, args: name }, origin, wait: false,
      turnId: `reply-${turnNumber}`,
    })
  }

  async function clear(title: string) {
    await $.command.run({
      command: 'clear', args: '', origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    await $.classic.SessionEnd({ session_id: sessionId, reason: 'clear' })
    await $.session.end({ reason: 'clear', sessionId, resume: { id: sessionId } })
    files.delete(recordFile(sessionId))
    sessionId = 'cleared-session'
    status = 'idle'
    showTitle(title)
    await $.classic.SessionStart({ source: 'clear', session_id: sessionId, session_title: title })
  }

  return {
    begin, prompt, startTurn, endTurn, observe, clear, manual,
    registrations, renames, processes, listed, files, put, nameFile, record, recordFile,
    get sessionId() { return sessionId },
    notifications: () => [...shown, ...transcript.appended().map(row => JSON.stringify(row.message))],
    request: (topic: string, agentId?: string) => $.tool.call({ tool: TOOL, topic, agentId }),
    setRename: (handler: typeof rename) => { rename = handler },
    setFullDisk: () => { fullDisk = true },
  }
}

type Host = ReturnType<typeof host>
type ToolAnswer = Awaited<ReturnType<Host['request']>>

function scheduled(name: string) {
  return `This session will be called ${name} when this reply ends.`
}

function answered(result: ToolAnswer, message: string | RegExp) {
  expect(result.deny, 'The call was refused').toBeUndefined()
  expect(result.isError).not.toBe(true)
  const text = result.text ?? (typeof result.result === 'string'
    ? result.result
    : JSON.stringify(result.content ?? result.result))
  if (typeof message === 'string') expect(text).toContain(message)
  else expect(text).toMatch(message)
}

function refused(result: ToolAnswer, message?: RegExp) {
  const reason = result.deny ?? (result.isError ? result.text : undefined)
  expect(reason, `The call should be refused; got ${JSON.stringify(result)}`).toBeTruthy()
  if (message) expect(reason).toMatch(message)
}

function stored(h: Host, kind: 'applied' | 'wanted', name: string, id?: string) {
  const contents = h.files.get(h.nameFile(kind, id))
  expect(contents === `${name}\n` || contents === `${name}\r\n`, `Expected a line containing ${name} in .${kind}; got ${JSON.stringify(contents)}`).toBe(true)
}

function absent(h: Host, kind: 'applied' | 'wanted', id?: string) {
  expect(h.files.get(h.nameFile(kind, id)), `Unexpected .${kind} file`).toBeUndefined()
}

function held<T>() {
  let release!: (value: T) => void
  const answer = new Promise<T>(resolve => { release = resolve })
  return { answer, release }
}

test('the interactive start registers the tool with a string topic', async ($, on) => {
  const h = host($, on)
  expect(h.registrations).toEqual([])
  await h.begin()
  expect(h.registrations).toHaveLength(1)
  expect(h.registrations[0]).toMatchObject({
    name: 'name_session',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
  })
})

test('a headless start does not register the tool', async ($, on) => {
  const h = host($, on)
  await h.begin('', false)
  expect(h.registrations).toEqual([])
})

test('the main loop is offered the tool and a subagent is not', async ($, on) => {
  const h = host($, on)
  await h.begin()
  const offer = { tool: TOOL, provider: { plugin: 'name-me', tier: 'user' }, for: 'list' } as const
  expect((await $.tool.offer(offer)).isOffered).toBe(true)
  expect((await $.tool.offer({ ...offer, agentId: AGENT })).isOffered).toBe(false)
})

test('a direct tool call carrying a subagent id is refused', async ($, on) => {
  const h = host($, on)
  await h.begin()
  refused(await h.request('Side work', AGENT))
  await h.endTurn()
  await h.observe()
  absent(h, 'wanted')
  expect(h.renames).toEqual([])
})

for (const [label, topic, name] of [
  ['precomposed accents and mixed separators', 'Crème _  Brûlée__Notes', 'creme-brulee-notes'],
  ['decomposed accents', 'Cafe\u0301 Menu', 'cafe-menu'],
  ['a digit at the start', '2 Engines', '2-engines'],
  ['a line break as white space', 'line\nbreak', 'line-break'],
  ['exactly 40 characters', 'a'.repeat(40), 'a'.repeat(40)],
] as const) {
  test(`accepts ${label}`, async ($, on) => {
    const h = host($, on)
    await h.begin()
    answered(await h.request(topic), scheduled(name))
    stored(h, 'wanted', name)
  })
}

for (const [label, topic] of [
  ['an empty topic', ''],
  ['only separators', '_ _'],
  ['an initial hyphen', '-topic'],
  ['an initial underscore', '_topic'],
  ['an emoji', 'coffee☕'],
  ['non-Latin letters', '資料'],
  ['a slash', 'path/name'],
  ['41 characters', 'a'.repeat(41)],
] as const) {
  test(`refuses ${label}`, async ($, on) => {
    const h = host($, on)
    await h.begin()
    refused(await h.request(topic))
    absent(h, 'wanted')
  })
}

for (const [label, topic, name] of [
  ['a new topic', 'Build Queue', 'dev-build-queue'],
  ['the prefix alone', 'DEV', 'dev'],
  ['an existing prefix', 'DEV_queue', 'dev-queue'],
  ['the same letters without a hyphen', 'Devtools', 'dev-devtools'],
  ['40 characters including the prefix', 'a'.repeat(36), `dev-${'a'.repeat(36)}`],
] as const) {
  test(`prefix handling for ${label}`, { options: { prefix: 'dev' } }, async ($, on) => {
    const h = host($, on)
    await h.begin()
    answered(await h.request(topic), scheduled(name))
    stored(h, 'wanted', name)
  })
}

test('the limit includes the prefix and its separator', { options: { prefix: 'dev' } }, async ($, on) => {
  const h = host($, on)
  await h.begin()
  refused(await h.request('a'.repeat(37)))
  absent(h, 'wanted')
})

test('a prefix containing a slash is unusable', { options: { prefix: 'dev/box' } }, async ($, on) => {
  const h = host($, on)
  await h.begin()
  refused(await h.request('Queue'))
  absent(h, 'wanted')
})

for (const reason of ['answer', 'aborted', 'refusal', 'error'] as const) {
  test(`a main reply ending with ${reason} applies its wanted name`, async ($, on) => {
    const h = host($, on)
    await h.begin()
    await h.startTurn()
    answered(await h.request('Build Queue'), scheduled('build-queue'))
    await h.observe()
    expect(h.renames).toEqual([])
    stored(h, 'wanted', 'build-queue')
    absent(h, 'applied')

    await h.endTurn(reason)
    await h.observe()
    expect(h.renames).toEqual(['build-queue'])
    stored(h, 'applied', 'build-queue')
    absent(h, 'wanted')
  })
}

test('a subagent finishing does not apply the main reply’s wanted name', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn('answer', AGENT)
  await h.observe()
  expect(h.renames).toEqual([])
  stored(h, 'wanted', 'build-queue')
  await h.endTurn()
  await h.observe()
  stored(h, 'applied', 'build-queue')
})

test('two different requests in one reply apply the latest name once', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  answered(await h.request('First Topic'), scheduled('first-topic'))
  answered(await h.request('Second Topic'), scheduled('second-topic'))
  stored(h, 'wanted', 'second-topic')
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['second-topic'])
  stored(h, 'applied', 'second-topic')
  absent(h, 'wanted')
})

test('asking for the same name twice and again after confirmation runs one rename', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  answered(await h.request('Build Queue'), scheduled('build-queue'))
  answered(await h.request('build_queue'), scheduled('build-queue'))
  await h.endTurn()
  await h.observe()
  await h.startTurn('build-queue')
  answered(await h.request('BUILD QUEUE'), 'This session is already called build-queue.')
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['build-queue'])
  stored(h, 'applied', 'build-queue')
  absent(h, 'wanted')
})

test('a session that starts without a title counts as not named by a person', async ($, on) => {
  const h = host($, on)
  await h.begin(null)
  answered(await h.request('Build Queue'), scheduled('build-queue'))
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['build-queue'])
  stored(h, 'applied', 'build-queue')
  absent(h, 'wanted')
})

test('without a running-session record the tool refuses and nothing is renamed', async ($, on) => {
  const h = host($, on)
  await h.begin()
  h.files.delete(h.recordFile(h.sessionId))
  await h.startTurn()
  refused(await h.request('Build Queue'), /^Claude Code's record of this session can't be read/)
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual([])
  absent(h, 'wanted')
  absent(h, 'applied')
})

test('the record’s collision name is kept as the applied name', async ($, on) => {
  const h = host($, on)
  h.setRename((name, id) => {
    const title = `${name}-quiet-otter`
    h.record(title, 'collision', id)
    return { text: `Session renamed to: ${title}` }
  })
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.observe()
  stored(h, 'applied', 'build-queue-quiet-otter')
  absent(h, 'wanted')
})

test('a startup title from the person is protected and clears obsolete files', async ($, on) => {
  const h = host($, on)
  h.put(h.nameFile('applied'), 'old-plugin-name\n')
  h.put(h.nameFile('wanted'), 'old-pending-name\n')
  await h.begin('Personal title')
  refused(await h.request('Build Queue'), /^A person named this session/)
  absent(h, 'wanted')
  absent(h, 'applied')
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual([])
})

test('the next prompt detects a title supplied by the app', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.observe()

  await h.prompt('App title')
  refused(await h.request('Build Metrics'), /^A person named this session/)
  absent(h, 'wanted')
  absent(h, 'applied')
  expect(h.renames).toEqual(['build-queue'])
})

test('a title ending in the documented branch suffix can be replaced', async ($, on) => {
  const h = host($, on)
  await h.begin('Existing work (Branch)')
  answered(await h.request('Build Queue'), scheduled('build-queue'))
})

for (const when of ['before the request', 'while the reply is running', 'while rename is in flight', 'after confirmation'] as const) {
  test(`a person’s /rename ${when} takes ownership and clears both files`, async ($, on) => {
    const h = host($, on)
    const pending = held<CommandRunResult>()
    const title = 'personal-title'
    await h.begin()
    await h.startTurn()
    try {
      if (when === 'before the request') {
        await h.manual(title)
      } else {
        answered(await h.request('Build Queue'), scheduled('build-queue'))
      }
      if (when === 'while the reply is running') await h.manual(title)
      if (when === 'while rename is in flight') h.setRename(() => pending.answer)
      await h.endTurn()
      await h.observe()
      if (when === 'while rename is in flight' || when === 'after confirmation') {
        expect(h.renames).toEqual(['build-queue'])
        if (when === 'after confirmation') stored(h, 'applied', 'build-queue')
        await h.manual(title)
      } else {
        expect(h.renames).toEqual([])
      }
      // The command can finish late. The running-session record still shows the
      // person's choice, so even a success-looking reply cannot confirm the old name.
      pending.release({ text: 'Session renamed to: build-queue' })
      await h.observe()
      refused(await h.request('Build Metrics'), /^A person named this session/)
      absent(h, 'wanted')
      absent(h, 'applied')
    } finally {
      pending.release({})
    }
  })
}

test('typing /rename with the current plugin name leaves it the plugin’s', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.observe()
  stored(h, 'applied', 'build-queue')

  await h.manual('build-queue')
  await h.observe()
  stored(h, 'applied', 'build-queue')
  answered(await h.request('Different Topic'), scheduled('different-topic'))
})

test('a /rename at the reply boundary respects the title the host ultimately shows', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.manual('Personal title')
  await h.observe()

  // The documented race permits the plugin to win. Observe whichever title
  // the mocked host ended with, just as a person would at their next prompt.
  const title = h.renames.length ? 'build-queue' : 'Personal title'
  await h.prompt(title)
  if (title === 'Personal title') {
    absent(h, 'applied')
    refused(await h.request('Different Topic'), /^A person named this session/)
  } else {
    const applied = h.files.get(h.nameFile('applied'))
    if (applied !== undefined) stored(h, 'applied', title)
  }
  absent(h, 'wanted')
})

test('a /clear before any request writes the next name under the new session id', async ($, on) => {
  const h = host($, on)
  await h.begin()
  const original = h.sessionId
  await h.clear('')
  await h.startTurn()
  await h.request('Build Queue')
  stored(h, 'wanted', 'build-queue')
  absent(h, 'wanted', original)
  await h.endTurn()
  await h.observe()
  stored(h, 'applied', 'build-queue')
  absent(h, 'applied', original)
})

test('a /clear while the reply is running leaves the new conversation free to name itself', async ($, on) => {
  const h = host($, on)
  await h.begin()
  const original = h.sessionId
  await h.startTurn()
  await h.request('Build Queue')
  await h.clear('')
  await h.endTurn('aborted')
  await h.observe()
  expect(h.renames).toEqual([])
  absent(h, 'applied', original)

  await h.startTurn('')
  answered(await h.request('Garden Plan'), scheduled('garden-plan'))
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['garden-plan'])
  stored(h, 'applied', 'garden-plan')
  absent(h, 'wanted')
})

test('a /clear after the reply and before the timer records a rename under the new id', async ($, on) => {
  const h = host($, on)
  await h.begin()
  const original = h.sessionId
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.clear('')
  await h.observe()
  // The README does not say that the pending request survives in this window.
  // If the command does run in the new conversation, its confirmation belongs there.
  if (h.renames.length) stored(h, 'applied', 'build-queue')
  absent(h, 'applied', original)
})

test('a rename completing after /clear does not confirm its old record for the new id', async ($, on) => {
  const h = host($, on)
  const pending = held<CommandRunResult>()
  await h.begin()
  await h.startTurn()
  await h.request('Current Topic')
  await h.endTurn()
  await h.observe()
  stored(h, 'applied', 'current-topic')
  const original = h.sessionId

  await h.startTurn('current-topic')
  await h.request('Next Topic')
  h.setRename(() => pending.answer)
  try {
    await h.endTurn()
    await h.observe()
    expect(h.renames).toEqual(['current-topic', 'next-topic'])
    await h.clear('current-topic')
    h.record('next-topic', 'hook', original)
    pending.release({ text: 'Session renamed to: next-topic' })
    await h.observe()
    stored(h, 'applied', 'current-topic')
  } finally {
    pending.release({})
  }
})

test('a confirmed title carried through /clear is recorded for both ids', async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.startTurn()
  await h.request('Build Queue')
  await h.endTurn()
  await h.observe()
  const original = h.sessionId
  stored(h, 'applied', 'build-queue')

  await h.clear('build-queue')
  await h.observe()
  stored(h, 'applied', 'build-queue')
  stored(h, 'applied', 'build-queue', original)
  answered(await h.request('Build Queue'), 'This session is already called build-queue.')
  expect(h.renames).toEqual(['build-queue'])
})

test('a failed rename is shown once for that name and retried after each reply', async ($, on) => {
  const h = host($, on)
  let attempts = 0
  h.put(h.nameFile('applied'), 'draft-work\n')
  h.record('draft-work', 'hook')
  h.setRename((name, id) => {
    if (++attempts < 3) return { text: 'Could not rename session: simulated failure' }
    h.record(name, 'hook', id)
    return { text: `Session renamed to: ${name}` }
  })
  await h.begin('draft-work')
  await h.startTurn('draft-work')
  await h.request('Build Queue')
  await h.endTurn()
  await h.observe()
  stored(h, 'wanted', 'build-queue')
  stored(h, 'applied', 'draft-work')
  const failures = () => h.notifications().filter(text => /fail|could not|couldn.t|unable/i.test(text))
  expect(failures(), 'The first failed rename should be shown').toHaveLength(1)

  await h.startTurn('draft-work')
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['build-queue', 'build-queue'])
  expect(failures(), 'The same failure should be shown only once').toHaveLength(1)

  await h.startTurn('draft-work')
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['build-queue', 'build-queue', 'build-queue'])
  stored(h, 'applied', 'build-queue')
  absent(h, 'wanted')
})

test('a new request replaces a failed name on the next reply', async ($, on) => {
  const h = host($, on)
  h.setRename((name, id) => {
    if (name === 'first-topic') return { text: 'Could not rename session: simulated failure' }
    h.record(name, 'hook', id)
    return { text: `Session renamed to: ${name}` }
  })
  await h.begin()
  await h.startTurn()
  await h.request('First Topic')
  await h.endTurn()
  await h.observe()
  stored(h, 'wanted', 'first-topic')

  await h.startTurn()
  answered(await h.request('Second Topic'), scheduled('second-topic'))
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['first-topic', 'second-topic'])
  stored(h, 'applied', 'second-topic')
  absent(h, 'wanted')
})

test('a rename that finishes late gives way to the name asked for meanwhile', async ($, on) => {
  const h = host($, on)
  const late = held<void>()
  h.setRename(async (name, id) => {
    if (name === 'first-topic') await late.answer
    h.record(name, 'hook', id)
    return { text: `Session renamed to: ${name}` }
  })
  await h.begin()
  await h.startTurn()
  await h.request('First Topic')
  try {
    await h.endTurn()
    await h.observe()
    expect(h.renames).toEqual(['first-topic'])
    await h.startTurn()
    answered(await h.request('Second Topic'), scheduled('second-topic'))
    await h.endTurn()
    await h.observe()

    late.release(undefined)
    await h.observe()
    expect(h.renames).toEqual(['first-topic', 'second-topic'])
    stored(h, 'applied', 'second-topic')
    absent(h, 'wanted')
  } finally {
    late.release(undefined)
  }
})

test('another SessionStart hook’s title wins over the incoming title', {
  plugins: [{
    name: 'startup-title',
    tier: 'append',
    register: on => {
      on('classic.SessionStart', () => ({ sessionTitle: 'Draft (Branch)' }))
    },
  }],
}, async ($, on) => {
  const h = host($, on)
  await h.begin('Personal title')
  answered(await h.request('Build Queue'), scheduled('build-queue'))
})

test('another UserPromptSubmit hook’s title wins over the incoming title', {
  plugins: [{
    name: 'prompt-title',
    tier: 'append',
    register: on => {
      on('classic.UserPromptSubmit', () => ({ sessionTitle: 'Protected title' }))
    },
  }],
}, async ($, on) => {
  const h = host($, on)
  await h.begin()
  await h.request('Build Queue')
  await h.prompt('')
  refused(await h.request('Build Metrics'), /^A person named this session/)
  absent(h, 'wanted')
  absent(h, 'applied')
})

test('the first request works when the name folder is missing', async ($, on) => {
  const h = host($, on)
  await h.begin()
  answered(await h.request('Build Queue'), scheduled('build-queue'))
  expect([...h.files.keys()]).toEqual([h.recordFile(h.sessionId), h.nameFile('wanted')])
  stored(h, 'wanted', 'build-queue')
})

test('a write failure is reported as a refusal and does not schedule a rename', async ($, on) => {
  const h = host($, on)
  await h.begin()
  h.setFullDisk()
  refused(await h.request('Build Queue'), /^The name could not be saved:/)
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual([])
  absent(h, 'wanted')
})

test('an unreadable or damaged running-session record does not claim a name', async ($, on) => {
  const h = host($, on)
  h.put(h.recordFile('truncated'), '{"name":"build-queue","pid":')
  h.put(h.recordFile('broken'), JSON.stringify({ name: 'build-queue', pid: 'unknown' }))
  h.record('build-queue', 'hook', 'unchecked-session', UNCHECKABLE_PID)
  await h.begin()
  answered(await h.request('Build Queue'), scheduled('build-queue'))
})

test('a huge damaged record does not hide a matching live session', async ($, on) => {
  const h = host($, on)
  h.put(h.recordFile('oversized'), '{"unfinished":"' + 'x'.repeat(1024 * 1024))
  h.record('build-queue', 'derived', 'running-session')
  await h.begin()
  refused(await h.request('Build Queue'), /^Another running session is already called build-queue\./)
  absent(h, 'wanted')
})

test('a record for a stopped process does not block the name', async ($, on) => {
  const h = host($, on)
  h.record('build-queue', 'user', 'stopped-session', DEAD_PID)
  await h.begin()
  answered(await h.request('Build Queue'), scheduled('build-queue'))
})

test('the HOME fallback writes under .claude', async ($, on) => {
  const config = `${HOME_DIR}/.claude`
  const h = host($, on, { config, env: { HOME: HOME_DIR } })
  await h.begin()
  answered(await h.request('Build Queue'), scheduled('build-queue'))
  expect([...h.files.keys()]).toEqual([h.recordFile(h.sessionId), `${config}/session-names/${h.sessionId}.wanted`])
})

test('the Windows fallback uses USERPROFILE and checks live records with tasklist', async ($, on) => {
  const config = `${PROFILE}\\.claude`
  const h = host($, on, {
    platform: 'windows', config, env: { HOME: HOME_DIR, USERPROFILE: PROFILE, SystemRoot: WINDOWS_ROOT },
  })
  h.record('build-queue', 'user', 'running-session')
  await h.begin()
  const result = await h.request('Build Queue')
  expect(h.listed, 'The running records should be read from USERPROFILE').toContain(`${config}\\sessions`)
  expect(h.processes.map(argv => argv[0])).toContain(`${WINDOWS_ROOT}\\System32\\tasklist.exe`)
  refused(result, /^Another running session is already called build-queue\./)
  answered(await h.request('Build Metrics'), scheduled('build-metrics'))
  stored(h, 'wanted', 'build-metrics')
})

test('an applied file with Windows line endings still establishes ownership', async ($, on) => {
  const h = host($, on)
  h.put(h.nameFile('applied'), 'build-queue\r\n')
  await h.begin('build-queue')
  answered(await h.request('Build Metrics'), scheduled('build-metrics'))
})

for (const [label, text] of [
  ['containing two lines', 'build-queue\r\nextra\r\n'],
  ['with a damaged first line', '\u0000build queue/..\nbuild-queue\n'],
] as const) {
  test(`a damaged wanted file ${label} cannot request a malformed name`, async ($, on) => {
    const h = host($, on)
    h.put(h.nameFile('wanted'), text)
    await h.begin()
    await h.startTurn()
    await h.endTurn()
    await h.observe()
    for (const name of h.renames) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/)
    }
  })
}

test('a session start without a classic title event is named when its first reply ends', async ($, on) => {
  const h = host($, on)
  h.record('work-1a', 'derived')
  await $.session.start({ cwd: CONFIG, surface: 'terminal', isInteractive: true })
  await h.startTurn('')
  answered(await h.request('Build Queue'), scheduled('build-queue'))
  await h.endTurn()
  await h.observe()
  expect(h.renames).toEqual(['build-queue'])
  stored(h, 'applied', 'build-queue')
})

test('when /clear runs ahead of a queued rename, the name is recorded for the new conversation', async ($, on) => {
  const h = host($, on)
  const ready = held<void>()
  h.setRename(async name => {
    await ready.answer
    h.record(name, 'user')
    return { text: `Session renamed to: ${name}` }
  })
  await h.begin()
  const original = h.sessionId
  await h.startTurn()
  await h.request('Build Queue')
  try {
    await h.endTurn()
    await h.observe()
    expect(h.renames).toEqual(['build-queue'])
    await h.clear('')
    ready.release(undefined)
    await h.observe()
    // The host applied the command in the new conversation and now shows it.
    await h.prompt('build-queue')
    await h.request('Garden Plan')
    stored(h, 'applied', 'build-queue')
    stored(h, 'wanted', 'garden-plan')
    absent(h, 'applied', original)
    stored(h, 'wanted', 'build-queue', original)
  } finally {
    ready.release(undefined)
  }
})

test('a live record on Windows blocks a name with only USERPROFILE set', async ($, on) => {
  const config = `${PROFILE}\\.claude`
  const h = host($, on, {
    platform: 'windows', config, env: { USERPROFILE: PROFILE, SystemRoot: WINDOWS_ROOT },
  })
  h.record('build-queue', 'hook', 'running-session')
  await h.begin()
  const result = await h.request('Build Queue')
  expect(h.processes.map(argv => argv[0])).toContain(`${WINDOWS_ROOT}\\System32\\tasklist.exe`)
  refused(result, /^Another running session is already called build-queue\./)
})
