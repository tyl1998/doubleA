#!/bin/sh
# relay 制品自检（P1-25b-8）：监听 / 转发 / 断连后不挂起 / 上游恢复后重连。
# 全程只走 127.0.0.1（构建期不依赖外网）。
set -eu

node - <<'NODE'
const { spawn } = require('node:child_process')
const net = require('node:net')

const RELAY_LISTEN_PORT = 13101
const relayScript = '/app/sandbox-relay.mjs'

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      client.pipe(client)
      client.on('error', () => undefined)
    })
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function connectOnce(payload) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: RELAY_LISTEN_PORT })
    let received = ''
    const timer = setTimeout(() => {
      socket.destroy()
      resolve({ ok: false, detail: 'timeout' })
    }, 3000)
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
      if (received.includes(payload)) {
        clearTimeout(timer)
        socket.end()
        resolve({ ok: true, detail: received })
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, detail: error.code ?? error.message })
    })
    socket.on('close', () => {
      clearTimeout(timer)
      if (received.includes(payload)) resolve({ ok: true, detail: received })
      else resolve({ ok: false, detail: received === '' ? 'closed' : received })
    })
  })
}

async function waitListening(attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    const result = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: RELAY_LISTEN_PORT }, () => {
        socket.destroy()
        resolve(true)
      })
      socket.on('error', () => resolve(false))
    })
    if (result) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('relay 没有在 5s 内监听')
}

async function main() {
  const upstream = await listen()
  const upstreamPort = upstream.address().port
  const relay = spawn(process.execPath, [relayScript], {
    env: {
      ...process.env,
      RELAY_LISTEN_HOST: '127.0.0.1',
      RELAY_LISTEN_PORT: String(RELAY_LISTEN_PORT),
      RELAY_TARGET_HOST: '127.0.0.1',
      RELAY_TARGET_PORT: String(upstreamPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let relayLog = ''
  relay.stdout.on('data', (chunk) => (relayLog += chunk.toString('utf8')))
  relay.stderr.on('data', (chunk) => (relayLog += chunk.toString('utf8')))

  try {
    await waitListening()
    const first = await connectOnce('relay-ping-1')
    if (!first.ok) throw new Error(`首次转发失败：${first.detail}\n${relayLog}`)

    await close(upstream)
    const down = await connectOnce('relay-ping-2')
    if (down.ok) throw new Error('上游断开后不应仍能转发')

    const upstreamAgain = await listen(upstreamPort)
    const second = await connectOnce('relay-ping-3')
    await close(upstreamAgain)
    if (!second.ok) throw new Error(`上游恢复后重连失败：${second.detail}\n${relayLog}`)

    process.stdout.write('relay selfcheck: ok（监听 / 转发 / 断连不挂起 / 恢复重连）\n')
  } finally {
    relay.kill('SIGTERM')
  }
}

main().catch((error) => {
  console.error(`relay selfcheck: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
NODE