/*
  This component is a View that allows the user to configure the Nostr relay
  used for sending and reading encrypted messages.
*/

// Global npm libraries
import React, { useState } from 'react'
import { Row, Col, Form, Card } from 'react-bootstrap'

// Local libraries
import { DEFAULT_RELAY_WS, RELAY_WS_LOCAL_STORAGE_KEY } from '../../../services/nostr'

function RelaySelectionView (props) {
  const { appData } = props
  const [relayWs, setRelayWs] = useState(appData.relayWs || '')

  // Save the relay to local storage. An empty value removes the override,
  // which falls back to the default relay.
  const onSaveRelay = () => {
    const newRelayWs = relayWs.trim()

    if (newRelayWs) {
      window.localStorage.setItem(RELAY_WS_LOCAL_STORAGE_KEY, newRelayWs)
    } else {
      window.localStorage.removeItem(RELAY_WS_LOCAL_STORAGE_KEY)
    }

    if (appData.setRelayWs) {
      appData.setRelayWs(newRelayWs || undefined)
    }
  }

  return (
    <>
      <Card className='m-3'>
        <Card.Body>
          <Row>
            <Col style={{ textAlign: 'center' }}>
              <h2>Nostr Relay Configuration</h2>
              <p>
                Configure the Nostr relay used to send and read encrypted
                messages. Leave blank to use the default relay
                ({DEFAULT_RELAY_WS}).
              </p>
            </Col>
          </Row>
          <hr />

          <Row className='justify-content-center'>
            <Col xs={12} md={6}>
              <Form.Label htmlFor='relayWs'>
                Relay WebSocket URL
              </Form.Label>
              <Form.Control
                type='text'
                id='relayWs'
                placeholder='wss://your-relay-address.com'
                value={relayWs}
                onChange={(e) => setRelayWs(e.target.value)}
                className='mb-3'
              />
              <p style={{ fontStyle: 'italic' }}>
                Current relay: {appData.relayWs || DEFAULT_RELAY_WS}
              </p>
            </Col>
          </Row>

          <Row className='justify-content-center mt-3'>
            <Col xs={12} md={6} className='text-center'>
              <button
                className='btn btn-primary'
                style={{ minWidth: '100px' }}
                onClick={onSaveRelay}
              >
                Save
              </button>
            </Col>
          </Row>
        </Card.Body>
      </Card>
    </>
  )
}

export default RelaySelectionView
