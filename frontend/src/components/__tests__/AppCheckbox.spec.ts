import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import AppCheckbox from '../AppCheckbox.vue'

describe('AppCheckbox', () => {
  // Constraint validation makes an unchecked `required` checkbox match
  // `:invalid` from the moment it renders, and browsers expose that in the
  // accessibility tree. NewProjectPage's attestation was therefore reported
  // aria-invalid on a pristine form nobody had touched — telling a
  // screen-reader user they had made a mistake before doing anything at all.
  it('announces a required checkbox as required without asserting it is invalid', () => {
    const wrapper = mount(AppCheckbox, {
      props: {
        modelValue: false,
        label: 'I attest this target is a non-production environment',
        required: true,
      },
    })

    const input = wrapper.find('input[type="checkbox"]')
    expect(input.attributes('aria-required')).toBe('true')
    expect(input.attributes('required')).toBeUndefined()
    expect(input.attributes('aria-invalid')).toBeUndefined()
    // The browser derives :invalid from the native attribute, so its absence
    // is what actually fixes this — asserted directly rather than inferred.
    expect((input.element as HTMLInputElement).validity.valid).toBe(true)
  })

  it('marks nothing required when it is not', () => {
    const wrapper = mount(AppCheckbox, { props: { modelValue: false, label: 'Optional thing' } })

    expect(wrapper.find('input').attributes('aria-required')).toBeUndefined()
  })

  it('still shows the visible required marker', () => {
    const wrapper = mount(AppCheckbox, {
      props: { modelValue: false, label: 'I attest', required: true },
    })

    expect(wrapper.find('.app-checkbox__required').exists()).toBe(true)
  })

  it('emits the new value on change', async () => {
    const wrapper = mount(AppCheckbox, { props: { modelValue: false, label: 'I attest' } })

    const input = wrapper.find('input')
    await input.setValue(true)

    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([true])
  })
})
