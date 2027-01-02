-- Two-stage semantic cache (ADR-048): the verifier needs the cached question to compare with the new one.
-- prompt_text is exactly the text semanticInput() embedded. It is PII-free by construction: requests where
-- PII was detected never reach the semantic cache. Nullable: older rows have none and are treated as unverifiable.

ALTER TABLE semantic_cache ADD COLUMN prompt_text text;
