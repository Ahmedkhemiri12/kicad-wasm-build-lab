import { Hocuspocus } from '@hocuspocus/server';
import { WebSocketServer } from 'ws';

const endpoint = '/e05-sync';
const clientIds = new Set(['ci-alice', 'ci-bob']);
const clientId = (parameters) => parameters.get('e05_client');

export function attachSync(httpServer) {
  const log = [];
  const active = new Map();
  const blocked = new Set();
  const record = (kind, details) => log.push({ time: new Date().toISOString(), kind, ...details });
  const hocuspocus = new Hocuspocus({
    quiet: true,
    async onChange({ documentName, document, requestParameters, update }) {
      const model = document.getMap('kdoc_items');
      const items = Object.fromEntries([...model.entries()].map(([id, item]) => [id, item.toJSON()]));
      record('change', { room: documentName, client: clientId(requestParameters), bytes: update.byteLength, items });
    },
    async onAwarenessUpdate({ documentName, states }) {
      const peers = states.map(({ user, cursor, viewport, away }) => ({ id: user?.id, cursor, viewport, away }));
      record('awareness', { room: documentName, peers });
    },
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  let connectionId = 0;

  function onUpgrade(request, socket, head) {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== endpoint) return;
    const client = clientId(url.searchParams);
    if (!clientIds.has(client) || blocked.has(client)) {
      record('rejected', { client });
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const id = ++connectionId;
      active.set(ws, { id, client });
      record('connect', { id, client, path: url.pathname });
      const connection = hocuspocus.handleConnection(ws, new Request(url, { headers: request.headers }));
      ws.on('message', (buffer, binary) => {
        if (!binary) {
          record('nonbinary-message', { id, client });
          ws.close(1003, 'Expected binary Hocuspocus frames');
          return;
        }
        connection.handleMessage(new Uint8Array(buffer));
      });
      ws.on('error', (error) => record('socket-error', { id, client, message: error.message }));
      ws.on('close', (code, reason) => {
        active.delete(ws);
        record('disconnect', { id, client, code, reason: reason.toString() });
        connection.handleClose({ code, reason: reason.toString() });
      });
    });
  }
  httpServer.on('upgrade', onUpgrade);

  return {
    blockClient(client) {
      blocked.add(client);
      record('block', { client });
      for (const [ws, connection] of active) {
        if (connection.client === client) ws.terminate();
      }
    },
    unblockClient(client) {
      blocked.delete(client);
      record('unblock', { client });
    },
    events: () => log.slice(),
    clients: () => [...active.values()],
    close() {
      httpServer.off('upgrade', onUpgrade);
      for (const ws of active.keys()) ws.terminate();
      wss.close();
    },
  };
}
