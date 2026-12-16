<script setup lang="ts">
import { computed, useId } from 'vue'

// The one checkbox primitive. Always carries a real <label> (never a
// placeholder standing in for one — interface standard) with a click target
// that spans the whole row, and renders its own hint wired via
// aria-describedby, same convention as TextField/SelectField. Used for
// standalone boolean controls — most importantly NewProjectPage's
// non-production attestation (AC1), where the hint carries the
// consequence ("the platform only tests non-production environments")
// right where the user is already looking, per the interface standard.
withDefaults(
  defineProps<{
    modelValue: boolean
    label: string
    hint?: string
    disabled?: boolean
    /**
     * Announces the control as required, and renders the visible `*`.
     *
     * Deliberately `aria-required` rather than the native `required`
     * attribute. Constraint validation makes an unchecked `required` checkbox
     * match `:invalid` from the moment it renders, and browsers expose that in
     * the accessibility tree — so NewProjectPage's attestation was reported
     * `aria-invalid="true"` on a pristine form nobody had touched yet, telling
     * a screen-reader user they had made a mistake before they had done
     * anything at all. `aria-required` announces "required" and asserts
     * nothing about validity.
     *
     * Nothing is lost by dropping the native attribute: no form here relies on
     * native validation to block a submit — submit buttons are `:disabled`
     * until their own `canSubmit` says otherwise.
     */
    required?: boolean
    /** Statically applies the :hover / :focus-visible look for the
     *  /_design gallery — see AppButton.vue for the same convention. */
    forceState?: 'hover' | 'focus'
  }>(),
  {
    hint: undefined,
    disabled: false,
    required: false,
    forceState: undefined,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const uid = useId()
const inputId = computed(() => `app-checkbox-${uid}`)
const hintId = computed(() => `${inputId.value}-hint`)
</script>

<template>
  <div
    class="app-checkbox"
    :class="{
      'app-checkbox--disabled': disabled,
      'app-checkbox--force-hover': forceState === 'hover',
      'app-checkbox--force-focus': forceState === 'focus',
    }"
  >
    <label class="app-checkbox__row" :for="inputId">
      <input
        :id="inputId"
        type="checkbox"
        class="app-checkbox__input"
        :checked="modelValue"
        :disabled="disabled"
        :aria-required="required || undefined"
        :aria-describedby="hint ? hintId : undefined"
        @change="emit('update:modelValue', ($event.target as HTMLInputElement).checked)"
      />
      <span class="app-checkbox__box" aria-hidden="true">
        <svg viewBox="0 0 12 10" width="10" height="8">
          <path
            d="M1 5 4.5 8.5 11 1"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </span>
      <span class="app-checkbox__label"
        >{{ label }}<span v-if="required" class="app-checkbox__required" aria-hidden="true"> *</span></span
      >
    </label>
    <p v-if="hint" :id="hintId" class="app-checkbox__hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.app-checkbox {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.app-checkbox__row {
  display: inline-flex;
  align-items: flex-start;
  gap: var(--space-2);
  cursor: pointer;
}

.app-checkbox--disabled .app-checkbox__row {
  cursor: not-allowed;
  opacity: 0.6;
}

.app-checkbox__input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.app-checkbox__box {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--space-4);
  height: var(--space-4);
  margin-top: 0.1rem;
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-sm);
  color: transparent;
  transition:
    background-color var(--duration-fast) var(--ease-standard),
    border-color var(--duration-fast) var(--ease-standard),
    color var(--duration-fast) var(--ease-standard);
}

.app-checkbox__input:checked + .app-checkbox__box {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-contrast);
}

.app-checkbox__row:hover .app-checkbox__box {
  border-color: var(--color-accent);
}

.app-checkbox__input:focus-visible + .app-checkbox__box {
  outline: none;
  box-shadow: var(--focus-ring);
}

.app-checkbox__label {
  font-size: var(--text-base);
  color: var(--color-text);
  line-height: var(--leading-tight);
}

.app-checkbox__required {
  color: var(--color-fail);
}

.app-checkbox__hint {
  padding-left: calc(var(--space-4) + var(--space-2));
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  line-height: var(--leading-tight);
}

/* `forceState` mirrors the real :hover / :focus-visible rules so the
 * /_design gallery can show every state at once — see AppButton.vue. */
.app-checkbox--force-hover .app-checkbox__box {
  border-color: var(--color-accent);
}
.app-checkbox--force-focus .app-checkbox__box {
  outline: none;
  box-shadow: var(--focus-ring);
}
</style>
