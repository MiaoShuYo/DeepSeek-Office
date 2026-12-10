import test from 'node:test'
import assert from 'node:assert/strict'
import { installTaskBoard, taskBoardReviewerForOwnerRoute } from '../src/host/task-board.js'

function setup() {
  const state = { taskBoards: {} }
  const rooms = {
    'room-a': { id: 'room-a', members: ['bot-a', 'bot-c'], sessions: { 'bot-a': 'group-session-a', 'bot-c': 'group-session-c' } },
    'room-b': { id: 'room-b', members: ['bot-b'], sessions: { 'bot-b': 'group-session-b' } },
  }
  const bots = { 'bot-a': { id: 'bot-a', name: 'Chief' }, 'bot-b': { id: 'bot-b', name: 'Writer' }, 'bot-c': { id: 'bot-c', name: 'Tester' } }
  let liveTurn
  const rt = {
    ctx: { connection: {} },
    state,
    groupOwners: new Map([['group-session-a', { botId: 'bot-a', roomId: 'room-a' }], ['group-session-c', { botId: 'bot-c', roomId: 'room-a' }], ['group-session-b', { botId: 'bot-b', roomId: 'room-b' }]]),
    roomProgress: new Map([['round-a', { roomId: 'room-a', speaking: 'bot-a', startSeq: 12 }], ['round-b', { roomId: 'room-b', speaking: 'bot-b', startSeq: 12 }]]),
    liveOf: () => liveTurn === undefined ? undefined : { turn: liveTurn },
    roomOf: id => rooms[id],
    botOf: id => bots[id],
    readOnly: () => undefined,
    save: async () => {},
    dispatchTaskReturn: async () => ({ status: 'queued' }),
  }
  const agentBoard = installTaskBoard(rt)
  const board = { ...agentBoard, ...taskBoardReviewerForOwnerRoute(rt) }
  return { board, agentBoard, state, rt, setLiveTurn: value => { liveTurn = value } }
}

async function submitted(board, exec = { agent: { id: 'group-session-a' } }, values = {}) {
  const card = await board.start(exec, { taskKey: 'build-feature', title: 'Build feature' })
  const callId = values.callId ?? 'work-success'
  board.noteToolCall(exec.agent.id, callId, 'write_file')
  await board.noteToolResult(exec.agent.id, callId, 'write_file', false)
  const delivery = values.delivery ?? { files: ['src/feature.js'], tests: ['npm test: 8 passed'], artifacts: ['https://example.test/build.zip'] }
  const ready = await board.update(exec, {
    id: card.id, workStatus: 'needs-acceptance', evidence: 'Implemented and verified the feature path.', proofCallId: callId, delivery,
  })
  return { card, ready, exec, callId }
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
  await assert.rejects(board.updateForBrowser('room-b', { id: card.id, stage: 'Done' }), /not found in this group/)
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

test('Agents submit structured evidence but cannot approve or move a task to Done', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const { card, ready, callId } = await submitted(board, exec)
  assert.equal(ready.stage, 'Awaiting acceptance')
  assert.equal(ready.automation.workStatus, 'needs-acceptance')
  assert.equal(ready.automation.delivery.version, 1)
  assert.equal(ready.automation.delivery.submittedByBotId, 'bot-a')
  assert.equal(ready.automation.delivery.proofCallId, callId)
  assert.deepEqual(ready.automation.delivery.files, ['src/feature.js'])
  assert.deepEqual(ready.automation.delivery.tests, ['npm test: 8 passed'])

  await assert.rejects(board.update(exec, { id: card.id, workStatus: 'done', evidence: 'I say it is done.', proofCallId: callId }), /authenticated human reviewer/)
  await assert.rejects(board.update(exec, { id: card.id, stage: 'Done' }), /awaiting human review/)
  await assert.rejects(board.update(exec, { id: card.id, description: 'rewrite evidence' }), /awaiting human review/)
  await assert.rejects(board.updateForBrowser('room-a', { id: card.id, stage: 'Testing' }), /reviewing its current evidence/)
  await assert.rejects(board.updateForBrowser('room-a', { id: card.id, stage: 'Done' }), /authenticated human reviewer/)
  assert.equal((await board.listForBrowser('room-a'))[0].stage, 'Awaiting acceptance')
})

test('approval uses a trusted host operator and rejects fake reviewers, stale versions, live turns and cross-group ids', async () => {
  const { board, setLiveTurn, state, rt } = setup()
  const { card, ready } = await submitted(board)
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 1, decision: 'approve', reviewer: 'bot-a' }), /unverified reviewer/)
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 0, decision: 'approve' }), /current delivery version/)
  await assert.rejects(board.reviewForBrowser('room-b', { id: card.id, version: 1, decision: 'approve' }), /not found in this group/)
  setLiveTurn(55)
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 1, decision: 'approve' }), /still finishing this turn/)
  setLiveTurn(undefined)
  const restartedRuntime = { ...rt, state }
  delete restartedRuntime.taskBoard
  const restartedBoard = installTaskBoard(restartedRuntime)
  assert.equal((await restartedBoard.listForBrowser('room-a'))[0].automation.workStatus, 'needs-acceptance')
  const done = await taskBoardReviewerForOwnerRoute(restartedRuntime).reviewForBrowser('room-a', { id: card.id, version: ready.automation.delivery.version, decision: 'approve' })
  assert.equal(done.stage, 'Done')
  assert.equal(done.automation.workStatus, 'done')
  assert.equal(done.automation.review.decision, 'approve')
  assert.equal(done.automation.review.reviewer, 'Authenticated DSH operator')
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 1, decision: 'approve' }), /delivery changed/)
})

test('return keeps the card, stores specific feedback, retries only known failures and resubmits a new version', async () => {
  const { board, rt } = setup()
  const { card, ready, exec, callId } = await submitted(board)
  const queued = []
  let failOnce = true
  rt.dispatchTaskReturn = async details => {
    queued.push(details)
    if (failOnce) { failOnce = false; throw new Error('mock group session unavailable') }
    return { status: 'queued' }
  }
  const returned = await board.reviewForBrowser('room-a', {
    id: card.id, version: ready.automation.delivery.version, decision: 'return', note: 'Add a regression test for the invalid request.'
  })
  assert.equal(returned.id, card.id)
  assert.equal(returned.stage, 'In progress')
  assert.equal(returned.automation.workStatus, 'returned')
  assert.equal(returned.automation.review.note, 'Add a regression test for the invalid request.')
  assert.equal(returned.automation.review.dispatchStatus, 'failed')
  assert.match(returned.automation.review.dispatchError, /unavailable/)
  assert.equal(queued[0].botId, 'bot-a')
  assert.equal(queued[0].cardId, card.id)
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 1, decision: 'return', note: 'same action again' }), /delivery changed/)

  const retried = await board.retryReviewForBrowser('room-a', { id: card.id, version: 1 })
  assert.equal(retried.id, card.id)
  assert.equal(retried.automation.review.dispatchStatus, 'queued')
  assert.equal(queued.length, 2)
  await assert.rejects(board.retryReviewForBrowser('room-a', { id: card.id, version: 1 }), /cannot be retried/)

  rt.roomProgress.get('round-a').startSeq = 13
  const resumed = await board.start(exec, { taskKey: 'fix-feature', title: 'Build feature', cardId: card.id })
  assert.equal(resumed.id, card.id)
  assert.equal(resumed.automation.workStatus, 'claimed')
  assert.equal(resumed.automation.review.note, 'Add a regression test for the invalid request.')
  await assert.rejects(board.update(exec, {
    id: card.id, workStatus: 'needs-acceptance', evidence: 'Re-submitted without a new successful work call.', proofCallId: callId,
    delivery: { files: ['src/feature.js'], tests: ['npm test: pass'] },
  }), /matching work-tool result from this Agent run/)
  board.noteToolCall(exec.agent.id, 'fix-success', 'write_file')
  await board.noteToolResult(exec.agent.id, 'fix-success', 'write_file', false)
  const resubmitted = await board.update(exec, {
    id: card.id, workStatus: 'needs-acceptance', evidence: 'Added and ran the requested regression test.', proofCallId: 'fix-success',
    delivery: { files: ['src/feature.js'], tests: ['npm test: 9 passed'], artifacts: [] },
  })
  assert.equal(resubmitted.id, card.id)
  assert.equal(resubmitted.automation.delivery.version, 2)
  assert.equal(resubmitted.automation.review, null)
  assert.equal(resubmitted.automation.reviewHistory[0].note, 'Add a regression test for the invalid request.')
  await assert.rejects(board.reviewForBrowser('room-a', { id: card.id, version: 1, decision: 'approve' }), /delivery changed/)
  assert.equal((await board.reviewForBrowser('room-a', { id: card.id, version: 2, decision: 'approve' })).stage, 'Done')
})

test('evidence URLs are validated without fetching them and malformed delivery cannot partially mutate a card', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const card = await board.start(exec, { taskKey: 'url-check', title: 'Check artifact link handling' })
  board.noteToolCall(exec.agent.id, 'url-proof', 'write_file')
  await board.noteToolResult(exec.agent.id, 'url-proof', 'write_file', false)
  await assert.rejects(board.update(exec, {
    id: card.id, title: 'Should not persist', workStatus: 'needs-acceptance', evidence: 'Attempt to submit bad artifact evidence.', proofCallId: 'url-proof',
    delivery: { files: ['src/feature.js'], tests: ['test passed'], reviewer: 'forged' },
  }), /unsupported fields/)
  await assert.rejects(board.update(exec, {
    id: card.id, title: 'Should not persist', workStatus: 'needs-acceptance', evidence: 'Attempt to submit bad artifact evidence.', proofCallId: 'url-proof',
    delivery: { files: ['src/feature.js'], tests: ['test passed'], artifacts: ['http://insecure.example/artifact'] },
  }), /HTTPS/)
  const unchanged = (await board.listForBrowser('room-a'))[0]
  assert.equal(unchanged.title, card.title)
  assert.equal(unchanged.stage, 'In progress')
  assert.equal(unchanged.automation.workStatus, 'in_progress')
  await assert.rejects(board.createForBrowser('room-a', { title: 'Pretend review', stage: 'Awaiting acceptance' }), /structured Agent delivery/)
})
test('return refuses an unavailable original Agent and does not retry an ambiguous enqueue', async () => {
  const unavailable = setup()
  const first = await submitted(unavailable.board)
  unavailable.rt.roomOf('room-a').members = ['bot-c']
  await assert.rejects(unavailable.board.reviewForBrowser('room-a', {
    id: first.card.id, version: 1, decision: 'return', note: 'Run the missing integration check.'
  }), /original Agent is no longer in this group/)
  assert.equal((await unavailable.board.listForBrowser('room-a'))[0].automation.workStatus, 'needs-acceptance')

  const uncertain = setup()
  const second = await submitted(uncertain.board)
  uncertain.rt.dispatchTaskReturn = async () => ({ status: 'unknown', error: 'Flush ended after queueing.' })
  const result = await uncertain.board.reviewForBrowser('room-a', {
    id: second.card.id, version: 1, decision: 'return', note: 'Add the missing test and rerun it.'
  })
  assert.equal(result.automation.review.dispatchStatus, 'unknown')
  assert.equal(result.automation.review.note, 'Add the missing test and rerun it.')
  await assert.rejects(uncertain.board.retryReviewForBrowser('room-a', { id: second.card.id, version: 1 }), /cannot be retried/)
})

test('Agent board has no review authority and historical Done cards remain editable', async () => {
  const { board, agentBoard, state } = setup()
  const old = { id: 'old', title: 'Older completed automation', description: '', owner: '', labels: [], due: '', stage: 'Done', automation: { workStatus: 'done' } }
  const legacy = { id: 'legacy', title: 'Legacy incomplete task', description: '', owner: 'Chief', labels: [], due: '', stage: 'Testing', automation: { workStatus: 'needs-acceptance', evidence: 'Old free-form completion note.' } }
  state.taskBoards['room-a'] = [old, legacy]
  assert.equal(agentBoard.reviewForBrowser, undefined)
  assert.equal(agentBoard.retryReviewForBrowser, undefined)
  await board.updateForBrowser('room-a', { id: 'old', description: 'Historical result retained' })
  const listed = await board.listForBrowser('room-a')
  assert.equal(listed[0].stage, 'Done')
  assert.equal(listed[0].description, 'Historical result retained')
  const resumed = await board.start({ agent: { id: 'group-session-a' } }, { taskKey: 'resume-legacy', title: 'Legacy incomplete task', cardId: 'legacy' })
  assert.equal(resumed.automation.workStatus, 'claimed')
  assert.equal(resumed.automation.legacyEvidence, 'Old free-form completion note.')
  assert.equal(resumed.stage, 'Testing')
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
