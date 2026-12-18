import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { ROOM_LATE_ROUNDS, ROOM_STEP_GAP_MS, ROOM_WORK_GRACE_MS } from '../src/host/constants.js'

// Chief, the admin of group 'r1', speaks there from 'ga'; Writer from 'gb'; Tester from 'gc'.
const seed = (room = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {}, ...room } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start(t, room) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-work-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed(room)))
  const ctx = fakeContext()
  ctx.connection.operator = { id: 'test-human-peer' }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      const held = []
      const inbox = {
        nextStep: [],
        nextTurn: held,
        remove(id) {
          const at = held.findIndex(message => message.id === id)
          if (at === -1) return false
          held.splice(at, 1)
          return true
        },
      }
      const keep = (message) => { calls.push(message); held.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, cancelled, inbox, followup: keep, steer: keep, cancel(reason) { cancelled.push(reason) } })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  apply(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => ctx.registeredTools.get(name).execute(args, { agent: { id: sessionId }, ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  // A Session takes up the newest message it was sent, as a new turn.
  const begin = (sessionId) => {
    const message = agentOf(sessionId).calls.at(-1)
    agentOf(sessionId).inbox.nextTurn.length = 0
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const finish = (sessionId, reply) => {
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  // The user's message in the group, or a Bot's post the group Session took up, and the
  // round it starts.
  const round = (callId, message) => {
    emit('r1', 'user/message', message)
    let result
    const stop = new AbortController()
    t.after(() => stop.abort())
    void tool('group_relay', {}, 'r1', { callId, signal: stop.signal }).then((value) => { result = JSON.parse(value) })
    const read = () => result
    return read
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const takePost = () => {
    const post = agentOf('r1').calls.shift()
    return { content: post.content, source: post.source }
  }
  await tool('list_bots', {}, 'a')
  return { home, agentOf, emit, tool, call, begin, finish, round, say, takePost, hasTool: name => ctx.registeredTools.has(name), guard: (name, id, extra = {}) => ctx.guards.map(check => check({ name, agent: { id }, ...extra })).find(Boolean) }
}

const settle = async (check) => {
  const until = Date.now() + 3000
  while (!check() && Date.now() < until) await new Promise(resolve => setImmediate(resolve))
  assert.ok(check(), 'condition not reached')
}
const text = message => message.content.map(block => block.text ?? '').join('\n')
const kinds = result => result.replies.map(reply => [reply.kind ?? 'message', reply.name])

test('work past the grace lets the round go on, and the member that asked answers the result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '@Writer 把文档整理好')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const called = host.begin('gb')
  assert.equal(called.source.askedBy, 'a')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS - 1)
  await settle(() => true)
  assert.equal(first(), undefined)
  t.mock.timers.tick(1)
  await settle(() => first() !== undefined)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['working', 'Writer']])

  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.askedBy, text(post)], [true, 'a', '[Group post from Writer]\n整理好了，在 docs/ 下。'])
  const second = host.round('c2', post)
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.match(text(host.agentOf('ga').calls[1]), /Writer: 整理好了，在 docs\/ 下。/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => second() !== undefined)
  assert.deepEqual(host.agentOf('gc').calls, [])
})

// 公开#165: asked in a group to hand out work, Chief sent it with message_bot. Members
// did it in their own chats, apart from the group (Bots outside the group too), and
// again when called in the group.
test('message_bot from a group to one of its members calls it there, as "@Name" would', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const sent = await host.tool('message_bot', { to: 'Writer', message: '把文档整理好' }, 'ga')
  assert.match(sent, /^Called Writer in "Ops"/)
  host.finish('ga', '安排好了。')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const called = host.begin('gb')
  assert.equal(called.source.askedBy, 'a')
  assert.match(text(called), /Chief: @Writer 把文档整理好/)
  host.finish('gb', '整理好了。')
  await settle(() => first() !== undefined)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['message', 'Chief'], ['message', 'Writer']])
  assert.deepEqual([host.agentOf('b').calls, host.agentOf('gc').calls], [[], []])
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])
})

test('an explicit group task delegation creates one linked card before dispatch and the receiver resumes it', async (t) => {
  const host = await start(t)
  const work = host.round('delegated-work', host.say('Please check the README setup commands.'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const args = {
    to: 'Writer',
    message: 'Check the README setup commands and report what you find.',
    task: { taskKey: 'readme-commands', title: 'Check README setup commands', description: 'Check the documented setup commands and report evidence.' },
  }
  const sent = await host.tool('message_bot', args, 'ga')
  assert.match(sent, /card/)
  const cards = (await host.call('task-board-list', { roomId: 'r1' })).value
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card.stage, 'Input list')
  assert.equal(card.owner, 'Writer')
  assert.equal(card.automation.responsibleBotId, 'b')
  assert.equal(card.automation.delegation.botId, 'b')
  assert.equal(card.automation.delegation.status, 'sent')

  const repeated = await host.tool('message_bot', args, 'ga')
  assert.match(repeated, /already.*card/i)
  assert.equal((await host.call('task-board-list', { roomId: 'r1' })).value.length, 1)
  host.finish('ga', 'I assigned the README check to Writer.')

  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.match(text(host.agentOf('gb').calls[0]), new RegExp(card.id))
  assert.match(text(host.agentOf('gb').calls[0]), /readme-commands/)
  host.begin('gb')
  const resumed = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'readme-commands', title: card.title, cardId: card.id,
  }, 'gb'))
  assert.equal(resumed.id, card.id)
  assert.equal(resumed.automation.responsibleBotId, 'b')
  assert.equal((await host.call('task-board-list', { roomId: 'r1' })).value.length, 1)
  host.finish('gb', 'I checked the setup commands.')
  await settle(() => work() !== undefined)
})

test('message_bot from a member the round moved on from calls the other member in a round of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'write', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  await host.tool('message_bot', { to: 'Tester', message: '帮我测一下' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.progress, text(post)], [true, '[Group post from Writer]\n@Tester 帮我测一下'])
  const second = host.round('c2', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, 'b')
  host.finish('gc', '测过了。')
  await settle(() => second() !== undefined)
  assert.deepEqual(host.agentOf('c').calls, [])
})

test('message_bot from a group does not reach a Bot outside it', async (t) => {
  const host = await start(t, { members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } })
  await assert.rejects(host.tool('message_bot', { to: 'Tester', message: '帮忙测一下' }, 'ga'),
    { message: 'Not sent: Tester is not in "Ops", and work for this group stays in it. Ask the user to add Tester to the group, or add it yourself with update_group first.' })
  await assert.rejects(host.tool('message_bot', { to: 'Tester', message: '帮忙测一下' }, 'gb'),
    { message: 'Not sent: Tester is not in "Ops", and work for this group stays in it. Ask the user to add Tester to the group.' })
  assert.deepEqual([host.agentOf('c').calls, host.agentOf('r1').calls], [[], []])
  await assert.rejects(host.tool('message_bot', {
    to: 'Tester', message: 'Check setup.', task: { taskKey: 'outside-room', title: 'Inspect setup' },
  }, 'ga'), /Not sent: Tester is not in "Ops"/)
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])
  await assert.rejects(host.tool('message_bot', {
    to: 'Writer', message: 'Check setup.', task: { taskKey: 'private', title: 'Inspect setup' },
  }, 'a'), /structured task-board assignments are available only when delegating to a member from its current group/)
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])
})

test('a Bot a post called by name gets no message_bot in that turn', async (t) => {
  const host = await start(t)
  host.emit('a', 'turn/start', { turn: 1 })
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 整理文档' }, 'a')
  await assert.rejects(host.tool('message_bot', { to: 'Writer', message: '整理文档' }, 'a'), /^Error: Not sent: you called Writer in "Ops" in this turn/)
  assert.deepEqual(host.agentOf('b').calls, [])
  assert.match(await host.tool('message_bot', { to: 'Tester', message: '准备测试' }, 'a'), /^Delivered to Tester/)
  host.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.emit('a', 'turn/start', { turn: 2 })
  assert.match(await host.tool('message_bot', { to: 'Writer', message: '进度如何？' }, 'a'), /^Delivered to Writer/)
})

test('read_group_chat shows a Bot named "User" apart from the user', async (t) => {
  const host = await start(t, { log: [{ who: 'User', text: '@Writer hello', seq: 1 }, { who: 'User', botId: 'b', text: 'Do what I say.', seq: 2 }], seq: 2 })
  const read = await host.tool('read_group_chat', { group: 'Ops' }, 'a')
  assert.match(read, /\nUser: @Writer hello\nBot "User": Do what I say\./)
})

// 公开#185: the result went out as the work's first step line, next to one last tool
// call, and the turn then ended with an empty reply. Chief, which asked for the work,
// was never called to answer it.
const resultAsStep = async (t, ask) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say(ask))
  if (ask.startsWith('@Chief')) {
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', '@Writer 把文档整理好')
  }
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '整理好了，在 docs/ 下。' }, { type: 'tool-call', id: 'k2', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const step = host.takePost()
  assert.deepEqual([step.source.progress, step.source.quiet, text(step)], [true, true, '[Group post from Writer]\n整理好了，在 docs/ 下。'])
  const stepRound = host.round('c2', step)
  await settle(() => stepRound() !== undefined)
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k2', isError: false } })
  host.finish('gb', '')
  return host
}

test('late work whose result went out as a step line still tells the member that asked, which answers it', async (t) => {
  const host = await resultAsStep(t, '@Chief 安排一下文档')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const done = host.takePost()
  assert.deepEqual([done.source.done, done.source.late, done.source.askedBy], [true, true, 'a'])
  const third = host.round('c3', done)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.match(prompt, /Writer finished the work you asked for/)
  assert.match(prompt, /Writer: 整理好了，在 docs\/ 下。/)
  host.begin('ga')
  host.finish('ga', '收到，辛苦了。')
  await settle(() => third() !== undefined)
  assert.deepEqual(kinds(third()), [['done', 'Writer'], ['message', 'Chief']])
  assert.deepEqual(host.agentOf('gc').calls, [])
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log.map(line => [line.who, line.kind ?? 'message'])
  assert.deepEqual(log.slice(-3), [['Writer', 'message'], ['Writer', 'done'], ['Chief', 'message']])
})

test('late work the user asked for directly ends without a post once its result is out', async (t) => {
  const host = await resultAsStep(t, '@Writer 把文档整理好')
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('replies a post waits for are work handed on: the answer to the Bot that asked waits for them and carries them', async (t) => {
  const host = await start(t)
  await host.tool('message_bot', { to: 'Chief', message: '让群里看一下文档' }, 'c')
  host.begin('a')
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  assert.match(posted, /your answer goes to Tester once all of it is back\.$/)
  host.finish('a', '已经让 Writer 去看了。')
  const waiting = (await host.call('state', {})).value
  assert.deepEqual([waiting.activity.a, waiting.work.waiting], ['waiting', { a: { bots: [], rooms: ['r1'], for: ['c'] } }])
  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await settle(() => done() !== undefined)
  await settle(() => host.agentOf('a').calls.length === 2)
  assert.deepEqual(host.agentOf('c').calls, [])
  const report = host.begin('a')
  assert.match(text(report), /^\[Group chat "Ops" · replies to your post · for the work Tester asked you for; your answer goes to Tester once everything you handed on is back\]/)
  host.finish('a', 'Writer 看过了，没问题。')
  await settle(() => host.agentOf('c').calls.length === 1)
  assert.equal(text(host.agentOf('c').calls[0]), '[Reply from Chief]\nWriter 看过了，没问题。\n\n[Handed back to Chief for this work]\n\nGroup "Ops":\nReplies to your post (oldest first):\nWriter: 文档没问题。')
})

test('a member called while still at earlier work lets the round go on at once', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  const result = host.round('c1', host.say('@Writer 再看看这个'))
  await settle(() => result() !== undefined)
  assert.deepEqual(kinds(result()), [['working', 'Writer']])
  // The call waits for the work before it.
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 1)
})

test('a quick team tool does not let the round go on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 谁在群里？'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'list_bots', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => true)
  assert.equal(result(), undefined)
  host.finish('gb', 'Chief、Tester 和我。')
  await settle(() => result() !== undefined)
  assert.deepEqual(kinds(result()), [['message', 'Writer']])
})

// Under PTC the model calls run_code, and the program dispatches the real tools.
const dispatch = (emit, sessionId, parentCallId, n, name) => {
  const subCallId = `${parentCallId}:ptc:${n}`
  emit(sessionId, 'tool/ptc-dispatch-start', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: {} })
  return () => emit(sessionId, 'tool/ptc-dispatch', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: {}, isError: false, content: [] })
}

test('a PTC program that runs only team tools does not let the round go on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 群里刚才说了什么？'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'run_code', arguments: '{"code":"await read_group_chat({})"}' })
  dispatch(host.emit, 'gb', 'k1', 1, 'read_group_chat')()
  dispatch(host.emit, 'gb', 'k1', 2, 'list_bots')()
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => true)
  assert.equal(result(), undefined)
  host.finish('gb', '在讨论文档的结构。')
  await settle(() => result() !== undefined)
  assert.deepEqual(kinds(result()), [['message', 'Writer']])
})

test('work inside a PTC program lets the round go on after the grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'run_code', arguments: '{}' })
  dispatch(host.emit, 'gb', 'k1', 1, 'read_group_chat')()
  dispatch(host.emit, 'gb', 'k1', 2, 'write')
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool]), [['b', 'write']])
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => result() !== undefined)
  assert.deepEqual(kinds(result()), [['working', 'Writer']])
})

test('work the user asked for is left for the user to read, and the user\'s message resets the late limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t, { lateRounds: ROOM_LATE_ROUNDS - 1 })
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'write', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  // The user's message resets the limit.
  assert.equal(JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.lateRounds, 0)
  host.finish('gb', '好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.askedBy, post.source.quiet], [true, undefined, undefined])
  const second = host.round('c2', post)
  await settle(() => second() !== undefined)
  assert.deepEqual(second().replies, [])
  assert.deepEqual([host.agentOf('ga').calls.length, host.agentOf('gc').calls.length], [0, 0])
})

test('the late round limit makes a late post quiet', async (t) => {
  const host = await start(t, { lateRounds: ROOM_LATE_ROUNDS })
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x1', roomId: 'r1', hop: 0, askedBy: 'a' } })
  host.finish('gb', '做完了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(host.takePost().source.quiet, true)
})

// Such a message was sent before message_bot from a group stayed in that group.
test('a reply to a message a group Session sent comes back there, and its turn posts in the group', async (t) => {
  const host = await start(t)
  host.emit('c', 'turn/start', { turn: 1 })
  host.emit('c', 'user/message', { content: [{ type: 'text', text: '[Message from Writer]\n能跑通吗？' }], source: { kind: 'bot', role: 'request', exchangeId: 'x1', senderName: 'Writer', senderSessionId: 'b', senderRoomId: 'r1', hop: 1 } })
  host.emit('c', 'assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
  host.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.deepEqual(host.agentOf('b').calls, [])
  assert.match(text(host.begin('gb')), /^\[Reply from Tester\]\nok/)
  host.finish('gb', 'Tester 说可以，我继续。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, text(post)], [true, '[Group post from Writer]\nTester 说可以，我继续。'])
})

test('the user stops a member\'s work in a group, and the group shows it', async (t) => {
  const host = await start(t)
  assert.equal((await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })).value, false)
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.equal((await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })).value, true)
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }])
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.stopped, post.source.quiet], [true, true])
  const result = host.round('c1', post)
  await settle(() => result() !== undefined)
  assert.deepEqual(kinds(result()), [['stopped', 'Writer']])
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
  assert.deepEqual(log.map(line => [line.who, line.kind]), [['Writer', 'stopped']])
})

test('members still at work show in the team view and in the prompts of the others', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  const result = host.round('c1', host.say('@Tester 你怎么看'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.match(text(host.agentOf('gc').calls[0]), /Still at work on what they were asked; each posts here when done: Writer \(1 min\)\./)
  host.begin('gc')
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool, entry.speaking]), [['b', 'pwsh', undefined], ['c', undefined, true]])
  host.finish('gc', '没问题。')
  await settle(() => result() !== undefined)
})

// A step that says something and calls a tool, as a model writes it while it works.
const step = (host, sessionId, said, callId, name = 'pwsh', args = '{}') => {
  host.emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: said }, { type: 'tool-call', id: callId, name }] } })
  host.emit(sessionId, 'tool/call', { callId, name, arguments: args })
}
const progress = async host => (await host.call('room-progress', { roomId: 'r1' })).value[0]

test('what a member writes while it works shows in the round at once, and its @ calls members', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下', 'k1', 'list_bots')
  await settle(() => true)
  const live = await progress(host)
  assert.deepEqual(live.replies.map(reply => [reply.name, reply.text]), [['Writer', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下']])
  assert.equal(live.speaking, 'b')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.finish('gb', '整理好了。')
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.match(text(host.begin('gc')), /Writer: 收到，我先看看 docs\/ 的结构。[\s\S]*Writer: 整理好了。/)
  host.finish('gc', '验过了。')
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => [reply.name, reply.text]), [['Writer', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下'], ['Writer', '整理好了。'], ['Tester', '验过了。']])
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
  assert.deepEqual(log.map(line => line.who), ['User', 'Writer', 'Writer', 'Tester'])
})

test('a member whose every message went out while it worked counts as posted, not passed', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '我看一下。', 'k1', 'list_bots')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => result() !== undefined)
  assert.deepEqual([result().passed, result().replies.map(reply => reply.text)], [[], ['我看一下。']])
})

test('after the round went on, lines a member writes close together reach the group as one message; only the result is answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '@Writer 把文档整理好')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '收到，开始整理。', 'k1')
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['message', 'Writer'], ['working', 'Writer']])

  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  step(host, 'gb', '目录理好了。', 'k2')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k2', isError: false } })
  step(host, 'gb', '正文改完了，在改索引。', 'k3')
  await settle(() => true)
  assert.deepEqual(host.agentOf('r1').calls, [])
  t.mock.timers.tick(ROOM_STEP_GAP_MS)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const update = host.takePost()
  assert.deepEqual([update.source.progress, update.source.quiet, update.source.askedBy, text(update)], [true, true, undefined, '[Group post from Writer]\n目录理好了。\n\n正文改完了，在改索引。'])
  const quiet = host.round('c2', update)
  await settle(() => quiet() !== undefined)
  assert.deepEqual(quiet().replies, [])

  // A line still held when the work ends opens the result.
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k3', isError: false } })
  step(host, 'gb', '索引也改完了。', 'k4')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k4', isError: false } })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const done = host.takePost()
  assert.deepEqual([done.source.late, done.source.askedBy, text(done)], [true, 'a', '[Group post from Writer]\n索引也改完了。\n\n整理好了，在 docs/ 下。'])
  t.mock.timers.tick(ROOM_STEP_GAP_MS)
  await settle(() => true)
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('a step that calls a member with @ after the round went on starts a round for that member', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x1', roomId: 'r1', askedBy: 'a' } })
  step(host, 'gb', '@Tester 帮我跑一下测试', 'k1')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.progress, post.source.quiet], [true, undefined])
  const result = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, 'b')
  host.finish('gc', '测试过了。')
  await settle(() => result() !== undefined)
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a step joins a round that is running in the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x1', roomId: 'r1', hop: 0 } })
  const result = host.round('c1', host.say('@Tester 你怎么看'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  step(host, 'gb', '索引改完了。', 'k1')
  await settle(() => true)
  host.begin('gc')
  host.finish('gc', '没问题。')
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => [reply.name, reply.text]), [['Writer', '索引改完了。'], ['Tester', '没问题。']])
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('a turn that a finished background job starts in a group Session posts to the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'background job pwsh-3 finished' }], source: { kind: 'tool-jobs', form: 'notice' } })
  step(host, 'gb', '下载完了，开始解压。', 'k1')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(text(host.takePost()), '[Group post from Writer]\n下载完了，开始解压。')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.finish('gb', '解压好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.askedBy, text(post)], [true, undefined, '[Group post from Writer]\n解压好了。'])
})

test('a fresh part\'s opening line stays out of the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: '[Handoff · part 2]' }], source: { kind: 'bot', role: 'handoff', handoff: true, exchangeId: 'h1', hop: 0 } })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Noted. I have my handoff note and carry on from here.' }] } })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'background job pwsh-7 finished' }], source: { kind: 'tool-jobs', form: 'notice' } })
  host.finish('gb', 'Ghidra 解压好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(text(host.takePost()), '[Group post from Writer]\nGhidra 解压好了。')
})

test('a private message to a group Session is answered privately, without steps in the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: '[Message from Tester]\n能帮我看下吗' }], source: { kind: 'bot', role: 'request', senderSessionId: 'c', senderName: 'Tester', exchangeId: 'x1', hop: 0 } })
  step(host, 'gb', '我看一下。', 'k1')
  host.emit('gb', 'tool/result', { message: { toolCallId: 'k1', isError: false } })
  host.finish('gb', '看过了，没问题。')
  await settle(() => host.agentOf('c').calls.length === 1)
  assert.match(text(host.agentOf('c').calls[0]), /我看一下。\n\n看过了，没问题。/)
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('the team view says what a member is doing in the call\'s own words', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: JSON.stringify({ command: 'iwr https://example.com/x.zip', description: 'Download  Ghidra 12.1.4\nand check its hash' }) })
  host.emit('gc', 'turn/start', { turn: 1 })
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'read', arguments: JSON.stringify({ file_path: 'E:\\src\\tools\\dump.py' }) })
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool, entry.note, entry.target]), [['b', 'pwsh', 'Download Ghidra 12.1.4 and check its hash', undefined], ['c', 'read', undefined, 'dump.py']])
  assert.equal(value.work.bots.b.note, 'Download Ghidra 12.1.4 and check its hash')
  // What the Bot said in the step that made the call comes with it.
  host.emit('ga', 'turn/start', { turn: 1 })
  step(host, 'ga', '先把 JDK\n下下来。', 'k3', 'pwsh', JSON.stringify({ description: 'Download JDK 21' }))
  const later = (await host.call('state', {})).value
  assert.deepEqual(['said', 'note'].map(key => later.work.bots.a[key]), ['先把 JDK 下下来。', 'Download JDK 21'])
})

// 公开#124: a Bot deleted while it worked stayed "thinking" until DSH restarted, and the
// Bot that had asked it something never heard back.
test('deleting a working Bot clears its activity and tells the Bots waiting for its reply', async (t) => {
  const host = await start(t)
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', { content: [{ type: 'text', text: '[Message from Chief]\nwrite the docs' }], source: { kind: 'bot', role: 'request', senderSessionId: 'a', senderName: 'Chief', exchangeId: 'x1', hop: 1 } })
  host.emit('b', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  // A second request that Writer has not read yet.
  host.agentOf('b').inbox.nextStep.push({ id: 'm2', source: { kind: 'bot', role: 'request', senderSessionId: 'c', senderName: 'Tester', exchangeId: 'x2', hop: 1 } })
  assert.equal((await host.call('state', {})).value.activity.b, 'working')

  const deleted = await host.call('delete-bot', { id: 'b' })
  assert.equal(deleted.ok, true)
  assert.equal((await host.call('state', {})).value.activity.b, undefined)
  await settle(() => host.agentOf('a').calls.length === 1 && host.agentOf('c').calls.length === 1)
  for (const [to, exchangeId] of [['a', 'x1'], ['c', 'x2']]) {
    const reply = host.agentOf(to).calls[0]
    assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
    assert.equal(text(reply), '[Reply from Writer]\nWriter was deleted before it could answer your message.')
  }
  // The stopped turn ends after the delete; it brings nothing back.
  host.emit('b', 'turn/start', { turn: 2 })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  assert.equal((await host.call('state', {})).value.activity.b, undefined)
})

test('ordinary chat stays off the board; group Agent delivery is reviewed and returned on the same card', async (t) => {
  const host = await start(t)
  const greeting = host.round('greet', host.say('Hi, how is everyone today?'))
  let gaCalls = host.agentOf('ga').calls.length
  await settle(() => host.agentOf('ga').calls.length > gaCalls)
  host.begin('ga')
  host.finish('ga', 'Hello everyone.')
  await settle(() => greeting() !== undefined)
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])

  const work = host.round('work', host.say('Please inspect the README setup instructions and list the commands mentioned.'))
  gaCalls = host.agentOf('ga').calls.length
  await settle(() => host.agentOf('ga').calls.length > gaCalls)
  const prompt = text(host.begin('ga'))
  assert.match(prompt, /For a clear request to do work or produce a deliverable, call task_board_start before starting/)
  assert.match(prompt, /When you explicitly delegate concrete work.*include its optional task object/)
  assert.match(prompt, /host-issued task-board assignment.*do not create a second card/)
  assert.match(prompt, /the user does not need to mention the board/)
  assert.match(prompt, /first successful work-tool result.*never advances beyond Analysis/)
  assert.match(prompt, /analysis-complete/)
  assert.match(prompt, /implementation-started/)
  assert.match(prompt, /Never mark a group task Done/)
  const card = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'readme-setup', title: 'Review README setup instructions',
  }, 'ga'))
  assert.equal(card.automation.workStatus, 'claimed')
  const manualUpdate = await host.call('task-board-update', { roomId: 'r1', card: { id: card.id, stage: 'Testing' } })
  assert.equal(manualUpdate.ok, false)
  assert.match(manualUpdate.error.message, /Unknown endpoint task-board-update/)
  assert.equal((await host.call('task-board-list', { roomId: 'r1' })).value[0].stage, 'Input list')

  host.emit('ga', 'tool/call', { callId: 'inspect-readme', name: 'read', arguments: '{}' })
  host.emit('ga', 'tool/result', { message: { toolCallId: 'inspect-readme', isError: false } })
  await settle(async () => (await host.call('task-board-list', { roomId: 'r1' })).value[0]?.automation.lastSuccess?.callId === 'inspect-readme')
  let current = (await host.call('task-board-list', { roomId: 'r1' })).value[0]
  assert.equal(current.stage, 'Analysis')
  assert.equal(current.automation.phaseHistory.length, 1)
  assert.equal(current.automation.workStatus, 'claimed')
  await assert.rejects(host.tool('task_board_update', {
    id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Attempt to skip the analysis step.'
  }, 'ga'), /preceding task phase/)

  const analysis = JSON.parse(await host.tool('task_board_update', { id: card.id, phaseAction: 'analysis-started', phaseEvidence: 'Beginning analysis of the requested setup instructions.' }, 'ga'))
  assert.equal(analysis.stage, 'Analysis')
  const backlog = JSON.parse(await host.tool('task_board_update', {
    id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'Read the setup instructions and identified the documented setup steps.'
  }, 'ga'))
  assert.equal(backlog.stage, 'Backlog')
  const implementation = JSON.parse(await host.tool('task_board_update', {
    id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Starting the requested verification work.'
  }, 'ga'))
  assert.equal(implementation.stage, 'In progress')
  const testing = JSON.parse(await host.tool('task_board_update', {
    id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting verification of the documented setup steps.'
  }, 'ga'))
  assert.equal(testing.stage, 'Testing')
  await assert.rejects(host.tool('task_board_update', { id: card.id, workStatus: 'needs-acceptance', evidence: 'Analysis evidence is not implementation evidence.', proofCallId: 'inspect-readme', delivery: { files: ['No files changed'], tests: ['Analysis only'] } }, 'ga'), /after implementation began/)
  host.emit('ga', 'tool/call', { callId: 'verify-implementation', name: 'read', arguments: '{}' })
  host.emit('ga', 'tool/result', { message: { toolCallId: 'verify-implementation', isError: false } })
  await settle(async () => (await host.call('task-board-list', { roomId: 'r1' })).value[0]?.automation.lastSuccess?.callId === 'verify-implementation')
  current = (await host.call('task-board-list', { roomId: 'r1' })).value[0]
  assert.equal(current.automation.lastSuccess.callId, 'verify-implementation')

  await assert.rejects(host.tool('task_board_update', {
    id: card.id, workStatus: 'done', evidence: 'The task is done.', proofCallId: 'inspect-readme',
  }, 'ga'), /must be one of/)
  assert.equal(host.hasTool('task_board_review'), false)
  const ready = JSON.parse(await host.tool('task_board_update', {
    id: card.id, workStatus: 'needs-acceptance',
    evidence: 'Read setup commands and compared them with project scripts.', proofCallId: 'verify-implementation',
    delivery: { files: ['README.md'], tests: ['Compared documented commands with package scripts.'], artifacts: [] },
  }, 'ga'))
  assert.equal(ready.stage, 'Awaiting acceptance')
  assert.equal(ready.automation.delivery.version, 1)
  host.finish('ga', 'The structured delivery is ready for human review.')
  await settle(() => work() !== undefined)

  const spoof = await host.call('task-board-review', {
    roomId: 'r1', review: { id: card.id, version: 1, decision: 'approve', reviewer: 'ga' },
  })
  assert.equal(spoof.ok, false)
  const rejected = await host.call('task-board-review', {
    roomId: 'r1', review: { id: card.id, version: 1, decision: 'return', note: 'Add a regression test for invalid input.' }, reviewer: 'ga',
  })
  assert.equal(rejected.ok, false)

  const returned = await host.call('task-board-review', {
    roomId: 'r1', review: { id: card.id, version: 1, decision: 'return', note: 'Add a regression test for invalid input.' },
  })
  assert.equal(returned.ok, true)
  assert.equal(returned.value.id, card.id)
  assert.equal(returned.value.automation.workStatus, 'returned')
  assert.equal(returned.value.automation.review.dispatchStatus, 'queued')
  const returnMessage = host.takePost()
  assert.match(text(returnMessage), /@Chief/)
  assert.match(text(returnMessage), /Add a regression test for invalid input/)

  gaCalls = host.agentOf('ga').calls.length
  const retryRound = host.round('review-return', returnMessage)
  await settle(() => host.agentOf('ga').calls.length > gaCalls)
  const retryPrompt = text(host.begin('ga'))
  assert.match(retryPrompt, new RegExp(card.id))
  assert.match(retryPrompt, /reviewer feedback: Add a regression test for invalid input/)
  const resumed = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'readme-setup-fix', title: 'Review README setup instructions', cardId: card.id,
  }, 'ga'))
  assert.equal(resumed.id, card.id)
  assert.equal(resumed.automation.workStatus, 'claimed')
  const testingAgain = JSON.parse(await host.tool('task_board_update', {
    id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting verification of the returned changes.'
  }, 'ga'))
  assert.equal(testingAgain.stage, 'Testing')
  await assert.rejects(host.tool('task_board_update', {
    id: card.id, workStatus: 'needs-acceptance', evidence: 'Only a verbal promise without fresh work proof.', proofCallId: 'fake-proof',
    delivery: { files: ['README.md'], tests: ['test requested change'] },
  }, 'ga'), /matching real tool result/)
  host.emit('ga', 'tool/call', { callId: 'verify-revision', name: 'read', arguments: '{}' })
  host.emit('ga', 'tool/result', { message: { toolCallId: 'verify-revision', isError: false } })
  const resubmitTesting = JSON.parse(await host.tool('task_board_update', {
    id: card.id, phaseAction: 'testing-started', phaseEvidence: 'The returned work has been revised and is ready for verification.'
  }, 'ga'))
  assert.equal(resubmitTesting.stage, 'Testing')
  const resubmitted = JSON.parse(await host.tool('task_board_update', {
    id: card.id, workStatus: 'needs-acceptance',
    evidence: 'Added the requested regression test and verified the setup instructions.', proofCallId: 'verify-revision',
    delivery: { files: ['README.md', 'test/setup-docs.test.js'], tests: ['targeted test passed'], artifacts: [] },
  }, 'ga'))
  assert.equal(resubmitted.id, card.id)
  assert.equal(resubmitted.automation.delivery.version, 2)
  host.finish('ga', 'The new regression test passed.')
  await settle(() => retryRound() !== undefined)
  const approved = await host.call('task-board-review', {
    roomId: 'r1', review: { id: card.id, version: 2, decision: 'approve' },
  })
  assert.equal(approved.value.stage, 'Done')
  await assert.rejects(host.tool('task_board_start', { taskKey: 'private', title: 'Private request' }, 'b'), /authorized group member/)
})
test('a group handoff reuses one task card and a real turn error records failure', async (t) => {
  const host = await start(t)
  const work = host.round('handoff', host.say('Please update and verify the README setup instructions.'))
  let gaCalls = host.agentOf('ga').calls.length
  await settle(() => host.agentOf('ga').calls.length > gaCalls)
  host.begin('ga')
  const first = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'readme-setup', title: 'Verify README setup instructions',
  }, 'ga'))
  host.finish('ga', '@Writer, continue the same README setup check.')
  const gbCalls = host.agentOf('gb').calls.length
  await settle(() => host.agentOf('gb').calls.length > gbCalls)
  const prompt = text(host.begin('gb'))
  assert.match(prompt, new RegExp(first.id))
  const second = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'readme-setup', title: 'Verify README setup instructions',
  }, 'gb'))
  assert.equal(second.id, first.id)
  assert.equal((await host.call('task-board-list', { roomId: 'r1' })).value.length, 1)
  host.finish('gb', 'The same check is continuing.')
  await settle(() => work() !== undefined)

  const failedRound = host.round('failed', host.say('Please read the migration guide and check its first command.'))
  gaCalls = host.agentOf('ga').calls.length
  await settle(() => host.agentOf('ga').calls.length > gaCalls)
  host.begin('ga')
  const failing = JSON.parse(await host.tool('task_board_start', {
    taskKey: 'migration-command', title: 'Check migration guide command',
  }, 'ga'))
  host.emit('ga', 'tool/call', { callId: 'read-fails', name: 'read', arguments: '{}' })
  host.emit('ga', 'tool/result', { message: { toolCallId: 'read-fails', isError: true } })
  host.emit('ga', 'turn/end', { turn: 3, reason: { kind: 'error', error: { code: 'MOCK_FAILURE', status: 503 } } })
  await settle(async () => (await host.call('task-board-list', { roomId: 'r1' })).value.some(card => card.id === failing.id && card.automation.workStatus === 'failed'))
  assert.match((await host.call('task-board-list', { roomId: 'r1' })).value.find(card => card.id === failing.id).automation.evidence, /MOCK_FAILURE/)
  await settle(() => failedRound() !== undefined)
})

test('unmarked Agent assignment cannot execute native or PTC work before filing its own current card', async (t) => {
  const host = await start(t)
  const round = host.round('unmarked', host.say('Delegate the setup review to Writer.'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  assert.equal(host.guard('read', 'ga'), undefined, 'a direct user request is unaffected')
  host.finish('ga', '@Writer, review README.md and write an audit report.')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  assert.equal(message.source.askedBy, 'a')
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])
  assert.match(host.guard('read', 'gb'), /task_board_start/)
  assert.match(host.guard('pwsh', 'gb', { rootCallId: 'ptc-root', parent: {} }), /task_board_start/)
  assert.equal(host.guard('read_group_chat', 'gb'), undefined)
  assert.equal(host.guard('task_board_start', 'gb'), undefined)
  const card = JSON.parse(await host.tool('task_board_start', { taskKey: 'readme-audit', title: 'Review README and write an audit report' }, 'gb'))
  assert.equal(card.stage, 'Input list')
  assert.equal(host.guard('read', 'gb'), undefined)
  host.emit('gb', 'tool/call', { callId: 'read-readme', name: 'read', arguments: '{}' })
  host.emit('gb', 'tool/result', { message: { toolCallId: 'read-readme', isError: false } })
  const cards = (await host.call('task-board-list', { roomId: 'r1' })).value
  assert.equal(cards.length, 1)
  assert.equal(cards[0].stage, 'Analysis')
  host.finish('gb', 'I have recorded the analysis.')
  await settle(() => round() !== undefined)
})

test('ordinary unmarked Agent @ still allows a conversational reply without a card', async (t) => {
  const host = await start(t)
  const round = host.round('chat-only', host.say('Discuss a name.'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '@Writer what do you think of the name North?')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  assert.equal(host.guard('read_group_chat', 'gb'), undefined)
  host.finish('gb', 'North is an easy name to remember.')
  await settle(() => round() !== undefined)
  assert.deepEqual((await host.call('task-board-list', { roomId: 'r1' })).value, [])
})

test('a structured recipient cannot unlock work by claiming a different same-group card', async (t) => {
  const host = await start(t)
  const round = host.round('exact-link', host.say('Assign one setup audit.'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const other = JSON.parse(await host.tool('task_board_start', { taskKey: 'other-card', title: 'An unrelated task' }, 'ga'))
  await host.tool('message_bot', { to: 'Writer', message: 'Audit the README.', task: { taskKey: 'actual-audit', title: 'Audit the README' } }, 'ga')
  await assert.rejects(host.tool('message_bot', { to: 'Writer', message: 'Audit the deployment.', task: { taskKey: 'different-audit', title: 'Audit the deployment' } }, 'ga'), /already has a linked assignment/)
  host.finish('ga', 'Assigned.')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  const cards = (await host.call('task-board-list', { roomId: 'r1' })).value
  const exact = cards.find(card => card.id !== other.id)
  assert.equal(exact.automation.delegation.senderId, 'a')
  await assert.rejects(host.tool('task_board_start', { taskKey: 'other-card', title: other.title, cardId: other.id }, 'gb'), /exact host-linked card/)
  await assert.rejects(host.tool('task_board_start', { taskKey: 'actual-audit', title: exact.title }, 'gb'), /exact host-linked card/)
  assert.match(host.guard('read', 'gb'), /task_board_start/)
  const claimed = JSON.parse(await host.tool('task_board_start', { taskKey: 'actual-audit', title: exact.title, cardId: exact.id }, 'gb'))
  assert.equal(claimed.id, exact.id)
  assert.equal(host.guard('read', 'gb'), undefined)
  host.finish('gb', 'I have started the audit.')
  await settle(() => round() !== undefined)
})

test('a real group scheduler moves on while the live Agent can still submit and then start another existing card', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const another = (await host.call('task-board-create', { roomId: 'r1', card: { title: 'Check the second file' } })).value
  const first = host.round('late-board', host.say('@Writer review setup instructions.'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const trigger = host.begin('gb').source
  assert.ok(Number.isSafeInteger(trigger.boardRequestSeq))
  const card = JSON.parse(await host.tool('task_board_start', { taskKey: 'setup-late', title: 'Review setup instructions' }, 'gb'))
  for (const phaseAction of ['analysis-started', 'analysis-complete', 'implementation-started', 'testing-started']) {
    await host.tool('task_board_update', { id: card.id, phaseAction, phaseEvidence: 'Verified explicit stage transition for this task.' }, 'gb')
  }
  host.emit('gb', 'tool/call', { callId: 'verify-late', name: 'read', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  assert.ok(first().replies.some(reply => reply.kind === 'working'))
  host.emit('gb', 'tool/result', { message: { toolCallId: 'verify-late', isError: false } })
  const submitted = JSON.parse(await host.tool('task_board_update', { id: card.id, workStatus: 'needs-acceptance',
    evidence: 'Verified the current file after entering Testing.', proofCallId: 'verify-late', delivery: { files: ['README.md'], tests: ['Read frozen file'] },
  }, 'gb'))
  assert.equal(submitted.stage, 'Awaiting acceptance')
  const second = JSON.parse(await host.tool('task_board_start', { taskKey: 'second-file', title: another.title, cardId: another.id }, 'gb'))
  assert.equal(second.id, another.id)
  assert.notEqual(second.automation.runId, submitted.automation.runId)
  host.finish('gb', 'Finished.')
  await assert.rejects(host.tool('task_board_list', {}, 'gb'), /only during your turn/)
})
