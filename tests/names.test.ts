import { expect } from 'claude-code/testing'

import { NAMES, SESSIONS, scenario } from './world'

const WANTED = `${NAMES}/session-1.wanted`

// How a topic becomes a name.

for (const [topic, name] of [
  ['webshop', 'webshop'],
  ['Web Shop', 'web-shop'],
  ['web_shop', 'web-shop'],
  ['  web  shop ', 'web-shop'],
  ['Café Übersicht', 'cafe-ubersicht'],
  ['İzmir', 'izmir'],
  ['v2', 'v2'],
  ['x'.repeat(40), 'x'.repeat(40)],
] as const) {
  scenario(`the topic "${topic}" gives the name ${name}`, {}, async world => {
    await world.prompt()
    expect(await world.name(topic)).toContain(name)
    expect(world.files.get(WANTED)).toBe(`${name}\n`)
  })
}

for (const [topic, advice] of [
  ['', 'The topic is empty'],
  ['   ', 'The topic is empty'],
  [undefined, 'The topic is empty'],
  [7, 'The topic is empty'],
  ['web/shop', '"/". Use only letters, digits and hyphens'],
  ['a.b.c', 'because of ".". Use'],
  ['Straße', '"ß"'],
  ['shop 🛒', '"🛒"'],
  ['../../x', '"."'],
  ['-shop', 'Start it with a letter or a digit'],
  ['x'.repeat(41), 'has 41 characters, and a name may have 40. Pick a shorter topic'],
] as const) {
  scenario(`the topic ${JSON.stringify(topic)} is refused, with what to change`, {}, async world => {
    await world.prompt()
    expect(await world.name(topic)).toContain(advice)
    expect(world.kept()).toEqual({})
    await world.endReply()
    expect(world.renames).toEqual([])
  })
}

for (const [prefix, topic, name] of [
  ['', 'webshop', 'webshop'],
  ['mac', 'webshop', 'mac-webshop'],
  ['mac', 'mac-webshop', 'mac-webshop'],
  ['mac', 'mac webshop', 'mac-webshop'],
  ['mac', 'machine', 'mac-machine'],
  ['mac', 'mac', 'mac'],
  ['Mac-', 'webshop', 'mac-webshop'],
] as const) {
  scenario(`with the prefix "${prefix}" the topic "${topic}" gives ${name}`, { options: { prefix } }, async world => {
    await world.prompt()
    await world.name(topic)
    expect(world.files.get(WANTED)).toBe(`${name}\n`)
  })
}

scenario('the prefix counts towards the 40 characters', { options: { prefix: 'mac' } }, async world => {
  await world.prompt()
  expect(await world.name('x'.repeat(37))).toContain('has 41 characters')
  expect(await world.name('x'.repeat(36))).toContain('will be called')
})

scenario('a prefix that can not be in a name is named as the reason', { options: { prefix: 'my/mac' } }, async world => {
  await world.prompt()
  expect(await world.name('webshop')).toContain('option "prefix" is "my/mac"')
  expect(world.kept()).toEqual({})
})

// Names of running sessions.

const record = (fields: object) => JSON.stringify({ pid: 700, sessionId: 'other', name: 'webshop', ...fields })

scenario(
  'the name of another running session is refused',
  { files: { [`${SESSIONS}/700.json`]: record({}) }, running: [700] },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('already called webshop. Pick a more specific topic')
    expect(world.files.has(WANTED)).toBe(false)
    expect(world.processes).toEqual([['/bin/kill', '-0', '700']])
    expect(await world.name('webshop checkout')).toContain('will be called webshop-checkout')
  },
)

scenario(
  "a crashed session's name is free again",
  { files: { [`${SESSIONS}/700.json`]: record({}) } },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('will be called webshop')
  },
)

scenario(
  "an older record of the session itself does not count as another session",
  { files: { [`${SESSIONS}/700.json`]: record({ sessionId: 'session-1' }) }, running: [700] },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('will be called webshop')
  },
)

scenario(
  'records that make no sense do not block a name, nor hide a good one',
  {
    files: {
      [`${SESSIONS}/2.json`]: '{ not json',
      [`${SESSIONS}/3.json`]: 'null',
      [`${SESSIONS}/4.json`]: record({ pid: -1 }),
      [`${SESSIONS}/5.json`]: record({ pid: '700; rm' }),
      [`${SESSIONS}/6.json`]: record({ pid: undefined }),
      [`${SESSIONS}/7.key`]: record({ pid: 7 }),
      [`${SESSIONS}/8.json`]: record({ pid: 8, name: 'blog' }),
    },
    running: [7, 8],
  },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('will be called webshop')
    expect(world.processes).toEqual([])
    expect(await world.name('blog')).toContain('already called blog')
  },
)

scenario(
  'a process that can not be checked does not block a name',
  { files: { [`${SESSIONS}/700.json`]: record({}) }, running: [700], canStartProcesses: false },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('will be called webshop')
  },
)

// Where the files are.

scenario(
  'CLAUDE_CONFIG_DIR moves the files',
  { env: { HOME: '/home/ann', CLAUDE_CONFIG_DIR: '/data/claude/' } },
  async world => {
    await world.prompt()
    await world.name('webshop')
    await world.endReply()
    expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
  },
)

const WINDOWS_HOME = 'C:\\Users\\Ann'
const windows = { USERPROFILE: WINDOWS_HOME, HOME: '/c/Users/Ann', SystemRoot: 'C:\\Windows' }

scenario('on Windows the files are in USERPROFILE', { platform: 'windows', env: windows }, async world => {
  await world.prompt()
  await world.name('webshop')
  expect([...world.files.keys()]).toContain(`${WINDOWS_HOME}\\.claude\\session-names\\session-1.wanted`)
  await world.endReply()
  expect(world.kept()).toEqual({ 'session-1.applied': 'webshop\n' })
})

scenario(
  'on Windows CLAUDE_CONFIG_DIR may end in a backslash',
  { platform: 'windows', env: { ...windows, CLAUDE_CONFIG_DIR: 'D:\\claude\\' } },
  async world => {
    await world.prompt()
    await world.name('webshop')
    expect([...world.files.keys()]).toContain('D:\\claude\\session-names\\session-1.wanted')
  },
)

scenario(
  'on Windows a running session is found with tasklist, called by its full path',
  {
    platform: 'windows',
    env: windows,
    files: {
      [`${WINDOWS_HOME}\\.claude\\sessions\\700.json`]: record({}),
      [`${WINDOWS_HOME}\\.claude\\sessions\\701.json`]: record({ pid: 701, name: 'blog' }),
    },
    running: [700],
  },
  async world => {
    await world.prompt()
    expect(await world.name('webshop')).toContain('already called webshop')
    expect(world.processes[0]?.[0]).toBe('C:\\Windows\\System32\\tasklist.exe')
    expect(world.processes[0]).toContain('PID eq 700')
    expect(await world.name('blog')).toContain('will be called blog')
  },
)

scenario(
  'on Windows a name recorded in an earlier run of the session is found and may be replaced',
  {
    platform: 'windows',
    env: windows,
    files: { [`${WINDOWS_HOME}\\.claude\\session-names\\session-1.applied`]: 'webshop\r\n' },
    title: 'webshop',
  },
  async world => {
    await world.open('resume', 'session-1')
    expect(await world.name('blog')).toContain('will be called blog')
  },
)

scenario('without a home folder the tool says that the name could not be saved', { env: {} }, async world => {
  await world.prompt()
  expect(await world.name('webshop')).toContain('could not be saved: the home folder is not known')
})

// What the files hold is checked before it is used.

for (const line of ['Web Shop', '../webshop', '-webshop', 'webshop; ls', 'x'.repeat(41), '/webshop', '']) {
  scenario(`a request file with the line ${JSON.stringify(line)} asks for nothing`, { files: { [WANTED]: `${line}\nblog\n` } }, async world => {
    await world.prompt()
    await world.endReply()
    expect(world.renames).toEqual([])
    expect(await world.name('webshop')).toContain('will be called webshop')
  })
}

for (const [line, isName] of [
  ['My own name', false],
  ['webshop ', false],
  [`${'x'.repeat(40)}-cozy-lemur`, true],
  ['x'.repeat(200), false],
] as const) {
  scenario(
    `the recorded line ${JSON.stringify(line)} ${isName ? 'counts' : 'does not count'} as the plugin’s name`,
    { files: { [`${NAMES}/session-1.applied`]: `${line}\n` }, title: line },
    async world => {
      await world.open('resume', 'session-1')
      expect(await world.name('blog')).toContain(isName ? 'will be called blog' : 'A person named this session')
    },
  )
}

for (const id of ['../../outside', 'a/b', 'a\\b', '', 'a.b']) {
  scenario(`the session id ${JSON.stringify(id)} never becomes part of a path`, {}, async world => {
    await world.open('startup', id)
    await world.prompt()
    expect(await world.name('webshop')).toContain('could not be saved')
    await world.endReply()
    expect([...world.files.keys()]).toEqual([world.record])
    expect(world.reads.filter(path => path !== world.record)).toEqual([])
    expect(world.renames).toEqual([])
  })
}
