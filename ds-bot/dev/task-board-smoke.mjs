// Exercise automatic group task tracking through the linked DSH plugin with the mock LLM.
// Run against a fresh dev/bench.sh profile, or this worktree's isolated test profile:
//   node dev/task-board-smoke.mjs <bench-name> <web-port>
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [name, port] = process.argv.slice(2)
if (!name || !port) throw new Error('usage: node dev/task-board-smoke.mjs <bench-name> <web-port>')
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const HOME = join(ROOT, `.dsh-test-${name}`)
const BASE = `http://127.0.0.1:${port}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const lines = path => {
  try { return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) }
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
  let calls = lines(join(HOME, 'mock.jsonl')).length
  let quietSince = Date.now()
  while (Date.now() < deadline) {
    await sleep(300)
    const { activity = {} } = await api('state')
    const next = lines(join(HOME, 'mock.jsonl')).length
    if (next !== calls || Object.keys(activity).length > 0) {
      calls = next
      quietSince = Date.now()
    } else if (Date.now() - quietSince > 1_500) return
  }
  throw new Error('the isolated DSH group did not go quiet')
}

const state = JSON.parse(readFileSync(join(HOME, 'bot', 'state.json'), 'utf8'))
const chief = Object.values(state.bots).find(bot => bot.name === 'Chief')
const writer = Object.values(state.bots).find(bot => bot.name === 'Writer')
if (!chief || !writer) throw new Error('isolated DSH profile needs synthetic Chief and Writer Bots')
const room = await api('create-room', { name: `Automatic task board probe ${Date.now()}`, members: [chief.id, writer.id], admin: chief.id })

await api('send', { sessionId: room.id, text: 'Hi, how is everyone today?' })
await waitQuiet()
const afterGreeting = await api('task-board-list', { roomId: room.id })
if (afterGreeting.length !== 0) throw new Error(`ordinary greeting created ${afterGreeting.length} cards`)

await api('send', { sessionId: room.id, text: 'Please inspect the README setup instructions and list the commands mentioned.' })
await waitQuiet()
const cards = await api('task-board-list', { roomId: room.id })
const groupCalls = lines(join(HOME, 'mock.jsonl')).filter(row => row.session && row.toolNames?.includes('task_board_start'))
const card = cards.find(item => item.title === 'Review README setup instructions')
if (!card || card.automation?.workStatus !== 'done' || card.stage !== 'Done' || card.automation?.lastSuccess?.tool !== 'read') {
  throw new Error(`expected one completed card based on a successful DSH read call; got ${JSON.stringify(cards)}`)
}
console.log(JSON.stringify({ greetingCards: afterGreeting.length, card: { title: card.title, stage: card.stage, workStatus: card.automation.workStatus, provenTool: card.automation.lastSuccess.tool }, taskStartVisibleToGroup: groupCalls.length > 0 }))
