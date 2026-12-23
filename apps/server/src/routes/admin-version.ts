// The running release for a workspace admin: the version anyone can read from GET /healthz, plus the build commit.
// The commit is withheld from everyone else: it names the exact source a deployment runs, which is an operator's detail.
import type { FastifyInstance } from 'fastify'
import { requireTenantAdmin } from '@wikistead/authz'
import { buildInfo } from '../build-info.js'
import { problem } from '../problem.js'

export async function adminVersionPlugin(app: FastifyInstance) {
  app.get('/admin/version', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    const { version, commit } = buildInfo()
    return { version, commit }
  })
}
