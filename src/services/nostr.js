/*
  Implementing nostr natively in the browser, rather than using a library
  intended for node.js
*/

// Global npm libraries
// import { finalizeEvent } from '@chris.troutner/nostr-tools/pure'
// import { Relay } from '@chris.troutner/nostr-tools/relay'
// import BchNostr from 'bch-nostr'
// import * as nip19 from '@chris.troutner/nostr-tools/nip19'

import { finalizeEvent, verifyEvent } from 'nostr-tools/pure'
import { AbstractRelay } from 'nostr-tools/abstract-relay'
import BchNostr from 'bch-nostr'
import * as nip19 from 'nostr-tools/nip19'
import { DEFAULT_RELAY_WS } from './relay-connection'

// Default Nostr relay used when the user has not configured one.
export { DEFAULT_RELAY_WS }

// Local storage key used to persist the user-configured Nostr relay.
export const RELAY_WS_LOCAL_STORAGE_KEY = 'psfMessageRelayWs'

class NostrBrowser {
  constructor (localConfig = {}) {
    if (!localConfig.bchWallet) {
      throw new Error('Instance of minimal-slp-wallet must be passed as wallet property when instantiating the bch-dex-lib library.')
    }

    this.bchWallet = localConfig.bchWallet
    this.relayWs = localConfig.relayWs || DEFAULT_RELAY_WS

    // Optional app-owned relay connection. When provided, messages are
    // published over the shared socket instead of opening a new connection
    // (and closing it) for every message.
    this.relayConnection = localConfig.relayConnection || null

    this.bchNostr = new BchNostr({
      relayWs: this.relayWs,
      topic: 'bch-dex-test-topic-01'
    })
  }

  // Send Message
  async buildMessage (inObj = {}) {
    try {
      // console.log('this.bchWallet: ', this.bchWallet)

      const { encryptedStr } = inObj
      // console.log('encryptedStr: ', encryptedStr)

      const wif = this.bchWallet.walletInfo.privateKey
      // const { privKeyBuf, nostrPubKey } =
      //   this.bchNostr.keys.createNostrPubKeyFromWif({ wif })
      const { privKeyBuf } =
        this.bchNostr.keys.createNostrPubKeyFromWif({ wif })

      const relayWs = this.relayWs

      const eventTemplate = {
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags: [],
        content: encryptedStr
      }
      // Sign the post
      const signedEvent = finalizeEvent(eventTemplate, privKeyBuf)
      // console.log('signedEvent: ', signedEvent)
      const eventId = signedEvent.id

      if (this.relayConnection) {
        // Publish over the app-owned shared relay connection.
        await this.relayConnection.publish(signedEvent)
      } else {
        // Backward-compatible path: connect and close per message.
        //
        // Connect to the relay using the browser's native WebSocket.
        //
        // NOTE: Relay.connect() from 'nostr-tools/relay' takes NO options -- the
        // module-scoped default WebSocket implementation resolves to node-ws,
        // which throws in browsers ("ws does not work in the browser"), so the
        // socket never opens and nostr-tools' 4,400 ms connection timer rejects
        // with "connection timed out". AbstractRelay.connect() forwards the
        // websocketImplementation option, so use it with the native WebSocket
        // (bound to window to avoid Illegal-invocation errors).
        const relay = await AbstractRelay.connect(relayWs, {
          verifyEvent,
          websocketImplementation: window.WebSocket.bind(window)
        })
        // console.log(`connected to ${relay.url}`)

        // Publish the message to the relay.
        await relay.publish(signedEvent)

        // Close the connection to the relay.
        relay.close()
      }

      // const eventId = await this.bchNostr.post.uploadToNostr(inObj)

      const noteId = this.eventId2note(eventId)

      // const eventId = 'test1'
      // const noteId = 'test2'

      return { eventId, noteId }
    } catch (err) {
      console.log('Error in nostr.js/testNostrUpload()')
      throw err
    }
  }

  // Convert an Event ID into a `noteabc..` syntax that Astral expects.
  // This can be used to generate a link to Astral to display the post.
  eventId2note (eventId) {
    return nip19.noteEncode(eventId)
  }

  // Generate and broadcast a PS001 message signal.
  async sendMsgSignal (inObj) {
    try {
      const { addr, subject, eventId } = inObj

      // Create and broadcast a message signal on the BCH blockchain.
      const sendObj = {
        wallet: this.bchWallet,
        addr,
        subject,
        eventId
      }
      const { txid } = await this.bchNostr.signal.sendMsgSignal(sendObj)

      return { txid }
    } catch (err) {
      console.error('Error in services/nostr.js/sendMsgSignal(): ', err.message)

      if (err.message.includes('BCH UTXO list is empty')) {
        throw new Error(`
          The encrypted message was sent, but your wallet has no BCH to send a signal transaction.
          The user will not know how to access your message. Add some BCH to your wallet and try again.
          `
        )
      }

      throw err
    }
  }

  // Get address messages
  async checkMessages (limit = 0) {
    const checkObj = {
      wallet: this.bchWallet,
      addr: this.bchWallet.walletInfo.cashAddress,
      limit
    }

    const msgs = await this.bchNostr.signal.checkMsgs(checkObj)
    console.log('msgs: ', msgs)

    return msgs
  }

  // Read a message from a transaction id
  async msgRead (txid) {
    try {
      // Retrieve the encrypted message from the Nostr relay.
      const readObj = {
        txid,
        wallet: this.bchWallet,
        relayWs: this.relayWs
      }
      const result = await this.bchNostr.read.getNostrMsgFromTxid(readObj)
      console.log('result: ', result)
      return result
    } catch (error) {
      console.error('Error in msgRead()')
      throw error
    }
  }
}

export default NostrBrowser
