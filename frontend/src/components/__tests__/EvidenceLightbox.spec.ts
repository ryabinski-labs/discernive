import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import EvidenceLightbox, { type LightboxItem } from '../EvidenceLightbox.vue'

const items: LightboxItem[] = [
  { evidence_id: 'ev-1', kind: 'screenshot', caption: 'Checkout, promo applied', sha256: 'a'.repeat(64) },
  { evidence_id: 'ev-2', kind: 'screenshot', caption: 'Checkout, promo rejected', size_bytes: 2048 },
  { evidence_id: 'ev-3', kind: 'screenshot' },
]

function mountLightbox(props: Partial<InstanceType<typeof EvidenceLightbox>['$props']> = {}) {
  return mount(EvidenceLightbox, {
    props: {
      open: true,
      items,
      index: 0,
      src: 'data:image/png;base64,AAAA',
      ...props,
    },
    // AppModal teleports to <body>; stubbing the teleport keeps the dialog
    // inside the wrapper so these assertions are about this component rather
    // than about where Vue chose to put it.
    global: { stubs: { teleport: true } },
    attachTo: document.body,
  })
}

// Reviewing a run's screenshots is a sweep, not a series of lookups. These
// tests are about the sweep working: position, both directions, the edges,
// the keyboard — and the capture arriving whole, which is the only reason
// any of the rest is worth doing.
describe('EvidenceLightbox', () => {
  it('renders the current screenshot with its caption as alt text', () => {
    const wrapper = mountLightbox()

    const img = wrapper.find('.evidence-lightbox__image')
    expect(img.attributes('src')).toBe('data:image/png;base64,AAAA')
    // A screenshot with no accessible description is evidence only for
    // readers who can see it.
    expect(img.attributes('alt')).toBe('Checkout, promo applied')
  })

  it('falls back to a generic description when the capture recorded no caption', () => {
    const wrapper = mountLightbox({ index: 2 })
    expect(wrapper.find('.evidence-lightbox__image').attributes('alt')).toBe(
      'Screenshot captured during this run',
    )
  })

  it('states the position in the set', () => {
    const wrapper = mountLightbox({ index: 1 })
    expect(wrapper.find('.evidence-lightbox__position').text()).toContain('Screenshot 2 of 3')
  })

  it('steps forward and back by emitting the new index rather than owning it', async () => {
    const wrapper = mountLightbox({ index: 1 })

    await wrapper.find('.evidence-lightbox__step--next').trigger('click')
    await wrapper.find('.evidence-lightbox__step--prev').trigger('click')

    expect(wrapper.emitted('update:index')).toEqual([[2], [0]])
  })

  it('disables the step that would leave the set', () => {
    const first = mountLightbox({ index: 0 })
    expect(first.find('.evidence-lightbox__step--prev').attributes('disabled')).toBeDefined()
    expect(first.find('.evidence-lightbox__step--next').attributes('disabled')).toBeUndefined()

    const last = mountLightbox({ index: 2 })
    expect(last.find('.evidence-lightbox__step--next').attributes('disabled')).toBeDefined()
  })

  it('moves on the arrow keys, which is what a person reaches for in a viewer', async () => {
    const wrapper = mountLightbox({ index: 1 })

    await wrapper.find('.evidence-lightbox').trigger('keydown', { key: 'ArrowRight' })
    await wrapper.find('.evidence-lightbox').trigger('keydown', { key: 'ArrowLeft' })

    expect(wrapper.emitted('update:index')).toEqual([[2], [0]])
  })

  it('does not step past either edge on a key press', async () => {
    const wrapper = mountLightbox({ index: 0 })
    await wrapper.find('.evidence-lightbox').trigger('keydown', { key: 'ArrowLeft' })
    expect(wrapper.emitted('update:index')).toBeUndefined()
  })

  // The digest was computed by the control plane over exactly these bytes, so
  // a reader can verify the artifact instead of taking our word for it.
  it('shows the digest beside the bytes it was computed over', () => {
    const wrapper = mountLightbox({ index: 0 })
    expect(wrapper.find('.evidence-lightbox__digest').text()).toContain('a'.repeat(64))
  })

  it('says it is loading rather than rendering a broken image', () => {
    const wrapper = mountLightbox({ src: null })
    expect(wrapper.find('.evidence-lightbox__image').exists()).toBe(false)
    expect(wrapper.text()).toContain('Loading screenshot…')
  })

  it('shows a failure instead of an empty frame', () => {
    const wrapper = mountLightbox({ src: null, errorMessage: 'This screenshot could not be loaded.' })
    expect(wrapper.text()).toContain('This screenshot could not be loaded.')
    expect(wrapper.text()).not.toContain('Loading screenshot…')
  })

  it('renders nothing when closed', () => {
    const wrapper = mountLightbox({ open: false })
    expect(wrapper.find('.evidence-lightbox__image').exists()).toBe(false)
  })

  // The defect this replaced: the viewer asked AppModal for a reading-width
  // dialog and then put 60rem of content in it, so the capture, the next
  // control and the digest were all clipped off the right edge of a panel
  // that used a third of the screen.
  describe('fitting the capture to the screen', () => {
    it('opens the dialog at full size rather than the reading-width default', () => {
      const wrapper = mountLightbox()
      expect(wrapper.find('.app-modal__dialog--full').exists()).toBe(true)
    })

    it('puts the capture in a frame that owns the box, so nothing overflows the panel', () => {
      const wrapper = mountLightbox()
      const frame = wrapper.find('.evidence-lightbox__frame')
      expect(frame.exists()).toBe(true)
      expect(frame.find('.evidence-lightbox__image').exists()).toBe(true)
    })

    it('fits to the screen by default, so opening the viewer is never a scroll', () => {
      const wrapper = mountLightbox()
      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(false)
      expect(wrapper.find('.evidence-lightbox__zoom').text()).toBe('Actual size')
      expect(wrapper.find('.evidence-lightbox__zoom').attributes('aria-pressed')).toBe('false')
    })

    it('offers actual size for the reader who wants to inspect one control on the page', async () => {
      const wrapper = mountLightbox()

      await wrapper.find('.evidence-lightbox__zoom').trigger('click')

      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(true)
      expect(wrapper.find('.evidence-lightbox__zoom').text()).toBe('Fit to screen')
      expect(wrapper.find('.evidence-lightbox__zoom').attributes('aria-pressed')).toBe('true')
      // Scrolling is the cost of asking for actual size, so the region that
      // scrolls has to be reachable from the keyboard too.
      expect(wrapper.find('.evidence-lightbox__frame').attributes('tabindex')).toBe('0')
    })

    it('zooms from the capture itself, which is where a pointer goes first', async () => {
      const wrapper = mountLightbox()

      await wrapper.find('.evidence-lightbox__image').trigger('click')
      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(true)

      await wrapper.find('.evidence-lightbox__image').trigger('click')
      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(false)
    })

    // Zoom belongs to the screenshot being looked at, not to the viewer.
    it('returns to fit when the sweep moves to another screenshot', async () => {
      const wrapper = mountLightbox({ index: 0 })
      await wrapper.find('.evidence-lightbox__zoom').trigger('click')
      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(true)

      await wrapper.setProps({ index: 1 })

      expect(wrapper.find('.evidence-lightbox--actual').exists()).toBe(false)
    })

    it('offers no zoom while there are no bytes to zoom into', () => {
      expect(mountLightbox({ src: null }).find('.evidence-lightbox__zoom').exists()).toBe(false)
      expect(
        mountLightbox({ src: null, errorMessage: 'This screenshot could not be loaded.' })
          .find('.evidence-lightbox__zoom')
          .exists(),
      ).toBe(false)
    })

    // Fitting the capture must not have been paid for by dropping the one
    // thing that makes it verifiable.
    it('keeps the whole digest beside the fitted capture', () => {
      const wrapper = mountLightbox({ index: 0 })
      const digest = wrapper.find('.evidence-lightbox__digest')
      expect(digest.find('code').text()).toBe('a'.repeat(64))
      expect(digest.text()).not.toContain('…')
    })
  })
})
