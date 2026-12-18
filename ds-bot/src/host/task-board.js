import { randomUUID } from 'node:crypto'
import { SOURCE_KIND, TEAM_TOOLS } from './constants.js'

export const TASK_STAGES = ['Input list', 'Analysis', 'Backlog', 'In progress', 'Testing', 'Awaiting acceptance', 'Ready to release', 'Done']
export const TASK_WORK_STATUSES = ['claimed', 'in_progress', 'blocked', 'failed', 'needs-acceptance', 'returned', 'done']
const STAGES = new Set(TASK_STAGES)
const AGENT_STATUSES = new Set(['blocked', 'failed', 'needs-acceptance'])
const PROOF_STATUSES = new Set(['failed', 'needs-acceptance'])
const TERMINAL_STATUSES = new Set(['blocked', 'failed', 'needs-acceptance', 'returned', 'done'])
const TRACKED_TOOLS = new Set(TEAM_TOOLS)
const REVIEW_FIELDS = new Set(['id', 'version', 'decision', 'note'])
const PHASE_TRANSITIONS = Object.freeze({
  'analysis-started': { from: 'Input list', to: 'Analysis' },
  'analysis-complete': { from: 'Analysis', to: 'Backlog' },
  'implementation-started': { from: 'Backlog', to: 'In progress', workStatus: 'in_progress' },
  'testing-started': { from: 'In progress', to: 'Testing', workStatus: 'in_progress' },
})
const labelsOf = labels => {
  if (labels === undefined) return undefined
  if (Array.isArray(labels)) return labels.map(String).map(s => s.trim()).filter(Boolean)
  if (typeof labels === 'string') return labels.split(',').map(s => s.trim()).filter(Boolean)
  throw new Error('Labels must be a comma-separated string or an array')
}
const canonical = value => String(value).normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
const now = () => new Date().toISOString()
const liveKey = (sessionId, callId) => sessionId + '\u0000' + callId
const stripControls = (value, preserved = []) => Array.from(String(value ?? ''), character => {
  const code = character.codePointAt(0)
  return (code <= 0x1f && !preserved.includes(code)) || code === 0x7f ? ' ' : character
}).join('')
const textArray = (value, name, maxItems, maxLength) => {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(name + ' must be a list of at most ' + maxItems + ' items')
  return value.map(item => {
    if (typeof item !== 'string') throw new Error(name + ' items must be text')
    const text = stripControls(item).trim()
    if (text.length > maxLength) throw new Error(name + ' items must be at most ' + maxLength + ' characters')
    return text
  }).filter(Boolean)
}
const deliveryOf = input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Structured delivery evidence is required')
  if (Object.keys(input).some(key => !['files', 'tests', 'artifacts'].includes(key))) throw new Error('Delivery evidence contains unsupported fields')
  const files = textArray(input.files, 'Changed files', 30, 500)
  const tests = textArray(input.tests, 'Test results', 30, 1000)
  const artifacts = textArray(input.artifacts ?? [], 'Artifact links', 10, 2048).map(value => {
    let url
    try { url = new URL(value) } catch { throw new Error('Artifact links must be valid HTTPS URLs') }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Artifact links must be HTTPS URLs without credentials')
    return url.href
  })
  if (files.length === 0) throw new Error('List at least one changed file or state that no files changed')
  if (tests.length === 0) throw new Error('List at least one test result')
  return { files, tests, artifacts }
}
const reviewInput = input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Review details are required')
  if (Object.keys(input).some(key => !REVIEW_FIELDS.has(key))) throw new Error('Review details may not include an unverified reviewer')
  if (typeof input.id !== 'string' || !input.id) throw new Error('A task id is required')
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new Error('A current delivery version is required')
  if (!['approve', 'return'].includes(input.decision)) throw new Error('Review decision must be approve or return')
  const note = typeof input.note === 'string' ? stripControls(input.note, [9, 10, 13]).trim() : ''
  if (input.decision === 'return' && (note.length < 8 || note.length > 1000)) throw new Error('Return feedback must be 8 to 1000 characters')
  if (input.decision === 'approve' && input.note !== undefined) throw new Error('Approval does not accept a return note')
  return { id: input.id, version: input.version, decision: input.decision, note }
}
const retryInput = input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Retry details are required')
  if (Object.keys(input).some(key => !['id', 'version'].includes(key))) throw new Error('Retry details may not include an unverified reviewer')
  if (typeof input.id !== 'string' || !input.id) throw new Error('A task id is required')
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new Error('A current delivery version is required')
  return { id: input.id, version: input.version }
}
const safeError = error => stripControls(error?.message ?? error).slice(0, 500)

const browserReviewers = new WeakMap()

// Only the owner-authenticated DSH fetch route receives these operations. The shared
// taskBoard service used by Agent tools never has review or retry methods.
export function taskBoardReviewerForOwnerRoute(rt) {
  installTaskBoard(rt)
  return browserReviewers.get(rt)
}

export function installTaskBoard(rt) {
  if (rt.taskBoard) return rt.taskBoard
  rt.state.taskBoards ??= {}
  const active = new Map()
  const calls = new Map()
  const currentRound = (roomId, botId) => [...(rt.roomProgress?.values?.() ?? [])]
    .find(round => round.roomId === roomId && round.speaking === botId)
  const roomFor = exec => {
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string') throw new Error('Task board tools require a group Session')
    const owner = rt.groupOwners.get(sessionId)
    const room = owner && rt.roomOf(owner.roomId)
    if (!room || !room.members.includes(owner.botId)) throw new Error('Task board is available only to an authorized group member')
    const entry = rt.liveOf?.(sessionId)
    const info = entry?.info
    const round = currentRound(room.id, owner.botId)
    // The round pointer can move to a different speaker while this delivery is
    // running, waiting for approval, or replayed after a restart. Authenticate
    // the active delivery, never the session id or the current speaker alone.
    const liveGroup = entry?.turn !== undefined && info?.kind === SOURCE_KIND && info.role === 'room'
      && info.roomId === room.id && typeof info.exchangeId === 'string' && room.sessions?.[owner.botId] === sessionId
    const claimed = active.get(sessionId)
    const legacySeq = claimed?.turn === entry?.turn && claimed?.roomId === room.id ? claimed.seq : undefined
    const seq = liveGroup ? (info.boardRequestSeq ?? legacySeq
      ?? (rt.roomWaiters?.get(info.exchangeId)?.sessionId === sessionId ? round?.startSeq : undefined))
      : rt.live ? undefined : round?.startSeq
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Task board tools are available only during your turn in this group')
    return { room, owner, sessionId, round: { startSeq: seq } }
  }
  const cardsFor = room => {
    const boards = rt.state.taskBoards ?? (rt.state.taskBoards = {})
    return boards[room.id] ?? (boards[room.id] = [])
  }
  const writeCheck = () => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const listRoom = async room => structuredClone(cardsFor(room))
  const browserRoom = roomId => {
    if (typeof roomId !== 'string' || !roomId) throw new Error('A group id is required')
    const room = rt.roomOf(roomId)
    if (!room) throw new Error('Unknown group')
    return room
  }
  const createRoom = async (room, input = {}, { agent = false } = {}) => {
    writeCheck()
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('Task title is required')
    const stage = input.stage ?? TASK_STAGES[0]
    if (!STAGES.has(stage)) throw new Error('Unknown task stage')
    if (agent && stage === 'Done') throw new Error('Only the authenticated human reviewer can approve a group task')
    if (agent && stage !== 'Input list') throw new Error('Agent-created manual cards must start in Input list')
    if (stage === 'Awaiting acceptance') throw new Error('Only a structured Agent delivery can enter Awaiting acceptance')
    const labels = labelsOf(input.labels) ?? []
    const sessionId = String(input.sessionId ?? '')
    if (sessionId && sessionId !== room.id && !Object.values(room.sessions ?? {}).includes(sessionId)) throw new Error('Related session is not in this group')
    const timestamp = now()
    const card = {
      id: randomUUID(), title: input.title.trim(), description: String(input.description ?? ''),
      owner: String(input.owner ?? ''), labels, due: String(input.due ?? ''), stage, sessionId,
      createdAt: timestamp, updatedAt: timestamp,
    }
    cardsFor(room).push(card)
    await rt.save()
    return structuredClone(card)
  }
  const updateRoom = async (room, input = {}, { agent = false, owner, sessionId } = {}) => {
    writeCheck()
    const card = cardsFor(room).find(item => item.id === input.id)
    if (!card) throw new Error('Task not found in this group')
    if (input.stage !== undefined && !STAGES.has(input.stage)) throw new Error('Unknown task stage')
    if (agent && input.workStatus === 'done') throw new Error('Only the authenticated human reviewer can approve a group task')
    if (input.phaseAction !== undefined && !Object.hasOwn(PHASE_TRANSITIONS, input.phaseAction)) throw new Error('Unknown task phase action')
    if (input.phaseEvidence !== undefined && input.phaseAction === undefined) throw new Error('Phase evidence requires an explicit task phase action')
    if (input.phaseAction !== undefined) {
      if (!agent) throw new Error('Task phase actions are available only to the current group Agent')
      if (card.automation?.workStatus === 'needs-acceptance') throw new Error('This delivery is awaiting human review')
      if (card.automation?.workStatus === 'done') throw new Error('A reviewed task is read-only to Agents')
      if (Object.keys(input).some(key => !['id', 'phaseAction', 'phaseEvidence'].includes(key))) throw new Error('A task phase action cannot be combined with other updates')
      const run = active.get(sessionId)
      if (!card.automation || !run?.persisted || run.turn !== rt.liveOf?.(sessionId)?.turn || run.cardId !== card.id || run.runId !== card.automation.runId) throw new Error('Start this exact task with task_board_start before advancing its phase')
      const evidence = typeof input.phaseEvidence === 'string' ? input.phaseEvidence.trim().slice(0, 500) : ''
      if (evidence.length < 8) throw new Error('A task phase action needs specific evidence')
      const transition = PHASE_TRANSITIONS[input.phaseAction]
      const currentIndex = TASK_STAGES.indexOf(card.stage)
      const targetIndex = TASK_STAGES.indexOf(transition.to)
      const alreadyRecorded = card.automation.phaseHistory?.some(item => item.action === input.phaseAction && item.to === card.stage)
      if (currentIndex > targetIndex || alreadyRecorded) return structuredClone(card)
      if (currentIndex < targetIndex && card.stage !== transition.from) throw new Error('Complete the preceding task phase before advancing from ' + card.stage)
      const at = now()
      const automation = card.automation
      automation.phase = input.phaseAction
      automation.phaseEvidence = evidence
      automation.phaseHistory = [...(automation.phaseHistory ?? []), {
        action: input.phaseAction, from: transition.from, to: transition.to, evidence, at,
      }].slice(-20)
      if (transition.workStatus) automation.workStatus = transition.workStatus
      automation.evidence = evidence
      automation.statusAt = at
      card.stage = currentIndex === targetIndex ? card.stage : transition.to
      card.updatedAt = at
      await rt.save()
      return structuredClone(card)
    }
    if (agent && card.automation?.workStatus === 'needs-acceptance') throw new Error('This delivery is awaiting human review')
    if (agent && card.automation?.workStatus === 'done') throw new Error('A reviewed task is read-only to Agents')
    if (agent && input.stage !== undefined) throw new Error('Agents must use an explicit task phase action to advance a card')
    if (!agent && input.stage === 'Done' && card.automation && card.automation.workStatus !== 'done') {
      throw new Error('Only the authenticated human reviewer can approve a group task')
    }
    if (!agent && card.automation?.workStatus === 'needs-acceptance' && card.automation.delivery?.version) throw new Error('This delivery can only be changed by reviewing its current evidence')
    if (!agent && input.stage === 'Awaiting acceptance') throw new Error('Only a structured Agent delivery can enter Awaiting acceptance')
    if (agent && input.stage === 'Awaiting acceptance' && input.workStatus !== 'needs-acceptance') {
      throw new Error('Only a structured delivery submission can enter Awaiting acceptance')
    }
    const changes = {}
    for (const key of ['title', 'description', 'owner', 'due']) {
      if (input[key] !== undefined) changes[key] = String(input[key])
    }
    if (changes.title !== undefined && !changes.title.trim()) throw new Error('Task title is required')
    const labels = labelsOf(input.labels)
    if (labels !== undefined) changes.labels = labels
    if (input.stage !== undefined) changes.stage = input.stage
    if (input.sessionId !== undefined) {
      const related = String(input.sessionId)
      if (related && related !== room.id && !Object.values(room.sessions ?? {}).includes(related)) throw new Error('Related session is not in this group')
      changes.sessionId = related
    }
    if (agent) {
      const status = input.workStatus
      const evidence = typeof input.evidence === 'string' ? input.evidence.trim().slice(0, 500) : ''
      const proofCallId = typeof input.proofCallId === 'string' ? input.proofCallId.trim().slice(0, 200) : ''
      if (input.delivery !== undefined && status !== 'needs-acceptance') throw new Error('Delivery evidence can only be submitted for human acceptance')
      if (status !== undefined && !AGENT_STATUSES.has(status)) throw new Error('Unknown Agent task status')
      if ((input.evidence !== undefined || input.proofCallId !== undefined) && status === undefined) throw new Error('Evidence must be attached to a structured task status')
      if (input.stage === 'Done') throw new Error('Only the authenticated human reviewer can approve a group task')
      if (status !== undefined) {
        if (!card.automation) throw new Error('Start this task with task_board_start before changing its Agent status')
        if (status === 'needs-acceptance' && card.stage !== 'Testing') throw new Error('Complete testing before submitting a group task for human acceptance')
        if (evidence.length < 8) throw new Error('Agent task status needs specific evidence')
        if (PROOF_STATUSES.has(status)) {
          const proof = status === 'failed' ? card.automation.lastFailure : card.automation.lastSuccess
          if (!proof || proof.callId !== proofCallId) throw new Error('Status ' + status + ' needs a matching real tool result call id')
          const run = active.get(sessionId)
          if (!sessionId || !run?.persisted || run.cardId !== card.id || run.turn !== rt.liveOf?.(sessionId)?.turn
            || proof.runId !== run.runId || proof.runId !== card.automation.runId) {
            throw new Error('Status ' + status + ' needs a matching work-tool result from this Agent run')
          }
        }
        const automation = { ...card.automation, workStatus: status, evidence, statusAt: now() }
        if (status === 'needs-acceptance') {
          if (!['In progress', 'Testing'].includes(automation.lastSuccess?.stage)) throw new Error('Delivery needs successful work evidence recorded after implementation began')
          const delivery = deliveryOf(input.delivery)
          if (automation.review) automation.reviewHistory = [...(automation.reviewHistory ?? []), automation.review].slice(-10)
          automation.review = null
          automation.delivery = {
            ...delivery,
            version: (Number.isSafeInteger(automation.delivery?.version) ? automation.delivery.version : 0) + 1,
            submittedAt: now(),
            submittedByBotId: owner?.botId,
            proofCallId,
          }
          changes.stage = 'Awaiting acceptance'
        }
        changes.automation = automation
      }
    }
    Object.assign(card, changes, { updatedAt: now() })
    await rt.save()
    if (agent && TERMINAL_STATUSES.has(input.workStatus)) clearCardActive(card.id)
    return structuredClone(card)
  }

  const clearCardActive = cardId => {
    for (const [sessionId, current] of active) {
      if (current.cardId === cardId) active.delete(sessionId)
    }
    for (const [key, call] of calls) if (call.cardId === cardId) calls.delete(key)
  }
  const taskStart = async (exec, input = {}) => {
    writeCheck()
    const { room, owner, sessionId, round } = roomFor(exec)
    const taskKey = canonical(input.taskKey ?? '')
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 160) : ''
    if (!taskKey || taskKey.length > 80) throw new Error('Task start needs a stable taskKey of 1 to 80 characters')
    if (!title) throw new Error('Task title is required')
    const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : ''
    const seq = Number(round.startSeq)
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('The active group round has no stable request sequence')
    const cards = cardsFor(room)
    // The dispatch record was written by the host before it sent the message.
    // Never treat prose, a pasted card id, or a same-group card as provenance.
    const senderId = rt.liveOf?.(sessionId)?.info?.askedBy
    const assignments = senderId ? cards.filter(card => {
      const a = card.automation
      const d = a?.delegation
      return d?.botId === owner.botId && (d.senderId ?? a.startedBy) === senderId && d.status !== 'failed'
        && a.references?.some(ref => ref.seq === seq && ref.taskKey === d.taskKey)
    }) : []
    if (assignments.length > 1) throw new Error('More than one linked task for this delivery; ask the sender to dispatch one at a time')
    if (assignments.length === 1) {
      const linked = assignments[0]
      if (linked.id !== cardId || linked.automation.delegation.taskKey !== taskKey
        || canonical(linked.title) !== canonical(title)) {
        throw new Error('This delivery must start its exact host-linked card, taskKey and title')
      }
    }
    const ref = { seq, taskKey }
    const byRef = cards.find(card => card.automation?.references?.some(item => item.seq === seq && item.taskKey === taskKey))
    let card = byRef
    if (card && cardId && card.id !== cardId) throw new Error('This taskKey already refers to another card in the current group request')
    if (card && canonical(card.title) !== canonical(title)) throw new Error('This taskKey is already used for a different task in the current group request')
    if (!card && cardId) {
      card = cards.find(item => item.id === cardId)
      if (!card) throw new Error('Task not found in this group')
      if (card.stage === 'Done' || card.automation?.workStatus === 'done') throw new Error('A completed task cannot be resumed')
    }
    if (card && canonical(card.title) !== canonical(title)) throw new Error('The task title does not match this card')
    if (card?.automation?.workStatus === 'done') return structuredClone(card)
    const previous = active.get(sessionId)
    const turn = rt.liveOf?.(sessionId)?.turn
    if (previous && previous.turn === turn && card?.id !== previous.cardId) {
      if (!cardId || card?.id !== cardId || input.switchFromCardId !== previous.cardId) {
        throw new Error('Finish the current card, or explicitly switch to an existing card with switchFromCardId and cardId')
      }
      const responsible = card.automation?.responsibleBotId
      if (responsible ? responsible !== owner.botId
        : card.owner && canonical(card.owner) !== canonical(rt.botOf?.(owner.botId)?.name ?? '')) {
        throw new Error('Switch only to an unowned card or one assigned to this Agent')
      }
      if ([...active].some(([id, run]) => id !== sessionId && run.cardId === card.id && run.runId === card.automation?.runId)) {
        throw new Error('The destination card still has another active Agent run')
      }
      if (!previous.persisted || [...calls.values()].some(call => call.runId === previous.runId)) {
        throw new Error('Wait for the tool calls on the current card to finish before switching')
      }
    }
    if (card) {
      const automation = card.automation ?? { references: [], workStatus: 'claimed', lastSuccess: null, lastFailure: null }
      const legacyNeedsAcceptance = automation.workStatus === 'needs-acceptance' && !automation.delivery?.version
      if (automation.workStatus === 'needs-acceptance' && !legacyNeedsAcceptance) throw new Error('This delivery is awaiting human review')
      const previousRun = active.get(sessionId)
      const sameRun = previousRun?.cardId === card.id && previousRun.seq === seq && previousRun.turn === turn
      const references = automation.references ?? []
      if (!references.some(item => item.seq === seq && item.taskKey === taskKey)) references.push(ref)
      automation.references = references.slice(-100)
      automation.startedBy = owner.botId
      if (legacyNeedsAcceptance || ['blocked', 'failed', 'returned'].includes(automation.workStatus)) {
        if (legacyNeedsAcceptance && automation.evidence) automation.legacyEvidence = automation.evidence
        automation.workStatus = 'claimed'
        automation.evidence = ''
      }
      automation.statusAt = now()
      automation.responsibleBotId = owner.botId
      if (!automation.runId || !sameRun) automation.runId = randomUUID()
      card.automation = automation
      card.owner = rt.botOf?.(owner.botId)?.name ?? card.owner
    } else {
      const timestamp = now()
      card = {
        id: randomUUID(), title, description: String(input.description ?? ''),
        owner: String(input.owner ?? rt.botOf?.(owner.botId)?.name ?? ''),
        labels: labelsOf(input.labels) ?? [], due: '', stage: 'Input list', sessionId: '',
        createdAt: timestamp, updatedAt: timestamp,
        automation: {
          workStatus: 'claimed', startedBy: owner.botId, responsibleBotId: owner.botId, references: [ref],
          requiresReview: true, evidence: '', lastSuccess: null, lastFailure: null, statusAt: timestamp, runId: randomUUID(),
        },
      }
      cards.push(card)
    }
    const activeRun = { roomId: room.id, cardId: card.id, seq, turn, runId: card.automation.runId, persisted: false }
    active.set(sessionId, activeRun)
    try { await rt.save() } catch (error) {
      if (active.get(sessionId) === activeRun) active.delete(sessionId)
      throw error
    }
    activeRun.persisted = true
    return structuredClone(card)
  }

  const prepareDelegation = async (exec, input, targetBotId) => {
    writeCheck()
    const { room, owner, sessionId, round } = roomFor(exec)
    if (rt.live && (currentRound(room.id, owner.botId)?.startSeq !== round.startSeq
      || rt.roomWaiters?.get(rt.liveOf?.(sessionId)?.info?.exchangeId)?.sessionId !== sessionId)) {
      throw new Error('Structured delegation requires the current scheduled group round; ask the group to open a new round')
    }
    if (!room.members.includes(targetBotId)) throw new Error('The delegated Bot must be a member of this group')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['taskKey', 'title', 'description'].includes(key))) {
      throw new Error('A group task delegation needs taskKey, title and optional description')
    }
    const taskKey = canonical(input.taskKey ?? '')
    const title = stripControls(input.title ?? '').trim().slice(0, 160)
    const description = stripControls(input.description ?? '').trim().slice(0, 4000)
    if (!taskKey || taskKey.length > 80) throw new Error('Task delegation needs a stable taskKey of 1 to 80 characters')
    if (!title) throw new Error('Task delegation needs a title')
    const seq = Number(round.startSeq)
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('The active group round has no stable request sequence')
    const cards = cardsFor(room)
    const card = cards.find(item => item.automation?.references?.some(ref => ref.seq === seq && ref.taskKey === taskKey))
    // A group round schedules one recipient turn for a sender. Do not attach
    // two independent tasks to it or let the recipient choose the wrong card.
    if (cards.some(item => {
      const a = item.automation
      const d = a?.delegation
      return item !== card && d?.botId === targetBotId && (d.senderId ?? a.startedBy) === owner.botId && d.status !== 'failed'
        && a.references?.some(ref => ref.seq === seq && ref.taskKey === d.taskKey)
    })) throw new Error('This recipient already has a linked assignment from you in this round; send the next assignment in a new round')
    if (card) {
      if (canonical(card.title) !== canonical(title)) throw new Error('This taskKey is already used for a different task in the current group request')
      const delegation = card.automation?.delegation
      if (!delegation || delegation.taskKey !== taskKey) throw new Error('This taskKey is already linked to a task started directly')
      if ((delegation.senderId ?? card.automation.startedBy) !== owner.botId) throw new Error('This taskKey was dispatched by a different group member')
      if (delegation.botId !== targetBotId) throw new Error('This taskKey is already delegated to another Bot in this group request')
      if (delegation.status === 'sent') return { card: structuredClone(card), alreadySent: true }
      if (delegation.status === 'sending') throw new Error('This group task dispatch has an unknown outcome; check the group before retrying')
      if (delegation.status !== 'failed') throw new Error('This group task cannot be dispatched in its current state')
      delegation.status = 'sending'
      delegation.updatedAt = now()
      delete delegation.error
    } else {
      const timestamp = now()
      const bot = rt.botOf?.(targetBotId)
      const newCard = {
        id: randomUUID(), title, description,
        owner: bot?.name ?? '', labels: [], due: '', stage: 'Input list', sessionId: '',
        createdAt: timestamp, updatedAt: timestamp,
        automation: {
          workStatus: 'claimed', startedBy: owner.botId, responsibleBotId: targetBotId,
          references: [{ seq, taskKey }], requiresReview: true, evidence: '',
          lastSuccess: null, lastFailure: null, statusAt: timestamp,
          delegation: { botId: targetBotId, senderId: owner.botId, taskKey, status: 'sending', updatedAt: timestamp },
        },
      }
      cards.push(newCard)
      await rt.save()
      return { card: structuredClone(newCard), alreadySent: false }
    }
    card.updatedAt = now()
    await rt.save()
    return { card: structuredClone(card), alreadySent: false }
  }

  const finishDelegation = async (exec, cardId, targetBotId, error) => {
    writeCheck()
    const { room } = roomFor(exec)
    const card = cardsFor(room).find(item => item.id === cardId)
    const delegation = card?.automation?.delegation
    if (!delegation || delegation.botId !== targetBotId || delegation.status !== 'sending') {
      throw new Error('This group task dispatch changed before it could be recorded')
    }
    delegation.status = error ? 'failed' : 'sent'
    delegation.updatedAt = now()
    if (error) delegation.error = safeError(error)
    else delete delegation.error
    card.updatedAt = now()
    await rt.save()
    return structuredClone(card)
  }

  const activeCard = sessionId => {
    const task = active.get(sessionId)
    if (!task) return undefined
    return cardsFor(browserRoom(task.roomId)).find(card => card.id === task.cardId && card.automation)
  }
  const noteToolCall = (sessionId, callId, name) => {
    if (typeof callId !== 'string' || !callId || typeof name !== 'string' || TRACKED_TOOLS.has(name) || name === 'run_code') return
    const card = activeCard(sessionId)
    const task = active.get(sessionId)
    if (!card || !task || !['claimed', 'in_progress'].includes(card.automation.workStatus)) return
    calls.set(liveKey(sessionId, callId), { cardId: card.id, roomId: task.roomId, tool: name, runId: task.runId, stage: card.stage })
  }
  const noteToolResult = async (sessionId, callId, name, isError) => {
    const key = liveKey(sessionId, String(callId ?? ''))
    const pending = calls.get(key)
    calls.delete(key)
    if (!pending) return
    const card = cardsFor(browserRoom(pending.roomId)).find(item => item.id === pending.cardId)
    if (!card?.automation || TERMINAL_STATUSES.has(card.automation.workStatus) || pending.runId !== card.automation.runId) return
    const proof = { callId: String(callId), tool: name || pending.tool, at: now(), runId: pending.runId, stage: pending.stage }
    if (isError) {
      card.automation.lastFailure = proof
    } else {
      // The first successful work call on an explicitly claimed card confirms
      // that work started, not that analysis finished or implementation began.
      if (card.stage === 'Input list' && card.automation.workStatus === 'claimed') {
        const at = proof.at
        const evidence = 'The host observed the first successful work tool call on this claimed task.'
        card.stage = 'Analysis'
        card.automation.phase = 'analysis-started'
        card.automation.phaseEvidence = evidence
        card.automation.phaseHistory = [...(card.automation.phaseHistory ?? []), { action: 'analysis-started', from: 'Input list', to: 'Analysis', evidence, at }].slice(-20)
        card.automation.evidence = evidence
        card.automation.statusAt = at
      }
      card.automation.lastSuccess = proof
    }
    card.updatedAt = now()
    await rt.save()
  }
  const turnEnd = async (sessionId, reason, switched = false) => {
    const task = active.get(sessionId)
    active.delete(sessionId)
    for (const [key] of calls) if (key.startsWith(sessionId + '\u0000')) calls.delete(key)
    if (!task || switched || reason?.kind !== 'error') return
    const card = cardsFor(browserRoom(task.roomId)).find(item => item.id === task.cardId)
    if (!card?.automation || card.automation.workStatus === 'done') return
    const code = typeof reason.error?.code === 'string' ? reason.error.code.slice(0, 80) : 'UNKNOWN'
    const status = typeof reason.error?.status === 'number' ? ' ' + reason.error.status : ''
    card.automation.workStatus = 'failed'
    card.automation.evidence = 'The group Agent turn ended with an error (' + code + status + ').'
    card.automation.statusAt = now()
    card.updatedAt = now()
    await rt.save()
  }
  const contextForRoom = roomId => {
    const room = browserRoom(roomId)
    return cardsFor(room).filter(card => card.stage !== 'Done' && card.automation?.workStatus !== 'done')
      .slice(-12).map(card => structuredClone(card))
  }
  const reviewCard = async (room, input, { retry = false } = {}) => {
    writeCheck()
    const reviewer = 'Authenticated DSH operator'
    const request = retry ? retryInput(input) : reviewInput(input)
    const card = cardsFor(room).find(item => item.id === request.id)
    if (!card) throw new Error('Task not found in this group')
    const automation = card.automation
    const delivery = automation?.delivery
    if (!retry) {
      if (automation?.workStatus !== 'needs-acceptance' || card.stage !== 'Awaiting acceptance' || delivery?.version !== request.version) {
        throw new Error('This delivery changed; refresh the board before reviewing')
      }
      const sessionId = room.sessions?.[delivery.submittedByBotId]
      if (sessionId && rt.liveOf?.(sessionId)?.turn !== undefined) throw new Error('The Agent is still finishing this turn; try again when it stops')
      if (request.decision === 'return') {
        if (!delivery.submittedByBotId || !room.members.includes(delivery.submittedByBotId) || !rt.botOf?.(delivery.submittedByBotId)) {
          throw new Error('The original Agent is no longer in this group; the task was not returned')
        }
        if (typeof rt.dispatchTaskReturn !== 'function') throw new Error('The group task handoff is unavailable; the task was not returned')
      }
      const at = now()
      automation.review = {
        version: request.version, decision: request.decision, note: request.note, at,
        reviewer, dispatchStatus: request.decision === 'return' ? 'pending' : 'not-required',
      }
      if (request.decision === 'approve') {
        automation.workStatus = 'done'
        card.stage = 'Done'
      } else {
        automation.workStatus = 'returned'
        automation.evidence = 'Returned for changes: ' + request.note
        card.stage = 'In progress'
      }
      automation.statusAt = at
      card.updatedAt = at
      await rt.save()
    } else {
      if (automation?.workStatus !== 'returned' || automation.review?.decision !== 'return'
        || automation.review.version !== request.version || automation.review.dispatchStatus !== 'failed') {
        throw new Error('This return cannot be retried; refresh the board')
      }
      if (!delivery?.submittedByBotId || !room.members.includes(delivery.submittedByBotId) || !rt.botOf?.(delivery.submittedByBotId)) {
        throw new Error('The original Agent is no longer in this group; retry was not sent')
      }
      automation.review.dispatchStatus = 'pending'
      delete automation.review.dispatchError
      automation.review.reviewer = reviewer
      automation.statusAt = now()
      card.updatedAt = now()
      await rt.save()
    }
    if (request.decision === 'approve') return structuredClone(card)
    if (automation.review.dispatchStatus === 'pending') {
      try {
        const result = await rt.dispatchTaskReturn({
          roomId: room.id, botId: delivery.submittedByBotId, cardId: card.id,
          version: request.version, title: card.title, note: request.note || automation.review.note,
        })
        automation.review.dispatchStatus = result?.status === 'unknown' ? 'unknown' : 'queued'
        if (result?.error) automation.review.dispatchError = safeError(result.error)
      } catch (error) {
        automation.review.dispatchStatus = 'failed'
        automation.review.dispatchError = safeError(error)
      }
      automation.statusAt = now()
      card.updatedAt = now()
      await rt.save()
    }
    return structuredClone(card)
  }
  const service = {
    list: async exec => listRoom(roomFor(exec).room),
    create: async (exec, input) => createRoom(roomFor(exec).room, input, { agent: true }),
    update: async (exec, input) => {
      const { room, owner, sessionId } = roomFor(exec)
      return updateRoom(room, input, { agent: true, owner, sessionId })
    },
    start: taskStart,
    prepareDelegation,
    finishDelegation,
    listForBrowser: async roomId => listRoom(browserRoom(roomId)),
    createForBrowser: async (roomId, input) => createRoom(browserRoom(roomId), input),
    hasActiveRun(sessionId) {
      const run = active.get(sessionId)
      const entry = rt.liveOf?.(sessionId)
      const card = run && activeCard(sessionId)
      return Boolean(run?.persisted && entry?.turn !== undefined && entry.turn === run.turn
        && card?.automation?.runId === run.runId
        && ['claimed', 'in_progress'].includes(card.automation.workStatus))
    },
    contextForRoom, noteToolCall, noteToolResult, turnEnd,
  }
  browserReviewers.set(rt, Object.freeze({
    reviewForBrowser: async (roomId, input) => reviewCard(browserRoom(roomId), input),
    retryReviewForBrowser: async (roomId, input) => reviewCard(browserRoom(roomId), input, { retry: true }),
  }))
  rt.taskBoard = service
  return service
}
