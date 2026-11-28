import { createApp } from '../server/app.ts';
import { createUser } from '../server/auth.ts';
import { DEFAULT_CONFIG, type Config } from '../server/config.ts';
import type { Db } from '../server/db/core.ts';
import { createSimulator } from '../server/gateway/simulator.ts';
import type { Gateways } from '../server/domain/payRequests.ts';
import { ctxFor, fixedClock, openTestDb, OWNER, seedWorld, type World } from './helpers.ts';

export const TEST_CONFIG: Config = {
  ...DEFAULT_CONFIG,
  phoneHashKey: 'test-phone-key',
  pbkdf2Iterations: 1000,
  allowScenarios: true,
};

/** A browser stand-in: keeps the session cookie and the CSRF token, and sends requests straight to the app. */
export class Client {
  cookie = '';
  csrf = '';
  private n = 0;
  constructor(private readonly app: ReturnType<typeof createApp>) {}

  async call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: JSON bodies are asserted field by field
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    if (body !== undefined) h['content-type'] = 'application/json';
    if (method !== 'GET' && !('idempotency-key' in h) && !('Idempotency-Key' in h)) {
      this.n += 1;
      h['Idempotency-Key'] = `auto-key-${this.n}-${Math.random().toString(16).slice(2)}`;
    }
    const res = await this.app.request(`http://kodi.test${path}`, {
      method,
      headers: { host: 'kodi.test', ...h },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const line of set) {
      const pair = line.split(';')[0] as string;
      if (/Max-Age=0|expires=Thu, 01 Jan 1970/i.test(line)) this.cookie = '';
      else this.cookie = pair;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same reason
    let parsed: any = null;
    try {
      parsed = await res.json();
    } catch {
      /* no body */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  }
  get = (path: string) => this.call('GET', path);
  post = (path: string, body: unknown, headers?: Record<string, string>) =>
    this.call('POST', path, body, headers);

  async signIn(username: string, pin: string) {
    const r = await this.post('/api/auth/login', { username, pin });
    if (r.status === 200) this.csrf = r.body.data.csrf;
    return r;
  }
}

export interface Rig {
  db: Db;
  app: ReturnType<typeof createApp>;
  clock: ReturnType<typeof fixedClock>;
  world: World;
  gateways: Gateways;
  client: (username?: string, pin?: string) => Promise<Client>;
  config: Config;
}

export const PIN = '246810';

export async function rig(date = '2026-11-28'): Promise<Rig> {
  const db = await openTestDb();
  const clock = fixedClock(date);
  const world = seedWorld(db);
  const config = { ...TEST_CONFIG };
  const gateways: Gateways = {
    simulator: createSimulator({ now: clock.now }),
    gateway: createSimulator({ now: clock.now, cap: 1_000 }),
  };
  const app = createApp({ db, config, now: clock.now, gateways });
  const ctx = ctxFor(db, clock, OWNER);
  await createUser(ctx, config, {
    username: 'owner',
    name: 'Olive Owner',
    role: 'owner',
    pin: PIN,
    tenantId: null,
    propertyIds: [],
  });
  await createUser(ctx, config, {
    username: 'agent',
    name: 'Asha Agent',
    role: 'agent',
    pin: PIN,
    tenantId: null,
    propertyIds: [],
  });
  await createUser(ctx, config, {
    username: 'caretaker',
    name: 'Chege Caretaker',
    role: 'caretaker',
    pin: PIN,
    tenantId: null,
    propertyIds: [world.propertyId],
  });
  await createUser(ctx, config, {
    username: 'tenant',
    name: 'Test Tenant',
    role: 'tenant',
    pin: PIN,
    tenantId: world.tenantId,
    propertyIds: [],
  });
  return {
    db,
    app,
    clock,
    world,
    gateways,
    config,
    client: async (username, pin = PIN) => {
      const c = new Client(app);
      if (username) {
        const r = await c.signIn(username, pin);
        if (r.status !== 200)
          throw new Error(`sign-in failed for ${username}: ${JSON.stringify(r.body)}`);
      }
      return c;
    },
  };
}
