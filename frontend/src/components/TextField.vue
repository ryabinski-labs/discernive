<script setup lang="ts">
import { computed, useId } from 'vue'

// The one text-input primitive. Always carries a real <label> (never a
// placeholder standing in for one — interface standard) and renders its own
// error message wired to the input via aria-describedby/aria-invalid, so a
// screen never has to hand-roll that wiring.
const props = withDefaults(
  defineProps<{
    modelValue: string
    label: string
    /** Hides the label visually but keeps it for assistive tech. Use only
     *  when the surrounding UI already states the field's purpose. */
    hideLabel?: boolean
    placeholder?: string
    type?: 'text' | 'email' | 'password' | 'search' | 'url'
    /** Forwarded to the input's autocomplete attribute (e.g. "email",
     *  "current-password") — lets browser/password-manager autofill work
     *  without any screen reaching past this primitive to set it. */
    autocomplete?: string
    disabled?: boolean
    /** Explains what happened and what to do next — never a bare "invalid". */
    error?: string
    hint?: string
    required?: boolean
    /** Statically applies the :hover / :focus-visible look for the /_design
     *  gallery — see AppButton.vue for the same convention. */
    forceState?: 'hover' | 'focus'
  }>(),
  {
    hideLabel: false,
    placeholder: undefined,
    type: 'text',
    autocomplete: undefined,
    disabled: false,
    error: undefined,
    hint: undefined,
    required: false,
    forceState: undefined,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const uid = useId()
const inputId = computed(() => `text-field-${uid}`)
const hintId = computed(() => `${inputId.value}-hint`)
const errorId = computed(() => `${inputId.value}-error`)

const describedBy = computed(() => {
  const ids = [props.error ? errorId.value : null, props.hint ? hintId.value : null].filter(Boolean)
  return ids.length ? ids.join(' ') : undefined
})
</script>

<template>
  <div
    class="text-field"
    :class="{
      'text-field--error': !!error,
      'text-field--disabled': disabled,
      'text-field--force-hover': forceState === 'hover',
      'text-field--force-focus': forceState === 'focus',
    }"
  >
    <label :for="inputId" class="text-field__label" :class="{ 'sr-only': hideLabel }">
      {{ label }}<span v-if="required" class="text-field__required" aria-hidden="true"> *</span>
    </label>
    <input
      :id="inputId"
      class="text-field__input"
      :type="type"
      :value="modelValue"
      :placeholder="placeholder"
      :autocomplete="autocomplete"
      :disabled="disabled"
      :required="required"
      :aria-invalid="!!error"
      :aria-describedby="describedBy"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
    />
    <p v-if="error" :id="errorId" class="text-field__message text-field__message--error">
      {{ error }}
    </p>
    <p v-else-if="hint" :id="hintId" class="text-field__message text-field__message--hint">
      {{ hint }}
    </p>
  </div>
</template>

<style scoped>
.text-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.text-field__label {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
}

.text-field__required {
  color: var(--color-fail);
}

.text-field__input {
  height: var(--space-8);
  padding: 0 var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-md);
  font-size: var(--text-base);
  color: var(--color-text);
  transition:
    border-color var(--duration-fast) var(--ease-standard),
    box-shadow var(--duration-fast) var(--ease-standard);
}

.text-field__input::placeholder {
  color: var(--color-text-faint);
}

.text-field__input:hover:not(:disabled) {
  border-color: var(--color-text-faint);
}

.text-field__input:focus-visible {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}

.text-field__input:disabled {
  background: var(--color-surface-sunken);
  color: var(--color-text-faint);
  cursor: not-allowed;
}

.text-field--error .text-field__input {
  border-color: var(--color-fail);
}

.text-field--error .text-field__input:focus-visible {
  border-color: var(--color-fail);
}

.text-field__message {
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
}

.text-field__message--hint {
  color: var(--color-text-muted);
}

.text-field__message--error {
  color: var(--color-fail-text);
}

/* `forceState` mirrors the real :hover / :focus-visible rules so the
 * /_design gallery can show every state at once — see AppButton.vue. */
.text-field--force-hover .text-field__input {
  border-color: var(--color-text-faint);
}
.text-field--force-focus .text-field__input {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}
</style>
