import type http from 'http';
import { roomState } from '../room/state.js';
import { isPrivateId } from '../room/access.js';
import { isClientId } from '../signaling/protocol.js';

const MAX_BODY_BYTES = 4096;
const MAX_ROOM_SIZE = 10;
const MAX_FIND = 20;

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RequestError(413, 'payload_too_large');
    chunks.push(chunk as Buffer);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new RequestError(400, 'invalid_request');
  }
  if (!data || typeof data !== 'object') throw new RequestError(400, 'invalid_request');
  return data as Record<string, unknown>;
}

async function createRoom(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const input = await readJson(req);
  const roomId = input.roomId === undefined ? `room-${Date.now()}` : input.roomId;
  const password = input.password || undefined;
  const maxUsers = input.maxUsers === undefined ? MAX_ROOM_SIZE : input.maxUsers;

  if (typeof roomId !== 'string' || !roomId.trim() || roomId.trim().length > 64) throw new RequestError(400, 'invalid_room');
  if (password !== undefined && (typeof password !== 'string' || password.length > 128)) throw new RequestError(400, 'invalid_password');
  if (typeof maxUsers !== 'number' || !Number.isInteger(maxUsers) || maxUsers < 1 || maxUsers > MAX_ROOM_SIZE) {
    throw new RequestError(400, 'invalid_max_users');
  }

  const id = roomId.trim();
  if (isPrivateId(id)) throw new RequestError(400, 'invalid_room');
  if (roomState.getRoom(id)) throw new RequestError(409, 'room_exists');
  roomState.createRoom(id, password, maxUsers, isClientId(input.client_id) ? input.client_id : undefined);
  sendJson(res, 201, { id, maxUsers, hasPassword: !!password });
}

/** Asked in a body, not an address, which would end up in the logs of every server on the way. */
async function findRooms(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const { ids } = await readJson(req);
  if (!Array.isArray(ids) || ids.length > MAX_FIND || !ids.every((id) => typeof id === 'string')) throw new RequestError(400, 'invalid_request');
  sendJson(res, 200, roomState.findHiddenRooms([...new Set(ids as string[])]));
}

const REMOVE_STATUS = { removed: 200, not_found: 404, room_in_use: 409, not_owner: 403 } as const;

async function removeRoom(id: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const input = await readJson(req);
  if (!isClientId(input.client_id)) throw new RequestError(400, 'invalid_request');
  const result = roomState.removeRoom(id, input.client_id);
  sendJson(res, REMOVE_STATUS[result], result === 'removed' ? { id } : { error: result });
}

function decodeRoomId(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new RequestError(400, 'invalid_room');
  }
}

export function createRequestHandler(allowedOrigins?: string[]): http.RequestListener {
  return (req, res) => {
    const origin = req.headers.origin || '';
    const allowed = allowedOrigins?.length ? allowedOrigins.includes(origin) : true;
    if (allowed) res.setHeader('Access-Control-Allow-Origin', origin || (allowedOrigins?.[0] ?? '*'));
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const path = (req.url ?? '').split('?')[0];
    const route = async (): Promise<void> => {
      if (path === '/api/rooms' && req.method === 'GET') return sendJson(res, 200, roomState.getRooms());
      if (path === '/api/rooms' && req.method === 'POST') return createRoom(req, res);
      if (path === '/api/rooms/find' && req.method === 'POST') return findRooms(req, res);
      if (path.startsWith('/api/rooms/') && req.method === 'DELETE') {
        return removeRoom(decodeRoomId(path.slice('/api/rooms/'.length)), req, res);
      }
      throw new RequestError(404, 'not_found');
    };

    route().catch((err) => {
      if (err instanceof RequestError) return sendJson(res, err.status, { error: err.code });
      console.error('[HTTP] Request failed:', err);
      sendJson(res, 500, { error: 'internal_error' });
    });
  };
}
