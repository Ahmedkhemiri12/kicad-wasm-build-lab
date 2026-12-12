import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus } from '@hocuspocus/server';
import { createDecoder, readVarString } from 'lib0/decoding';
import { WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { createClassroom, parseRoom } from './classroom.js';

export { migrateClassroom } from './state.js';
export type { ClassroomCodec } from './codec.js';

const endpoint = '/api/v1/classroom/ws';
const maxFrame = 1024 * 1024;
type Session = {
  transport: WebSocket;
  token: string;
  wireToken: string;
  userId: string;
  room: ReturnType<typeof parseRoom>;
};
type Settings = Parameters<typeof createClassroom>[0];

export function attachGateway(httpServer: Pick<Server, "on" | "off">, { origin, sessionFromCookie, ...settings }: Settings & {
  origin: string; sessionFromCookie?: (cookie: string | null) => string | undefined;
}) {
  const validOrigin = new URL(origin).origin;
  const classroom = createClassroom(settings);
  const clients = new Map<WebSocket, Session>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false });
  // Writes are staged and persisted in PostgreSQL under the drive/checkpoint lock
  // before the accepted bytes are released to Hocuspocus.
  const instance = new Hocuspocus<Session>({
    quiet: true,
    timeout: 60_000,
    unloadImmediately: true,
    async onAuthenticate({ token: wireToken, documentName, connectionConfig, requestHeaders }) {
      const token = wireToken === 'electronics-cookie-session'
        ? sessionFromCookie?.(requestHeaders.get('cookie'))
        : wireToken;
      if (!token || token.length > 2048) throw new Error('Classroom access denied');
      const room = parseRoom(documentName);
      const { userId, readOnly } = await classroom.authorize(token, room);
      connectionConfig.readOnly = readOnly;
      return { userId, token, wireToken, room };
    },
    async onLoadDocument({ context, document }) {
      Y.applyUpdate(document, await classroom.load(context.token, context.room));
    },
    async connected({ context }) {
      clients.set(context.transport, context);
    },
    async beforeHandleMessage({ context, connection }) {
      connection.readOnly = true;
      await classroom.accessRoom(context.token, context.room);
    },
    async beforeSync({ context, connection, document, type, payload }) {
      if (type !== 1 && type !== 2) return;
      const decision = await classroom.sync(context.token, context.room, type, payload);
      if (!decision.authorized || !decision.state) return;

      // Apply the persisted canonical update before returning. Hocuspocus's
      // subsequent processing of the authorized frame is an idempotent ACK path.
      Y.applyUpdate(document, decision.state, { source: 'connection', connection });
      connection.readOnly = false;
    },
    async onTokenSync({ context, token }) {
      if (token !== context.wireToken) throw new Error('Reconnect with the new classroom token');
      await classroom.authorize(context.token, context.room);
    },
    async beforeHandleAwareness({ context, states }) {
      if (!context) { states.clear(); return; }
      for (const [id, state] of states) {
        const color = typeof state.user?.color === 'string' && /^#[0-9a-f]{6}$/i.test(state.user.color)
          ? state.user.color : '#14b8a6';
        states.set(id, { ...state, user: { id: context.userId, name: context.userId, color } });
      }
    },
  });

  function drop(socket: Duplex, status: 400 | 403) {
    socket.end(status === 403 ?
      'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n' :
      'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', validOrigin);
    if (url.pathname !== endpoint) return drop(socket, 400);
    if (req.headers.origin !== validOrigin || url.origin !== validOrigin || url.search) return drop(socket, 403);
    wss.handleUpgrade(req, socket, head, ws => {
      // One classroom room per socket. Do not retain arbitrary unauthenticated
      // room names or an unbounded pre-authentication queue.
      let address: string | undefined;
      let initialFrames = 0;
      let initialBytes = 0;
      const deadline = setTimeout(() => {
        if (!clients.has(ws)) ws.close(1008, 'Classroom authentication required');
      }, 8000);
      deadline.unref();
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const connection = instance.handleConnection(ws, new Request(validOrigin + endpoint, { headers }),
        { transport: ws } as Session);
      ws.on('message', (message, binary) => {
        if (!binary || !Buffer.isBuffer(message)) {
          ws.close(1003, 'Classroom protocol requires binary frames');
          return;
        }
        try {
          const thisAddress = readVarString(createDecoder(message));
          if (thisAddress.length > 700) throw new Error('Invalid classroom address');
          if (address !== undefined && address !== thisAddress) throw new Error('Multiple rooms on this socket');
          address = thisAddress;
          parseRoom(thisAddress.split('\0', 1)[0]!);
          if (!clients.has(ws)) {
            initialFrames += 1;
            initialBytes += message.byteLength;
            if (initialFrames > 12 || initialBytes > 64 * 1024) throw new Error('Authentication queue limit');
          }
          connection.handleMessage(message);
        } catch {
          ws.close(1008, 'Invalid classroom frame');
        }
      });
      // ws emits errors prior to close for rejected oversized frames.
      ws.on('error', () => {});
      ws.on('close', (code, reason) => {
        clearTimeout(deadline);
        clients.delete(ws);
        connection.handleClose({ code, reason: reason.toString() });
      });
    });
  }

  // Passive readers must also lose access after expiry or revocation.
  let sweepRunning = false;
  const sweep = setInterval(async () => {
    if (sweepRunning) return;
    sweepRunning = true;
    try {
      await Promise.allSettled([...clients.values()].map(async context => {
        try {
          await classroom.accessRoom(context.token, context.room);
        } catch {
          context.transport.close(1008, 'Classroom session ended');
        }
      }));
    } finally {
      sweepRunning = false;
    }
  }, 2000);
  sweep.unref();
  httpServer.on('upgrade', upgrade);

  return {
    endpoint,
    handler: classroom.handler,
    async close() {
      clearInterval(sweep);
      httpServer.off('upgrade', upgrade);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve, reject) => {
        wss.close(error => error ? reject(error) : resolve());
      });
      instance.flushPendingStores();
    },
  };
}
