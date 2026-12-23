-- Migration 140: add the Gemini and openai-compatible providers. base_url is used only by
-- 'openai-compatible' (validated in admin-ai-provider.ts) and NULL otherwise.
ALTER TABLE ai_provider_configs DROP CONSTRAINT IF EXISTS ai_provider_configs_provider_check;
ALTER TABLE ai_provider_configs ADD CONSTRAINT ai_provider_configs_provider_check
  CHECK (provider IN ('anthropic', 'openai', 'gemini', 'openai-compatible'));
ALTER TABLE ai_provider_configs ADD COLUMN IF NOT EXISTS base_url TEXT;
