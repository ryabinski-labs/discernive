<script setup>
import { ref } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../api/client'
import AlertBanner from '../components/AlertBanner.vue'

const route = useRoute()

const token = ref(String(route.query.token || ''))
const newPassword = ref('')
const error = ref('')
const submitting = ref(false)
const done = ref(false)

async function onSubmit() {
  error.value = ''
  submitting.value = true
  try {
    await api.post('/api/auth/password-reset/confirm', {
      token: token.value,
      new_password: newPassword.value,
    })
    done.value = true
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
      <h1>Choose a new password</h1>

      <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>
      <AlertBanner v-if="done" kind="success">
        Password updated. <router-link to="/login">Log in</router-link> with your new password.
      </AlertBanner>

      <form v-if="!done" @submit.prevent="onSubmit">
        <div class="field">
          <label for="token">Reset token</label>
          <input id="token" v-model="token" type="text" required />
          <p class="field__hint">From the reset link — normally emailed, see "forgot password".</p>
        </div>
        <div class="field">
          <label for="password">New password</label>
          <input id="password" v-model="newPassword" type="password" autocomplete="new-password" minlength="8" required />
        </div>
        <button type="submit" class="btn btn--primary" :disabled="submitting" style="width: 100%">
          {{ submitting ? 'Updating…' : 'Update password' }}
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.container--narrow {
  max-width: 420px;
}
</style>
