// The operator opt-in for the `openai-compatible` provider. This is the only production file allowed to
// name AI_ALLOW_CUSTOM_ENDPOINT.
//
// Read once at boot, unlike OIDC_ALLOW_PRIVATE_ISSUER: readBoolEnv throws on an invalid value, so a typo
// fails the boot instead of causing a 500 on every request. Changing it needs a restart either way.
import { readBoolEnv } from '../env-bool.js'

export const AI_CUSTOM_ENDPOINT_ALLOWED = readBoolEnv('AI_ALLOW_CUSTOM_ENDPOINT', process.env.AI_ALLOW_CUSTOM_ENDPOINT)
