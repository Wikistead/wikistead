import type { OpenFgaClient, ClientBatchCheckSingleResponse } from '@openfga/sdk'
import { fgaModelId } from '@wikistead/authz'

// Which of these members can view this page. Shared by comment mentions (routes/comments.ts) and body
// mentions (mention-scan.ts) so both use the same check.
//
// One batchCheck of `view` on `page:<id>`, failing closed per item. The model id is passed explicitly
// because the SDK does not apply the configured id to a server-side batchCheck.
export async function subsWhoCanViewPage(fga: OpenFgaClient, pageId: string, subs: readonly string[]): Promise<Set<string>> {
  if (subs.length === 0) return new Set()
  const { result } = await fga.batchCheck({
    // Index-based correlation ids keep any sub charset safe.
    checks: subs.map((sub, j) => ({ user: `user:${sub}`, relation: 'view', object: `page:${pageId}`, correlationId: String(j) })),
  }, { authorizationModelId: fgaModelId() })
  return new Set(
    result
      .filter((r: ClientBatchCheckSingleResponse) => !r.error && r.allowed === true)
      .map((r: ClientBatchCheckSingleResponse) => r.request.user.slice('user:'.length)),
  )
}
