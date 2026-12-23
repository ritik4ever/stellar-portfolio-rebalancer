import type { BulkImportValidationError } from '../services/portfolioImportService.js'

const SENSITIVE_PATTERN = /(bearer\s+|sk-|ghp_|xox[baprs]-|AIza|secret|token|password|api[_-]?key)/i

export function redactCorrelationId(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return 'corr-redacted'
  const trimmed = raw.trim()
  if (!trimmed || SENSITIVE_PATTERN.test(trimmed)) return 'corr-redacted'
  const safe = trimmed.replace(/[^A-Za-z0-9._-]/g, '')
  if (!safe) return 'corr-redacted'
  return safe.length > 64 ? `${safe.slice(0, 12)}...[redacted]` : safe
}

export function failValidation(
  res: any,
  err: BulkImportValidationError,
  correlationId?: string,
) {
  const safeCorrelationId = redactCorrelationId(correlationId)
  return res.status(400).json({
    error: 'VALIDATION_ERROR',
    message: err.message,
    code: err.code,
    correlationId: safeCorrelationId,
    errors: err.errors,
    meta: {
      totalRows: err.totalRows,
      validRows: err.validRows,
      ...(err.truncatedErrors !== undefined ? { truncatedErrors: err.truncatedErrors } : {}),
    },
  })
}
