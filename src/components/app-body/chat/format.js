/*
  Small display helpers shared by the chat components.
*/

import { UNKNOWN_PEER } from '../../../services/chat'

export const formatPeer = (peerAddr) => {
  if (!peerAddr || peerAddr === UNKNOWN_PEER) return 'Unknown sender'
  if (peerAddr.length <= 24) return peerAddr
  return `${peerAddr.slice(0, 14)}…${peerAddr.slice(-8)}`
}

export const formatTime = (ts) => {
  if (!ts) return ''
  const date = new Date(ts)
  if (isNaN(date.getTime())) return ''
  return date.toLocaleString()
}
