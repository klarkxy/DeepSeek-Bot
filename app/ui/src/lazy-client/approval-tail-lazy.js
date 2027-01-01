import { createElement as h, Suspense } from 'react'
import { foregroundApprovalsOf, isApprovalDrawnInAny } from '../../../../ds-bot/src/client/approval-match.js'
import { createChunkLoader, createLazyGate, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../approval-tail.js'),
  'approval-tail',
)

export const ApprovalTail = createLazyGate(
  loadMod,
  'ApprovalTail',
  ({ ctx }) => {
    const { botId, sessionId, subagentSessionId = null, use } = ctx
    const targetSessionId = subagentSessionId ?? sessionId
    const approvals = use.work(work => work?.approvals)
    const candidates = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
    const ids = [targetSessionId, sessionId].filter(Boolean)
    return use.cards(cards => candidates.some(entry => !isApprovalDrawnInAny(cards, ids, entry)))
  },
)

export const AccountSignupTail = createLazyGate(
  loadMod,
  'AccountSignupTail',
  // AccountSignupTail filters by session and suppresses inline duplicates.
  ({ ctx }) => ctx.use.roster(v => Object.keys(v?.vaultSignupAsks ?? {}).length > 0),
)

const LazyInlineToolApprovals = createRetryableLazy(loadMod, m => m.InlineToolApprovals)

export function InlineToolApprovals(props) {
  if (!Array.isArray(props.approvals) || props.approvals.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyInlineToolApprovals, props))
}
