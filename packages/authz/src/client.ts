import { OpenFgaClient } from '@openfga/sdk'
import { trace, SpanKind, SpanStatusCode } from '@opentelemetry/api'

// SDK methods on the request path that get a tracing span. Store and model management calls
// run only at boot and are not traced. Without an OpenTelemetry SDK the tracer is a no-op.
//
// Spans carry the method only. Users, objects and tuples are kept off them to avoid exposing
// tenant data and unbounded cardinality.
const FGA_NETWORK_METHODS = new Set(['check', 'batchCheck', 'read', 'write', 'listObjects', 'listUsers', 'expand', 'readChanges'])

function traced<F extends (...args: never[]) => unknown>(method: string, fn: F): F {
  return ((...args: never[]) =>
    trace.getTracer('authz').startActiveSpan(`fga.${method}`, { kind: SpanKind.CLIENT, attributes: { 'fga.method': method } }, async (span) => {
      try {
        return await fn(...args)
      } catch (e) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.message : String(e) })
        throw e
      } finally {
        span.end()
      }
    })) as unknown as F
}

export function makeFga(): OpenFgaClient {
  return new OpenFgaClient({
    apiUrl: process.env.OPENFGA_API_URL ?? 'http://localhost:8080',
    storeId: process.env.OPENFGA_STORE_ID!,
    authorizationModelId: process.env.OPENFGA_MODEL_ID,
  })
}

const NO_STORE =
  'no OpenFGA store has been resolved in this process and OPENFGA_STORE_ID is not set. ' +
  'A standalone command must start through runStoreCommand().'

// `fgaClient` is built lazily, on first access, so it can use the store and model resolved at boot.
let bound: { client: OpenFgaClient; modelId: string | undefined } | null = null

/**
 * Called once at boot with the resolved store and model. Access before this falls back to the
 * environment, as in `makeFga()`.
 */
export function supplyResolvedFga(client: OpenFgaClient, modelId: string | undefined): void {
  bound = { client, modelId }
}

// Test-only: let a suite return to the environment-constructed default between cases.
export function resetResolvedFgaForTests(): void {
  bound = null
}

function currentBinding(): { client: OpenFgaClient; modelId: string | undefined } {
  // Memoized so that mocks installed with vi.spyOn(fgaClient, ...) stay in place.
  if (!bound) bound = { client: makeFga(), modelId: process.env.OPENFGA_MODEL_ID }
  return bound
}

// The SDK's check()/read() return `T & { $response: AxiosResponse<T> }`, which is heavy enough that
// TypeScript infers `any` for inline callback parameters. These signatures drop `$response` (unused
// here) and come first so overload resolution picks them. `& OpenFgaClient` keeps the type assignable.
type CleanCall<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => Promise<R extends { $response: unknown } ? Omit<R, '$response'> : R>
  : F
type Fga = {
  check: CleanCall<OpenFgaClient['check']>
  read: CleanCall<OpenFgaClient['read']>
} & OpenFgaClient

// Shared client for server and collab. Resolves to the client from `supplyResolvedFga`, or one built
// from the environment. Every trap forwards to that client so `vi.spyOn` and assignment work as usual.
export const fgaClient: Fga = new Proxy({} as Fga, {
  get(_target, prop, _receiver) {
    const client = currentBinding().client
    // No store was resolved and the environment names none, so the call cannot succeed. Say why. A
    // server or collab process has resolved one before its first call.
    if (!client.storeId && !process.env.OPENFGA_STORE_ID && typeof prop === 'string' && FGA_NETWORK_METHODS.has(prop)) {
      return () => Promise.reject(new Error(NO_STORE))
    }
    const value = Reflect.get(client, prop, client)
    if (typeof value !== 'function') return value
    const bound = value.bind(client)
    // A new wrapper per access, so a method later replaced by vi.spyOn is picked up.
    return typeof prop === 'string' && FGA_NETWORK_METHODS.has(prop) ? traced(prop, bound) : bound
  },
  set(_target, prop, value) {
    return Reflect.set(currentBinding().client, prop, value)
  },
  has(_target, prop) {
    return Reflect.has(currentBinding().client, prop)
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(currentBinding().client, prop)
  },
  defineProperty(_target, prop, descriptor) {
    return Reflect.defineProperty(currentBinding().client, prop, descriptor)
  },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(currentBinding().client, prop)
    // Proxy invariant: the empty target has only configurable properties.
    if (desc) desc.configurable = true
    return desc
  },
  getPrototypeOf(_target) {
    // Test doubles use Object.create(Object.getPrototypeOf(fgaClient)) to inherit the SDK methods.
    return Reflect.getPrototypeOf(currentBinding().client)
  },
  ownKeys(_target) {
    return Reflect.ownKeys(currentBinding().client)
  },
}) as Fga

// The SDK applies authorizationModelId to check() but not to batchCheck(), so batchCheck callers
// pass this explicitly.
export const fgaModelId = (): string | undefined => currentBinding().modelId
