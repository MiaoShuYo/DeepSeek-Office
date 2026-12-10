import { randomUUID } from 'node:crypto'
import { TEAM_TOOLS } from './constants.js'

export const TASK_STAGES = ['Input list', 'Analysis', 'Backlog', 'In progress', 'Testing', 'Ready to release', 'Done']
export const TASK_WORK_STATUSES = ['claimed', 'in_progress', 'blocked', 'failed', 'needs-acceptance', 'done']
const STAGES = new Set(TASK_STAGES)
const AGENT_STATUSES = new Set(['blocked', 'failed', 'needs-acceptance', 'done'])
const PROOF_STATUSES = new Set(['failed', 'needs-acceptance', 'done'])
const TERMINAL_STATUSES = new Set(['blocked', 'failed', 'needs-acceptance', 'done'])
const TRACKED_TOOLS = new Set(TEAM_TOOLS)
const labelsOf = labels => {
  if (labels === undefined) return undefined
  if (Array.isArray(labels)) return labels.map(String).map(s => s.trim()).filter(Boolean)
  if (typeof labels === 'string') return labels.split(',').map(s => s.trim()).filter(Boolean)
  throw new Error('Labels must be a comma-separated string or an array')
}
const canonical = value => String(value).normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
const now = () => new Date().toISOString()
const liveKey = (sessionId, callId) => sessionId + '\u0000' + callId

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
    const round = currentRound(room.id, owner.botId)
    if (!round) throw new Error('Task board tools are available only during your turn in this group')
    return { room, owner, sessionId, round }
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
  const createRoom = async (room, input = {}) => {
    writeCheck()
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('Task title is required')
    const stage = input.stage ?? TASK_STAGES[0]
    if (!STAGES.has(stage)) throw new Error('Unknown task stage')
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
  const updateRoom = async (room, input = {}, { agent = false } = {}) => {
    writeCheck()
    const card = cardsFor(room).find(item => item.id === input.id)
    if (!card) throw new Error('Task not found in this group')
    if (input.stage !== undefined && !STAGES.has(input.stage)) throw new Error('Unknown task stage')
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
      if (status !== undefined && !AGENT_STATUSES.has(status)) throw new Error('Unknown Agent task status')
      if ((input.evidence !== undefined || input.proofCallId !== undefined) && status === undefined) throw new Error('Evidence must be attached to a structured task status')
      if (input.stage === 'Done' && status !== 'done') throw new Error('Agents need a verified done status to move a card to Done')
      if (status !== undefined) {
        if (!card.automation) throw new Error('Start this task with task_board_start before changing its Agent status')
        if (evidence.length < 8) throw new Error('Agent task status needs specific evidence')
        if (PROOF_STATUSES.has(status)) {
          const proof = status === 'failed' ? card.automation.lastFailure : card.automation.lastSuccess
          if (!proof || proof.callId !== proofCallId) throw new Error('Status ' + status + ' needs a matching real tool result call id')
        }
        if (status === 'done') changes.stage = 'Done'
        changes.automation = { ...card.automation, workStatus: status, evidence, statusAt: now() }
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
    if (card?.automation?.workStatus === 'done') return structuredClone(card)
    const previous = active.get(sessionId)
    const turn = rt.liveOf?.(sessionId)?.turn
    if (previous && previous.turn === turn && card?.id !== previous.cardId) {
      throw new Error('Finish or hand off the current card before starting another task in this Agent turn')
    }
    if (card) {
      const automation = card.automation ?? { references: [], workStatus: 'claimed' }
      const references = automation.references ?? []
      if (!references.some(item => item.seq === seq && item.taskKey === taskKey)) references.push(ref)
      automation.references = references.slice(-100)
      automation.startedBy = owner.botId
      if (['blocked', 'failed', 'needs-acceptance'].includes(automation.workStatus)) {
        automation.workStatus = 'claimed'
        automation.evidence = ''
      }
      automation.statusAt = now()
      card.automation = automation
    } else {
      const timestamp = now()
      card = {
        id: randomUUID(), title, description: String(input.description ?? ''),
        owner: String(input.owner ?? rt.botOf?.(owner.botId)?.name ?? ''),
        labels: labelsOf(input.labels) ?? [], due: '', stage: 'Analysis', sessionId: '',
        createdAt: timestamp, updatedAt: timestamp,
        automation: {
          workStatus: 'claimed', startedBy: owner.botId, references: [ref],
          evidence: '', lastSuccess: null, lastFailure: null, statusAt: timestamp,
        },
      }
      cards.push(card)
    }
    active.set(sessionId, { roomId: room.id, cardId: card.id, seq, turn })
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
    calls.set(liveKey(sessionId, callId), { cardId: card.id, roomId: task.roomId, tool: name })
  }
  const noteToolResult = async (sessionId, callId, name, isError) => {
    const key = liveKey(sessionId, String(callId ?? ''))
    const pending = calls.get(key)
    calls.delete(key)
    if (!pending) return
    const card = cardsFor(browserRoom(pending.roomId)).find(item => item.id === pending.cardId)
    if (!card?.automation || TERMINAL_STATUSES.has(card.automation.workStatus)) return
    const proof = { callId: String(callId), tool: name || pending.tool, at: now() }
    if (isError) {
      card.automation.lastFailure = proof
    } else {
      card.automation.lastSuccess = proof
      card.automation.workStatus = 'in_progress'
      card.automation.evidence = 'Successful DSH tool call: ' + proof.tool
      if (card.stage !== 'Done') card.stage = 'In progress'
    }
    card.automation.statusAt = now()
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
  const service = {
    list: async exec => listRoom(roomFor(exec).room),
    create: async (exec, input) => createRoom(roomFor(exec).room, input),
    update: async (exec, input) => updateRoom(roomFor(exec).room, input, { agent: true }),
    start: taskStart,
    listForBrowser: async roomId => listRoom(browserRoom(roomId)),
    createForBrowser: async (roomId, input) => createRoom(browserRoom(roomId), input),
    updateForBrowser: async (roomId, input) => updateRoom(browserRoom(roomId), input),
    contextForRoom, noteToolCall, noteToolResult, turnEnd,
  }
  rt.taskBoard = service
  return service
}