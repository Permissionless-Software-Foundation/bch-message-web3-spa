/*
  React context that provides the app-owned Nostr relay connection and the
  shared NostrBrowser instance to every screen.

  The provider is mounted in AppBody, above the <Routes> element, so it lives
  for the whole session: navigating between screens never tears down the relay
  socket.
*/

// Global npm libraries
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'

// Local libraries
import { RelayConnection, DEFAULT_RELAY_WS } from '../services/relay-connection'
import NostrBrowser from '../services/nostr'

const RelayContext = createContext(null)

export function RelayProvider (props) {
  const { children, bchWallet, relayWs } = props

  const relayUrl = relayWs || DEFAULT_RELAY_WS

  // ONE RelayConnection instance for the lifetime of the provider.
  const [relayConnection] = useState(() => new RelayConnection({ relayWs: relayUrl }))

  // ONE NostrBrowser instance, created once a wallet is available. It is
  // re-created only if the wallet object itself is replaced.
  const nostrBrowserRef = useRef(null)
  if (bchWallet && (!nostrBrowserRef.current || nostrBrowserRef.current.bchWallet !== bchWallet)) {
    nostrBrowserRef.current = new NostrBrowser({
      bchWallet,
      relayWs: relayUrl,
      relayConnection
    })
  }
  const nostrBrowser = nostrBrowserRef.current

  // When the user changes the relay, swap the shared connection over to the
  // new URL (and keep the shared NostrBrowser's relayWs in sync for the
  // chain-polling read path).
  const prevRelayUrlRef = useRef(relayUrl)
  useEffect(() => {
    if (prevRelayUrlRef.current === relayUrl) return
    prevRelayUrlRef.current = relayUrl

    if (nostrBrowserRef.current) {
      nostrBrowserRef.current.relayWs = relayUrl
    }

    relayConnection.setRelay(relayUrl).catch((err) => {
      console.error('Error switching relay: ', err.message)
    })
  }, [relayUrl, relayConnection])

  const value = useMemo(
    () => ({ nostrBrowser, relayConnection }),
    [nostrBrowser, relayConnection]
  )

  return (
    <RelayContext.Provider value={value}>
      {children}
    </RelayContext.Provider>
  )
}

export function useNostr () {
  const context = useContext(RelayContext)
  if (!context) {
    throw new Error('useNostr() must be used inside a RelayProvider')
  }
  return context
}

export default RelayContext
