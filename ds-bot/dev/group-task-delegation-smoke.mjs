// Exercise a concrete group assignment that the lead dispatches with message_bot's
// structured task field. The deterministic mock acts as Chief and Writer; no real
// model is called. Run against a fresh isolated dev/bench.sh profile:
//   node dev/group-task-delegation-smoke.mjs <bench-name> <web-port>
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [name, port] = process.argv.slice(2)
if (!name || !port) throw new Error('usage: node dev/group-task-delegation-smoke.mjs <bench-name> <web-port>')
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const HOME = process.env.DSH_TEST_HOME ?? join(ROOT, `.dsh-test-${name}`)
const BASE = `http://127.0.0.1:${port}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const mockLog = () => {
  try { return readFileSync(join(HOME, 'mock.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

const webLog = readFileSync(join(HOME, 'web.log'), 'utf8')
const loginUrl = webLog.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/\\?token=[^\\s]+`))?.[0]
if (!loginUrl) throw new Error('isolated web.log has no DSH login URL')
const login = await fetch(loginUrl, { redirect: 'manual' })
const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
if (!cookie) throw new Error(`isolated login failed with HTTP ${login.status}`)

async function api(endpoint, payload = {}) {
  const response = await fetch(`${BASE}/api/bot`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ endpoint, payload }),
  })
  const result = await response.json()
  if (!result.ok) throw new Error(`${endpoint}: ${result.error?.message ?? JSON.stringify(result)}`)
  return result.value
}

async function waitQuiet() {
  const deadline = Date.now() + 90_000
  let calls = mockLog().length
  let quietSince = Date.now()
  while (Date.now() < deadline) {
    await sleep(300)
    const { activity = {} } = await api('state')
    const next = mockLog().length
    if (next !== calls || Object.keys(activity).length > 0) {
      calls = next
      quietSince = Date.now()
    } else if (Date.now() - quietSince > 1_500) return
  }
  throw new Error('the isolated DSH group did not go quiet')
}

let state = await api('state')
if (!state.bots.some(bot => bot.name === 'Writer')) await api('create-bot', { name: 'Writer', role: 'Writer', instructions: 'Handle assigned documentation checks.' })
state = await api('state')
const chief = state.bots.find(bot => bot.id === state.mainBotId)
const writer = state.bots.find(bot => bot.name === 'Writer')
assert.ok(chief, 'the isolated team has a Main Bot')
assert.ok(writer, 'the isolated team has a synthetic Writer Bot')

const room = await api('create-room', { name: `Delegation board smoke ${Date.now()}`, members: [chief.id, writer.id], admin: chief.id })
await api('send', { sessionId: room.id, text: 'Hi, how is everyone today?' })
await waitQuiet()
assert.deepEqual(await api('task-board-list', { roomId: room.id }), [], 'ordinary group chat stays off the task board')

await api('send', { sessionId: room.id, text: 'MOCK: assign README check to Writer' })
await waitQuiet()
const cards = await api('task-board-list', { roomId: room.id })
assert.equal(cards.length, 1, 'one explicit group assignment creates one card')
const card = cards[0]
assert.equal(card.title, 'Check README setup commands')
assert.equal(card.owner, 'Writer')
assert.equal(card.automation?.responsibleBotId, writer.id)
assert.equal(card.automation?.delegation?.botId, writer.id)
assert.equal(card.automation?.delegation?.status, 'sent')
assert.ok(card.automation?.references?.some(ref => ref.taskKey === 'smoke-readme-setup'))
assert.notEqual(card.stage, 'Done', 'the mock Agent cannot bypass human acceptance')

const calls = mockLog()
const delegated = calls.flatMap(call => call.out ?? []).find(block => block.type === 'tool_use'
  && block.name === 'message_bot' && block.input?.task?.taskKey === 'smoke-readme-setup')
assert.ok(delegated, 'the group lead used message_bot with the structured task descriptor')
const persisted = JSON.parse(readFileSync(join(HOME, 'bot', 'state.json'), 'utf8'))
const storedRoom = persisted.rooms[room.id]
const writerGroupSession = storedRoom?.sessions?.[writer.id]
assert.ok(writerGroupSession, 'the delegated member received a group Session')
assert.ok(calls.some(call => call.session === writerGroupSession && call.out?.some(block => block.type === 'tool_use'
  && block.name === 'task_board_start' && block.input?.taskKey === 'smoke-readme-setup' && block.input?.cardId === card.id)),
  'the receiving Agent resumed the host-linked card in its group Session')

console.log(JSON.stringify({
  ordinaryChatCards: 0,
  delegatedCards: cards.length,
  title: card.title,
  owner: card.owner,
  taskKey: card.automation.references.find(ref => ref.taskKey === 'smoke-readme-setup').taskKey,
  stage: card.stage,
  leadUsedStructuredTask: true,
  receiverResumedInGroupSession: true,
}))
