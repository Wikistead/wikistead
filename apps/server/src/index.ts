import { requireAuthzScope } from '@wikistead/authz'
import { startServer } from './server.js'
import { registerBuiltinAiProviders } from './ai/providers.js'

// Default entry point. Another entry point can register its hooks first and then call the same
// startServer().
// Every authorization call in this process must run inside a scope, and a missing scope throws. This is
// declared here and kept out of buildApp() because tests and the collab process also build an app.
requireAuthzScope()

// Bring-your-own-key AI is built in. A tenant's ai_provider_configs row is what
// turns AI on. This only registers the provider adapters.
registerBuiltinAiProviders()

await startServer()
