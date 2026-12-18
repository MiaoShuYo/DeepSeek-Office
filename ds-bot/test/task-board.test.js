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
  await board.update(exec, { id: card.id, phaseAction: 'analysis-started', phaseEvidence: 'Starting analysis of the requested task.' })
  await board.update(exec, { id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'Mapped the requested behavior and implementation scope.' })
  await board.update(exec, { id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Starting the requested implementation work.' })
  await board.update(exec, { id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting verification of the implementation.' })
  const callId = values.callId ?? 'work-success'
  board.noteToolCall(exec.agent.id, callId, 'write_file')
  await board.noteToolResult(exec.agent.id, callId, 'write_file', false)
  const delivery = values.delivery ?? { files: ['src/feature.js'], tests: ['npm test: 8 passed'], artifacts: ['https://example.test/build.zip'] }
  const ready = await board.update(exec, {
    id: card.id, workStatus: 'needs-acceptance', evidence: 'Implemented and verified the feature path.', proofCallId: callId, delivery,
  })
  return { card, ready, exec, callId }
}

test('browser creates, Agent reads and updates, browser reads the same persistent room board', async () => {
  const { board, state, rt } = setup()
  const browserCard = await board.createForBrowser('room-a', { title: 'Review API', labels: 'api, backend' })
  assert.deepEqual((await board.list({ agent: { id: 'group-session-a' } }))[0].labels, ['api', 'backend'])

  await board.update({ agent: { id: 'group-session-a' } }, { id: browserCard.id, description: 'Reviewed by the group Agent' })
  const browserView = await board.listForBrowser('room-a')
  assert.equal(browserView[0].stage, 'Input list')

  await board.update({ agent: { id: 'group-session-a' } }, { id: browserCard.id, description: 'Ready for review' })
  assert.equal((await board.listForBrowser('room-a'))[0].description, 'Ready for review')

  const restartedRuntime = { ...rt, state }
  delete restartedRuntime.taskBoard
  const restarted = installTaskBoard(restartedRuntime)
  assert.equal((await restarted.listForBrowser('room-a'))[0].stage, 'Input list')
})

test('groups are isolated and direct sessions or cross-group ids are rejected', async () => {
  const { board } = setup()
  const card = await board.createForBrowser('room-a', { title: 'Private task' })
  assert.deepEqual(await board.listForBrowser('room-b'), [])
  await assert.rejects(board.list({ agent: { id: 'direct-session' } }), /authorized group member/)
  await assert.rejects(board.update({ agent: { id: 'group-session-b' } }, { id: card.id, stage: 'Done' }), /not found in this group/)
  assert.equal(board.updateForBrowser, undefined, 'the group browser has no manual card update operation')
  await assert.rejects(board.listForBrowser('forged-room'), /Unknown group/)
})

test('invalid group card creation and read-only mode never mutate stored cards', async () => {
  const { board, rt } = setup()
  const card = await board.createForBrowser('room-a', { title: 'Original' })
  await assert.rejects(board.createForBrowser('room-a', { title: 'Changed', stage: 'Not a stage' }), /Unknown task stage/)
  assert.equal((await board.listForBrowser('room-a'))[0].title, 'Original')
  rt.readOnly = () => 'State is read-only'
  await assert.rejects(board.createForBrowser('room-a', { title: 'Read-only create' }), /read-only/)
  assert.equal((await board.listForBrowser('room-a'))[0].stage, 'Input list')
  assert.equal((await board.listForBrowser('room-a')).length, 1)
  assert.equal(card.title, 'Original')
})

test('automatic task starts are group-scoped, idempotent in a handoff, and resume only by the exact card id', async () => {
  const { board, rt } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const first = await board.start(exec, { taskKey: 'review-api', title: 'Review API' })
  const retry = await board.start(exec, { taskKey: 'review-api', title: 'Review API' })
  assert.equal(first.id, retry.id)
  assert.equal(retry.stage, 'Input list')
  assert.equal(first.stage, 'Input list')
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

test('the first successful work result starts Analysis; later phases need explicit signals', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const card = await board.start(exec, { taskKey: 'explicit-phases', title: 'Implement the requested change' })
  assert.equal(card.stage, 'Input list')
  assert.equal(card.automation.workStatus, 'claimed')
  board.noteToolCall(exec.agent.id, 'failed-read', 'read')
  await board.noteToolResult(exec.agent.id, 'failed-read', 'read', true)
  assert.equal((await board.listForBrowser('room-a'))[0].stage, 'Input list')

  board.noteToolCall(exec.agent.id, 'read-success', 'read')
  await board.noteToolResult(exec.agent.id, 'read-success', 'read', false)
  let current = (await board.listForBrowser('room-a'))[0]
  assert.equal(current.stage, 'Analysis')
  assert.equal(current.automation.workStatus, 'claimed')
  assert.equal(current.automation.lastSuccess.callId, 'read-success')
  board.noteToolCall(exec.agent.id, 'powershell-inspection', 'pwsh')
  await board.noteToolResult(exec.agent.id, 'powershell-inspection', 'pwsh', false)
  const afterShell = (await board.listForBrowser('room-a'))[0]
  assert.equal(afterShell.stage, 'Analysis')
  assert.equal(afterShell.automation.lastSuccess.callId, 'powershell-inspection')
  await board.update(exec, { id: card.id, phaseAction: 'analysis-started', phaseEvidence: 'Starting analysis of the requested behavior.' })

  await assert.rejects(board.update(exec, {
    id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Skipping the required analysis phase.'
  }), /preceding task phase/)
  await assert.rejects(board.update(exec, { id: card.id, stage: 'In progress' }), /explicit task phase action/)
  current = (await board.listForBrowser('room-a'))[0]
  assert.equal(current.stage, 'Analysis')

  const backlog = await board.update(exec, {
    id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'Inspected the task requirements and settled the implementation approach.'
  })
  assert.equal(backlog.stage, 'Backlog')
  await board.update(exec, {
    id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'Retry of the already completed analysis transition.'
  })
  assert.equal((await board.listForBrowser('room-a'))[0].automation.phaseHistory.length, 2)

  const implementation = await board.update(exec, {
    id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Beginning implementation based on the completed analysis.'
  })
  assert.equal(implementation.stage, 'In progress')
  assert.equal(implementation.automation.workStatus, 'in_progress')
  board.noteToolCall(exec.agent.id, 'query-success', 'read')
  await board.noteToolResult(exec.agent.id, 'query-success', 'read', false)
  current = (await board.listForBrowser('room-a'))[0]
  assert.equal(current.stage, 'In progress')
  assert.equal(current.automation.workStatus, 'in_progress')

  const testing = await board.update(exec, {
    id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting the targeted verification after implementation.'
  })
  assert.equal(testing.stage, 'Testing')
  await board.update(exec, {
    id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Late repeated action must not move this card backwards.'
  })
  assert.equal((await board.listForBrowser('room-a'))[0].stage, 'Testing')
})

test('task start and retries preserve an existing later stage', async () => {
  const { board, state } = setup()
  state.taskBoards['room-a'] = [{
    id: 'legacy-testing', title: 'Existing verification', description: '', owner: 'Chief', labels: [], due: '', stage: 'Testing',
  }]
  const card = await board.start({ agent: { id: 'group-session-a' } }, {
    taskKey: 'resume-existing-test', title: 'Existing verification', cardId: 'legacy-testing'
  })
  assert.equal(card.stage, 'Testing')
  const after = await board.update({ agent: { id: 'group-session-a' } }, {
    id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'An old transition cannot downgrade an existing later card.'
  })
  assert.equal(after.stage, 'Testing')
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
  await board.update(exec, { id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting verification of the returned changes.' })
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
  await board.update(exec, { id: card.id, phaseAction: 'analysis-started', phaseEvidence: 'Starting analysis of the requested task.' })
  await board.update(exec, { id: card.id, phaseAction: 'analysis-complete', phaseEvidence: 'Reviewed the artifact link handling requirements.' })
  await board.update(exec, { id: card.id, phaseAction: 'implementation-started', phaseEvidence: 'Beginning work on artifact link handling.' })
  await board.update(exec, { id: card.id, phaseAction: 'testing-started', phaseEvidence: 'Starting validation of artifact link handling.' })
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
  assert.equal(unchanged.stage, 'Testing')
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

test('Agent board has no review authority and historical Done cards remain visible', async () => {
  const { board, agentBoard, state } = setup()
  const old = { id: 'old', title: 'Older completed automation', description: '', owner: '', labels: [], due: '', stage: 'Done', automation: { workStatus: 'done' } }
  const legacy = { id: 'legacy', title: 'Legacy incomplete task', description: '', owner: 'Chief', labels: [], due: '', stage: 'Testing', automation: { workStatus: 'needs-acceptance', evidence: 'Old free-form completion note.' } }
  state.taskBoards['room-a'] = [old, legacy]
  assert.equal(agentBoard.reviewForBrowser, undefined)
  assert.equal(agentBoard.retryReviewForBrowser, undefined)
  const listed = await board.listForBrowser('room-a')
  assert.equal(listed[0].stage, 'Done')
  assert.equal(listed[0].description, '')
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

test('switching existing cards is explicit, waits for unresolved calls and does not carry proof across runs', async () => {
  const { board } = setup()
  const exec = { agent: { id: 'group-session-a' } }
  const first = await board.start(exec, { taskKey: 'one', title: 'First existing card' })
  const second = await board.createForBrowser('room-a', { title: 'Second existing card' })
  const otherOwner = await board.createForBrowser('room-a', { title: 'Owned by another', owner: 'Tester' })
  await assert.rejects(board.start(exec, { taskKey: 'other-owner', title: otherOwner.title, cardId: otherOwner.id, switchFromCardId: first.id }), /unowned card or one assigned/)
  const args = { taskKey: 'two', title: second.title, cardId: second.id }
  await assert.rejects(board.start(exec, args), /switchFromCardId/)
  board.noteToolCall(exec.agent.id, 'first-read', 'read')
  await assert.rejects(board.start(exec, { ...args, switchFromCardId: first.id }), /finish before switching/)
  await board.noteToolResult(exec.agent.id, 'first-read', 'read', false)
  const next = await board.start(exec, { ...args, switchFromCardId: first.id })
  assert.equal(next.id, second.id)
  assert.notEqual(next.automation.runId, first.automation.runId)
  assert.equal(next.automation.lastSuccess, null)
  const old = (await board.listForBrowser('room-a')).find(card => card.id === first.id)
  assert.equal(old.stage, 'Analysis')
  assert.equal(old.automation.lastSuccess.callId, 'first-read')
  const resumed = await board.start(exec, { taskKey: 'one', title: first.title, cardId: first.id, switchFromCardId: second.id })
  assert.notEqual(resumed.automation.runId, old.automation.runId)
  assert.equal(resumed.automation.lastSuccess.runId, old.automation.runId)
})
