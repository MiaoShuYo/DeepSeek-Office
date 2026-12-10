import { createElement as h, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from './i18n.js'
import { currentPart } from './text.js'
import { call } from './api.js'

export const TASK_STAGES = ['Input list', 'Analysis', 'Backlog', 'In progress', 'Testing', 'Ready to release', 'Done']
export const GROUP_TASK_STAGES = [...TASK_STAGES.slice(0, 5), 'Awaiting acceptance', ...TASK_STAGES.slice(5)]
export const TASK_BOARD_POLL_MS = 2000
const WORK_STATUS_LABELS = { claimed: 'Agent picked up', in_progress: 'Agent is working', blocked: 'Blocked', failed: 'Failed', 'needs-acceptance': 'Needs acceptance', returned: 'Returned for changes', done: 'Completed' }

const teamKey = roster => [...(roster.bots ?? []).map(bot => bot.id), ...(roster.rooms ?? []).map(room => room.id)].sort().join('|') || 'empty'
const storageKey = roster => 'deepseek-office:task-board:' + encodeURIComponent(teamKey(roster))
const readCards = key => {
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && typeof row.id === 'string' && typeof row.title === 'string' && TASK_STAGES.includes(row.stage)) : []
  } catch { return [] }
}
const safeArtifactHref = value => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch { return null }
}

function TaskEditor({ card, sessions, stages, onSave, onClose }) {
  const [draft, setDraft] = useState(() => ({ title: '', description: '', owner: '', due: '', sessionId: '', stage: stages[0], ...card, labels: Array.isArray(card?.labels) ? card.labels.join(', ') : (card?.labels ?? '') }))
  const field = (name, label, props = {}) => h('label', { className: 'bt-task-field' }, label, h('input', { ...props, value: draft[name] ?? '', onChange: event => setDraft(value => ({ ...value, [name]: event.target.value })) }))
  const dialog = h('div', { className: 'bt-task-backdrop', onMouseDown: event => { if (event.target === event.currentTarget) onClose() } },
    h('form', { className: 'bt-task-editor', onSubmit: event => { event.preventDefault(); if (draft.title.trim()) onSave({ ...draft, title: draft.title.trim(), id: card?.id ?? crypto.randomUUID() }) } },
      h('h2', null, card ? t('Edit task') : t('New task')),
      field('title', t('Title'), { required: true, autoFocus: true, maxLength: 160 }),
      h('label', { className: 'bt-task-field' }, t('Description'), h('textarea', { rows: 4, value: draft.description, onChange: event => setDraft(value => ({ ...value, description: event.target.value })) })),
      field('owner', t('Owner'), { placeholder: t('Name') }),
      field('labels', t('Labels'), { placeholder: t('Comma separated') }),
      field('due', t('Due date'), { type: 'date' }),
      h('label', { className: 'bt-task-field' }, t('Related session'), h('select', { value: draft.sessionId, onChange: event => setDraft(value => ({ ...value, sessionId: event.target.value })) },
        h('option', { value: '' }, t('None')), sessions.map(session => h('option', { key: session.id, value: session.id }, session.title || session.id)))),
      h('label', { className: 'bt-task-field' }, t('Stage'), h('select', { value: draft.stage, onChange: event => setDraft(value => ({ ...value, stage: event.target.value })) }, stages.map(stage => h('option', { key: stage }, t(stage)))),
      h('div', { className: 'bt-task-actions' }, h('button', { type: 'button', onClick: onClose }, t('Cancel')), h('button', { type: 'submit', className: 'bt-task-primary' }, t('Save task'))))))
  return createPortal(dialog, document.body)
}

function DeliveryEvidence({ delivery }) {
  if (!delivery) return null
  const list = (label, items, renderItem = value => value) => items?.length ? h('div', null,
    h('strong', null, t(label)),
    h('ul', null, items.map((value, index) => h('li', { key: label + '-' + index }, renderItem(value))))) : null
  return h('section', { className: 'bt-task-evidence' },
    h('strong', null, t('Delivery evidence')),
    list('Changed files', delivery.files),
    list('Test results', delivery.tests),
    list('Artifacts', delivery.artifacts, value => {
      const href = safeArtifactHref(value)
      return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, value) : value
    }))
}

export function TaskBoard({ roster, sessions, onClose, onOpenSession, roomId }) {
  const key = storageKey(roster)
  const stages = roomId ? GROUP_TASK_STAGES : TASK_STAGES
  const [cards, setCards] = useState(() => roomId ? [] : readCards(key))
  const [editing, setEditing] = useState(null)
  const [reviewing, setReviewing] = useState(null)
  const [loadState, setLoadState] = useState(roomId ? 'loading' : 'ready')
  const [error, setError] = useState('')
  useEffect(() => { if (!roomId) try { localStorage.setItem(key, JSON.stringify(cards)) } catch { /* browser storage may be unavailable */ } }, [key, cards, roomId])
  const refresh = async () => {
    if (!roomId) return
    setLoadState('loading'); setError('')
    try { setCards(await call('task-board-list', { roomId })); setLoadState('ready') }
    catch (cause) { setError(cause?.message ?? String(cause)); setLoadState('error') }
  }
  useEffect(() => {
    if (!roomId) return undefined
    let active = true
    setLoadState('loading'); setError('')
    call('task-board-list', { roomId }).then(value => { if (active) { setCards(value); setLoadState('ready') } }, cause => { if (active) { setError(cause?.message ?? String(cause)); setLoadState('error') } })
    return () => { active = false }
  }, [roomId])
  useEffect(() => {
    if (!roomId || editing || reviewing || loadState !== 'ready') return undefined
    let active = true
    const timer = setInterval(async () => {
      try {
        const value = await call('task-board-list', { roomId })
        if (active) { setCards(value); setError('') }
      } catch (cause) {
        if (active) setError(cause?.message ?? String(cause))
      }
    }, TASK_BOARD_POLL_MS)
    return () => { active = false; clearInterval(timer) }
  }, [roomId, editing, reviewing, loadState])
  const teamSessionIds = useMemo(() => new Set([
    ...(roster.bots ?? []).map(currentPart),
    ...(roster.rooms ?? []).map(room => room.id),
    ...(roster.agents ?? []).flatMap(agent => agent.sessions ?? []),
  ].filter(Boolean)), [roster])
  const availableSessions = sessions.filter(session => teamSessionIds.has(session.id))
  const move = async (id, stage) => {
    if (!roomId) return setCards(current => current.map(card => card.id === id ? { ...card, stage } : card))
    setLoadState('saving'); setError('')
    try { await call('task-board-update', { roomId, card: { id, stage } }); await refresh() }
    catch (cause) { setError(cause?.message ?? String(cause)); setLoadState('error') }
  }
  const save = async card => {
    if (!roomId) { setCards(current => [...current.filter(row => row.id !== card.id), card]); setEditing(null); return }
    setLoadState('saving'); setError('')
    try {
      if (card.id) await call('task-board-update', { roomId, card })
      else await call('task-board-create', { roomId, card })
      setEditing(null); await refresh()
    } catch (cause) { setError(cause?.message ?? String(cause)); setLoadState('error') }
  }
  const review = async (card, decision, note = '') => {
    setLoadState('saving'); setError('')
    try {
      await call('task-board-review', { roomId, review: { id: card.id, version: card.automation.delivery.version, decision, ...(decision === 'return' ? { note } : {}) } })
      setReviewing(null); await refresh()
    } catch (cause) { setError(cause?.message ?? String(cause)); setLoadState('error') }
  }
  const retryHandoff = async card => {
    setLoadState('saving'); setError('')
    try {
      await call('task-board-review-retry', { roomId, review: { id: card.id, version: card.automation.delivery.version } })
      await refresh()
    } catch (cause) { setError(cause?.message ?? String(cause)); setLoadState('error') }
  }
  const columns = stages.map(stage => {
    const stageCards = cards.filter(card => card.stage === stage)
    const taskCards = stageCards.map(card => {
      const awaitingReview = Boolean(roomId && card.automation?.workStatus === 'needs-acceptance' && Number.isSafeInteger(card.automation?.delivery?.version))
      const returned = card.automation?.review?.decision === 'return'
      const dispatchStatus = card.automation?.review?.dispatchStatus
      return h('article', {
        key: card.id,
        className: 'bt-task-card',
        draggable: !awaitingReview,
        onDragStart: event => { if (!awaitingReview) event.dataTransfer.setData('text/plain', card.id) },
      },
      h('h3', null, card.title),
      card.description ? h('p', null, card.description) : null,
      card.automation?.workStatus ? h('div', { className: 'bt-task-work-state' },
        h('strong', null, t('Agent status: {status}', { status: t(card.automation.workStatus === 'done' && card.automation.review?.decision === 'approve' ? 'Human approved' : WORK_STATUS_LABELS[card.automation.workStatus] ?? card.automation.workStatus) })),
        card.automation.evidence ? h('p', null, card.automation.evidence) : null,
        card.automation.lastSuccess?.tool ? h('small', null, t('Successful DSH tool: {tool}', { tool: card.automation.lastSuccess.tool })) : null,
        card.automation.lastFailure?.tool && card.automation.lastFailure.at > (card.automation.lastSuccess?.at ?? '') ? h('small', null, t('Last work tool failed: {tool}', { tool: card.automation.lastFailure.tool })) : null,
        card.automation.review?.note ? h('p', null, t('Reviewer feedback: {note}', { note: card.automation.review.note })) : null,
        returned && dispatchStatus ? h('small', null, t('Handoff status: {status}', { status: t(dispatchStatus === 'queued' ? 'Queued in group' : dispatchStatus === 'failed' ? 'Handoff failed' : dispatchStatus === 'unknown' ? 'Handoff status unknown' : 'Handoff pending') })) : null,
        returned && card.automation.review?.dispatchError ? h('p', { role: 'alert' }, card.automation.review.dispatchError) : null) : null,
      awaitingReview ? h(DeliveryEvidence, { delivery: card.automation.delivery }) : null,
      h('div', { className: 'bt-task-meta' },
        card.owner ? h('span', null, card.owner) : null,
        card.due ? h('time', { dateTime: card.due }, card.due) : null),
      card.labels?.length ? h('div', { className: 'bt-task-labels' }, (Array.isArray(card.labels) ? card.labels : card.labels.split(',')).map(label => label.trim()).filter(Boolean).map(label => h('span', { key: label }, label))) : null,
      card.sessionId ? h('button', { type: 'button', className: 'bt-task-session', onClick: () => onOpenSession(card.sessionId) }, t('Session linked')) : null,
      awaitingReview ? h('div', { className: 'bt-task-review-actions' },
        h('button', { type: 'button', disabled: loadState === 'saving', onClick: () => review(card, 'approve') }, t('Approve')),
        h('button', { type: 'button', disabled: loadState === 'saving', onClick: () => setReviewing({ id: card.id, version: card.automation.delivery.version, title: card.title }) }, t('Return for changes'))) : null,
      returned && dispatchStatus === 'failed' ? h('button', { type: 'button', disabled: loadState === 'saving', onClick: () => retryHandoff(card) }, t('Retry Agent handoff')) : null,
      h('div', { className: 'bt-task-card-actions' },
        !awaitingReview ? h('button', { type: 'button', onClick: () => setEditing(card) }, t('Edit')) : null,
        !awaitingReview ? h('label', null, t('Move to'), h('select', {
          value: stage,
          'aria-label': t('Move {title} to', { title: card.title }),
          onChange: event => move(card.id, event.target.value),
        }, stages.map(target => h('option', { key: target }, t(target))))) : null))
    })
    return h('section', {
      key: stage,
      className: 'bt-task-column',
      'data-stage': stage,
      onDragOver: event => event.preventDefault(),
      onDrop: event => {
        event.preventDefault()
        const id = event.dataTransfer.getData('text/plain')
        if (id) move(id, stage)
      },
    }, h('h2', null, t(stage), h('span', null, stageCards.length)), ...taskCards)
  })
  const reviewForm = reviewing ? h('div', { className: 'bt-task-backdrop' },
    h('form', { className: 'bt-task-editor', onSubmit: event => { event.preventDefault(); const note = String(event.currentTarget.elements.namedItem('note')?.value ?? '').trim(); const card = cards.find(item => item.id === reviewing.id); if (card) review(card, 'return', note) } },
      h('h2', null, t('Return task for changes')),
      h('p', null, reviewing.title),
      h('label', { className: 'bt-task-field' }, t('Specific reviewer feedback'), h('textarea', { name: 'note', rows: 5, minLength: 8, maxLength: 1000, required: true, autoFocus: true, placeholder: t('Explain what needs to change'), 'aria-label': t('Specific reviewer feedback') })),
      h('div', { className: 'bt-task-actions' }, h('button', { type: 'button', disabled: loadState === 'saving', onClick: () => setReviewing(null) }, t('Cancel')), h('button', { type: 'submit', className: 'bt-task-primary', disabled: loadState === 'saving' }, t('Send back to Agent'))))) : null
  const board = h('section', { className: 'bt-task-board', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('Task board') },
    h('header', { className: 'bt-task-head' },
      h('div', null, h('h1', null, t('Task board')), h('p', null, t('Plan work across your team. Moving a task never starts an agent.'))),
      h('button', { type: 'button', onClick: onClose, 'aria-label': t('Close') }, '×')),
    roomId ? h('div', { className: 'bt-task-server-status' }, loadState === 'loading' ? t('Loading group task board…') : loadState === 'saving' ? t('Saving…') : null, error ? h('p', { role: 'alert' }, t(error)) : null, h('button', { type: 'button', onClick: refresh, disabled: loadState === 'loading' || loadState === 'saving' }, t('Refresh'))) : null,
    h('div', { className: 'bt-task-columns', style: { gridTemplateColumns: 'repeat(' + stages.length + ', minmax(205px, 1fr))' } }, ...columns),
    h('button', { type: 'button', className: 'bt-task-add', disabled: Boolean(roomId) && loadState !== 'ready', onClick: () => setEditing({ stage: stages[0] }) }, '+ ', t('Add task')),
    editing ? h(TaskEditor, { card: editing.id ? editing : null, sessions: availableSessions, stages, onSave: save, onClose: () => setEditing(null) }) : null,
    reviewForm)
  return createPortal(board, document.body)
}

export const TASK_BOARD_CSS = `
.bt-board-entry{margin:8px 12px;padding:10px 12px;border:1px solid var(--bt-line-2);border-radius:10px;background:var(--bt-card);color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer}.bt-board-entry:hover{background:var(--bt-hover)}
.bt-task-board{position:fixed;inset:0;z-index:10000;background:var(--bt-main);color:var(--bt-ink);display:flex;flex-direction:column;padding:24px;box-sizing:border-box;font:14px/1.45 system-ui,sans-serif}.bt-task-head{display:flex;justify-content:space-between;align-items:flex-start;margin:0 auto 18px;width:min(100%,1500px)}.bt-task-head h1{font-size:25px;margin:0}.bt-task-head p{margin:5px 0;color:var(--bt-ink-2)}.bt-task-head button{font-size:24px;border:0;background:none;color:inherit;cursor:pointer}.bt-task-columns{display:grid;grid-template-columns:repeat(7,minmax(205px,1fr));gap:12px;width:min(100%,1500px);margin:0 auto;flex:1;min-height:0;overflow:auto}.bt-task-column{background:var(--bt-sidebar);border:1px solid var(--bt-line);border-radius:12px;padding:10px;min-height:120px;overflow-y:auto}.bt-task-column>h2{font-size:13px;display:flex;justify-content:space-between;margin:3px 2px 12px}.bt-task-column>h2 span{color:var(--bt-ink-3)}.bt-task-card{background:var(--bt-card);border:1px solid var(--bt-line);border-radius:10px;padding:12px;margin:8px 0;box-shadow:0 2px 8px #0000000d}.bt-task-card[draggable=true]{cursor:grab}.bt-task-card h3{font-size:14px;margin:0 0 7px}.bt-task-card p{color:var(--bt-ink-2);white-space:pre-wrap;margin:0 0 9px}.bt-task-work-state{margin:8px 0;padding:8px;border-radius:7px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px}.bt-task-work-state p{font-size:11px;margin:5px 0}.bt-task-work-state small{display:block;margin-top:4px}.bt-task-meta,.bt-task-card-actions,.bt-task-labels{display:flex;gap:7px;flex-wrap:wrap;margin-top:8px}.bt-task-meta span,.bt-task-meta time,.bt-task-labels span{font-size:11px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);padding:3px 7px;border-radius:999px}.bt-task-card-actions{align-items:center}.bt-task-card-actions button,.bt-task-card-actions select,.bt-task-session{font:inherit;font-size:11px;color:var(--bt-ink);background:var(--bt-card);border:1px solid var(--bt-line-2);border-radius:6px;padding:4px}.bt-task-card-actions label{display:flex;align-items:center;gap:4px;font-size:11px}.bt-task-server-status{display:flex;align-items:center;justify-content:flex-end;gap:10px;min-height:34px;color:var(--bt-ink-2);font-size:12px}.bt-task-server-status button{padding:6px 10px;border:1px solid var(--bt-line-2);border-radius:7px;background:var(--bt-card);color:var(--bt-ink);cursor:pointer}.bt-task-add,.bt-task-primary{margin:12px auto 0;background:var(--bt-accent);border:0;color:#fff;border-radius:8px;padding:9px 15px;cursor:pointer}.bt-task-backdrop{position:fixed;inset:0;z-index:10001;background:#0008;display:grid;place-items:center;padding:16px}.bt-task-editor{width:min(520px,100%);max-height:90vh;overflow:auto;background:var(--bt-card);color:var(--bt-ink);padding:22px;border-radius:14px;box-shadow:0 18px 60px #0005}.bt-task-editor h2{margin:0 0 14px}.bt-task-field{display:grid;gap:5px;margin:10px 0;font-size:12px}.bt-task-field input,.bt-task-field textarea,.bt-task-field select{box-sizing:border-box;width:100%;padding:9px;border:1px solid var(--bt-line-2);border-radius:7px;background:var(--bt-main);color:var(--bt-ink);font:inherit}.bt-task-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}.bt-task-actions button{padding:8px 12px;border-radius:7px;border:1px solid var(--bt-line-2);background:var(--bt-main);color:var(--bt-ink);cursor:pointer}.bt-task-actions .bt-task-primary{margin:0;border:0;color:white;background:var(--bt-accent)}.bt-task-evidence{margin:9px 0;padding:8px;border-radius:7px;background:var(--bt-hover);font-size:11px}.bt-task-evidence ul{margin:4px 0 8px;padding-left:18px}.bt-task-evidence li{overflow-wrap:anywhere}.bt-task-review-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:9px}.bt-task-review-actions button,.bt-task-card>button{padding:6px 9px;border:1px solid var(--bt-line-2);border-radius:6px;background:var(--bt-card);color:var(--bt-ink);cursor:pointer}@media(max-width:900px){.bt-task-board{padding:15px}.bt-task-columns{grid-template-columns:repeat(7,minmax(240px,1fr))}}
`
