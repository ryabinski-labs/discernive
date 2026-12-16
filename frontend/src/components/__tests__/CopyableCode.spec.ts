import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CopyableCode from '../CopyableCode.vue'

describe('CopyableCode', () => {
  const writeText = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    writeText.mockClear()
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the value as monospace <code>', () => {
    const wrapper = mount(CopyableCode, { props: { value: 'backend/internal/routes/findings.go:53' } })
    const code = wrapper.find('code.copyable-code__text')
    expect(code.exists()).toBe(true)
    expect(code.text()).toBe('backend/internal/routes/findings.go:53')
  })

  it('copies the value via the Clipboard API and emits `copied` on click', async () => {
    const wrapper = mount(CopyableCode, {
      props: { value: 'GET /findings/{id}', label: 'recommendation location' },
    })

    await wrapper.find('button').trigger('click')
    await vi.waitFor(() => expect(wrapper.emitted('copied')).toBeTruthy())

    expect(writeText).toHaveBeenCalledWith('GET /findings/{id}')
    expect(wrapper.emitted('copied')).toHaveLength(1)
  })

  it('builds an accessible name for the copy button from `label`', () => {
    const wrapper = mount(CopyableCode, { props: { value: 'x', label: 'recommendation location' } })
    expect(wrapper.find('button').attributes('aria-label')).toBe('Copy recommendation location')
  })

  it('never emits `copied` when both the Clipboard API and the fallback fail', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    })
    document.execCommand = vi.fn().mockReturnValue(false)

    const wrapper = mount(CopyableCode, { props: { value: 'x' } })
    await wrapper.find('button').trigger('click')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(wrapper.emitted('copied')).toBeFalsy()
  })
})
