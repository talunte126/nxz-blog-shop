// Node.js shim for the `cloudflare:sockets` module, used only by scripts/node-server.mjs
// (esbuild alias) so the same Worker SMTP client can run in local preview and end-to-end tests.
// Implements the subset of the Workers Socket API used by src/lib/smtp.ts:
//   connect(address, options) -> { readable, writable, closed, opened, upgraded, secureTransport, startTls(), close() }
import net from 'node:net'
import tls from 'node:tls'

function wrapSocket(raw, host, allowStartTls) {
  let upgraded = false
  let settle
  const closed = new Promise((resolve) => {
    settle = resolve
  })
  const listeners = []
  const on = (event, fn) => {
    raw.on(event, fn)
    listeners.push([event, fn])
  }
  const detach = () => {
    for (const [ev, fn] of listeners.splice(0)) raw.removeListener(ev, fn)
  }
  const readable = new ReadableStream({
    start(controller) {
      on('data', (chunk) => {
        try {
          controller.enqueue(new Uint8Array(chunk))
        } catch {
          // stream already closed
        }
      })
      on('end', () => {
        try {
          controller.close()
        } catch {}
        settle()
      })
      on('close', () => {
        try {
          controller.close()
        } catch {}
        settle()
      })
      on('error', (err) => {
        try {
          controller.error(err)
        } catch {}
        settle()
      })
    },
    cancel() {
      detach()
    },
  })
  const writable = new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        raw.write(chunk, (err) => (err ? reject(err) : resolve()))
      })
    },
    close() {
      raw.end()
    },
    abort() {
      raw.destroy()
    },
  })
  const socket = {
    get readable() {
      return readable
    },
    get writable() {
      return writable
    },
    get closed() {
      return closed
    },
    get opened() {
      return Promise.resolve({ remoteAddress: raw.remoteAddress, localAddress: raw.localAddress })
    },
    get upgraded() {
      return upgraded
    },
    get secureTransport() {
      if (raw instanceof tls.TLSSocket) return 'on'
      return allowStartTls ? 'starttls' : 'off'
    },
    close() {
      try {
        raw.destroy()
      } catch {}
      settle()
      return Promise.resolve()
    },
    startTls(options = {}) {
      if (!allowStartTls) throw new Error('startTls() is only available when secureTransport is "starttls"')
      detach()
      raw.pause()
      const secured = tls.connect({
        socket: raw,
        servername: options.expectedServerHostname || host,
        rejectUnauthorized: true,
      })
      upgraded = true
      return wrapSocket(secured, host, false)
    },
  }
  return socket
}

export function connect(address, options = {}) {
  let host = ''
  let port = 0
  if (typeof address === 'string') {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address)
    host = m ? m[1] : address
    port = m ? Number(m[2]) : 0
  } else {
    host = address.hostname
    port = Number(address.port)
  }
  const mode = options && options.secureTransport ? options.secureTransport : 'off'
  const raw =
    mode === 'on'
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: true })
      : net.connect({ host, port })
  return wrapSocket(raw, host, mode === 'starttls')
}
