import { expect } from 'claude-code/testing'

import { NAMES, scenario } from './world'
import type { World } from './world'

// Rare orders of events around one rename.

const wanted = (id: string) => `${NAMES}/${id}.wanted`
const applied = (id: string) => `${NAMES}/${id}.applied`

/** Has the plugin's next rename wait, as it does when a prompt comes in right before it. */
function holdNextRename(world: World, ms: number): void {
  const works = world.rename
  world.rename = async name => {
    world.rename = works
    await world.clock.sleep(ms)
    await works(name)
  }
}

scenario('a request that can not be removed does not repeat the rename to a name Claude Code changed', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.failing.set(`remove ${wanted('session-1')}`, 'EPERM')
  world.rename = name => world.retitle(`${name}-cozy-lemur`, 'collision')
  await world.endReply('answer', undefined, 3500)
  await world.prompt()
  await world.endReply('answer', undefined, 3500)
  expect(world.renames).toEqual(['webshop'])
  expect(world.files.get(applied('session-1'))).toBe('webshop-cozy-lemur\n')
})

scenario('a typed /rename that was refused is not made up for later', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 5000)
  await world.endReply()
  const works = world.rename
  world.rename = () => Promise.reject(new Error('not now'))
  await world.renamedBy('my own name').catch(() => {})
  world.rename = works
  await world.clock.advance(5000)
  expect(world.session.title).toBe('webshop')
  expect(world.renames).toEqual(['webshop', 'my own name'])
})

scenario(
  'a typed /rename that leaves the changed name as it is does not make it a person’s',
  { files: { [applied('session-1')]: 'webshop-cozy-lemur\n' } },
  async world => {
    await world.open('resume', 'session-1', 'webshop-cozy-lemur', 'collision')
    world.rename = () => {}
    await world.renamedBy('webshop')
    await world.clock.advance(1000)
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop-cozy-lemur\n' })
  },
)

scenario('a prompt that comes as the changed name appears keeps it the plugin’s', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  world.rename = name => {
    void world.clock.sleep(150).then(async () => {
      world.retitle(`${name}-cozy-lemur`, 'collision')
      await world.prompt()
    })
  }
  await world.endReply()
  expect(await world.name('blog')).toContain('will be called blog')
})

scenario(
  'a rename that waits does not touch the files of another session resumed meanwhile',
  { files: { [applied('session-2')]: 'garden\n' } },
  async world => {
    await world.prompt()
    await world.name('webshop')
    holdNextRename(world, 5000)
    await world.endReply()
    await world.open('resume', 'session-2', 'garden', 'user')
    await world.clock.advance(5000)
    expect(world.files.get(applied('session-2'))).toBe('garden\n')
  },
)

// A limit: nothing says any more that the name in the new conversation came from the plugin.
scenario('a /clear in the moment of the rename: the new conversation has the name, as the plugin’s', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 5000)
  await world.endReply()
  await world.open('clear', 'session-2')
  await world.clock.advance(10_000)
  expect(world.session.title).toBe('webshop')
  expect(world.kept()).toMatchObject({ 'session-1.wanted': 'webshop\n' })
  expect(world.shown).toEqual([])
  expect(await world.name('blog')).toContain('will be called blog')
  expect(world.files.get(applied('session-2'))).toBe('webshop\n')
})

scenario('a typed name that Claude Code changes a moment later stays, though a prompt came first', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  world.rename = name => {
    void world.clock.sleep(200).then(() => world.retitle(`${name}-cozy-lemur`, 'collision'))
  }
  await world.renamedBy('garden')
  await world.prompt()
  await world.name('blog')
  await world.clock.advance(500)
  expect(world.session.title).toBe('garden-cozy-lemur')
  await world.endReply()
  expect(world.session.title).toBe('garden-cozy-lemur')
  expect(world.kept()).toEqual({})
})

scenario('without its .applied file a name counts as a person’s, also in the process that wrote it', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply()
  await world.open('resume', 'session-2', 'garden', 'user')
  world.files.delete(applied('session-1'))
  await world.open('resume', 'session-1', 'webshop', 'user')
  expect(await world.name('blog')).toContain('A person named this session "webshop"')
})

// With the next prompt already waiting when the reply ends.

scenario('a name typed during the reply to a waiting prompt stays', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReplyWithPromptWaiting()
  await world.renamedBy('my own name')
  await world.endReply()
  expect(world.renames).toEqual(['my own name'])
  expect(world.session.title).toBe('my own name')
  expect(world.kept()).toEqual({})
})

// A limit: a prompt in the moment between the look at the session and the rename.
scenario('a name typed while the rename waits is replaced once, and stays when typed again', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 5000)
  await world.endReply()
  await world.prompt()
  await world.renamedBy('my own name')
  await world.endReply()
  await world.clock.advance(5000)
  expect(world.session.title).toBe('webshop')

  await world.renamedBy('my own name')
  await world.prompt()
  expect(await world.name('blog')).toContain('A person named this session "my own name"')
  await world.endReply()
  expect(world.session.title).toBe('my own name')
})

scenario('a name asked for while the rename waits comes after it', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 2000)
  await world.endReply()
  await world.prompt()
  await world.name('blog')
  await world.endReply()
  expect(world.renames).toEqual(['webshop'])
  await world.clock.advance(3000)
  expect(world.renames).toEqual(['webshop', 'blog'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
})

scenario('a name asked for in a reply that still runs after the rename shows at that reply’s end', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 2000)
  await world.endReply()
  await world.prompt()
  await world.name('blog')
  await world.clock.advance(3000)
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n', 'session-1.wanted': 'blog\n' })
  await world.endReply()
  expect(world.renames).toEqual(['webshop', 'blog'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'blog\n' })
})

scenario('a reply that ends while the rename waits does not start it again', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  holdNextRename(world, 2000)
  await world.endReply()
  await world.prompt()
  await world.endReply()
  await world.clock.advance(3000)
  expect(world.renames).toEqual(['webshop'])
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

// A /clear while the plugin looks at the session.

scenario('a session that changes between the look and the rename is not renamed', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  // The look at the status is the last one, and the id is another by then.
  Object.defineProperty(world.session, 'status', {
    get: () => {
      world.session.id = 'session-2'
      return 'idle'
    },
  })
  await world.clock.advance(1000)
  expect(world.renames).toEqual([])
  expect(world.kept()).toEqual({ 'session-1.wanted': 'webshop\n' })
})

scenario('a name recorded for the new session while its files are looked at is not lost', { title: 'webshop' }, async world => {
  await world.prompt()
  await world.endReply('answer', undefined, 0)
  const file = applied('session-1')
  world.afterRead = path => {
    if (path === file) world.files.set(file, 'webshop\n')
  }
  await world.clock.advance(1000)
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  expect(await world.name('blog')).toContain('will be called blog')
})

// A person's /rename right after the reply.

scenario('a name typed just before the plugin looks stays, though the record shows it late', {}, async world => {
  await world.prompt()
  await world.name('webshop')
  await world.endReply('answer', undefined, 0)
  await world.clock.advance(100)

  const rename = world.rename
  world.rename = name => {
    world.rename = rename
    world.session.title = name
    world.session.source = 'user'
    void world.clock.sleep(80).then(() => world.change({}))
  }
  await world.renamedBy('my own title')
  await world.clock.advance(1000)
  expect(world.session.title).toBe('my own title')
  expect(world.renames).toEqual(['my own title'])
  expect(world.kept()).toEqual({})
})
