-- Sliding-window counter: current fixed window + previous window weighted by its remaining overlap.
-- KEYS[1] hash gk:{<scope>}:sw:<name>   fields: w (window index), cur, prev
-- ARGV: limit, window_ms, cost
-- Returns { allowed (1|0), remaining, retry_after_ms }. Only an allowed call writes.

local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])

local t = redis.call('TIME')
local now_ms = t[1] * 1000 + math.floor(t[2] / 1000)
local idx = math.floor(now_ms / window)
local pos = now_ms - idx * window

local s = redis.call('HMGET', KEYS[1], 'w', 'cur', 'prev')
local cur, prev = 0, 0
if s[1] then
  local w = tonumber(s[1])
  if w == idx then
    cur = tonumber(s[2])
    prev = tonumber(s[3])
  elseif w == idx - 1 then
    prev = tonumber(s[2])
  end
end

local weighted = prev * (1 - pos / window) + cur

if weighted + cost > limit then
  local needed = weighted + cost - limit
  local retry = window - pos
  if prev > 0 then
    retry = math.min(retry, math.ceil(needed * window / prev))
  end
  return { 0, math.max(0, math.floor(limit - weighted)), math.max(1, retry) }
end

cur = cur + cost
redis.call('HSET', KEYS[1], 'w', string.format('%d', idx), 'cur', string.format('%d', cur), 'prev', string.format('%d', prev))
redis.call('PEXPIRE', KEYS[1], window * 2)
return { 1, math.floor(limit - weighted - cost), 0 }
