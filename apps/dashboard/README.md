# @gatekeeper/dashboard

React 19 + Vite + TypeScript single-page app for Gatekeeper: the public **Playground** (animated
pipeline strip driven by the `x-gatekeeper-trace` header), **Overview** charts (Recharts),
**Requests** log, **Tenants & keys** admin and **Health**. Plain CSS (`src/styles.css`, CSS
variables, light and dark).

The browser never holds an API key. The playground talks only to `/api/playground/*` using a
cookie obtained after a Cloudflare Turnstile check; admin pages use the GitHub OAuth session
cookie (`/api/auth/me`). Money is integer micro-dollars and is formatted only at display time
(`src/lib/money.ts`).

| Page      | Route       | Access                                     | Gateway endpoints                                                |
| --------- | ----------- | ------------------------------------------ | ---------------------------------------------------------------- |
| Playground | `/`         | public (Turnstile)                         | `/api/playground/session`, `/api/playground/v1/*`                |
| Overview  | `/overview` | public demo tenant, or all tenants if admin | `/api/public/stats/*` or `/api/stats/*`                          |
| Requests  | `/requests` | admin session                              | `/api/usage`                                                     |
| Tenants   | `/tenants`  | admin session                              | `/api/admin/tenants`, `/api/admin/keys/:id/revoke`, `/api/stats` |
| Health    | `/health`   | public                                     | `/readyz`, `/api/health/providers` (polled every 5 s)            |

`src/api/trace.ts` mirrors the trace contract of `apps/gateway/src/trace.ts` (copied, not
imported across apps). Re-align it there if the gateway shape changes.

## Develop

From the repo root (gateway must be running on `127.0.0.1:8080`):

```
pnpm --filter @gatekeeper/dashboard dev       # http://localhost:5173, proxies /api and /readyz
pnpm --filter @gatekeeper/dashboard test      # Vitest + Testing Library (jsdom); also part of `pnpm test`
pnpm --filter @gatekeeper/dashboard build     # typecheck + production bundle in dist/
pnpm --filter @gatekeeper/dashboard preview
```

For GitHub login in dev, set `DASHBOARD_URL=http://localhost:5173` on the gateway.

## Environment

| Variable                 | Where  | Purpose                                                                                                                        |
| ------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `VITE_TURNSTILE_SITE_KEY` | build  | Cloudflare Turnstile site key. In `vite dev` it defaults to Cloudflare's always-pass test key `1x00000000000000000000AA`; in production builds it must be set. |

## Deploy to Vercel

1. Create a project with **Root Directory** `apps/dashboard` (framework: Vite). Leave the
   install/build/output overrides off: `vercel.json` sets them. The lockfile lives at the repo
   root, so Vercel can't detect pnpm from this directory and would fall back to `npm install`
   (no `tsc`); `vercel.json` instead runs pinned `pnpm@12.23.0 install --frozen-lockfile` for
   this package and its dependencies, then `pnpm run build` into `dist`.
2. Set `VITE_TURNSTILE_SITE_KEY`.
3. `vercel.json` rewrites `/api/:path*` and `/readyz` to the gateway and falls back to
   `index.html` for client-side routes. Vercel rewrites need a **literal URL** (no env
   substitution), so the gateway origin is written into `vercel.json`:
   `https://gatekeeper-gateway-tdte.onrender.com`. To point elsewhere (a different Render URL), edit
   the two `destination` values; the dashboard origin must also be the gateway's `DASHBOARD_URL`.

Because Vercel proxies `/api/*`, cookies are first-party to the dashboard domain (ADR-016).
