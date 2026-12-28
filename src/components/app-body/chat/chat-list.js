/*
  Chat list view: shows discovered conversations and a "new chat" form that
  starts a conversation by BCH cash address.
*/

import React, { useState } from 'react'
import { Card, Form, Button, ListGroup, Alert, Spinner } from 'react-bootstrap'
import { formatPeer, formatTime } from './format'

function ChatList ({ conversations, isBackfilling, onSelectPeer, onStartChat }) {
  const [newAddr, setNewAddr] = useState('')
  const [newChatError, setNewChatError] = useState(null)
  const [isValidating, setIsValidating] = useState(false)

  const handleNewChat = async (e) => {
    e.preventDefault()
    setNewChatError(null)
    setIsValidating(true)
    try {
      await onStartChat(newAddr)
      setNewAddr('')
    } catch (err) {
      setNewChatError(err.message || 'Could not start chat.')
    }
    setIsValidating(false)
  }

  return (
    <div className='chat-list-view'>
      <Card className='mb-3'>
        <Card.Body>
          <Card.Title>New chat</Card.Title>
          <Form onSubmit={handleNewChat} className='d-flex gap-2'>
            <Form.Control
              type='text'
              value={newAddr}
              onChange={(e) => setNewAddr(e.target.value)}
              placeholder='bitcoincash:q...'
              disabled={isValidating}
              aria-label='Chat peer BCH address'
            />
            <Button variant='primary' type='submit' disabled={isValidating || !newAddr.trim()}>
              {isValidating ? 'Checking…' : 'Start Chat'}
            </Button>
          </Form>
          {newChatError && <Alert variant='danger' className='mt-2 mb-0'>{newChatError}</Alert>}
          <Form.Text className='text-muted'>
            Chat is free: messages travel over Nostr only (no BCH transaction).
            The address must have at least one on-chain transaction so its public
            key can be looked up for end-to-end encryption.
          </Form.Text>
        </Card.Body>
      </Card>

      {isBackfilling && (
        <div className='text-center my-3'>
          <Spinner animation='border' size='sm' /> Loading chat history…
        </div>
      )}

      <ListGroup>
        {conversations.map((conv) => (
          <ListGroup.Item
            key={conv.peerAddr}
            action
            onClick={() => onSelectPeer(conv.peerAddr)}
            className='chat-conversation-item'
          >
            <div className='d-flex justify-content-between align-items-center'>
              <strong className='chat-peer'>{formatPeer(conv.peerAddr)}</strong>
              <small className='text-muted'>
                {formatTime(conv.lastMessage ? conv.lastMessage.ts : null)}
              </small>
            </div>
            <div className='chat-preview text-muted'>
              {conv.lastMessage && conv.lastMessage.decryptError
                ? <em>Unable to decrypt message</em>
                : ((conv.lastMessage && conv.lastMessage.text) || '')}
            </div>
          </ListGroup.Item>
        ))}
      </ListGroup>

      {!isBackfilling && conversations.length === 0 && (
        <p className='text-muted mt-3'>
          No conversations yet. Start one with a BCH address above.
        </p>
      )}
    </div>
  )
}

export default ChatList
