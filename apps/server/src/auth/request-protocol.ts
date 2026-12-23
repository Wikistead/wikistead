import type { FastifyRequest } from 'fastify'

// Whether this request arrived over HTTPS, which decides the cookie `Secure` flag and HSTS. Not derived
// from NODE_ENV, since self-hosted installs may run production builds over plain HTTP.
//
// `req.protocol` honours TRUST_PROXY. `X-Forwarded-Proto` is also read from any sender: forging it only
// makes the response stricter for the forger, and a proxy deployment that forgot TRUST_PROXY still gets
// secure cookies. Do not reuse this for security decisions (redirects, access checks, rate-limit keys);
// use `req.protocol` / `req.ip` there.
export function isHttpsRequest(req: Pick<FastifyRequest, 'headers' | 'protocol'>): boolean {
  const xfp = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim()
  return xfp === 'https' || req.protocol === 'https'
}
