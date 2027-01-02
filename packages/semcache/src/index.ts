export { cacheKey, canonicalJson, contextHash, semanticInput } from './canonical.ts';
export type { CacheKeyInput, ChatBody } from './canonical.ts';
export { cosine } from './cosine.ts';
export { DEFAULT_MAX_TEMPERATURE, eligibility } from './eligibility.ts';
export type { Eligibility, EligibilityOptions } from './eligibility.ts';
export { CacheEntrySchema, createStreamAccumulator, entryFromCompletion } from './entry.ts';
export type { CacheEntry, EntrySource, StreamAccumulator } from './entry.ts';
export { ExactCache, exactKey } from './exact.ts';
export type { ExactCacheOptions, RedisLike } from './exact.ts';
export { toChunks, toCompletion } from './replay.ts';
export type {
  ChunkMeta,
  ReplayChunk,
  ReplayCompletion,
  ReplayMeta,
  ReplayUsage,
} from './replay.ts';
export { EMBEDDING_DIMENSIONS, SemanticCache, toVectorLiteral } from './semantic.ts';
export type {
  PgClientLike,
  PgPoolLike,
  SemanticCacheOptions,
  SemanticHit,
  SemanticInsert,
  SemanticKey,
  SemanticLookup,
  SemanticNearest,
} from './semantic.ts';
