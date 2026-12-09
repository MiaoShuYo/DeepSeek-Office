import { t } from '../i18n.js'

// The simulation generates these names from fixed room ids. Translate only those
// known defaults; group names and any future/custom room name remain user content.
const ROOM_DEFAULTS = {
  'facility-cafe': 'Coffee studio',
  'facility-library': 'Reading room',
  'facility-arcade': 'Arcade lounge',
  'facility-restaurant': 'Studio kitchen',
  'facility-bar': 'Mocktail bar',
  'facility-gym': 'Movement room',
  'facility-conference': 'Meeting room',
  'facility-cinema': 'Screening room',
}

export function officeRoomDisplayName(room) {
  if (!room || typeof room !== 'object') return ''
  const id = String(room.id ?? '')
  if (id === 'lobby' && room.name === 'Reception') return t('Reception')
  const expected = ROOM_DEFAULTS[id]
  if (expected && room.name === expected) return t(expected)
  const work = /^work-(\d+)$/.exec(id)
  if (work) {
    const number = Number(work[1])
    if (number === 1 && room.name === 'Welcome studio') return t('Welcome studio')
    if (room.name === `Work studio ${number}`) return t('Work studio {number}', { number })
  }
  if (id === 'corridor' && room.name === 'Corridor') return t('Corridor')
  return room.name ?? ''
}

// Only call this for labels and descriptions originating in the bundled,
// deterministic office world. Never pass a group name, chat, or user notice.
export const officeWorldText = value => t(value)
