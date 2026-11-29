import { randomUUID } from 'node:crypto'
import { compactApprovalsAt, createApprovalRecord } from './approval.js'
import { type ApprovalStore, ensurePendingOneShotApproval } from './approval-service.js'
import { mutateApprovalStateWithRetry } from './capability/approval-state-mutation.js'
import { canonicalStringify, hashValue } from './fingerprint.js'
import type { GatedAction } from './gate-contract.js'

interface InteractiveApprovalContext {
  /** Opaque identity of the caller's session. Use a dedicated interactive approval store. */
  scope: string
  action: GatedAction
  store: ApprovalStore
}

function fingerprint(scope: string, action: GatedAction, approvalId: string): string {
  if (!scope.trim()) {
    throw new Error('Interactive approval requires a nonempty scope')
  }
  return hashValue(
    canonicalStringify({ contract: 'interactive-approval-v1', scope, action, approvalId }),
  )
}

export async function requestInteractiveApproval(
  input: InteractiveApprovalContext & { reason: string; ttlMinutes: number },
): Promise<{ approvalId: string; expiresAt: string }> {
  if (!Number.isFinite(input.ttlMinutes) || input.ttlMinutes <= 0) {
    throw new Error('Interactive approval requires a positive finite TTL')
  }
  const { action, scope, store } = input
  const approvalId = randomUUID()
  const { approval } = await ensurePendingOneShotApproval({
    candidate: createApprovalRecord({
      approvalId,
      repoRoot: action.repoRoot,
      kind: action.kind,
      fingerprint: fingerprint(scope, action, approvalId),
      reason: input.reason,
      summary: input.reason,
      approvalTtlMinutes: input.ttlMinutes,
    }),
    store,
  })
  return { approvalId: approval.approvalId, expiresAt: approval.expiresAt }
}

/**
 * Trusted callers supply a real human decision for the held action.
 * Consume the request atomically without creating a transferable execution grant.
 */
export async function resolveInteractiveApproval(
  input: InteractiveApprovalContext & { approvalId: string; decision: 'allow' | 'deny' },
): Promise<{ status: 'allowed' | 'denied' | 'unavailable' }> {
  if (input.decision !== 'allow' && input.decision !== 'deny') {
    throw new Error('Invalid interactive approval decision')
  }
  const { action, scope, store } = input
  const expected = fingerprint(scope, action, input.approvalId)
  const matched = await mutateApprovalStateWithRetry({
    load: store.loadPending,
    write: store.writePending,
    mutate: (state) => {
      const current = compactApprovalsAt(state, Date.now())
      const index = current.approvals.findIndex(
        (entry) =>
          entry.approvalId === input.approvalId &&
          entry.fingerprint === expected &&
          entry.repoRoot === action.repoRoot,
      )
      if (index < 0) {
        return null
      }
      return {
        state: { ...current, approvals: current.approvals.filter((_, i) => i !== index) },
        result: true,
      }
    },
  })
  return { status: matched ? (input.decision === 'allow' ? 'allowed' : 'denied') : 'unavailable' }
}
