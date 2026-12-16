import { describe, expect, it } from 'vitest'

import { ApiError } from '../../api'
import { isNotFound, retryLabelFor } from '../apiError'

describe('isNotFound', () => {
  it('recognises the control plane saying the resource does not exist', () => {
    expect(isNotFound(new ApiError(404, 'not_found', 'The requested resource does not exist.'))).toBe(true)
  })

  it('branches on the error code, not the HTTP status', () => {
    // docs/CONVENTIONS.md § Error handling — components branch on `code`.
    // A 404 carrying some other code is not the case this guards.
    expect(isNotFound(new ApiError(404, 'gateway_missing', 'nope'))).toBe(false)
    expect(isNotFound(new ApiError(410, 'not_found', 'gone'))).toBe(true)
  })

  it('treats anything that is not an ApiError as retryable', () => {
    expect(isNotFound(new TypeError('Failed to fetch'))).toBe(false)
    expect(isNotFound(undefined)).toBe(false)
    expect(isNotFound('not found')).toBe(false)
  })
})

describe('retryLabelFor', () => {
  it('withholds the label for a not-found so no retry control renders', () => {
    // ErrorBanner renders its button only when it is given a label, so
    // undefined is how a screen says "there is nothing to try again".
    expect(retryLabelFor(new ApiError(404, 'not_found', 'x'))).toBeUndefined()
  })

  it('keeps the label for failures a second attempt could get past', () => {
    expect(retryLabelFor(new ApiError(500, 'internal', 'internal server error'))).toBe('Retry')
    expect(retryLabelFor(new TypeError('Failed to fetch'))).toBe('Retry')
  })

  it('lets a caller name the control something other than Retry', () => {
    expect(retryLabelFor(new ApiError(500, 'internal', 'x'), 'Try again')).toBe('Try again')
  })
})
