import test from 'node:test'
import assert from 'node:assert/strict'
import { installTaskBoard } from '../src/host/task-board.js'

function setup() {
  const state = { taskBoards: {} }
  const rooms = {
    'room-a': { id: 'room-a', members: ['bot-a', 'bot-c'], sessions: { 'bot-a': 'group-session-a', 'bot-c': 'group-session-c' } },
    'room-b': { id: 'room-b', members: ['bot-b'], sessions: { 'bot-b': 'group-session-b' } },
  }
  const rt = {
    state,
    groupOwners: new Map([['group-session-a', { botId: 'bot-a', roomId: 'room-a' }], ['group-session-c', { botId: 'bot-c', roomId: 'room-a' }], ['group-session-b', { botId: 'bot-b', roomId: 'room-b' }]]),
    roomProgress: new Map([['round-a', { roomId: 'room-a', speaking: 'bot-a', startSeq: 12 }], ['round-b', { roomId: 'room-b', speaking: 'bot-b', startSeq: 12 }]]),
    liveOf: () => ({ turn: 1 }),
    roomOf: id => rooms[id],
    readOnly: () => undefined,
    save: async () => {},
  }
  return { board: installTaskBoard(rt), state, rt }
}

test('browser creates, Agent reads and moves, browser reads the same persistent room board', async () => {
  const { board, state, rt } = setup()
  const browserCard = await board.createForBrowser('room-a', { title: 'Review API', labels: 'api, backend' })
  assert.deepEqual((await board.list({ agent: { id: 'group-session-a' } }))[0].labels, ['api', 'backend'])

  await board.update({ agent: { id: 'group-session-a' } }, { id: browserCard.id, stage: 'Testing' })
  const browserView = await board.listForBrowser('room-a')
  assert.equal(browserView[0].stage, 'Testing')

  await board.updateForBrowser('room-a', { id: browserCard.id, description: 'Ready for review' })
  assert.equal((await board.list({ agent: { id: 'group-session-a' } }))[0].description, 'Ready for review')

  const restartedRuntime = { ...rt, state }
  delete restartedRuntime.taskBoard
  const restarted = installTaskBoard(restartedRuntime)
  assert.equal((await restarted.listForBrowser('room-a'))[0].stage, 'Testing')
})

test('groups are isolated and direct sessions or cross-group ids are rejected', async () => {
  const { board } = setup()
  const card = await board.createForBrowser('room-a', { title: 'Private task' })
  assert.deepEqual(await board.listForBrowser('room-b'), [])
  await assert.rejects(board.list({ agent: { id: 'direct-session' } }), /authorized group member/)
  await assert.rejects(board.update({ agent: { id: 'group-session-b' } }, { id: card.id, stage: 'Done' }), /not found in this group/)
  await assert.rejects(board.listForBrowser('forged-room'), /Unknown group/)
})

test('invalid stages and read-only mode never partially mutate stored cards', async () => {
  const { board, rt } = setup()
  const card = await board.createForBrowser('room-a', { title: 'Original' })
  await assert.rejects(board.updateForBrowser('room-a', { id: card.id, title: 'Changed', stage: 'Not a stage' }), /Unknown task stage/)
  assert.equal((await board.listForBrowser('room-a'))[0].title, 'Original')
  rt.readOnly = () => 'State is read-only'
  await assert.rejects(board.updateForBrowser('room-a', { id: card.id, stage: 'Done' }), /read-only/)
  assert.equal((await board.listForBrowser('room-a'))[0].stage, 'Input list')
})

test('automatic task starts are group-scoped, idempotent in a handoff, and resume only by the exact card id', async () => {
  const { board, rt } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const first = await board.start(exec, { taskKey: 'review-api', title: 'Review API' })
  const retry = await board.start(exec, { taskKey: 'review-api', title: 'Review API' })
  assert.equal(first.id, retry.id)
  assert.equal(first.stage, 'Analysis')
  assert.equal(first.automation.workStatus, 'claimed')
  assert.equal((await board.listForBrowser('room-a')).length, 1)
  await assert.rejects(board.start(exec, { taskKey: 'review-api', title: 'Review deployment' }), /different task/)

  rt.roomProgress.get('round-a').speaking = 'bot-c'
  const handoff = await board.start({ agent: { id: 'group-session-c' } }, { taskKey: 'review-api', title: 'Review API' })
  assert.equal(handoff.id, first.id)
  assert.equal((await board.listForBrowser('room-a')).length, 1)

  const otherGroup = await board.start({ agent: { id: 'group-session-b' } }, { taskKey: 'review-api', title: 'Review API' })
  assert.notEqual(otherGroup.id, first.id)
  await assert.rejects(board.start({ agent: { id: 'group-session-b' } }, { taskKey: 'again', title: 'Review API', cardId: first.id }), /not found in this group/)
  await assert.rejects(board.start({ agent: { id: 'direct-session' } }, { taskKey: 'forged', title: 'Private request' }), /authorized group member/)

  const round = rt.roomProgress.get('round-a')
  round.startSeq = 13
  round.speaking = 'bot-a'
  const continued = await board.start(exec, { taskKey: 'review-api-follow-up', title: 'Review API', cardId: first.id })
  assert.equal(continued.id, first.id)
  assert.equal(continued.automation.references.length, 2)
})

test('real tool results advance a task and completion or failure needs evidence', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const card = await board.start(exec, { taskKey: 'inspect-readme', title: 'Inspect README setup' })
  board.noteToolCall('group-session-a', 'read-call', 'read')
  await board.noteToolResult('group-session-a', 'read-call', 'read', false)
  let updated = (await board.listForBrowser('room-a'))[0]
  assert.equal(updated.stage, 'In progress')
  assert.equal(updated.automation.workStatus, 'in_progress')
  assert.equal(updated.automation.lastSuccess.callId, 'read-call')

  await assert.rejects(board.update(exec, { id: card.id, stage: 'Done' }), /verified done status/)
  await assert.rejects(board.update(exec, { id: card.id, workStatus: 'done', evidence: 'The task is done.', proofCallId: 'text-only' }), /matching real tool result/)
  updated = await board.update(exec, {
    id: card.id, workStatus: 'done', evidence: 'Read README setup commands and verified the referenced script names.',
    proofCallId: 'read-call',
  })
  assert.equal(updated.stage, 'Done')
  assert.equal(updated.automation.workStatus, 'done')

  const failed = await board.start(exec, { taskKey: 'check-docs', title: 'Check documentation links' })
  board.noteToolCall('group-session-a', 'bad-call', 'read')
  await board.noteToolResult('group-session-a', 'bad-call', 'read', true)
  await assert.rejects(board.update(exec, { id: failed.id, workStatus: 'failed', evidence: 'This failed with a command error.', proofCallId: 'invented' }), /matching real tool result/)
  const failure = await board.update(exec, {
    id: failed.id, workStatus: 'failed', evidence: 'The file read returned an error before the documentation check could run.',
    proofCallId: 'bad-call',
  })
  assert.equal(failure.automation.workStatus, 'failed')
})

test('ordinary turn completion never marks work complete; a terminal turn error is recorded as failed', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const card = await board.start(exec, { taskKey: 'ordinary', title: 'Read the quickstart' })
  await board.turnEnd('group-session-a', { kind: 'completed' })
  assert.equal((await board.listForBrowser('room-a'))[0].automation.workStatus, 'claimed')

  const next = await board.start(exec, { taskKey: 'retry', title: 'Read the quickstart' })
  await board.turnEnd('group-session-a', { kind: 'error', error: { code: 'SERVER', status: 503 } })
  const failed = (await board.listForBrowser('room-a')).find(item => item.id === next.id)
  assert.equal(failed.automation.workStatus, 'failed')
  assert.match(failed.automation.evidence, /SERVER 503/)
  assert.equal(failed.id === card.id, false)
})