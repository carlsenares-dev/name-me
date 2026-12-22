import type { EngineInterface } from 'claude-code'

// What a name may look like, and where names are kept.
//
// Two files per session, in the folder `session-names` beside Claude Code's own files:
//   <session id>.wanted    a name that was asked for and doesn't show yet
//   <session id>.applied   the name the session was confirmed to have

const LONGEST = 40
/** With the two words Claude Code can add to a name. */
const LONGEST_CHANGED = 80

export type Naming = { name: string } | { problem: string }

/** Builds the name for a topic, or says what is wrong with it and what to change. */
export function nameFor(topic: string, prefix: string): Naming {
  const subject = tidy(topic)
  const lead = tidy(prefix).replace(/-+$/, '')

  if (subject === '') return { problem: 'The topic is empty. Give it in a word or two.' }
  if (/[^a-z0-9-]/.test(lead) || lead.startsWith('-')) {
    return {
      problem: `The plugin's option "prefix" is "${prefix}", which can't start a name. The person has to change it to letters, digits and hyphens.`,
    }
  }

  const strange = [...new Set(subject.match(/[^a-z0-9-]/gu))]
  if (strange.length > 0) {
    return {
      problem: `"${topic}" can't be used in a name because of ${strange.map(c => JSON.stringify(c)).join(', ')}. Use only letters, digits and hyphens.`,
    }
  }
  if (subject.startsWith('-')) {
    return { problem: `"${topic}" can't be used in a name. Start it with a letter or a digit.` }
  }

  const hasPrefix = lead === '' || subject === lead || subject.startsWith(`${lead}-`)
  const name = hasPrefix ? subject : `${lead}-${subject}`
  if (name.length > LONGEST) {
    return {
      problem: `"${name}" has ${name.length} characters, and a name may have ${LONGEST}. Pick a shorter topic.`,
    }
  }
  return { name }
}

function tidy(text: string): string {
  const withoutAccents = text.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  return withoutAccents.replace(/[\s_]+/g, '-')
}

/** The folder with Claude Code's own files, and how this system writes a path inside it. */
async function configFolder($: EngineInterface) {
  const isWindows = (await $.session.info()).platform === 'windows'
  const separator = isWindows ? '\\' : '/'
  const home = isWindows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  const folder = (await $.env.get('CLAUDE_CONFIG_DIR')) || (home && `${home}${separator}.claude`)
  if (!folder) throw new Error('the home folder is not known')

  const root = folder.replace(isWindows ? /[\\/]+$/ : /\/+$/, '')
  return { isWindows, path: (...parts: string[]) => [root, ...parts].join(separator) }
}

type Kind = 'wanted' | 'applied'

async function fileOf($: EngineInterface, sessionId: string, kind: Kind): Promise<string> {
  // The id becomes part of a path.
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) throw new Error('the session id has an unexpected form')
  const { path } = await configFolder($)
  return path('session-names', `${sessionId}.${kind}`)
}

/** The name in one of a session's files. Undefined without a file, or when what it holds is no name. */
export async function readName($: EngineInterface, sessionId: string, kind: Kind): Promise<string | undefined> {
  const text = await fileOf($, sessionId, kind).then(file => $.fs.read(file)).catch(() => '')
  const name = text.split(/\r?\n/, 1)[0] ?? ''
  const longest = kind === 'wanted' ? LONGEST : LONGEST_CHANGED
  return /^[a-z0-9][a-z0-9-]*$/.test(name) && name.length <= longest ? name : undefined
}

export async function writeName($: EngineInterface, sessionId: string, kind: Kind, name: string): Promise<void> {
  await $.fs.write(await fileOf($, sessionId, kind), `${name}\n`)
}

export async function removeName($: EngineInterface, sessionId: string, kind: Kind): Promise<void> {
  const file = await fileOf($, sessionId, kind)
  if (await $.fs.exists(file)) await $.fs.remove(file)
}

// Claude Code's own records of running sessions, `sessions/<process id>.json`. Their format is undocumented.

export type SessionRecord = {
  pid: unknown
  sessionId: unknown
  /** '' when the session has none. */
  name: string
  /** `auto` and `derived` for Claude Code's own titles, `collision` when it added two words to a name. */
  nameSource: unknown
  updatedAt: number
}

async function readRecords($: EngineInterface): Promise<SessionRecord[]> {
  const { path } = await configFolder($)
  const entries = await $.fs.list(path('sessions')).catch(() => [])
  const files = entries.filter(entry => entry.name.endsWith('.json'))
  const records = await Promise.all(files.map(entry => readRecord($, path('sessions', entry.name))))
  return records.filter(record => record !== undefined)
}

/** Undefined when the file holds no record, for example because it is being written just then. */
async function readRecord($: EngineInterface, file: string): Promise<SessionRecord | undefined> {
  try {
    const { pid, sessionId, name, nameSource, updatedAt } = JSON.parse(await $.fs.read(file))
    return {
      pid,
      sessionId,
      name: typeof name === 'string' ? name : '',
      nameSource,
      updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    }
  } catch {
    return undefined
  }
}

/** The record of this session: the newest, as a crash can leave an older one behind. */
export async function findRecord($: EngineInterface, sessionId: string): Promise<SessionRecord | undefined> {
  const own = (await readRecords($)).filter(record => record.sessionId === sessionId)
  return own.sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

/** Whether another session that still runs has this name. What can't be read or checked doesn't count. */
export async function isInUse($: EngineInterface, name: string, ownSessionId: string): Promise<boolean> {
  const { isWindows } = await configFolder($)
  for (const record of await readRecords($)) {
    if (record.name !== name || record.sessionId === ownSessionId) continue
    if (await isRunning($, record.pid, isWindows).catch(() => false)) return true
  }
  return false
}

/** Whether Claude Code made the session's title up by itself. */
function isAutomatic(record: SessionRecord): boolean {
  return record.name === '' || record.nameSource === 'auto' || record.nameSource === 'derived'
}

/**
 * Whether someone gave the session this name. When another running session has it, Claude Code adds
 * two words, such as `webshop-cozy-lemur`; that is still the name that was given.
 */
export function showsName(record: SessionRecord, name: string): boolean {
  if (isAutomatic(record)) return false
  const isChanged = record.nameSource === 'collision' && record.name.replace(/-[^-]+-[^-]+$/, '') === name
  return record.name === name || isChanged
}

/** The ending Claude Code gives the title of a session branched off another one. */
const BRANCH = / \(Branch(?: \d+)?\)$/

/** Whether a person gave the session its name: nobody else did. `own` are the names from this plugin. */
export function isPersons(record: SessionRecord, own: string[]): boolean {
  return !isAutomatic(record) && !BRANCH.test(record.name) && !own.some(name => showsName(record, name))
}

async function isRunning($: EngineInterface, pid: unknown, isWindows: boolean): Promise<boolean> {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false

  // Both programs by their full path: a bare name would be looked up elsewhere first.
  if (isWindows) {
    const windows = await $.env.get('SystemRoot')
    if (!windows) return false
    const list = [`${windows}\\System32\\tasklist.exe`, '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']
    return (await $.process.run(list, { timeoutMs: 5000 })).stdout.includes(`"${pid}"`)
  }
  return (await $.process.run(['/bin/kill', '-0', String(pid)], { timeoutMs: 5000 })).exitCode === 0
}
