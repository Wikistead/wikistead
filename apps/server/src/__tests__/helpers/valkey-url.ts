// Valkey of the server-test stack. The suite loads VALKEY_URL from .env.server-test; the fallback is
// the same port, so a test never reaches the development Valkey by accident.
export const TEST_VALKEY_URL = process.env.VALKEY_URL ?? 'redis://localhost:6381'
