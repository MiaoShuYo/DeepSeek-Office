import test from 'node:test'
import assert from 'node:assert/strict'
import { installTaskBoard } from '../src/host/task-board.js'

function setup() {
  const state = { taskBoards: {} }
  const rooms = {
    'room-a': { id: 'room-a', members: ['bot-a'], sessions: { 'bot-a': 'group-session-a' } },
    'room-b': { id: 'room-b', members: ['bot-b'], sessions: { 'bot-b': 'group-session-b' } },
  }
  const rt = {
    state,
    groupOwners: new Map([['group-session-a', { botId: 'bot-a', roomId: 'room-a' }], ['group-session-b', { botId: 'bot-b', roomId: 'room-b' }]]),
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

  const restarted = installTaskBoard({ ...rt, state })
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
