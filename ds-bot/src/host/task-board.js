// Team-scoped task board storage and authorization helpers.
import { randomUUID } from 'node:crypto'

export const TASK_STAGES = ['Input list', 'Analysis', 'Backlog', 'In progress', 'Testing', 'Ready to release', 'Done']
const STAGES = new Set(TASK_STAGES)
const labelsOf = labels => {
  if (labels === undefined) return undefined
  if (Array.isArray(labels)) return labels.map(String).map(s => s.trim()).filter(Boolean)
  if (typeof labels === 'string') return labels.split(',').map(s => s.trim()).filter(Boolean)
  throw new Error('Labels must be a comma-separated string or an array')
}

export function installTaskBoard(rt) {
  rt.state.taskBoards ??= {}
  const roomFor = exec => {
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string') throw new Error('Task board requires a group Session')
    const owner = rt.groupOwners.get(sessionId)
    const room = owner && rt.roomOf(owner.roomId)
    if (!room || !room.members.includes(owner.botId)) throw new Error('Task board is available only to an authorized group member')
    return room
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
  const createRoom = async (room, input = {}) => {
    writeCheck()
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('Task title is required')
    const stage = input.stage ?? TASK_STAGES[0]
    if (!STAGES.has(stage)) throw new Error('Unknown task stage')
    const labels = labelsOf(input.labels) ?? []
    const sessionId = String(input.sessionId ?? '')
    if (sessionId && sessionId !== room.id && !Object.values(room.sessions ?? {}).includes(sessionId)) throw new Error('Related session is not in this group')
    const card = { id: randomUUID(), title: input.title.trim(), description: String(input.description ?? ''), owner: String(input.owner ?? ''), labels, due: String(input.due ?? ''), stage, sessionId, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    cardsFor(room).push(card)
    await rt.save()
    return structuredClone(card)
  }
  const updateRoom = async (room, input = {}) => {
    writeCheck()
    const card = cardsFor(room).find(item => item.id === input.id)
    if (!card) throw new Error('Task not found in this group')
    if (input.stage !== undefined && !STAGES.has(input.stage)) throw new Error('Unknown task stage')
    const labels = labelsOf(input.labels)
    // Validate all fields before mutating the stored card.
    const changes = {}
    for (const key of ['title', 'description', 'owner', 'due']) {
      if (input[key] !== undefined) changes[key] = String(input[key])
    }
    if (changes.title !== undefined && !changes.title.trim()) throw new Error('Task title is required')
    if (labels !== undefined) changes.labels = labels
    if (input.stage !== undefined) changes.stage = input.stage
    if (input.sessionId !== undefined) {
      const sessionId = String(input.sessionId)
      if (sessionId && sessionId !== room.id && !Object.values(room.sessions ?? {}).includes(sessionId)) throw new Error('Related session is not in this group')
      changes.sessionId = sessionId
    }
    Object.assign(card, changes, { updatedAt: new Date().toISOString() })
    await rt.save()
    return structuredClone(card)
  }
  const browserRoom = roomId => {
    if (typeof roomId !== 'string' || !roomId) throw new Error('A group id is required')
    const room = rt.roomOf(roomId)
    if (!room) throw new Error('Unknown group')
    return room
  }
  return {
    list: async exec => listRoom(roomFor(exec)),
    create: async (exec, input) => createRoom(roomFor(exec), input),
    update: async (exec, input) => updateRoom(roomFor(exec), input),
    listForBrowser: async roomId => listRoom(browserRoom(roomId)),
    createForBrowser: async (roomId, input) => createRoom(browserRoom(roomId), input),
    updateForBrowser: async (roomId, input) => updateRoom(browserRoom(roomId), input),
  }
}
