import { createServer, type IncomingMessage } from 'node:http';
import type { Db } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { endpoint, type Operation } from './endpoints.ts';

// Authentication is supplied by the host application; never trust caller input.
export function createApi(db: Db, authenticate: (request: IncomingMessage) => Promise<string | null>) {
  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      const caller = await authenticate(req);
      if (!caller) return send(401, { error: 'unauthenticated' });
      if (req.method !== 'POST' || !['/reserve', '/settle'].includes(req.url ?? '')) return send(404, { error: 'not found' });
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !key || key.length > 255) return send(400, { error: 'idempotency key required' });
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString();
        if (Buffer.byteLength(raw) > 16384) return send(413, { error: 'request too large' });
      }
      let payload: unknown;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      const result = await endpoint(db, caller, req.url!.slice(1) as Operation, key, payload);
      send(result.status, result.body);
    } catch {
      // A 503 is not a cached business result; the commit outcome may be unknown.
      send(503, { error: 'temporary failure; retry with the same key' });
    }
  });
}
