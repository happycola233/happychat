import type { UsageOutcome } from '@shared/types/domain'
import { answerStopReason } from '@shared/util/runError'

interface TerminalReasonInput {
  incompleteReason?: string | null
  errorType?: string | null
  errorCode?: string | null
}

/** 审计 error_type 优先保留协议类型；上游只给 code 时不得退化成笼统 error。 */
export function errorTypeForAudit(errorType?: string | null, errorCode?: string | null): string {
  return errorType ?? errorCode ?? 'error'
}

/** 把引擎终态附带的信息固化成 usage_logs 的协议无关终止原因。 */
export function terminalReasonForUsage(
  outcome: UsageOutcome,
  details: TerminalReasonInput = {},
): string | null {
  if (outcome === 'incomplete') return details.incompleteReason ?? null
  if (outcome === 'canceled') return 'user_cancelled'
  if (outcome === 'interrupted') return 'server_restart'
  if (outcome !== 'failed') return null

  return (
    answerStopReason(details.errorType, details.errorCode) ??
    details.errorCode ??
    details.errorType ??
    'error'
  )
}
