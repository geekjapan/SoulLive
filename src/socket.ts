import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

/** Where a page's events go: the answer to GET /events, or a socket. */
export interface Client {
  /** False when it does not keep up. Then 'drain' tells when it does again. */
  write(text: string): boolean
  once(event: 'drain', run: () => void): unknown
  on(event: 'close', run: () => void): unknown
  destroy(): unknown
}

/** What a page sends is short. Anything longer is refused. */
const maxBytes = 1024

/**
 * Answers a WebSocket request (RFC 6455) whose sender was already checked. Text goes both ways, and receive gets what
 * the page sent. Browsers count these connections apart from the few that they open to one server at a time.
 */
export function openSocket(req: IncomingMessage, socket: Duplex, head: Buffer, receive: (text: string) => void): Client | undefined {
  if (!socket.listenerCount('error')) socket.on('error', () => socket.destroy())
  const { 'sec-websocket-key': key, 'sec-websocket-version': version } = req.headers
  if (!key || version !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  // A stop is small and must not wait for more to send.
  if ('setNoDelay' in socket) (socket as import('node:net').Socket).setNoDelay(true).setTimeout(0)

  function frame(opcode: number, data: Buffer) {
    const { length } = data
    const header = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10)
    header[0] = 0x80 | opcode
    header[1] = length < 126 ? length : length < 65536 ? 126 : 127
    if (header.length === 4) header.writeUInt16BE(length, 2)
    if (header.length === 10) header.writeBigUInt64BE(BigInt(length), 2)
    return Buffer.concat([header, data])
  }
  let left = Buffer.alloc(0)
  let closed = false
  /** Takes one whole message off what arrived. Returns whether there may be another. */
  function take() {
    if (closed || left.length < 2) return false
    const opcode = left[0]! & 15
    const short = left[1]! & 127
    // Browsers send such messages in one masked piece. Anything with 64-bit length is already over maxBytes,
    // and RFC 6455 limits control frames (opcode >= 8) to 125 bytes.
    if (short === 127 || (opcode >= 8 && short > 125) || (left[0]! & 0xf0) !== 0x80 || !(left[1]! & 128)) {
      return void socket.destroy()
    }
    const start = short === 126 ? 8 : 6
    if (left.length < start) return false
    const length = short === 126 ? left.readUInt16BE(2) : short
    if (length > maxBytes) return void socket.destroy()
    if (left.length < start + length) return false
    const data = Buffer.from(left.subarray(start, start + length))
    for (let i = 0; i < length; i++) data[i]! ^= left[start - 4 + i % 4]!
    left = left.subarray(start + length)
    if (opcode === 1) receive(data.toString())
    else if (opcode === 8) {
      // RFC 6455: a Close body is either empty or at least a 2-byte status code; ignore all frames after Close.
      if (length === 1) return void socket.destroy()
      closed = true
      left = Buffer.alloc(0)
      socket.end(frame(8, data.subarray(0, 2)))
      return false
    } else if (opcode === 9) socket.write(frame(10, data))
    else if (opcode !== 10) return void socket.destroy()
    return true
  }
  const more = (chunk: Buffer) => {
    if (closed || socket.destroyed) return
    left = Buffer.concat([left, chunk])
    while (!closed && !socket.destroyed && take());
  }
  if (head.length) queueMicrotask(() => {
    if (!closed && !socket.destroyed) more(head)
    socket.on('data', more)
  })
  else socket.on('data', more)
  return {
    write: text => !closed && !socket.destroyed && socket.write(frame(1, Buffer.from(text))),
    once: (event, run) => socket.once(event, run),
    on: (event, run) => socket.on(event, run),
    destroy: () => { closed = true; socket.destroy() }
  }
}
