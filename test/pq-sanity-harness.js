/*
  Node sanity harness for the SPA chat hybrid post-quantum (PQ) wiring.

  Proves:
    1. Legacy v1 ECIES payload (payload JSON with senderPqEk) round-trips
       through EncryptLib -> PqCrypto.decryptAny.
    2. Hybrid v2 payload round-trips through PqCrypto.encryptHybrid ->
       PqCrypto.decryptAny.
    3. ChatService bootstraps a peer ek from a v1 message (senderPqEk
       adoption), then upgrades the reply to hybrid v2.
    4. Corrupt/short senderPqEk values are silently skipped.

  Wallets are derived from throwaway mnemonics; no network calls are made.
*/

const path = require('path')
const fs = require('fs')
const esbuild = require('esbuild')
const EncryptLib = require('bch-encrypt-lib')
const BchMessage = require('bch-message-lib')
const BchWallet = require('minimal-slp-wallet')

const { PqCrypto } = BchMessage

const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const MNEMONIC_B = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'

const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

const pass = (msg) => console.log(`PASS ${msg}`)

// Transpile src/services/chat.js (ESM) to CJS so Node can require it.
async function loadChatService () {
  const outfile = path.join(__dirname, '..', `.chat-service-harness-${process.pid}.cjs`)
  await esbuild.build({
    entryPoints: [path.join(__dirname, '..', 'src', 'services', 'chat.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['bch-encrypt-lib', 'bch-message-lib', 'nostr-tools/pure', 'buffer'],
    outfile,
    logLevel: 'silent'
  })
  const mod = require(outfile)
  fs.unlinkSync(outfile)
  return mod.ChatService
}

async function makeWallet (mnemonic) {
  const wallet = new BchWallet(mnemonic, {
    interface: 'consumer-api',
    restURL: 'https://free-bch.fullstack.cash',
    noUpdate: true
  })
  await wallet.walletInfoPromise
  return wallet
}

async function main () {
  const ChatService = await loadChatService()

  const walletA = await makeWallet(MNEMONIC_A)
  const walletB = await makeWallet(MNEMONIC_B)

  const addrA = walletA.walletInfo.cashAddress
  const addrB = walletB.walletInfo.cashAddress
  const pubA = walletA.walletInfo.publicKey
  const pubB = walletB.walletInfo.publicKey

  // Offline pubkey lookups (no chain/network access in this harness).
  const pubKeyFor = { [addrA]: pubA, [addrB]: pubB }
  walletA.getPubKey = async (addr) => pubKeyFor[(addr || '').trim()] || null
  walletB.getPubKey = async (addr) => pubKeyFor[(addr || '').trim()] || null

  const encryptLib = new EncryptLib({ bchjs: walletB.bchjs })

  const kpA = await PqCrypto.getPqKeypair(walletA)
  const kpB = await PqCrypto.getPqKeypair(walletB)
  const ekAB64 = Buffer.from(kpA.ek).toString('base64')
  const ekBB64 = Buffer.from(kpB.ek).toString('base64')

  assert(kpA.ek.length === PqCrypto.MLKEM_EK_BYTES, 'A ek is 1184 bytes')
  assert(kpB.ek.length === PqCrypto.MLKEM_EK_BYTES, 'B ek is 1184 bytes')

  // --- 1. Direct v1 EncryptLib -> decryptAny round-trip -------------------
  const v1Payload = {
    message: 'direct v1 payload',
    senderAddr: addrA,
    ts: 1700000000000,
    senderPqEk: ekAB64
  }
  const v1PlainHex = Buffer.from(JSON.stringify(v1Payload), 'utf8').toString('hex')
  const v1Cipher = await encryptLib.encryption.encryptFile(pubB, v1PlainHex)
  assert(!PqCrypto.isHybridPayload(v1Cipher), 'v1 cipher is not a hybrid payload')

  const v1DecHex = await PqCrypto.decryptAny({
    payloadHex: v1Cipher,
    privKey: walletB.walletInfo.privateKey,
    encryptLib
  })
  const v1Decoded = JSON.parse(Buffer.from(v1DecHex, 'hex').toString('utf8'))
  assert(v1Decoded.message === v1Payload.message, 'v1 message matches')
  assert(v1Decoded.senderAddr === addrA, 'v1 senderAddr matches')
  assert(v1Decoded.senderPqEk === ekAB64, 'v1 senderPqEk matches')
  pass('v1 EncryptLib -> decryptAny round-trip')

  // --- 2. Direct hybrid encryptHybrid -> decryptAny round-trip -------------
  const hybridPayload = {
    message: 'direct hybrid payload',
    senderAddr: addrB,
    ts: 1700000001000,
    senderPqEk: ekBB64
  }
  const hybridCipher = PqCrypto.encryptHybrid({
    recipientEcPubKey: pubB,
    recipientPqEk: kpB.ek,
    plaintext: Buffer.from(JSON.stringify(hybridPayload), 'utf8')
  })
  assert(PqCrypto.isHybridPayload(hybridCipher), 'hybrid cipher identified as v2')

  const hybridDecHex = await PqCrypto.decryptAny({
    payloadHex: hybridCipher,
    privKey: walletB.walletInfo.privateKey,
    recipientPqDk: kpB.dk,
    encryptLib
  })
  const hybridDecoded = JSON.parse(Buffer.from(hybridDecHex, 'hex').toString('utf8'))
  assert(hybridDecoded.message === hybridPayload.message, 'hybrid message matches')
  assert(hybridDecoded.senderPqEk === ekBB64, 'hybrid senderPqEk matches')
  pass('hybrid encryptHybrid -> decryptAny round-trip')

  // --- 3. ChatService v1 bootstrap + senderPqEk adoption + hybrid reply ---
  const serviceA = new ChatService({
    nostrBrowser: {},
    relayConnection: {},
    wallet: walletA
  })
  const serviceB = new ChatService({
    nostrBrowser: {},
    relayConnection: {},
    wallet: walletB
  })

  // A has never seen B's ek -> first message must fall back to v1, carrying
  // A's own ek embedded in the payload.
  const bootstrapCipher = await serviceA.encryptChatPayload({
    message: 'bootstrap v1 from A',
    recipientAddr: addrB,
    senderAddr: addrA,
    ts: 1700000002000
  })
  assert(!PqCrypto.isHybridPayload(bootstrapCipher), 'first A->B message is v1')

  const bootstrapDecrypted = await serviceB.decryptEvent({ content: bootstrapCipher })
  assert(bootstrapDecrypted.message === 'bootstrap v1 from A', 'B decrypts v1 message')
  assert(bootstrapDecrypted.senderPqEk === ekAB64, 'v1 payload embeds A senderPqEk')
  assert(serviceB.peerPqEkCache.get(addrA) === ekAB64, 'B adopted A ek from v1 payload')
  pass('v1 round-trip + senderPqEk adoption (B cached A ek)')

  // B now knows A's ek -> reply uses hybrid v2 and embeds B's own ek.
  const replyCipher = await serviceB.encryptChatPayload({
    message: 'hybrid reply from B',
    recipientAddr: addrA,
    senderAddr: addrB,
    ts: 1700000003000
  })
  assert(PqCrypto.isHybridPayload(replyCipher), 'B->A reply upgrades to hybrid')

  const replyDecrypted = await serviceA.decryptEvent({ content: replyCipher })
  assert(replyDecrypted.message === 'hybrid reply from B', 'A decrypts hybrid reply')
  assert(replyDecrypted.senderPqEk === ekBB64, 'hybrid payload embeds B senderPqEk')
  assert(serviceA.peerPqEkCache.get(addrB) === ekBB64, 'A adopted B ek from hybrid payload')
  pass('hybrid round-trip + senderPqEk adoption (A cached B ek)')

  // A now knows B's ek -> follow-up is hybrid too.
  const followupCipher = await serviceA.encryptChatPayload({
    message: 'hybrid follow-up from A',
    recipientAddr: addrB,
    senderAddr: addrA,
    ts: 1700000004000
  })
  assert(PqCrypto.isHybridPayload(followupCipher), 'A->B follow-up is hybrid')
  const followupDecrypted = await serviceB.decryptEvent({ content: followupCipher })
  assert(followupDecrypted.message === 'hybrid follow-up from A', 'B decrypts hybrid follow-up')
  pass('hybrid follow-up round-trip after ek adoption')

  // Send-to-self is hybrid immediately (own ek derived deterministically).
  const selfCipher = await serviceA.encryptChatPayload({
    message: 'hybrid send to self',
    recipientAddr: addrA,
    senderAddr: addrA,
    ts: 1700000005000
  })
  assert(PqCrypto.isHybridPayload(selfCipher), 'send-to-self uses hybrid')
  const selfDecrypted = await serviceA.decryptEvent({ content: selfCipher })
  assert(selfDecrypted.message === 'hybrid send to self', 'send-to-self decrypts')
  pass('hybrid send-to-self round-trip')

  // --- 4. Corrupt/short senderPqEk is silently skipped ---------------------
  serviceB.peerPqEkCache.delete(addrA)

  const corruptPayload = {
    message: 'corrupt sender ek',
    senderAddr: addrA,
    ts: 1700000006000,
    senderPqEk: Buffer.alloc(100).toString('base64')
  }
  const corruptPlainHex = Buffer.from(JSON.stringify(corruptPayload), 'utf8').toString('hex')
  const corruptCipher = await encryptLib.encryption.encryptFile(pubB, corruptPlainHex)

  const corruptDecrypted = await serviceB.decryptEvent({ content: corruptCipher })
  assert(corruptDecrypted.message === 'corrupt sender ek', 'corrupt ek payload still decrypts')
  assert(!serviceB.peerPqEkCache.has(addrA), 'short senderPqEk was not cached')
  pass('corrupt/short senderPqEk silently skipped')

  console.log('ALL PASS')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
