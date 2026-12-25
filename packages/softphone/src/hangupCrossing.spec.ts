import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Softphone, type SoftCall } from './index.js'

const SDP = ['v=0', 'o=- 1 1 IN IP4 192.0.2.1', 's=-', 't=0 0', 'm=audio 4000 RTP/AVP 0', 'c=IN IP4 192.0.2.1', 'a=sendrecv', ''].join('\r\n')

class Peer extends EventTarget {
  iceGatheringState = 'complete'
  iceConnectionState = 'new'
  signalingState = 'stable'
  localDescription = { type: 'offer', sdp: SDP }
  addTrack = vi.fn()
  getSenders = () => []
  createOffer = async () => ({ type: 'offer', sdp: SDP })
  setLocalDescription = async () => undefined
  setRemoteDescription = async () => undefined
  close = vi.fn()
}

/** A SIP server at the other end of the WebSocket of a real JsSIP: what it received, and the answers the test sends. */
const sipServer = () => {
  const received: string[] = []
  const socket = {
    url: 'wss://sip.test/ws',
    via_transport: 'WSS',
    sip_uri: 'sip:sip.test;transport=ws',
    onconnect: () => undefined as void,
    ondisconnect: () => undefined as void,
    ondata: (_message: string) => undefined as void,
    connect: () => void setTimeout(() => socket.onconnect()),
    disconnect: () => undefined,
    isConnected: () => true,
    isConnecting: () => false,
    send: (message: string) => {
      received.push(message)
      if (/^(REGISTER|BYE|CANCEL) /.test(message)) setTimeout(() => answer(message, '200 OK'))
      return true
    }
  }
  const answer = (request: string, status: string, sdp = '') => {
    const copied = request.split('\r\n').filter(line => /^(Via|From|Call-ID|CSeq):/i.test(line))
    const to = request.split('\r\n').find(line => /^To:/i.test(line))!
    const contact = /^REGISTER /.test(request) ? request.split('\r\n').find(line => /^Contact:/i.test(line))! : 'Contact: <sip:102@192.0.2.1;transport=ws>'
    socket.ondata([`SIP/2.0 ${status}`, ...copied, /tag=/.test(to) ? to : `${to};tag=bob`, contact, ...(sdp ? ['Content-Type: application/sdp'] : []), `Content-Length: ${sdp.length}`, '', sdp].join('\r\n'))
  }
  const methods = () => received.map(m => m.split(' ')[0]).filter(m => m !== 'REGISTER')
  return { socket, answer, methods, invite: () => received.find(m => m.startsWith('INVITE '))! }
}

describe('hanging up a call that rings, with JsSIP itself', () => {
  let phone: Softphone
  let server: ReturnType<typeof sipServer>
  let call: SoftCall

  beforeEach(async () => {
    const track = { kind: 'audio', enabled: true, stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
    vi.stubGlobal('window', Object.assign(new EventTarget(), { RTCPeerConnection: Peer }))
    vi.stubGlobal('RTCPeerConnection', Peer)
    vi.stubGlobal('RTCSessionDescription', class {})
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream, enumerateDevices: async () => [], addEventListener: vi.fn(), removeEventListener: vi.fn() } })
    server = sipServer()
    let registered = false
    phone = new Softphone({
      onRegistration: state => (registered = state === 'registered'),
      getSession: async () => ({ type: 'sip-webrtc', websocketUrl: 'wss://sip.test/ws', domain: 'sip.test', username: '101', credential: 'pw', iceServers: [] }),
      createAudio: () => ({ srcObject: null, play: async () => undefined, remove: vi.fn() }) as unknown as HTMLAudioElement,
      createRinger: () => ({ start: vi.fn(), stop: vi.fn(), setOutput: vi.fn(), setMuted: vi.fn(), test: vi.fn(), close: vi.fn() }) as never,
      createSocket: () => server.socket as never
    })
    await phone.start()
    await vi.waitFor(() => expect(registered).toBe(true))
    call = await phone.call('102')
    await vi.waitFor(() => expect(server.methods()).toEqual(['INVITE']))
    server.answer(server.invite(), '180 Ringing')
    expect(call.state).toBe('ringing')
  })

  afterEach(async () => {
    await phone.stop()
    vi.unstubAllGlobals()
  })

  it('ends the call of the person whose answer crosses the hang-up', async () => {
    await call.hangup()
    expect(call.state).toBe('ended')
    expect(server.methods()).toEqual(['INVITE', 'CANCEL'])
    server.answer(server.invite(), '200 OK', SDP)
    expect(server.methods()).toEqual(['INVITE', 'CANCEL', 'ACK', 'BYE'])
  })

  it('sends nothing more once the call is cancelled', async () => {
    await call.hangup()
    server.answer(server.invite(), '487 Request Terminated')
    expect(server.methods()).toEqual(['INVITE', 'CANCEL', 'ACK'])
  })

  it('hangs up an answered call with one BYE', async () => {
    server.answer(server.invite(), '200 OK', SDP)
    await vi.waitFor(() => expect(call.state).toBe('connected'))
    await call.hangup()
    expect(server.methods()).toEqual(['INVITE', 'ACK', 'BYE'])
  })
})
