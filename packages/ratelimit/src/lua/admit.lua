-- Token bucket + monthly budget reservation, one atomic step.
-- KEYS[1] bucket hash   gk:{t:<tenant>}:rl:<keyId>      fields: tokens (units), ts_ms
-- KEYS[2] spend counter gk:{t:<tenant>}:spend:<YYYYMM>  integer micro-dollars
-- ARGV: rpm, burst, cost, reserve_micros, budget_micros, min_bucket_ttl_ms, spend_ttl_s
--
-- Fixed point: 1 token = 60000 units, so refill is exactly `elapsed_ms * rpm` units (integer rpm) and
-- no rounding ever happens. Redis Lua numbers are doubles; every value is checked to be an integer
-- within +-(2^53-1) so arithmetic stays exact.
--
-- Returns { code, reason, remaining, retry_after_ms, reset_ms, spent_after }
--   code   1 allowed | 0 denied | -1 missing_spend (nothing changed; caller rebuilds the key)
--   reason 'ok' | 'rate' | 'budget' | 'missing_spend'
-- Phase 1 validates and decides (no writes, so any error leaves Redis untouched); phase 2 writes only
-- when allowed. All times come from Redis TIME, never from a client.

local MAX = 9007199254740991
local UNIT = 60000

local function integer(v)
  return v ~= nil and v == math.floor(v) and v >= -MAX and v <= MAX
end

local function arg_int(i, min)
  local v = tonumber(ARGV[i])
  if not integer(v) or v < min then
    return nil
  end
  return v
end

local rpm = arg_int(1, 1)
local burst = arg_int(2, 1)
local cost = arg_int(3, 1)
local reserve = arg_int(4, 0)
local budget = arg_int(5, 0)
local min_ttl_ms = arg_int(6, 1)
local spend_ttl_s = arg_int(7, 1)
if not (rpm and burst and cost and reserve and budget and min_ttl_ms and spend_ttl_s) then
  return redis.error_reply('ERR invalid argument (all must be integers; ttl/rpm/burst/cost positive)')
end
if burst * UNIT > MAX or cost * UNIT > MAX then
  return redis.error_reply('ERR burst/cost too large')
end

local spent_raw = redis.call('GET', KEYS[2])
if not spent_raw then
  return { -1, 'missing_spend', 0, 0, 0, 0 }
end
if not string.match(spent_raw, '^-?%d+$') then
  return redis.error_reply('ERR stored spend is not an integer')
end
local spent = tonumber(spent_raw)
if not integer(spent) or not integer(spent + reserve) then
  return redis.error_reply('ERR stored spend out of safe range')
end

local t = redis.call('TIME')
local now_ms = t[1] * 1000 + math.floor(t[2] / 1000)

local capacity = burst * UNIT
local cost_units = cost * UNIT

local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts_ms')
local tokens = capacity
local prev_ts = now_ms
if state[1] and state[2] then
  if not string.match(state[1], '^%d+$') or not string.match(state[2], '^%d+$') then
    return redis.error_reply('ERR stored bucket is corrupt')
  end
  prev_ts = tonumber(state[2])
  local elapsed = math.max(0, now_ms - prev_ts)
  tokens = math.min(capacity, tonumber(state[1]) + elapsed * rpm)
end

local function ms_until(target)
  if tokens >= target then return 0 end
  return math.ceil((target - tokens) / rpm)
end

if tokens < cost_units then
  return { 0, 'rate', math.floor(tokens / UNIT), ms_until(cost_units), ms_until(capacity), spent }
end

if spent + reserve > budget then
  return { 0, 'budget', math.floor(tokens / UNIT), 0, ms_until(capacity), spent }
end

tokens = tokens - cost_units
local reset_ms = ms_until(capacity)
local bucket_ttl_ms = math.max(min_ttl_ms, reset_ms + 1000)
local new_ts = math.max(prev_ts, now_ms)
local spent_after = spent + reserve

redis.call('HSET', KEYS[1], 'tokens', string.format('%d', tokens), 'ts_ms', string.format('%d', new_ts))
redis.call('PEXPIRE', KEYS[1], string.format('%d', bucket_ttl_ms))
redis.call('INCRBY', KEYS[2], string.format('%d', reserve))
if redis.call('TTL', KEYS[2]) < 0 then
  redis.call('EXPIRE', KEYS[2], string.format('%d', spend_ttl_s))
end

return { 1, 'ok', math.floor(tokens / UNIT), 0, reset_ms, spent_after }
