const againMs = 1000

/**
 * The events of the service for the control page, named and shaped as an EventSource gives them. That would take one of
 * the few connections that a browser opens to a server at a time, for as long as the page is open, and so would every
 * request that waits for an answer. With enough pages a stop would have to wait too. A WebSocket is counted apart from
 * those, and it is already open when a stop is pressed, so the stop goes out on it.
 */
export class SocketEvents extends EventTarget {
  #url
  #socket!: WebSocket
  /** Like EventSource: it always connects again. */
  readyState: number = EventSource.CONNECTING

  constructor(path: string) {
    super()
    this.#url = 'ws://' + location.host + path
    this.#open()
  }

  #open() {
    const socket = this.#socket = new WebSocket(this.#url)
    socket.onopen = () => {
      this.readyState = EventSource.OPEN
      this.dispatchEvent(new Event('open'))
    }
    socket.onmessage = ({ data }: MessageEvent<string>) => {
      const [, name = 'message', json] = data.match(/^(?:event: (.*)\n)?(?:id: .*\n)?data: (.*)\n\n$/)!
      this.dispatchEvent(new MessageEvent(name, { data: json }))
    }
    socket.onclose = () => {
      this.readyState = EventSource.CONNECTING
      this.dispatchEvent(new Event('error'))
      setTimeout(() => this.#open(), againMs)
    }
  }

  /** Returns whether it is on its way. */
  send(data: object) {
    if (this.#socket.readyState !== WebSocket.OPEN) return false
    this.#socket.send(JSON.stringify(data))
    return true
  }
}
