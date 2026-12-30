import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { fakeDatabase } from '../test-support.ts';

const base = { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', LOG_LEVEL: 'silent' };
const apps = [
  buildApp(
    loadConfig({
      ...base,
      NODE_ENV: 'development',
      SESSION_SECRET: 'd'.repeat(32),
      ADMIN_DEV_LOGIN: 'dev',
    }),
    {
      db: fakeDatabase(),
    },
  ),
  buildApp(loadConfig({ ...base, NODE_ENV: 'test' }), { db: fakeDatabase() }),
];

afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
});

describe('local dev login (ADMIN_DEV_LOGIN, development only)', () => {
  it('signs in without GitHub and the session answers /me', async () => {
    const login = await apps[0]!.inject({ url: '/api/auth/login' });
    expect(login.statusCode).toBe(302);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await apps[0]!.inject({ url: '/api/auth/me', headers: { cookie } });
    expect(me.json()).toEqual({ login: 'dev' });
  });

  it('reports login as not configured when neither OAuth nor dev login is set', async () => {
    expect((await apps[1]!.inject({ url: '/api/auth/me' })).statusCode).toBe(404);
    expect((await apps[1]!.inject({ url: '/api/auth/login' })).statusCode).toBe(404);
  });
});
