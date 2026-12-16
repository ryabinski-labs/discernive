<script setup lang="ts">
// AgentDraft brand logo & wordmark.
// Renders the AgentDraft mark and/or wordmark using theme tokens.
withDefaults(
  defineProps<{
    markOnly?: boolean
    size?: 'sm' | 'md' | 'lg'
  }>(),
  { markOnly: false, size: 'md' },
)
</script>

<template>
  <span
    class="agentdraft-logo"
    :class="[`agentdraft-logo--${size}`, { 'agentdraft-logo--mark-only': markOnly }]"
    role="img"
    aria-label="AgentDraft"
  >
    <!-- AgentDraft Mark: Inbox / agent node glyph with crisp geometric styling -->
    <svg
      class="agentdraft-logo__mark"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect class="agentdraft-logo__mark-bg" x="2" y="2" width="20" height="20" rx="5" />
      <!-- Envelope / Inbox Tray shape -->
      <path
        class="agentdraft-logo__mark-tray"
        d="M5 8.5L12 13L19 8.5"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <!-- Asterisk / Spark accent representing the agent protocol -->
      <path
        class="agentdraft-logo__mark-spark"
        d="M12 5V6.5M12 16.5V18M7.5 10H6M18 10H16.5"
        stroke-width="1.5"
        stroke-linecap="round"
      />
      <circle class="agentdraft-logo__mark-dot" cx="12" cy="15" r="1.25" />
    </svg>

    <span v-if="!markOnly" class="agentdraft-logo__text">
      <span class="agentdraft-logo__text-agent">Agent</span
      ><span class="agentdraft-logo__text-draft">Draft</span>
    </span>
  </span>
</template>

<style scoped>
.agentdraft-logo {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  vertical-align: middle;
  line-height: 1;
  font-family: var(--font-sans);
  text-decoration: none;
}

.agentdraft-logo--sm .agentdraft-logo__mark {
  width: 16px;
  height: 16px;
}

.agentdraft-logo--sm .agentdraft-logo__text {
  font-size: var(--text-sm);
}

.agentdraft-logo--md .agentdraft-logo__mark {
  width: 20px;
  height: 20px;
}

.agentdraft-logo--md .agentdraft-logo__text {
  font-size: var(--text-base);
}

.agentdraft-logo--lg .agentdraft-logo__mark {
  width: 26px;
  height: 26px;
}

.agentdraft-logo--lg .agentdraft-logo__text {
  font-size: var(--text-lg);
}

.agentdraft-logo__mark {
  flex-shrink: 0;
  display: block;
}

.agentdraft-logo__mark-bg {
  fill: var(--color-surface-sunken);
  stroke: var(--color-border-strong);
  stroke-width: 1.25;
}

.agentdraft-logo__mark-tray {
  stroke: var(--color-accent);
}

.agentdraft-logo__mark-spark {
  stroke: var(--color-text-muted);
}

.agentdraft-logo__mark-dot {
  fill: var(--color-accent);
}

.agentdraft-logo__text {
  font-weight: var(--font-weight-medium);
  letter-spacing: -0.02em;
  color: var(--color-text);
  user-select: none;
}

.agentdraft-logo__text-agent {
  font-weight: 600;
}

.agentdraft-logo__text-draft {
  font-style: italic;
  font-weight: 400;
  color: var(--color-accent);
}
</style>
