/*
  Conversation view: single-peer chat window with message bubbles, send box
  and Enter-to-send.
*/

import React, { useState, useEffect, useRef } from 'react'
import { Button, Form, Alert } from 'react-bootstrap'
import { formatPeer, formatTime } from './format'
import { UNKNOWN_PEER } from '../../../services/chat'

function Conversation ({ peerAddr, messages, onBack, onSend, onRetry }) {
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState(null)
  const [isSending, setIsSending] = useState(false)
  const endRef = useRef(null)

  const isUnknown = peerAddr === UNKNOWN_PEER

  useEffect(() => {
    if (endRef.current && endRef.current.scrollIntoView) {
      endRef.current.scrollIntoView({ behavior: 'smooth' })
    }
  }, [messages])

  const handleSubmit = async (e) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text || isSending || isUnknown) return

    setSendError(null)
    setIsSending(true)
    try {
      await onSend(text)
      setDraft('')
    } catch (err) {
      setSendError(err.message || 'Could not send message.')
    }
    setIsSending(false)
  }

  return (
    <div className='chat-conversation'>
      <div className='chat-conversation-header d-flex align-items-center mb-2'>
        <Button variant='outline-secondary' size='sm' onClick={onBack} className='me-2'>
          ← Chats
        </Button>
        <span className='chat-peer-full' title={peerAddr}>{formatPeer(peerAddr)}</span>
      </div>

      <div className='chat-messages'>
        {messages.length === 0 && (
          <p className='text-muted text-center'>No messages yet. Say hello!</p>
        )}
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`chat-message-row ${msg.direction === 'out' ? 'mine' : 'theirs'}`}
          >
            <div className={`chat-bubble ${msg.direction === 'out' ? 'mine' : 'theirs'} ${msg.status === 'failed' ? 'failed' : ''}`}>
              {msg.decryptError
                ? (
                  <em className='chat-decrypt-error'>
                    ⚠ Unable to decrypt this message (not encrypted to your wallet)
                  </em>
                  )
                : (<span className='chat-text'>{msg.text}</span>)}
              <div className='chat-meta'>
                <span className='chat-time'>{formatTime(msg.ts)}</span>
                {msg.direction === 'out' && msg.status === 'sending' && (
                  <span className='chat-status'> · Sending…</span>
                )}
                {msg.direction === 'out' && msg.status === 'failed' && (
                  <span className='chat-status failed'>
                    · Failed{msg.error ? `: ${msg.error}` : ''}
                  </span>
                )}
              </div>
              {msg.direction === 'out' && msg.status === 'failed' && (
                <Button
                  variant='outline-danger'
                  size='sm'
                  className='mt-1'
                  onClick={() => onRetry(msg)}
                >
                  Retry
                </Button>
              )}
            </div>
          </div>
        ))}
        <div ref={endRef} />
      </div>

      {sendError && <Alert variant='danger' className='mb-2'>{sendError}</Alert>}

      {isUnknown
        ? (
          <p className='text-muted'>
            These events could not be decrypted with your wallet keys, so this
            conversation cannot be replied to.
          </p>
          )
        : (
          <Form onSubmit={handleSubmit} className='chat-input-form d-flex gap-2'>
            <Form.Control
              type='text'
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder='Type a message and press Enter'
              disabled={isSending}
              autoFocus
              aria-label='Chat message'
            />
            <Button variant='primary' type='submit' disabled={isSending || !draft.trim()}>
              Send
            </Button>
          </Form>
          )}

      <div className='chat-e2ee-note text-muted'>
        End-to-end encrypted with your wallet keys — hybrid post-quantum
        (ML-KEM-768 + secp256k1) when available, classic ECIES otherwise.
        Messages are sent over Nostr — no BCH transaction.
      </div>
    </div>
  )
}

export default Conversation
