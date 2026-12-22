import type { EngineInterface, Register } from 'claude-code'

import { findRecord, isInUse, isPersons, nameFor, readName, removeName, showsName, writeName } from './names'
import type { SessionRecord } from './names'

// The session names itself with the tool below. Claude Code refuses to rename a session while a reply
// is running, so the tool only writes the name down, and the rename happens when the reply has ended.
//
// Which name the session has, and whether a person gave it, is read from Claude Code's own record each
// time it matters, and not remembered here: following events went wrong whenever they came in a rare order.

const TOOL = 'mcp__name-me__name_session'

const DESCRIPTION = `Gives this session a short, fixed name: its title, and the address other sessions send messages to.
Call it yourself, without being asked and before you answer: once in the first reply in which the topic of the session is clear, which is usually the very first one, and again whenever the person moves on to a different topic. Not for a detail or a step within the same topic.
The name shows when the reply ends. Claude Code then notes that the user named the session; that note also follows a name given with this tool. Only when this tool refuses because a person named the session does that name stay.`

/** Milliseconds until the record shows what just happened, and the session is busy again if a prompt was waiting. */
const DELAY = 150
/**
 * Milliseconds until a busy session is looked at again. A reply to a waiting prompt has started by then, even
 * after slow hooks. When none has, only background agents are at work, and a rename runs at once.
 */
const BUSY_DELAY = 3000
/** How often the record is read after a rename, 100 ms apart. */
const LOOKS = 10

/** Whether a run of `reconcile` is under way. */
let isUnderWay = false
/** Whether a reply is running, or true when that isn't known: only then does the session have to be idle for a rename. */
let isReplying = true
/** The conversation that a /clear just ended, with the names the plugin gave it, until the new one is looked at. */
let cleared: { id: string; names: string[] } | undefined
/** The name whose failure was reported, so that a retry after every reply stays quiet. */
let reportedName: string | undefined

export const register: Register = (on, options) => {
  const prefix = String(options.prefix ?? '')

  on('session.start', async ($, e, next) => {
    if (e.isInteractive) {
      await $.tool.register({
        name: 'name_session',
        title: 'Name this session',
        description: DESCRIPTION,
        inputSchema: {
          type: 'object',
          properties: {
            topic: {
              type: 'string',
              description: 'The topic in a word or two, for example "webshop" or "webshop checkout".',
            },
          },
          required: ['topic'],
        },
        isDeferred: false,
      })
      // A resumed session may still have a name waiting.
      reconcileSoon($)
    }
    return next(e)
  })

  // A subagent works for the session and has no name of its own.
  on('tool.offer', { tool: TOOL }, ($, e, next) => (e.agentId === undefined ? next(e) : { isOffered: false }))

  on('tool.run', { tool: TOOL }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Only the main conversation can name the session.' }

    const sessionId = await $.session.id()
    const standing = await settle($, sessionId)
    if (standing === undefined) {
      return { deny: "Claude Code's record of this session can't be read, so the session can't be named." }
    }
    const { record, wanted } = standing
    if (standing.isPersons) return { deny: `A person named this session "${record.name}", and that name stays.` }

    const naming = nameFor(typeof e.topic === 'string' ? e.topic : '', prefix)
    if ('problem' in naming) return { deny: naming.problem }
    const { name } = naming

    if (showsName(record, name)) {
      if (wanted !== undefined) await removeName($, sessionId, 'wanted')
      return { result: `This session is already called ${record.name}.` }
    }
    if (await isInUse($, name, sessionId)) {
      return {
        deny: `Another running session is already called ${name}. Pick a more specific topic that says what this session does.`,
      }
    }

    await writeName($, sessionId, 'wanted', name)
    return { result: `This session will be called ${name} when this reply ends.` }
  }).catch(($, e, next) => ({ deny: `The name could not be saved: ${next.error.message ?? next.error.kind}` }))

  // The process goes on with another conversation. The classic SessionStart event would tell its id, but it doesn't
  // reach plugins on machines whose managed settings have hooks.
  on('session.end', async ($, e, next) => {
    // Only the conversation right after the /clear can take the name over.
    cleared = undefined
    if (e.reason === 'clear') {
      // The name still waits when the /clear comes in the very moment of the rename.
      const names = [await readName($, e.sessionId, 'applied'), await readName($, e.sessionId, 'wanted')]
      cleared = { id: e.sessionId, names: names.filter(name => name !== undefined) }
    }
    if (e.reason === 'clear' || e.reason === 'resume') reconcileSoon($)
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) isReplying = true
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      isReplying = false
      reconcileSoon($)
    }
    return next(e)
  })

  // Not called for the plugin's own /rename. A person's withdraws the name that still waits, as the record
  // may not show theirs yet when it is read next.
  on('command.run', { command: 'rename' }, async ($, e, next) => {
    await removeName($, await $.session.id(), 'wanted').catch(() => {})
    const result = await next(e)
    reconcileSoon($)
    return result
  })
}

/** From a timer, as Claude Code refuses a rename inside a hook the turn waits on. */
function reconcileSoon($: EngineInterface, delay = DELAY): void {
  $.clock.after(delay, () => {
    // What fails here is tried again after the next reply.
    reconcile($, delay === BUSY_DELAY).catch(() => {})
  })
}

/** Brings the session's name and its files in line with what was asked for and with the record. */
async function reconcile($: EngineInterface, isSecondLook: boolean): Promise<void> {
  if (isUnderWay) return
  isUnderWay = true
  try {
    // Another name may have been asked for while a rename waited its turn.
    while (await giveWantedName($, isSecondLook));
  } finally {
    isUnderWay = false
  }
}

type Standing = {
  record: SessionRecord
  isPersons: boolean
  /** The name that was asked for and doesn't show yet. */
  wanted?: string
}

/** Reads whose name the session has, and brings its files in line. Undefined without a record of the session. */
async function settle($: EngineInterface, sessionId: string): Promise<Standing | undefined> {
  const record = await findRecord($, sessionId)
  if (record === undefined) return undefined

  const wanted = await readName($, sessionId, 'wanted')
  const applied = (await readName($, sessionId, 'applied')) ?? (await carryOver($, sessionId, record))
  const own = [wanted, applied].filter(name => name !== undefined)
  // A file that can't be removed does no harm: the next look at the record comes to the same result.
  if (isPersons(record, own)) {
    // Only what was read: after a /clear the session's `.applied` can be written at this very moment.
    if (wanted !== undefined) await removeName($, sessionId, 'wanted').catch(() => {})
    if (applied !== undefined) await removeName($, sessionId, 'applied').catch(() => {})
    return { record, isPersons: true }
  }

  const shown = own.find(name => showsName(record, name))
  if (shown !== undefined && record.name !== applied) await writeName($, sessionId, 'applied', record.name)
  if (shown === undefined || shown !== wanted) return { record, isPersons: false, wanted }
  await removeName($, sessionId, 'wanted').catch(() => {})
  return { record, isPersons: false }
}

/** After a /clear the title stays and the session's id is new: records the plugin's name for the new id. */
async function carryOver($: EngineInterface, sessionId: string, record: SessionRecord): Promise<string | undefined> {
  if (cleared === undefined || cleared.id === sessionId) return undefined
  const isCarried = cleared.names.some(name => showsName(record, name))
  if (isCarried) await writeName($, sessionId, 'applied', record.name)
  cleared = undefined
  return isCarried ? record.name : undefined
}

/** Renames the session when a name waits for that and no reply is running. True when it has the name. */
async function giveWantedName($: EngineInterface, isSecondLook: boolean): Promise<boolean> {
  const sessionId = await $.session.id()
  const name = (await settle($, sessionId))?.wanted
  if (name === undefined) return false

  // While a reply runs the rename would wait for its end, and could then replace a name typed meanwhile.
  const { state } = await $.session.info()
  const isOnlyAgents = state?.status === 'busy' && !isReplying
  if (isOnlyAgents && !isSecondLook) reconcileSoon($, BUSY_DELAY)
  if (state?.status !== 'idle' && !(isOnlyAgents && isSecondLook)) return false
  if ((await $.session.id()) !== sessionId) return false

  try {
    await $.command.run({ command: 'rename', args: name })
    for (let look = 0; look < LOOKS; look++) {
      if (look > 0) await $.clock.sleep(100)
      const record = await findRecord($, sessionId)
      if (record === undefined || !showsName(record, name)) continue
      await writeName($, sessionId, 'applied', record.name)
      return true
    }
    // Not a failure when a person named the session just then, or a /clear came in between.
    if ((await settle($, sessionId))?.wanted !== undefined) throw new Error('its title did not change')
  } catch (error) {
    report($, name, error)
  }
  return false
}

function report($: EngineInterface, name: string, error: unknown): void {
  if (reportedName === name) return
  reportedName = name
  const reason = error instanceof Error ? error.message : String(error)
  $.ui.log(`This session could not be named ${name}. It is tried again after the next reply. (${reason})`)
}
