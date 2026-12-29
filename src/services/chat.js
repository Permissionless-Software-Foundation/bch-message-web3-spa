/*
  Chat service: pure-Nostr encrypted chat over the app-owned RelayConnection.

  Chat messages are Nostr kind-1 events:
    - content: ECIES-encrypted JSON `{ message, senderAddr, ts }` (same
      bch-encrypt-lib path as the email screen)
    - tags: ONE composite t tag: [['t', 'psf-msg-chat:<recipientCashAddress>']]

  There is NO BCH signal transaction in this flow: the relay is the only
  transport. The recipient discovers messages by subscribing to a SINGLE
  tag-letter filter with an exact-match composite value:

    { kinds: [1], '#t': ['psf-msg-chat:<myCashAddress>'] }

  Why one composite tag value instead of the previous `#p` + `#t` pair?
  Live wire forensics against wss://nostr-relay.cashstack.nl showed that any
  single tag-letter filter (#t alone, #p alone, #d alone, #x alone) returns
  matching events, but any REQ combining TWO different tag letters (#t + #p,
  #t + #d, #t + #x) returns ZERO events even when matching events exist. The
  old `{ '#p': [...], '#t': ['psf-msg-chat'] }` discovery filter could
  therefore never match on the live relay. Folding chat-tag + recipient into a
  single exact-match `#t` value is portable across relays (plain NIP-01 tag
  filtering, no relay-specific multi-tag AND semantics needed) and lets the
  recipient compute the value from their own address with no pubkey-mapping
  service; sender identity still rides inside the encrypted payload.

  Note: relay discovery also required the array-wrap fix in relay-connection.js
  (nostr-tools <= 2.10.4 REQ serializer strips the first char of the filters,
  which corrupted bare-object filters into invalid JSON).
*/

// Global npm libraries
import { finalizeEvent } from 'nostr-tools/pure'
import EncryptLib from 'bch-encrypt-lib'
import BchMessage from 'bch-message-lib'
import { Buffer } from 'buffer'

const { PqCrypto } = BchMessage
const MLKEM_EK_BYTES = PqCrypto.MLKEM_EK_BYTES

// Base tag that separates chat events from email-inbox events.
export const CHAT_TAG = 'psf-msg-chat'

// Composite topic tag value for a recipient cash address.
export const chatTopicTag = (addr) => CHAT_TAG + ':' + addr

// Inverse of chatTopicTag(): extract the peer address, or null if not a chat tag.
export const peerFromTopicTag = (value) => (
  typeof value === 'string' && value.startsWith(CHAT_TAG + ':')
    ? value.slice(CHAT_TAG.length + 1)
    : null
)

// Number of days of history pulled on mount.
export const CHAT_HISTORY_DAYS = 7

// Placeholder peer for events that could not be decrypted.
export const UNKNOWN_PEER = 'unknown'

// Decode and validate a base64-encoded ML-KEM-768 encapsulation key. Returns
// a Uint8Array or null if the value is missing, malformed or the wrong size.
const decodeEkBase64 = (ekBase64) => {
  if (typeof ekBase64 !== 'string' || ekBase64.length === 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(ekBase64)) return null

  const buf = Buffer.from(ekBase64, 'base64')
  if (buf.length !== MLKEM_EK_BYTES) return null

  return new Uint8Array(buf)
}

// Compute the `since` timestamp (ms) for the history backfill.
export const historySinceMs = (days = CHAT_HISTORY_DAYS) => (
  Date.now() - days * 24 * 60 * 60 * 1000
)

// Friendly error message mirroring the email send screen.
export const pubKeyErrorMessage = (addr) => (
  `Could not find public key on the blockchain for address ${addr}.\n` +
  'An address must make at least 1 transaction to be able to lookup their public key for encryption.\n' +
  'If you think this is a mistake, try again.'
)

export class ChatService {
  constructor (localConfig = {}) {
    const { nostrBrowser, relayConnection, wallet, encryptLib } = localConfig

    if (!nostrBrowser) {
      throw new Error('Instance of NostrBrowser must be passed as nostrBrowser property when instantiating ChatService.')
    }

    this.nostrBrowser = nostrBrowser
    this.relayConnection = relayConnection || nostrBrowser.relayConnection

    if (!this.relayConnection) {
      throw new Error('A RelayConnection must be passed as relayConnection property when instantiating ChatService.')
    }

    // Wallet used for ECIES encryption/decryption and on-chain pubkey lookup.
    this.wallet = wallet || nostrBrowser.bchWallet

    // Injectable encrypt library (seam for unit tests).
    this.encryptLib = encryptLib || null

    // Dedupe cache for event IDs. Reconnect replay can re-deliver events.
    this.seenEventIds = new Set()

    // Cache of validated peer cash address -> public key (avoids an on-chain
    // lookup on every message). Cleared whenever the service is recreated.
    this.pubKeyCache = new Map()

    // Hybrid PQ key state. The peer ek cache maps peer cash address -> base64
    // ML-KEM-768 encapsulation key, learned from senderPqEk in decrypted
    // payloads. The keypair is the wallet's deterministic PQ identity, lazily
    // derived and cached per service instance.
    this.peerPqEkCache = new Map()
    this.pqKeypair = null
    this.myPqEkBase64 = null
  }

  _getEncryptLib () {
    if (!this.encryptLib) {
      this.encryptLib = new EncryptLib({ bchjs: this.wallet.bchjs })
    }
    return this.encryptLib
  }

  // Lazily derive and cache the wallet's ML-KEM-768 keypair { ek, dk }.
  async _getPqKeypair () {
    if (!this.pqKeypair) {
      this.pqKeypair = PqCrypto.getPqKeypair(this.wallet).catch((err) => {
        this.pqKeypair = null
        throw err
      })
    }
    return this.pqKeypair
  }

  // The wallet's own ek as base64, for embedding in outgoing payloads.
  async _getMyPqEkBase64 () {
    if (!this.myPqEkBase64) {
      const ek = await PqCrypto.getPqEk(this.wallet)
      this.myPqEkBase64 = Buffer.from(ek).toString('base64')
    }
    return this.myPqEkBase64
  }

  // Adopt a peer's ek from a decrypted payload, keyed by senderAddr. Invalid
  // or short values are silently skipped (never fail a read over a bad key).
  _adoptSenderPqEk (payload) {
    if (!payload || typeof payload !== 'object') return
    const senderAddr = payload.senderAddr
    if (typeof senderAddr !== 'string' || senderAddr === '') return

    const ek = decodeEkBase64(payload.senderPqEk)
    if (!ek) return

    this.peerPqEkCache.set(senderAddr, Buffer.from(ek).toString('base64'))
  }

  // Resolve the recipient's ML-KEM-768 ek (Uint8Array), or null for the
  // graceful v1 ECIES fallback. Self-sends use the wallet's own ek so
  // send-to-self is hybrid immediately.
  async _getRecipientPqEk (recipientAddr) {
    const cashAddr = (recipientAddr || '').trim()
    if (!cashAddr) return null

    const cached = decodeEkBase64(this.peerPqEkCache.get(cashAddr))
    if (cached) return cached

    if (cashAddr === this.getMyAddress()) {
      const myEk = decodeEkBase64(await this._getMyPqEkBase64())
      if (myEk) return myEk
    }

    return null
  }

  getMyAddress () {
    return (this.wallet && this.wallet.walletInfo && this.wallet.walletInfo.cashAddress) || ''
  }

  // Look up a recipient's public key on-chain. Throws the same friendly error
  // used by the email send screen when no pubkey can be found.
  async validateRecipient (addr) {
    const cashAddr = (addr || '').trim()
    if (!cashAddr) throw new Error('Enter a BCH address to start a chat.')

    if (this.pubKeyCache.has(cashAddr)) {
      return { cashAddr, pubKey: this.pubKeyCache.get(cashAddr) }
    }

    let pubKey = null
    try {
      pubKey = await this.wallet.getPubKey(cashAddr)
    } catch (err) {
      pubKey = null
    }
    if (!pubKey) throw new Error(pubKeyErrorMessage(cashAddr))

    this.pubKeyCache.set(cashAddr, pubKey)

    return { cashAddr, pubKey }
  }

  // Encrypt a chat payload `{ message, senderAddr, ts, senderPqEk }` to a
  // recipient's BCH pubkey. Hybrid PQ (v2) is used when the peer's ek is known;
  // otherwise the legacy v1 ECIES path is used byte-identically.
  async encryptChatPayload ({ message, recipientAddr, senderAddr, ts }) {
    const { pubKey } = await this.validateRecipient(recipientAddr)

    // Embed our own ek in EVERY payload (v1 ECIES included). This solves the
    // PQ key bootstrap with zero out-of-band exchange: the payload is already
    // E2E-encrypted, so the peer learns our ek on first read and can reply
    // hybrid; we learn theirs from their reply and upgrade the next send.
    let senderPqEk
    try {
      senderPqEk = await this._getMyPqEkBase64()
    } catch (err) {
      senderPqEk = undefined
    }

    const payload = {
      message,
      senderAddr: senderAddr || this.getMyAddress(),
      ts: ts !== undefined ? ts : Date.now(),
      senderPqEk
    }

    const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8')

    const recipientPqEk = await this._getRecipientPqEk(recipientAddr)
    if (recipientPqEk) {
      // v2 hybrid: pass raw UTF-8 JSON bytes. decryptAny() returns their hex.
      return PqCrypto.encryptHybrid({
        recipientEcPubKey: pubKey,
        recipientPqEk,
        plaintext: payloadBuf
      })
    }

    // v1 ECIES: encrypt the hex-encoded payload, byte-identical to before.
    return this._getEncryptLib().encryption.encryptFile(pubKey, payloadBuf.toString('hex'))
  }

  // Build and sign a chat event with the wallet's WIF (same key derivation as
  // NostrBrowser.buildMessage).
  buildChatEvent ({ encryptedStr, recipientAddr, createdAt }) {
    const wif = this.wallet.walletInfo.privateKey
    const { privKeyBuf } = this.nostrBrowser.bchNostr.keys.createNostrPubKeyFromWif({ wif })

    const eventTemplate = {
      kind: 1,
      created_at: createdAt || Math.floor(Date.now() / 1000),
      tags: [
        ['t', chatTopicTag(recipientAddr)]
      ],
      content: encryptedStr
    }

    return finalizeEvent(eventTemplate, privKeyBuf)
  }

  // Build the signed event + optimistic UI message record for an outgoing
  // message. Throws before anything is appended if encryption fails.
  async prepareMessage ({ message, recipientAddr, ts }) {
    const myAddr = this.getMyAddress()
    const messageTs = ts !== undefined ? ts : Date.now()

    const encryptedStr = await this.encryptChatPayload({
      message,
      recipientAddr,
      senderAddr: myAddr,
      ts: messageTs
    })

    const event = this.buildChatEvent({ encryptedStr, recipientAddr })

    // Mark as seen so a live echo of our own event is not duplicated.
    this.markSeen(event.id)

    const parsedMessage = {
      id: event.id,
      eventId: event.id,
      peerAddr: recipientAddr,
      senderAddr: myAddr,
      direction: 'out',
      text: message,
      ts: messageTs,
      createdAt: event.created_at,
      status: 'sending',
      error: null,
      decryptError: false,
      event
    }

    return { event, message: parsedMessage }
  }

  async publish (event) {
    return this.relayConnection.publish(event)
  }

  markSeen (eventId) {
    if (!eventId) return false
    if (this.seenEventIds.has(eventId)) return false
    this.seenEventIds.add(eventId)
    return true
  }

  isSeen (eventId) {
    return this.seenEventIds.has(eventId)
  }

  // Decrypt an event's content using the wallet WIF. Handles both hybrid v2
  // and legacy v1 payloads (via PqCrypto.decryptAny), then adopts the sender's
  // embedded ek for future hybrid replies.
  async decryptEvent (ev) {
    const wif = this.wallet.walletInfo.privateKey

    let recipientPqDk
    if (PqCrypto.isHybridPayload(ev.content)) {
      const keypair = await this._getPqKeypair()
      recipientPqDk = keypair.dk
    }

    const messageHex = await PqCrypto.decryptAny({
      payloadHex: ev.content,
      privKey: wif,
      recipientPqDk,
      encryptLib: this._getEncryptLib()
    })

    const jsonStr = Buffer.from(messageHex, 'hex').toString('utf8')
    const payload = JSON.parse(jsonStr)

    this._adoptSenderPqEk(payload)

    return payload
  }

  // Convert a raw Nostr event into a UI message record. Decryption failures
  // (e.g. an event not encrypted to this wallet) become a placeholder instead
  // of throwing.
  async parseEvent (ev) {
    const myAddr = this.getMyAddress()
    const base = {
      id: ev.id,
      eventId: ev.id,
      createdAt: ev.created_at,
      ts: (ev.created_at || 0) * 1000,
      status: 'confirmed',
      error: null,
      decryptError: false,
      event: ev
    }

    let payload
    try {
      payload = await this.decryptEvent(ev)
    } catch (err) {
      return {
        ...base,
        peerAddr: UNKNOWN_PEER,
        senderAddr: '',
        direction: 'in',
        text: '',
        decryptError: true
      }
    }

    const senderAddr = (payload && payload.senderAddr) || ''
    const text = (payload && payload.message) || ''
    const ts = (payload && payload.ts !== undefined) ? payload.ts : base.ts

    let peerAddr = senderAddr
    let direction = 'in'

    // An event whose senderAddr is my own address is my own outgoing message
    // (e.g. echoed back by the relay, or a self-chat). Peer is derived from
    // the composite t tag ('psf-msg-chat:<recipientAddr>').
    if (myAddr && senderAddr === myAddr) {
      direction = 'out'
      const topicTag = (ev.tags || []).find(tag => tag[0] === 't' && peerFromTopicTag(tag[1]) !== null)
      peerAddr = (topicTag && peerFromTopicTag(topicTag[1])) || myAddr
    }

    return {
      ...base,
      peerAddr: peerAddr || UNKNOWN_PEER,
      senderAddr,
      direction,
      text,
      ts
    }
  }

  // Build a relay filter for chat events addressed to this wallet.
  // Single tag-letter filter with an exact-match composite value: the live
  // relay returns nothing for REQs combining two different tag letters.
  buildFilter ({ sinceMs } = {}) {
    const filter = {
      kinds: [1],
      '#t': [chatTopicTag(this.getMyAddress())]
    }
    if (sinceMs !== undefined) {
      filter.since = Math.floor(sinceMs / 1000)
    }
    return filter
  }

  // One-shot history backfill. Closes the temporary subscription at EOSE
  // (close() closes only the sub; the shared socket stays open).
  startHistoryBackfill (handlers = {}) {
    const { sinceMs, onHistory, onError } = handlers
    const since = sinceMs !== undefined ? sinceMs : historySinceMs()
    const filter = this.buildFilter({ sinceMs: since })

    const messages = []
    const pending = []
    let handle = null
    let finished = false

    const closeSub = () => {
      if (handle) {
        handle.close()
        handle = null
      }
    }

    const finish = () => {
      if (finished) return
      finished = true
      closeSub()

      Promise.all(pending)
        .then(() => {
          const sorted = messages.slice().sort((a, b) => a.ts - b.ts)
          if (onHistory) onHistory(sorted)
        })
        .catch((err) => {
          if (onError) onError(err)
        })
    }

    handle = this.relayConnection.subscribe(filter, {
      onevent: (ev) => {
        if (!this.markSeen(ev.id)) return
        const job = this.parseEvent(ev)
          .then((msg) => { messages.push(msg) })
          .catch((err) => {
            if (onError) onError(err)
          })
        pending.push(job)
      },
      oneose: () => finish()
    })

    // If the relay was offline, the sub stays in the RelayConnection registry
    // and is replayed on reconnect, eventually emitting EOSE.
    return {
      close: () => {
        finished = true
        closeSub()
      }
    }
  }

  // Persistent live subscription (no `since`). Replayed automatically by
  // RelayConnection after reconnects.
  startLiveSubscription (handlers = {}) {
    const { onMessage, onError } = handlers
    const filter = this.buildFilter()

    const handle = this.relayConnection.subscribe(filter, {
      onevent: (ev) => {
        if (!this.markSeen(ev.id)) return
        this.parseEvent(ev)
          .then((msg) => {
            if (onMessage) onMessage(msg)
          })
          .catch((err) => {
            if (onError) onError(err)
          })
      }
    })

    return handle
  }
}

export default ChatService
