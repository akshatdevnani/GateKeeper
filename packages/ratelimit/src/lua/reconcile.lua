-- Applies (actual - reserved) micros to the spend counter; negative deltas release a reservation.
-- KEYS[1] spend counter. ARGV[1]: delta_micros as a decimal integer string.
-- Returns the new spend as a decimal STRING (exact, no double round-trip), or nil when the key does not
-- exist: the next admit rebuilds it from Postgres (which already holds the usage row), so creating it
-- here from a bare delta would be wrong. Every value is checked to stay within +-(2^53-1) before writing;
-- micro-dollars make that about $9e9, far above any budget.
local MAX = 9007199254740991

if not string.match(ARGV[1], '^-?%d+$') then
  return redis.error_reply('ERR delta must be a decimal integer')
end
local delta = tonumber(ARGV[1])
if math.abs(delta) > MAX then
  return redis.error_reply('ERR delta out of safe range')
end

local raw = redis.call('GET', KEYS[1])
if not raw then
  return false
end
if not string.match(raw, '^-?%d+$') then
  return redis.error_reply('ERR stored spend is not an integer')
end
local current = tonumber(raw)
if math.abs(current) > MAX or math.abs(current + delta) > MAX then
  return redis.error_reply('ERR spend out of safe range')
end

redis.call('INCRBY', KEYS[1], string.format('%d', delta))
return redis.call('GET', KEYS[1])
