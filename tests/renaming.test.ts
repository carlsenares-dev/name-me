import { expect } from 'claude-code/testing'

import { NAMES, SESSIONS, TOOL, scenario } from './world'

// From the tool call to the title, and what happens when something on the way fails.

const wanted = (id: string) => `${NAMES}/${id}.wanted`
const applied = (id: string) => `${NAMES}/${id}.applied`

const UNREADABLE = "Claude Code's record of this session can't be read, so the session can't be named."

scenario('a first name shows when the reply ends, in a folder that did not exist', {}, async world => {
  await world.open('startup', 'session-1')
  await world.prompt()
  expect(await world.name('webshop')).toBe('This session will be called webshop when this reply ends.')
  await world.clock.advance(60_000)
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })

  await world.endReply()
  expect(world.session.title).toBe('webshop')
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(world.shown).toEqual([])

  await world.prompt()
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
})

for (const reason of ['aborted', 'error'] as const) {
  scenario(`the name also shows when the reply ends as ${reason}`, {}, async world => {
    await world.prompt()
    await world.name('webshop')
    await world.endReply(reason)
    expect(world.renames).toEqual(['webshop'])
  })
}

scenario('a new topic gives a new name', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.prompt()
  expect(await world.name('blog')).toContain('will be called blog')
  await world.endReply()
  expect(world.renames).toEqual(['webshop', 'blog'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
})

scenario('of two names in one reply the last one wins', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.name('blog')
  await world.endReply()
  expect(world.renames).toEqual(['blog'])
})

scenario('the name the session already has changes nothing', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.prompt()
  expect(await world.name('webshop')).toBe('This session is already called webshop.')
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
})

scenario('going back to the present name takes back the one asked for before', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.prompt()
  await world.name('blog')
  expect(await world.name('webshop')).toContain('already called webshop')
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

scenario('an automatic title that happens to be the name does not replace the rename', {}, async world => {
  world.retitle('webshop', 'auto')
  await world.prompt()
  expect(await world.name('webshop')).toContain('will be called webshop')
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
})

// Only an idle session is renamed.

scenario('with a prompt waiting, the name shows after the reply to that one', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReplyWithPromptWaiting()
  await world.clock.advance(60_000)
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })

  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

scenario('a reply that starts late, after slow hooks, still holds the name back', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReplyWithPromptWaiting(2500)
  await world.clock.advance(60_000)
  expect(world.renames).toEqual([])

  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
})

scenario('while only a background agent keeps the session busy, the name shows after a few seconds', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  world.change({ status: 'busy' })
  await world.clock.advance(1000)
  expect(world.renames).toEqual([])

  await world.clock.advance(3000)
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

scenario('a session that waits on the person is not renamed', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  world.change({ status: 'waiting' })
  await world.clock.advance(60_000)
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
})

// When the rename fails.

for (const [how, rename] of [
  ['is refused', () => Promise.reject(new Error('not now'))],
  ['changes nothing', () => {}],
] as const) {
  scenario(`a rename that ${how} is told once and made after a later reply`, {}, async world => {
    const works = world.rename
    await world.prompt()
    await world.name('webshop')
    world.rename = rename
    await world.endReply('answer', undefined, 3000)
    await world.prompt()
    await world.endReply('answer', undefined, 3000)
    expect(world.renames).toEqual(['webshop', 'webshop'])
    expect(world.shown).toHaveLength(1)
    expect(world.shown[0]).toContain('could not be named webshop. It is tried again after the next reply.')
    expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })

    world.rename = works
    await world.prompt()
    await world.endReply()
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
    expect(world.shown).toHaveLength(1)
  })
}

scenario('a folder that can not be written to is told to the model', {}, async world => {
  await world.prompt()
  world.failing.set(wanted('session-1'), 'EACCES')
  expect(await world.name('webshop')).toMatch(/The name could not be saved: .*EACCES/)
})

scenario('a new name that could not be recorded is told once, and recorded after a later reply', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.failing.set(`write ${applied('session-1')}`, 'ENOSPC')
  await world.endReply()
  expect(world.session.title).toBe('webshop')
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
  expect(world.shown).toHaveLength(1)
  expect(world.shown[0]).toContain('ENOSPC')

  // Until it is recorded no other name is taken: nothing would say any more that this one is the plugin's.
  await world.prompt()
  expect(await world.name('blog')).toMatch(/could not be saved: .*ENOSPC/)
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })

  world.failing.clear()
  await world.prompt()
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(world.renames).toEqual(['webshop'])
  expect(world.shown).toHaveLength(1)
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario('another name asked for right after a failed recording keeps the session the plugin’s', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.failing.set(`write ${applied('session-1')}`, 'ENOSPC')
  await world.endReply()
  world.failing.clear()

  await world.prompt()
  expect(await world.name('blog')).toContain('will be called blog')
  await world.endReply()
  expect(world.renames).toEqual(['webshop', 'blog'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
})

scenario('a request that can not be removed does not rename the session again', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.failing.set(`remove ${wanted('session-1')}`, 'EPERM')
  await world.endReply()
  await world.prompt()
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  expect(world.shown).toEqual([])
  expect(await world.name('webshop')).toBe('This session is already called webshop.')

  expect(await world.name('blog')).toContain('will be called blog')
  await world.endReply()
  world.failing.clear()
  await world.endReply()
  expect(world.renames).toEqual(['webshop', 'blog'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
})

// Claude Code's record of the session.

for (const [how, record] of [
  ['is missing', undefined],
  ['is damaged', '{"pid":1,"sessionId":"session-1","na'],
  ['is no object', 'null'],
  ['belongs to another session', '{"pid":1,"sessionId":"other","name":"webshop","nameSource":"user"}'],
] as const) {
  scenario(`when the record ${how}, the tool says that it can't be read, and a waiting name waits on`, {}, async world => {
    await world.prompt()
    await world.name('webshop')
    if (record === undefined) world.files.delete(world.record)
    else world.files.set(world.record, record)
    // What `endReply` does, without writing the record anew.
    const { change } = world
    world.change = fields => void Object.assign(world.session, fields)
    await world.endReply()
    expect(world.renames).toEqual([])
    expect(world.shown).toEqual([])
    expect(await world.name('blog')).toBe(UNREADABLE)
    expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })

    world.change = change
    await world.prompt()
    await world.endReply()
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  })
}

scenario('a rename that takes a moment to reach the record is waited for', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => {
    void world.clock.sleep(400).then(() => world.retitle(name))
  }
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(world.shown).toEqual([])
})

scenario('a record that is being written just then is read again', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => {
    world.files.set(world.record, '')
    void world.clock.sleep(150).then(() => world.retitle(name))
  }
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(world.shown).toEqual([])
})

scenario('a rename that shows only after the wait is not made again', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => {
    void world.clock.sleep(5000).then(() => world.retitle(name))
  }
  await world.endReply('answer', undefined, 10_000)
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
  await world.prompt()
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

scenario(
  'an older record of the same session, left behind by a crash, does not count',
  {
    files: {
      [`${SESSIONS}/0.json`]: JSON.stringify({ sessionId: 'session-1', name: 'webshop', nameSource: 'user', updatedAt: 0 }),
      [`${SESSIONS}/5.json`]: JSON.stringify({ sessionId: 'session-1', name: 'mine', nameSource: 'user' }),
    },
  },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('will be called webshop')
    world.rename = () => {}
    await world.endReply('answer', undefined, 3000)
    expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
    expect(world.shown).toHaveLength(1)
  },
)

// When another running session has the name after all, Claude Code adds two words to it.

scenario('the name Claude Code really gave is the one recorded', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => world.retitle(`${name}-cozy-lemur`, 'collision')
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop-cozy-lemur\n' })
  await world.prompt()
  expect(await world.name('webshop')).toBe('This session is already called webshop-cozy-lemur.')
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario(
  'a name Claude Code had to change on resume is still the plugin’s, and recorded as it shows',
  { files: { [applied('session-1')]: 'webshop\n' } },
  async world => {
    await world.open('resume', 'session-1', 'webshop-cozy-lemur', 'collision')
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop-cozy-lemur\n' })
    expect(await world.name('blog')).toContain('will be called blog')
  },
)

// Subagents and sessions without a person.

scenario('a subagent neither sees the tool nor names the session, nor does its end count', {}, async (world, $) => {
  const offer = (agentId?: string) =>
    $.tool.offer({ tool: TOOL, provider: { plugin: 'name-me', tier: 'user' }, for: 'list', ...(agentId && { agentId }) })
  expect((await offer()).isOffered).toBe(true)
  expect((await offer('helper')).isOffered).toBe(false)

  await world.prompt()
  expect(await world.name('webshop', 'helper')).toContain('Only the main conversation')
  expect(world.kept()).toEqual({})

  await world.name('webshop')
  // Idle, so that only whose end it was can hold the rename back.
  world.change({ status: 'idle' })
  await world.endReply('answer', 'helper')
  expect(world.renames).toEqual([])
})

scenario('the tool is there in an interactive session', {}, async world => {
  expect(world.registered).toEqual(['name_session'])
})

scenario('the tool is not there when nobody is at the prompt', { isInteractive: false }, async world => {
  expect(world.registered).toEqual([])
})
