// Combine portable hook results. deny wins over allow. Empty stdout is no opinion.
import { defOf, hooksSchemaOf, HOOKS_SCHEMA_IDS, validateAgainst } from './schema.js'

const HOOKS_SCHEMA = hooksSchemaOf(HOOKS_SCHEMA_IDS['1.1.0'])

const OUTPUT_DEFS = {
  SessionStart: 'sessionStartOutput',
  UserPromptSubmit: 'userPromptSubmitOutput',
  PreToolUse: 'preToolUseOutput',
  PostToolUse: 'postToolUseOutput',
  Stop: 'stopOutput',
}

export function validateHookOutput(event, value) {
  const schema = defOf(HOOKS_SCHEMA, OUTPUT_DEFS[event])
  if (!schema) return { ok: false, message: `unknown hook event ${event}` }
  return validateAgainst(schema, value, { root: HOOKS_SCHEMA })
}

export function combineSessionStart(results) {
  const additional = []
  for (const result of results) {
    if (result?.kind !== 'object') continue
    if (!validateHookOutput('SessionStart', result.value).ok) continue
    additional.push(result.value.additional_context)
  }
  return { additional_context: additional }
}

export function combineUserPromptSubmit(results) {
  const additional = []
  const denials = []
  for (const result of results) {
    if (result?.kind !== 'object') continue
    if (!validateHookOutput('UserPromptSubmit', result.value).ok) continue
    if (result.value.decision === 'deny') denials.push(result.value.reason)
    else if (result.value.additional_context) additional.push(result.value.additional_context)
  }
  if (denials.length > 0) return { decision: 'deny', reasons: denials, reason: denials[0] }
  return { additional_context: additional }
}

export function combinePreToolUse(results) {
  const denials = []
  let allow = false
  for (const result of results) {
    if (result?.kind !== 'object') continue
    if (!validateHookOutput('PreToolUse', result.value).ok) continue
    if (result.value.decision === 'deny') denials.push(result.value.reason)
    else if (result.value.decision === 'allow') allow = true
  }
  if (denials.length > 0) return { decision: 'deny', reasons: denials, reason: denials[0] }
  if (allow) return { decision: 'allow' }
  return { decision: 'none' }
}

export function combinePostToolUse(results) {
  const additional = []
  for (const result of results) {
    if (result?.kind !== 'object') continue
    if (!validateHookOutput('PostToolUse', result.value).ok) continue
    additional.push(result.value.additional_context)
  }
  return { additional_context: additional }
}

export function combineStop(results) {
  const reasons = []
  for (const result of results) {
    if (result?.kind !== 'object') continue
    if (!validateHookOutput('Stop', result.value).ok) continue
    if (result.value.decision === 'continue') reasons.push(result.value.reason)
  }
  if (reasons.length > 0) return { decision: 'continue', reasons, reason: reasons[0] }
  return { decision: 'none' }
}

export function combineHookResults(event, results) {
  if (event === 'SessionStart') return combineSessionStart(results)
  if (event === 'UserPromptSubmit') return combineUserPromptSubmit(results)
  if (event === 'PreToolUse') return combinePreToolUse(results)
  if (event === 'PostToolUse') return combinePostToolUse(results)
  if (event === 'Stop') return combineStop(results)
  return { decision: 'none' }
}
