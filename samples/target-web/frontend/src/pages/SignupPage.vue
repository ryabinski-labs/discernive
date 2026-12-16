<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import AlertBanner from '../components/AlertBanner.vue'

const auth = useAuthStore()
const router = useRouter()

const email = ref('')
const name = ref('')
const password = ref('')
const error = ref('')
const submitting = ref(false)

async function onSubmit() {
  error.value = ''
  submitting.value = true
  try {
    await auth.signup({ email: email.value, name: name.value, password: password.value })
    router.push('/notes')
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
      <h1>Create your account</h1>
      <p class="lede">Notewell is a small notes app — a fixture target, not a real product.</p>

      <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>

      <form @submit.prevent="onSubmit">
        <div class="field">
          <label for="name">Name</label>
          <input id="name" v-model="name" type="text" autocomplete="name" required />
        </div>
        <div class="field">
          <label for="email">Email</label>
          <input id="email" v-model="email" type="email" autocomplete="email" required />
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input id="password" v-model="password" type="password" autocomplete="new-password" minlength="8" required />
          <p class="field__hint">At least 8 characters.</p>
        </div>
        <button type="submit" class="btn btn--primary" :disabled="submitting" style="width: 100%">
          {{ submitting ? 'Creating account…' : 'Create account' }}
        </button>
      </form>

      <p class="switch">
        Already have an account? <router-link to="/login">Log in</router-link>
      </p>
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
  margin: var(--space-4) 0 0;
  font-size: 0.9rem;
  color: var(--ink-soft);
  text-align: center;
}
</style>
