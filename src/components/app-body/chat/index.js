/*
  Chat screen: pure-Nostr encrypted two-person chat over the app-owned relay
  connection. ZERO BCH transactions are created or sent from this screen.
*/

// Global npm libraries
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { Container, Badge } from 'react-bootstrap'

// Local libraries
import { useNostr } from '../../../hooks/relay-context'
import { ChatService, CHAT_HISTORY_DAYS, historySinceMs, UNKNOWN_PEER } from '../../../services/chat'
import ChatList from './chat-list'
import Conversation from './conversation'
import './styles.css'

const RELAY_POLL_MS = 1500
const BACKFILL_SAFETY_MS = 10000

// Merge incoming messages into the existing list, deduping by event id.
// A 'confirmed' incoming copy upgrades a pending/failed optimistic copy.
const mergeMessages = (existing, incoming) => {
  if (!incoming || !incoming.length) return existing

  const map = new Map(existing.map(msg => [msg.id, msg]))
  for (const msg of incoming) {
    const prev = map.get(msg.id)
    if (!prev) {
      map.set(msg.id, msg)
    } else if (prev.status !== 'confirmed' && msg.status === 'confirmed') {
      map.set(msg.id, { ...prev, ...msg })
    }
  }

  return Array.from(map.values()).sort((a, b) => a.ts - b.ts)
}

function ChatScreen () {
  const { nostrBrowser, relayConnection } = useNostr()

  const service = useMemo(
    () => new ChatService({ nostrBrowser, relayConnection }),
    [nostrBrowser, relayConnection]
  )

  const [messages, setMessages] = useState([])
  const [selectedPeer, setSelectedPeer] = useState(null)
  const [isBackfilling, setIsBackfilling] = useState(true)
  const [relayState, setRelayState] = useState(() => relayConnection.getStatus().state)

  const messagesRef = useRef(messages)
  useEffect(() => { messagesRef.current = messages }, [messages])

  // On mount: one-shot history backfill + persistent live subscription.
  // Subscriptions close on unmount; the shared relay socket stays open.
  useEffect(() => {
    let cancelled = false
    setIsBackfilling(true)

    const safetyTimer = setTimeout(() => {
      if (!cancelled) setIsBackfilling(false)
    }, BACKFILL_SAFETY_MS)

    const historyHandle = service.startHistoryBackfill({
      sinceMs: historySinceMs(CHAT_HISTORY_DAYS),
      onHistory: (historyMessages) => {
        if (cancelled) return
        clearTimeout(safetyTimer)
        setMessages(prev => mergeMessages(prev, historyMessages))
        setIsBackfilling(false)
      },
      onError: (err) => console.error('Chat history backfill error: ', err)
    })

    const liveHandle = service.startLiveSubscription({
      onMessage: (msg) => {
        if (cancelled) return
        setMessages(prev => mergeMessages(prev, [msg]))
      },
      onError: (err) => console.error('Chat live subscription error: ', err)
    })

    return () => {
      cancelled = true
      clearTimeout(safetyTimer)
      historyHandle.close()
      liveHandle.close()
    }
  }, [service])

  // Poll the shared connection status for the offline badge.
  useEffect(() => {
    let cancelled = false

    const poll = () => {
      if (cancelled) return
      setRelayState(relayConnection.getStatus().state)
    }

    poll()
    const timer = setInterval(poll, RELAY_POLL_MS)

    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [relayConnection])

  // Publish an outgoing event, updating its optimistic status.
  const publishMessage = useCallback(async (msg) => {
    if (!msg || !msg.event) return

    setMessages(prev => prev.map(m => (
      m.id === msg.id ? { ...m, status: 'sending', error: null } : m
    )))

    try {
      await service.publish(msg.event)
      setMessages(prev => prev.map(m => (
        m.id === msg.id ? { ...m, status: 'confirmed', error: null } : m
      )))
    } catch (err) {
      console.error('Error publishing chat message: ', err)
      setMessages(prev => prev.map(m => (
        m.id === msg.id ? { ...m, status: 'failed', error: err.message || 'Publish failed' } : m
      )))
    }
  }, [service])

  // Auto-retry failed messages when the relay connection comes back online.
  const prevRelayStateRef = useRef(relayState)
  useEffect(() => {
    const prev = prevRelayStateRef.current
    prevRelayStateRef.current = relayState

    if (relayState === 'open' && prev !== 'open') {
      const failed = messagesRef.current.filter(m => m.status === 'failed')
      failed.forEach((msg) => { publishMessage(msg) })
    }
  }, [relayState, publishMessage])

  // Encrypt + sign + optimistically append outgoing message, then publish.
  const handleSend = useCallback(async (text) => {
    if (!selectedPeer || selectedPeer === UNKNOWN_PEER) return

    const trimmed = (text || '').trim()
    if (!trimmed) return

    const { message } = await service.prepareMessage({
      message: trimmed,
      recipientAddr: selectedPeer
    })

    setMessages(prev => mergeMessages(prev, [message]))
    publishMessage(message)
  }, [selectedPeer, service, publishMessage])

  // Validate a peer address on-chain and open a conversation with it.
  const handleStartChat = useCallback(async (addr) => {
    const { cashAddr } = await service.validateRecipient(addr)
    setSelectedPeer(cashAddr)
    return cashAddr
  }, [service])

  // Group messages into conversations sorted by last activity.
  const conversations = useMemo(() => {
    const map = new Map()

    for (const msg of messages) {
      const peerAddr = msg.peerAddr || UNKNOWN_PEER
      let conv = map.get(peerAddr)
      if (!conv) {
        conv = { peerAddr, messages: [], lastMessage: null }
        map.set(peerAddr, conv)
      }
      conv.messages.push(msg)
      if (!conv.lastMessage || msg.ts >= conv.lastMessage.ts) conv.lastMessage = msg
    }

    const list = Array.from(map.values())
    list.forEach((conv) => conv.messages.sort((a, b) => a.ts - b.ts))
    list.sort((a, b) => (
      (b.lastMessage ? b.lastMessage.ts : 0) - (a.lastMessage ? a.lastMessage.ts : 0)
    ))

    return list
  }, [messages])

  const activeConversation = useMemo(() => {
    const found = conversations.find(conv => conv.peerAddr === selectedPeer)
    return found || { peerAddr: selectedPeer, messages: [], lastMessage: null }
  }, [conversations, selectedPeer])

  const isOffline = relayState === 'reconnecting' || relayState === 'closed'

  return (
    <Container className='chat-screen'>
      <div className='chat-header d-flex justify-content-between align-items-center mb-3'>
        <h2 className='mb-0'>{selectedPeer ? 'Chat' : 'Chats'}</h2>
        {relayState === 'open'
          ? (<Badge bg='success'>Relay online</Badge>)
          : isOffline
            ? (<Badge bg='warning' text='dark'>Relay offline — retrying…</Badge>)
            : (<Badge bg='secondary'>Connecting to relay…</Badge>)}
      </div>

      {selectedPeer
        ? (
          <Conversation
            peerAddr={selectedPeer}
            messages={activeConversation.messages}
            onBack={() => setSelectedPeer(null)}
            onSend={handleSend}
            onRetry={publishMessage}
          />
          )
        : (
          <ChatList
            conversations={conversations}
            isBackfilling={isBackfilling}
            onSelectPeer={setSelectedPeer}
            onStartChat={handleStartChat}
          />
          )}
    </Container>
  )
}

export default ChatScreen
