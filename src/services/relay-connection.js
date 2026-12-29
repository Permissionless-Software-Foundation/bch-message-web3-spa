/*
  App-owned Nostr relay connection.

  This module owns a SINGLE WebSocket connection to a Nostr relay for the whole
  lifetime of the app. Screens publish and subscribe over this shared socket
  instead of opening (and closing) a new connection per operation.

  - connect() is lazy and idempotent.
  - publish() reuses the shared socket, awaiting connect() if needed.
  - subscribe() wraps nostr-tools relay.sub() and keeps a registry of active
    subscriptions so they can be replayed after a reconnect. Closing a
    subscription handle closes ONLY that subscription, never the socket.
  - Reconnects automatically with exponential backoff + jitter (1s, 2s, 4s ...
    capped at 30s). Retrying stops only for unrecoverable config errors.
  - setRelay() swaps the relay URL: closes the old socket, connects to the new
    URL, and replays the active subscriptions.

  The class accepts injection options (websocketImplementation, connectFn,
  etc.) so it can be unit tested without a real network or browser globals.
*/

// Global npm libraries
import { verifyEvent } from 'nostr-tools/pure'
import { AbstractRelay } from 'nostr-tools/abstract-relay'

// Default Nostr relay used when the user has not configured one.
export const DEFAULT_RELAY_WS = 'wss://nostr-relay.cashstack.nl'

const CONNECT_STATE = 'connecting'
const OPEN_STATE = 'open'
const CLOSED_STATE = 'closed'
const RECONNECTING_STATE = 'reconnecting'

export class RelayConnection {
  constructor (localConfig = {}) {
    // Relay URL. Persisted across reconnects and changeable via setRelay().
    this.url = localConfig.relayWs || DEFAULT_RELAY_WS

    // Injectable dependencies (for tests).
    this.connectFn = localConfig.connectFn || ((url, opts) => AbstractRelay.connect(url, opts))
    this.websocketImplementation = localConfig.websocketImplementation || null
    this.verifyEvent = localConfig.verifyEvent || verifyEvent

    // Reconnect tuning.
    this.autoReconnect = localConfig.autoReconnect !== false
    this.baseDelay = localConfig.baseDelay !== undefined ? localConfig.baseDelay : 1000
    this.maxDelay = localConfig.maxDelay !== undefined ? localConfig.maxDelay : 30000
    this.random = localConfig.random || Math.random

    // Connection state.
    this.relay = null
    this.connectPromise = null
    this.state = CLOSED_STATE
    this.lastError = null
    this.generation = 0
    this.reconnectAttempts = 0
    this.reconnectTimer = null

    // Registry of active subscriptions, keyed by a monotonically increasing id.
    this.subscriptions = new Map()
    this.subSerial = 0
  }

  // Lazily connect to the relay. Idempotent: returns the same relay instance if
  // it is already open (or connecting).
  async connect () {
    if (this.relay && this.relay.connected) {
      this.state = OPEN_STATE
      return this.relay
    }
    if (this.connectPromise) return this.connectPromise

    const generation = this.generation
    if (this.state !== RECONNECTING_STATE) this.state = CONNECT_STATE

    const promise = this._doConnect(generation)
    this.connectPromise = promise

    try {
      return await promise
    } catch (err) {
      if (!err.superseded) this.lastError = err
      if (this.generation === generation) {
        if (this.isUnrecoverableError(err)) {
          this.state = CLOSED_STATE
          this._clearReconnectTimer()
        } else if (this.autoReconnect) {
          this.state = RECONNECTING_STATE
          this._scheduleReconnect()
        } else {
          this.state = CLOSED_STATE
        }
      }
      throw err
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null
    }
  }

  async _doConnect (generation) {
    const targetUrl = this.url
    const opts = {
      verifyEvent: this.verifyEvent,
      websocketImplementation: this._resolveWebSocket()
    }

    const relay = await this.connectFn(targetUrl, opts)

    // setRelay() was called while this connection was in flight. Discard it.
    if (generation !== this.generation || targetUrl !== this.url) {
      try {
        relay.onclose = null
        relay.close()
      } catch (err) {
        // ignore
      }
      const err = new Error('Relay connection superseded by setRelay()')
      err.superseded = true
      throw err
    }

    this.relay = relay
    this.state = OPEN_STATE
    this.lastError = null
    this.reconnectAttempts = 0
    this._clearReconnectTimer()

    // The relay notifies us when the socket dies (close or error).
    relay.onclose = () => this._handleRelayClose(relay)

    // Subscriptions die with the socket. Replay the active registry.
    this._replaySubscriptions(relay)

    return relay
  }

  // Resolve the WebSocket implementation lazily so this module can be imported
  // in environments (e.g. node tests) where `window` does not exist.
  _resolveWebSocket () {
    if (this.websocketImplementation) return this.websocketImplementation

    if (typeof window !== 'undefined' && window.WebSocket) {
      this.websocketImplementation = window.WebSocket.bind(window)
      return this.websocketImplementation
    }

    // Non-browser environments (e.g. node tests) must inject a
    // websocketImplementation (or a connectFn) via the constructor options.
    const err = new Error('No WebSocket implementation is available in this environment')
    err.unrecoverable = true
    throw err
  }

  // Publish an event over the shared socket. Connects first if needed.
  async publish (event) {
    let relay = this.relay
    if (!relay || !relay.connected) relay = await this.connect()

    try {
      return await relay.publish(event)
    } catch (err) {
      this.lastError = err
      if (this.relay === relay && !relay.connected) this._handleRelayClose(relay)
      throw err
    }
  }

  // Subscribe to events matching `filters`. Returns a handle whose close()
  // method closes ONLY this subscription (never the socket).
  subscribe (filters, handlers = {}) {
    this.subSerial++
    const entry = {
      id: `rc-sub-${this.subSerial}`,
      filters,
      onevent: handlers.onevent,
      oneose: handlers.oneose,
      onclose: handlers.onclose,
      alreadyHaveEvent: handlers.alreadyHaveEvent,
      receivedEvent: handlers.receivedEvent,
      eoseTimeout: handlers.eoseTimeout,
      sub: null,
      relay: null,
      closed: false
    }

    this.subscriptions.set(entry.id, entry)

    if (this.relay && this.relay.connected) {
      try {
        this._attachSubscription(entry, this.relay)
      } catch (err) {
        this.lastError = err
      }
    } else {
      // Lazy connect: the subscription is fired when the socket opens.
      this.connect().catch((err) => {
        // connect() already recorded the error and scheduled a retry.
        console.error('Error connecting to relay for subscription: ', err.message)
      })
    }

    return {
      id: entry.id,
      close: () => {
        if (entry.closed) return
        entry.closed = true
        this.subscriptions.delete(entry.id)

        const sub = entry.sub
        entry.sub = null
        entry.relay = null
        if (sub && !sub.closed) {
          try {
            sub.close('closed by caller')
          } catch (err) {
            console.error('Error closing relay subscription: ', err.message)
          }
        }
      }
    }
  }

  _attachSubscription (entry, relay) {
    if (entry.closed) return null
    if (entry.sub && !entry.sub.closed) return entry.sub

    const params = {
      onevent: entry.onevent,
      oneose: entry.oneose,
      onclose: (reason) => {
        entry.sub = null
        entry.relay = null

        // If the relay is still alive, the relay itself closed this
        // subscription (e.g. CLOSED). Drop it from the registry so it is not
        // replayed. Otherwise the socket died and the registry entry is kept
        // so it can be replayed after reconnect.
        const relayAlive = this.relay === relay && relay.connected
        if (relayAlive && !entry.closed) {
          entry.closed = true
          this.subscriptions.delete(entry.id)
        }

        if (entry.onclose) entry.onclose(reason)
      }
    }

    if (entry.alreadyHaveEvent) params.alreadyHaveEvent = entry.alreadyHaveEvent
    if (entry.receivedEvent) params.receivedEvent = entry.receivedEvent
    if (entry.eoseTimeout) params.eoseTimeout = entry.eoseTimeout

    // nostr-tools <= 2.10.4 Subscription.fire() does
    // JSON.stringify(this.filters).substring(1) — it strips the first char
    // expecting an ARRAY of filters (so multiple filters splice into the REQ
    // message). A bare filter object would get its '{' stripped, producing
    // invalid JSON that relays reject with a NOTICE and then EOSE — the
    // subscription silently returns nothing. Always pass an array of filters.
    const filters = Array.isArray(entry.filters) ? entry.filters : [entry.filters]
    const sub = relay.subscribe(filters, params)
    entry.sub = sub
    entry.relay = relay

    return sub
  }

  _replaySubscriptions (relay) {
    for (const entry of this.subscriptions.values()) {
      if (entry.closed) continue
      if (entry.sub && !entry.sub.closed) continue
      try {
        this._attachSubscription(entry, relay)
      } catch (err) {
        this.lastError = err
        console.error('Error replaying relay subscription: ', err.message)
      }
    }
  }

  // Called by the relay when the socket closes or errors out.
  _handleRelayClose (relay) {
    if (this.relay !== relay) return

    this.relay = null
    this.lastError = new Error('Relay connection closed')

    if (this.autoReconnect) {
      this.state = RECONNECTING_STATE
      this._scheduleReconnect()
    } else {
      this.state = CLOSED_STATE
    }
  }

  _scheduleReconnect () {
    if (!this.autoReconnect) return
    if (this.reconnectTimer) return

    const attempt = this.reconnectAttempts
    this.reconnectAttempts = attempt + 1

    const exponential = Math.min(this.maxDelay, this.baseDelay * Math.pow(2, attempt))
    // Jitter: 50-100% of the exponential delay.
    const delay = Math.max(0, Math.round(exponential * (0.5 + 0.5 * this.random())))

    this.state = RECONNECTING_STATE
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch((err) => {
        // connect() already recorded the error and scheduled the next retry.
        console.error('Relay reconnect attempt failed: ', err.message)
      })
    }, delay)

    // Do not keep a node process alive just for a reconnect timer (tests).
    if (this.reconnectTimer && typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref()
    }
  }

  _clearReconnectTimer () {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  // Unrecoverable configuration errors should stop the reconnect loop.
  isUnrecoverableError (err) {
    if (!err) return false
    if (err.unrecoverable) return true
    const msg = err.message || ''
    if (/invalid url/i.test(msg)) return true
    if (/no websocket implementation/i.test(msg)) return true
    return false
  }

  // Change the relay URL: close the old socket, connect to the new URL, and
  // replay the active subscription registry. The URL is stored for future
  // reconnects.
  async setRelay (url) {
    const nextUrl = url || DEFAULT_RELAY_WS

    this.generation++
    this._clearReconnectTimer()
    this.reconnectAttempts = 0

    const prevRelay = this.relay
    this.relay = null
    if (prevRelay) {
      try {
        prevRelay.onclose = null
        prevRelay.close()
      } catch (err) {
        console.error('Error closing previous relay connection: ', err.message)
      }
    }

    // Abandon any in-flight connection attempt to the old URL.
    this.connectPromise = null
    this.url = nextUrl
    this.lastError = null
    this.state = CLOSED_STATE

    return this.connect()
  }

  getStatus () {
    return {
      state: this.state,
      url: this.url,
      lastError: this.lastError
    }
  }

  // Close the connection and stop reconnecting. Existing subscriptions remain
  // in the registry (they are replayed if connect() is called again).
  close () {
    this._clearReconnectTimer()
    this.reconnectAttempts = 0
    const prevRelay = this.relay
    this.relay = null
    if (prevRelay) {
      try {
        prevRelay.onclose = null
        prevRelay.close()
      } catch (err) {
        // ignore
      }
    }
    this.state = CLOSED_STATE
  }
}

// Module singleton: one app-owned connection shared across the whole session.
const relayConnection = new RelayConnection()

export default relayConnection
