/** `pnpm admin <command>`: tenant and key management straight against Postgres (no gateway needed). */
import { parseArgs } from 'node:util';
import { createPool } from '../db/pool.ts';
import {
  PLANS,
  createKey,
  createTenant,
  listKeys,
  listTenants,
  revokeKey,
  updateTenant,
} from '../db/repo.ts';
import type { Plan } from '../db/repo.ts';
import { summarisePrices } from '../pricing/prices.ts';
import type { PriceRow } from '../pricing/prices.ts';
import { insertPrice, loadPriceRows } from '../pricing/repo.ts';
import { parsePriceSetArgs } from './price-args.ts';
import {
  UsageError,
  formatMicros,
  loadCliDatabaseConfig,
  parsePositiveInt,
  requireString,
  requireUuid,
  runCli,
  usdToMicros,
} from './common.ts';

const HELP = `Usage: pnpm admin <command> [options]

Commands:
  tenant:create  --name <n> --plan <free|pro|demo|internal> --budget-usd <decimal>
  tenant:list
  tenant:disable --id <uuid>
  tenant:enable  --id <uuid>
  key:create     --tenant <uuid> --rpm <int> --burst <int> [--name <n>] [--debug-trace]
  key:list       --tenant <uuid>
  key:revoke     --id <uuid>
  price:set      --provider <p> --model <upstream model> --input-usd-per-mtok <decimal>
                 --output-usd-per-mtok <decimal> [--cached-input-usd-per-mtok <decimal>]
                 [--effective-from <ISO date>]   (adds a new dated row; history is kept)
  price:list     [--provider <p>]

Needs DATABASE_URL. Exit codes: 0 ok, 1 error, 2 usage error.`;

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        name: { type: 'string' },
        plan: { type: 'string' },
        'budget-usd': { type: 'string' },
        id: { type: 'string' },
        tenant: { type: 'string' },
        rpm: { type: 'string' },
        burst: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        'input-usd-per-mtok': { type: 'string' },
        'output-usd-per-mtok': { type: 'string' },
        'cached-input-usd-per-mtok': { type: 'string' },
        'effective-from': { type: 'string' },
        'debug-trace': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

function formatPrice(p: PriceRow): string {
  const usd = (micros: bigint): string => formatMicros(Number(micros));
  return `in ${usd(p.inputMicrosPerMtok)} / out ${usd(p.outputMicrosPerMtok)} / cached ${usd(p.cachedInputMicrosPerMtok)} per Mtok`;
}

function parsePlan(value: string | undefined): Plan {
  const plan = PLANS.find((p) => p === value);
  if (!plan) throw new UsageError(`--plan must be one of ${PLANS.join(', ')}`);
  return plan;
}

await runCli(async () => {
  const { values, positionals } = parse(process.argv.slice(2));
  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(HELP);
    if (command === undefined && !values.help) throw new UsageError('A command is required');
    return;
  }
  if (positionals.length > 1) throw new UsageError(`Unexpected argument "${positionals[1]}"`);

  // Validate arguments before touching the database.
  let run: (pool: ReturnType<typeof createPool>) => Promise<void>;
  switch (command) {
    case 'tenant:create': {
      const name = requireString('name', values.name);
      const plan = parsePlan(values.plan);
      const micros = usdToMicros(requireString('budget-usd', values['budget-usd']));
      run = async (pool) => {
        const t = await createTenant(pool, { name, plan, monthlyBudgetMicros: micros });
        console.log(
          `Created tenant ${t.name} (${t.id}), plan ${t.plan}, budget ${formatMicros(micros)}`,
        );
      };
      break;
    }
    case 'tenant:list':
      run = async (pool) => {
        const tenants = await listTenants(pool);
        if (tenants.length === 0) console.log('No tenants.');
        for (const t of tenants) {
          console.log(
            `${t.id}  ${t.name}  ${t.plan}  ${formatMicros(t.monthly_budget_micros)}/month${t.disabled_at ? '  DISABLED' : ''}`,
          );
        }
      };
      break;
    case 'tenant:disable':
    case 'tenant:enable': {
      const id = requireUuid('id', values.id);
      const disabled = command === 'tenant:disable';
      run = async (pool) => {
        const t = await updateTenant(pool, id, { disabled });
        console.log(`Tenant ${t.name} (${t.id}) ${disabled ? 'disabled' : 'enabled'}`);
      };
      break;
    }
    case 'key:create': {
      const tenantId = requireUuid('tenant', values.tenant);
      const rpm = parsePositiveInt('rpm', values.rpm);
      const burst = parsePositiveInt('burst', values.burst);
      run = async (pool) => {
        const { key, info } = await createKey(pool, {
          tenantId,
          rpm,
          burst,
          name: values.name,
          debugTrace: values['debug-trace'] === true,
        });
        console.log(`Created key ${info.id} (${info.prefix}…)`);
        console.log(`API key: ${key}`);
        console.log('Store it now: it will not be shown again.');
      };
      break;
    }
    case 'key:list': {
      const tenantId = requireUuid('tenant', values.tenant);
      run = async (pool) => {
        const keys = await listKeys(pool, tenantId);
        if (keys.length === 0) console.log('No keys.');
        for (const k of keys) {
          console.log(
            `${k.id}  ${k.prefix}…  rpm=${k.rpm} burst=${k.burst}${k.debug_trace ? ' debug_trace' : ''}${k.revoked_at ? '  REVOKED' : ''}  last_used=${k.last_used_at ?? 'never'}`,
          );
        }
      };
      break;
    }
    case 'key:revoke': {
      const id = requireUuid('id', values.id);
      run = async (pool) => {
        const k = await revokeKey(pool, id);
        console.log(`Key ${k.id} (${k.prefix}…) revoked at ${k.revoked_at ?? ''}`);
        console.log('Running gateways may still accept it for up to 30 seconds (auth cache).');
      };
      break;
    }
    case 'price:set': {
      const price = parsePriceSetArgs(values);
      run = async (pool) => {
        await insertPrice(pool, price);
        console.log(
          `Price set for ${price.provider}/${price.model} effective ${price.effectiveFrom.toISOString()}: ${formatPrice(price)}`,
        );
        console.log('Running gateways pick it up within 5 minutes.');
      };
      break;
    }
    case 'price:list': {
      const provider = values.provider;
      run = async (pool) => {
        const rows = (await loadPriceRows(pool)).filter(
          (r) => !provider || r.provider === provider,
        );
        const summaries = summarisePrices(rows, new Date());
        if (summaries.length === 0) console.log('No prices.');
        for (const s of summaries) {
          const name = `${s.provider}/${s.model}`;
          const current = s.current ? formatPrice(s.current) : 'no price effective yet';
          console.log(`${name}  ${current}  (${s.future} future, ${s.older} older)`);
        }
      };
      break;
    }
    default:
      throw new UsageError(`Unknown command "${command}"`);
  }

  const pool = createPool(loadCliDatabaseConfig());
  try {
    await run(pool);
  } finally {
    await pool.end();
  }
});
