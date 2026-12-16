import { defineStore } from 'pinia'

import { api } from '../api'
import { retryLabelFor } from '../utils/apiError'

/**
 * Wire shapes for the capability-map endpoints — hand-typed, the same
 * convention ReportPage.vue/DashboardPage.vue use for REST resources that
 * aren't part of generated types.gen.ts (docs/CONVENTIONS.md: generated
 * types cover only the runner-emitted schemas). Mirrors
 * backend/internal/routes/capabilities.go's capabilityResponse/
 * capabilityMapResponse and backend/internal/capabilities.EditCounts.
 */
export type Surface = 'web' | 'api' | 'cli' | 'mobile' | 'background'
export type Criticality = 'critical' | 'high' | 'medium' | 'low'
export type Provenance = 'auto' | 'user_added' | 'user_edited' | 'user_removed'

export interface CapabilityDto {
  id: string
  capability_key: string
  name: string
  description?: string
  surface: Surface
  entry_points?: string[]
  user_roles?: string[]
  criticality: Criticality
  intended_behavior: string
  acceptance_criteria: string[]
  doc_references?: string[]
  dependencies?: string[]
  confirmed?: boolean
  provenance: Provenance
  provenance_actor: string
  provenance_at: string
  exclusion_reason?: string
  removed: boolean
  excluded_from_scoring: boolean
}

export interface EditCounts {
  added: number
  removed: number
  edited: number
}

interface CapabilityMapResponse {
  capabilities: CapabilityDto[]
  edit_counts: EditCounts
}

export interface CapabilityHistoryEntry {
  provenance: Provenance
  actor: string
  timestamp: string
  removed: boolean
  excluded_from_scoring: boolean
  reason?: string
}

type LoadStatus = 'idle' | 'loading' | 'error' | 'ready'

interface CapabilityStoreState {
  projectId: string | null
  capabilities: CapabilityDto[]
  // Always the server's own tally (backend/internal/capabilities.EditCounts,
  // recomputed by capabilities.Service.GetMap/AcceptMap from stored
  // provenance) — AC2 requires the header read this from the API response,
  // never a client-side recount, so every mutation below re-fetches the map
  // rather than incrementing this locally.
  editCounts: EditCounts
  status: LoadStatus
  errorMessage: string
  /** What to label the error banner's retry control, or `undefined` when the
   *  failure is not retryable — see utils/apiError.ts. */
  retryLabel: string | undefined
  // Per-capability id -> in-flight mutation, so a row can show its own
  // pending/error state without blocking the rest of the table.
  mutating: Record<string, boolean>
  mutationError: Record<string, string>
}

const EMPTY_EDIT_COUNTS: EditCounts = { added: 0, removed: 0, edited: 0 }

export const useCapabilityStore = defineStore('capabilities', {
  state: (): CapabilityStoreState => ({
    projectId: null,
    capabilities: [],
    editCounts: { ...EMPTY_EDIT_COUNTS },
    status: 'idle',
    errorMessage: '',
    retryLabel: 'Retry',
    mutating: {},
    mutationError: {},
  }),

  actions: {
    /** GET /projects/{id}/capabilities — the full current map, soft-removed
     *  rows included (AC1/AC4), plus the server-computed edit counts (AC2). */
    async load(projectId: string) {
      this.projectId = projectId
      this.status = 'loading'
      this.errorMessage = ''
      this.retryLabel = 'Retry'
      try {
        const map = await api.get<CapabilityMapResponse>(`/projects/${projectId}/capabilities`)
        this.capabilities = map.capabilities
        this.editCounts = map.edit_counts
        this.status = 'ready'
      } catch (error) {
        this.errorMessage = error instanceof Error ? error.message : 'The capability map could not be loaded.'
        this.retryLabel = retryLabelFor(error)
        this.status = 'error'
      }
    },

    async refresh() {
      if (this.projectId) await this.load(this.projectId)
    },

    /** PATCH /capabilities/{capId} — inline criticality edit. Refetches the
     *  whole map afterward so editCounts stays server-computed (AC2) rather
     *  than incremented by hand here. */
    async updateCriticality(capId: string, criticality: Criticality) {
      this.mutating[capId] = true
      this.mutationError[capId] = ''
      try {
        await api.patch<CapabilityDto>(`/capabilities/${capId}`, { criticality })
        await this.refresh()
      } catch (error) {
        this.mutationError[capId] =
          error instanceof Error ? error.message : 'This criticality could not be saved.'
        throw error
      } finally {
        this.mutating[capId] = false
      }
    },

    /** DELETE /capabilities/{capId} — a soft removal (AC1). `reason` is
     *  validated non-empty by the caller (the removal modal) and again by
     *  the backend (400 apperr.ErrInvalidInput) — this is not the only
     *  gate, just the one closest to the user. */
    async removeCapability(capId: string, reason: string) {
      this.mutating[capId] = true
      this.mutationError[capId] = ''
      try {
        await api.delete<CapabilityDto>(`/capabilities/${capId}`, { reason })
        await this.refresh()
      } catch (error) {
        this.mutationError[capId] =
          error instanceof Error ? error.message : 'This capability could not be removed.'
        throw error
      } finally {
        this.mutating[capId] = false
      }
    },

    /** POST /capabilities/{capId}/restore — reverses a soft removal. */
    async restoreCapability(capId: string) {
      this.mutating[capId] = true
      this.mutationError[capId] = ''
      try {
        await api.post<CapabilityDto>(`/capabilities/${capId}/restore`)
        await this.refresh()
      } catch (error) {
        this.mutationError[capId] =
          error instanceof Error ? error.message : 'This capability could not be restored.'
        throw error
      } finally {
        this.mutating[capId] = false
      }
    },

    /** GET /capabilities/{capId}/history (AC3-adjacent — provenance detail
     *  a row can drill into). Not called on initial load; a call site fetches
     *  it on demand. */
    async history(capId: string): Promise<CapabilityHistoryEntry[]> {
      return api.get<CapabilityHistoryEntry[]>(`/capabilities/${capId}/history`)
    },
  },
})
