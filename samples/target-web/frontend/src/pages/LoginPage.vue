<script setup>
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import AlertBanner from '../components/AlertBanner.vue'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()

const email = ref('')
const password = ref('')
const error = ref('')
const submitting = ref(false)

async function onSubmit() {
  error.value = ''
  submitting.value = true
  try {
    await auth.login({ email: email.value, password: password.value })
    router.push(route.query.next || '/notes')
  } catch (err) {
    error.value = err.message
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="container container--narrow">
    <div class="card">
      <h1>Log in</h1>

      <AlertBanner kind="info">
        Demo account — <strong>demo@example.com</strong> /
        <strong>Notes-Demo-Only-Not-Real-123!</strong>. Documented in
        <code>README.md</code>; obviously not a real credential.
      </AlertBanner>
      <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>

      <form @submit.prevent="onSubmit">
        <div class="field">
          <label for="email">Email</label>
          <input id="email" v-model="email" type="email" autocomplete="email" required />
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input id="password" v-model="password" type="password" autocomplete="current-password" required />
        </div>
        <button type="submit" class="btn btn--primary" :disabled="submitting" style="width: 100%">
          {{ submitting ? 'Logging in…' : 'Log in' }}
        </button>
      </form>

      <p class="switch">
        <router-link to="/forgot-password">Forgot your password?</router-link>
      </p>
      <p class="switch">
        Need an account? <router-link to="/signup">Sign up</router-link>
      </p>
    </div>
  </div>
</template>

<style scoped>
.container--narrow {
  max-width: 420px;
}
.switch {
  margin: var(--space-3) 0 0;
  font-size: 0.9rem;
  color: var(--ink-soft);
  text-align: center;
}
</style>
