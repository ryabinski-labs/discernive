<script setup lang="ts">
import { computed, useId } from 'vue'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

// The one select primitive — a styled wrapper around a native <select> (kept
// native so keyboard paging, typeahead and mobile pickers all work for free)
// with a label, error and hint wired the same way as TextField. For an
// option list beyond ~7 entries, prefer a searchable combobox once one
// exists (see frontend/README-design.md) rather than a long native list.
const props = withDefaults(
  defineProps<{
    modelValue: string
    label: string
    options: SelectOption[]
    hideLabel?: boolean
    placeholder?: string
    disabled?: boolean
    error?: string
    hint?: string
    required?: boolean
    /** Statically applies the :hover / :focus-visible look for the
     *  /_design gallery — see AppButton.vue for the same convention. */
    forceState?: 'hover' | 'focus'
  }>(),
  {
    hideLabel: false,
    placeholder: undefined,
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
const selectId = computed(() => `select-field-${uid}`)
const hintId = computed(() => `${selectId.value}-hint`)
const errorId = computed(() => `${selectId.value}-error`)

const describedBy = computed(() => {
  const ids = [props.error ? errorId.value : null, props.hint ? hintId.value : null].filter(Boolean)
  return ids.length ? ids.join(' ') : undefined
})
</script>

<template>
  <div
    class="select-field"
    :class="{
      'select-field--error': !!error,
      'select-field--disabled': disabled,
      'select-field--force-hover': forceState === 'hover',
      'select-field--force-focus': forceState === 'focus',
    }"
  >
    <label :for="selectId" class="select-field__label" :class="{ 'sr-only': hideLabel }">
      {{ label }}<span v-if="required" class="select-field__required" aria-hidden="true"> *</span>
    </label>
    <div class="select-field__control">
      <select
        :id="selectId"
        class="select-field__input"
        :value="modelValue"
        :disabled="disabled"
        :required="required"
        :aria-invalid="!!error"
        :aria-describedby="describedBy"
        @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"
      >
        <option v-if="placeholder" value="" disabled hidden>{{ placeholder }}</option>
        <option
          v-for="option in options"
          :key="option.value"
          :value="option.value"
          :disabled="option.disabled"
        >
          {{ option.label }}
        </option>
      </select>
      <svg class="select-field__chevron" viewBox="0 0 12 8" width="12" height="8" aria-hidden="true">
        <path
          d="M1 1.5 6 6.5 11 1.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </div>
    <p v-if="error" :id="errorId" class="select-field__message select-field__message--error">
      {{ error }}
    </p>
    <p v-else-if="hint" :id="hintId" class="select-field__message select-field__message--hint">
      {{ hint }}
    </p>
  </div>
</template>

<style scoped>
.select-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.select-field__label {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
}

.select-field__required {
  color: var(--color-fail);
}

.select-field__control {
  position: relative;
  display: flex;
  align-items: center;
}

.select-field__input {
  width: 100%;
  height: var(--space-8);
  padding: 0 var(--space-8) 0 var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-md);
  font-size: var(--text-base);
  color: var(--color-text);
  appearance: none;
  cursor: pointer;
  transition:
    border-color var(--duration-fast) var(--ease-standard),
    box-shadow var(--duration-fast) var(--ease-standard);
}

.select-field__input:hover:not(:disabled) {
  border-color: var(--color-text-faint);
}

.select-field__input:focus-visible {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}

.select-field__input:disabled {
  background: var(--color-surface-sunken);
  color: var(--color-text-faint);
  cursor: not-allowed;
}

.select-field__chevron {
  position: absolute;
  right: var(--space-3);
  color: var(--color-text-faint);
  pointer-events: none;
}

.select-field--error .select-field__input {
  border-color: var(--color-fail);
}

.select-field__message {
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
}

.select-field__message--hint {
  color: var(--color-text-muted);
}

.select-field__message--error {
  color: var(--color-fail-text);
}

/* `forceState` mirrors the real :hover / :focus-visible rules so the
 * /_design gallery can show every state at once — see AppButton.vue. */
.select-field--force-hover .select-field__input {
  border-color: var(--color-text-faint);
}
.select-field--force-focus .select-field__input {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}
</style>
