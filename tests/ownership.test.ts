import { expect } from 'claude-code/testing'

import { NAMES, scenario } from './world'

// Whose name it is. Claude Code's record says which name the session has; it is the plugin's only when this
// session's own files say so.

const wanted = (id: string) => `${NAMES}/${id}.wanted`
const applied = (id: string) => `${NAMES}/${id}.applied`
const persons = (title: string) => `A person named this session "${title}", and that name stays.`

scenario('a name given at the start stays', { title: 'My own name' }, async world => {
  await world.open('startup', 'session-1')
  await world.prompt()
  expect(await world.name('webshop')).toBe(persons('My own name'))
  await world.endReply()
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({})
})

scenario('whose name it is comes before what is wrong with the topic', { title: 'mine' }, async world => {
  await world.prompt()
  expect(await world.name('web/shop')).toBe(persons('mine'))
})

for (const [how, title, source] of [
  ['given with --name', 'webshop', 'user'],
  ['given with --name and changed by Claude Code', 'webshop-cozy-lemur', 'collision'],
] as const) {
  scenario(
    `a name ${how} stays, though the plugin once gave it to another session`,
    { files: { [applied('earlier')]: 'webshop\n' } },
    async world => {
      await world.open('startup', 'session-1', title, source)
      await world.prompt()
      expect(await world.name('blog')).toBe(persons(title))
      await world.endReply()
      expect(world.renames).toEqual([])
      expect(world.kept()).toEqual({ 'earlier.applied': 'webshop\n' })
      expect(world.reads).not.toContain(applied('earlier'))
    },
  )
}

for (const [whose, title, source] of [
  ['that is the start of the plugin’s', 'web', 'user'],
  ['with the shape of a changed one', 'web-shop-cozy-lemur', 'user'],
  ['that Claude Code had to change', 'mine-cozy-lemur', 'collision'],
  ['set by a hook', 'webshop', 'hook'],
] as const) {
  scenario(
    `a person’s name ${whose} stays, and the files of the old one go`,
    { files: { [applied('session-1')]: 'web-shop\n' } },
    async world => {
      await world.open('resume', 'session-1', title, source)
      expect(world.kept()).toEqual({})
      expect(await world.name('blog')).toBe(persons(title))
    },
  )
}

scenario(
  'a name the plugin gave this session in an earlier run may be replaced',
  { files: { [applied('session-1')]: 'webshop\n' }, title: 'webshop' },
  async world => {
    await world.open('resume', 'session-1')
    await world.prompt()
    expect(await world.name('blog')).toContain('will be called blog')
    await world.endReply()
    expect(world.renames).toEqual(['blog'])
  },
)

for (const [title, isReplaced] of [
  ['Read the "old" notes (Branch)', true],
  ['Old notes (Branch 2)', true],
  ['Old notes (Branch 12)', true],
  ['Old notes (Branch two)', false],
  ['Old notes (Branch 2) again', false],
] as const) {
  scenario(`the title ${title} ${isReplaced ? 'may be replaced' : 'stays'}`, { title }, async world => {
    await world.open('fork', 'session-1')
    await world.prompt()
    expect(await world.name('webshop')).toContain(isReplaced ? 'will be called webshop' : persons(title))
    await world.endReply()
    expect(world.renames).toEqual(isReplaced ? ['webshop'] : [])
  })
}

// A person's /rename.

scenario('/rename during a reply makes the name a person’s and removes both files', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.prompt()
  await world.name('blog')
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n', 'session-1.wanted': 'blog\n' })

  await world.renamedBy('my own name')
  await world.clock.advance(1000)
  expect(world.kept()).toEqual({})
  await world.endReply()
  expect(world.session.title).toBe('my own name')
  expect(world.renames).toEqual(['webshop', 'my own name'])
  await world.prompt()
  expect(await world.name('blog')).toBe(persons('my own name'))
})

scenario('/rename right before the reply ends wins', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.renamedBy('my own name')
  await world.endReply()
  expect(world.renames).toEqual(['my own name'])
  expect(world.kept()).toEqual({})
})

scenario('/rename between the reply’s end and the plugin’s rename wins', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  await world.renamedBy('my own name')
  await world.clock.advance(1000)
  expect(world.renames).toEqual(['my own name'])
  expect(world.kept()).toEqual({})
})

scenario('/rename right after the plugin’s wins, and is not told as a failure', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = async name => {
    world.rename = world.retitle
    world.retitle(name)
    await world.renamedBy('my own name')
  }
  await world.endReply('answer', undefined, 3000)
  expect(world.renames).toEqual(['webshop', 'my own name'])
  expect(world.session.title).toBe('my own name')
  expect(world.kept()).toEqual({})
  expect(world.shown).toEqual([])
})

scenario(
  '/rename to a name the plugin gave another session is a person’s, also after /clear',
  { files: { [applied('earlier')]: 'webshop\n' } },
  async world => {
    await world.renamedBy('webshop')
    expect(await world.name('blog')).toBe(persons('webshop'))
    await world.open('clear', 'session-2')
    expect(await world.name('blog')).toBe(persons('webshop'))
    expect(world.kept()).toEqual({ 'earlier.applied': 'webshop\n' })
  },
)

scenario('/rename from a phone or by another plugin counts as a person’s', {}, async world => {
  for (const origin of [{ kind: 'bridge' }, { kind: 'plugin', name: 'other' }] as const) {
    await world.renamedBy('chosen', origin)
    expect(await world.name('blog')).toBe(persons('chosen'))
  }
})

scenario('a title /rename picked by itself stays', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = () => world.retitle('picked-by-rename')
  await world.renamedBy('')
  await world.endReply()
  expect(world.renames).toEqual([''])
  expect(world.kept()).toEqual({})
})

scenario('typing the name the plugin gave does not make it a person’s', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.renamedBy('webshop')
  await world.clock.advance(1000)
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(await world.name('blog')).toContain('will be called blog')
})

for (const [how, rename] of [
  ['changes nothing', () => {}],
  ['is refused', () => Promise.reject(new Error('not now'))],
] as const) {
  scenario(`a typed /rename that ${how} leaves the plugin’s name the plugin’s`, {}, async world => {
    await world.prompt()
    await world.name('webshop')
    await world.endReply()
    await world.prompt()
    await world.name('blog')

    const works = world.rename
    world.rename = rename
    await world.renamedBy('my own name').catch(() => {})
    await world.clock.advance(3000)
    // It withdraws the name that waited, as the person was about to give their own.
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })

    world.rename = works
    await world.name('blog')
    await world.endReply()
    expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
  })
}

scenario('a name given without any event is noticed by the tool, and at a reply’s end', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  world.retitle('named elsewhere')
  expect(await world.name('blog')).toBe(persons('named elsewhere'))

  await world.open('startup', 'session-2', 'work-4a', 'derived')
  await world.prompt()
  await world.name('webshop')
  world.retitle('named elsewhere')
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({})
})

// /clear, resume and reload.

scenario('the plugin’s name stays the plugin’s over several /clear', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  for (const id of ['session-2', 'session-3']) {
    await world.open('clear', id)
    expect(world.files.get(applied(id))).toBe('webshop\n')
  }
  await world.prompt()
  expect(await world.name('blog')).toContain('will be called blog')
  await world.endReply()
  expect(world.kept()).toEqual({
    'session-1.applied': 'webshop\n',
    'session-2.applied': 'webshop\n',
    'session-3.applied': 'blog\n',
  })
})

scenario('a name Claude Code changed is carried over a /clear as it shows', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => world.retitle(`${name}-cozy-lemur`, 'collision')
  await world.endReply()
  await world.open('clear', 'session-2')
  expect(world.files.get(applied('session-2'))).toBe('webshop-cozy-lemur\n')
  expect(await world.name('blog')).toContain('will be called blog')
})

for (const source of ['resume', 'fork'] as const) {
  scenario(`only a /clear carries the plugin’s name over, not a ${source}`, {}, async world => {
    await world.prompt()
    await world.name('webshop')
    await world.endReply()
    await world.open(source, 'session-2')
    expect(await world.name('blog')).toBe(persons('webshop'))
  })
}

for (const title of ['mine', 'webshop (Branch)']) {
  scenario(`a /clear does not record the title ${title}`, { title }, async world => {
    await world.open('startup', 'session-1')
    await world.open('clear', 'session-2')
    expect(world.kept()).toEqual({})
  })
}

scenario('a hook that records the name of the new session too does no harm', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  world.settingsHook = () => void world.files.set(applied(world.session.id), 'webshop\n')
  await world.open('clear', 'session-2')
  expect(world.files.get(applied('session-2'))).toBe('webshop\n')
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario('/clear before the reply ends leaves the name for the old session, which gets it on resume', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.open('clear', 'session-2')
  await world.endReply('aborted')
  expect(world.renames).toEqual([])
  expect(await world.name('blog')).toContain('will be called blog')
  await world.endReply()

  await world.open('resume', 'session-1', 'work-3f', 'derived')
  expect(world.renames).toEqual(['blog', 'webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n', 'session-2.applied': 'blog\n' })
})

scenario('on resume a person’s name wins over a request left behind', { files: { [wanted('session-1')]: 'webshop\n' }, title: 'mine' }, async world => {
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({})
})

scenario('/clear between the reply’s end and the rename stops the rename', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  await world.open('clear', 'session-2')
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
})

scenario(
  'a rename the session did not live to record is recorded on resume',
  { files: { [wanted('session-1')]: 'webshop\n' }, title: 'webshop' },
  async world => {
    await world.open('resume', 'session-1')
    expect(world.renames).toEqual([])
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  },
)

// A freshly loaded module has heard no session start.

scenario('after a reload the session’s name is known at once', { files: { [applied('session-1')]: 'webshop\n' }, title: 'webshop' }, async world => {
  expect(await world.name('webshop')).toBe('This session is already called webshop.')
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario('right after a reload the name is carried over a /clear', { files: { [applied('session-1')]: 'webshop\n' }, title: 'webshop' }, async world => {
  await world.open('clear', 'session-2')
  expect(world.files.get(applied('session-2'))).toBe('webshop\n')
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario('a conversation resumed after a /clear keeps its title as the person’s, though it is the same', { files: { [applied('session-1')]: 'webshop\n' }, title: 'webshop' }, async world => {
  const { record } = world
  // The record can't be read until the person has resumed another conversation.
  world.failing.set(record, 'EACCES')
  await world.open('clear', 'session-2')
  world.failing.clear()
  await world.open('resume', 'session-3', 'webshop', 'user')
  expect(await world.name('blog')).toBe(persons('webshop'))
  expect(world.files.has(applied('session-3'))).toBe(false)
})

scenario('a title the person gives right after a /clear is theirs', { files: { [applied('session-1')]: 'webshop\n' }, title: 'webshop' }, async world => {
  await world.open('clear', 'session-2', 'my own name', 'user')
  expect(await world.name('blog')).toBe(persons('my own name'))
  expect(world.files.has(applied('session-2'))).toBe(false)
})
