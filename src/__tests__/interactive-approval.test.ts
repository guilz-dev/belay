import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  createGateApprovalStore,
  DEFAULT_CONFIG_V4,
  mergeConfig,
  normalizeGatedAction,
  requestInteractiveApproval,
  resolveInteractiveApproval,
} from '../core/index.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'interactive-approval-'))
  const config = mergeConfig(
    {
      controlPlane: { enabled: true, configDir: path.join(root, 'state') },
    },
    DEFAULT_CONFIG_V4,
  )
  return {
    action: normalizeGatedAction({ kind: 'shell', cwd: root, repoRoot: root, command: 'fixture' }),
    scope: 'host-session',
    store: createGateApprovalStore(root, config),
    cleanup: () => rm(root, { force: true, recursive: true }),
  }
}

it('binds approval to the same action and scope and consumes it atomically', async () => {
  const context = await fixture()
  try {
    const request = await requestInteractiveApproval({
      ...context,
      reason: 'fixture',
      ttlMinutes: 1,
    })
    const answer = { ...context, approvalId: request.approvalId, decision: 'allow' as const }
    expect(await resolveInteractiveApproval({ ...answer, scope: 'other' })).toEqual({
      status: 'unavailable',
    })
    expect(
      await resolveInteractiveApproval({
        ...answer,
        action: { ...answer.action, payload: { workingDirectory: '/other' } },
      }),
    ).toEqual({ status: 'unavailable' })
    const outcomes = await Promise.all([
      resolveInteractiveApproval(answer),
      resolveInteractiveApproval(answer),
    ])
    expect(outcomes.map((item) => item.status).sort()).toEqual(['allowed', 'unavailable'])
    expect((await context.store.loadApproved()).state.approvals).toEqual([])
  } finally {
    await context.cleanup()
  }
})

it('does not allow a denied or expired request', async () => {
  const context = await fixture()
  try {
    const initial = new Date('2026-01-01T00:00:00Z')
    using _clock = vi.spyOn(Date, 'now').mockReturnValue(initial.getTime())
    const input = { ...context, reason: 'fixture', ttlMinutes: 1 }
    const { approvalId } = await requestInteractiveApproval(input)
    const parallel = await requestInteractiveApproval(input)
    expect(await resolveInteractiveApproval({ ...context, approvalId, decision: 'deny' })).toEqual({
      status: 'denied',
    })
    expect(await resolveInteractiveApproval({ ...context, approvalId, decision: 'allow' })).toEqual(
      { status: 'unavailable' },
    )
    expect(
      await resolveInteractiveApproval({
        ...context,
        approvalId: parallel.approvalId,
        decision: 'allow',
      }),
    ).toEqual({ status: 'allowed' })
    const pending = await requestInteractiveApproval(input)
    _clock.mockReturnValue(initial.getTime() + 61_000)
    expect(
      await resolveInteractiveApproval({
        ...context,
        approvalId: pending.approvalId,
        decision: 'allow',
      }),
    ).toEqual({ status: 'unavailable' })
  } finally {
    await context.cleanup()
  }
})
