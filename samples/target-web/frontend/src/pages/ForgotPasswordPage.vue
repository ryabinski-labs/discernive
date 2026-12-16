<script setup>
import { ref } from 'vue'
import { api } from '../api/client'
import AlertBanner from '../components/AlertBanner.vue'

const email = ref('')
const submitting = ref(false)
const error = ref('')
const sent = ref(false)
const devLink = ref('')

async function onSubmit() {
  error.value = ''
  submitting.value = true
  devLink.value = ''
  try {
    await api.post('/api/auth/password-reset/request', { email: email.value })
    sent.value = true
    await lookUpDevOutbox()
  } catch (err) {
    error.value = err.message
  } finally {
    submitting.value = false
  }
}

// This fixture has no real mail server. /api/dev/outbox captures every
// "sent" email so a human or an agent testing the reset flow can find the
// token without one — see README.md. A real product would never expose
// this.
async function lookUpDevOutbox() {
  try {
    const { emails } = await api.get('/api/dev/outbox')
    const latest = emails.find((e) => e.to === email.value)
    if (latest) {
      const match = latest.body.match(/token=([a-f0-9]+)/)
      if (match) devLink.value = `/reset-password?token=${match[1]}`
    }
  } catch {
    // Non-critical — the user can still find the token by hand via the API.
  }
}
</script>

<template>
  <div class="container container--narrow">
    <div class="card">
      <h1>Reset your password</h1>
      <p class="lede">Enter your account email and we'll send a reset link.</p>

      <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>
      <AlertBanner v-if="sent" kind="success">
        If an account exists for that email, a reset link was sent.
      </AlertBanner>
      <AlertBanner v-if="devLink" kind="info">
        Fixture only — no real mail server here. Your reset link:
        <router-link :to="devLink">{{ devLink }}</router-link>
      </AlertBanner>

      <form @submit.prevent="onSubmit">
        <div class="field">
          <label for="email">Email</label>
          <input id="email" v-model="email" type="email" autocomplete="email" required />
        </div>
        <button type="submit" class="btn btn--primary" :disabled="submitting" style="width: 100%">
          {{ submitting ? 'Sending…' : 'Send reset link' }}
        </button>
      </form>

      <p class="switch"><router-link to="/login">Back to log in</router-link></p>
    </div>
  </div>
</template>

<style scoped>
.container--narrow {
  max-width: 420px;
}
.lede {
  color: var(--ink-soft);
  font-size: 0.9rem;
}
.switch {
  margin: var(--space-3) 0 0;
  font-size: 0.9rem;
  color: var(--ink-soft);
  text-align: center;
}
</style>
