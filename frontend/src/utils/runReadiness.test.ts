import { describe, expect, it } from 'vitest'
import { runBlockedReason, runBlockedReasonMessage, type RepoSource } from './runReadiness'

describe('runBlockedReason', () => {
  it('returns "no-repo" when there is no repo source configured', () => {
    expect(runBlockedReason(null)).toBe('no-repo')
    expect(runBlockedReason(undefined)).toBe('no-repo')
    expect(runBlockedReason({ kind: 'local_path', value: '' })).toBe('no-repo')
  })

  it('allows a local_path project regardless of whether a replay fixture exists', () => {
    const repo: RepoSource = { kind: 'local_path', value: '/checkouts/example-math' }
    expect(runBlockedReason(repo)).toBeNull()
  })

  it('allows a repo_url project, including a conventional .git URL', () => {
    const repo: RepoSource = { kind: 'url', value: 'https://github.com/acme/target-api.git' }
    expect(runBlockedReason(repo)).toBeNull()
  })
})

describe('runBlockedReasonMessage', () => {
  it('has a human-readable message for a missing repo source', () => {
    expect(runBlockedReasonMessage('no-repo')).toMatch(/repo source/)
  })
})
