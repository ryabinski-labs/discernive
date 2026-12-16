<script setup>
import { ref, watchEffect } from 'vue'
import { useAuthStore } from '../stores/auth'
import AlertBanner from '../components/AlertBanner.vue'

const auth = useAuthStore()

const name = ref('')
const bio = ref('')
const error = ref('')
const success = ref(false)
const submitting = ref(false)

watchEffect(() => {
  if (auth.user) {
    name.value = auth.user.name
    bio.value = auth.user.bio || ''
  }
})

async function onSubmit() {
  error.value = ''
  success.value = false
  submitting.value = true
  try {
    await auth.updateProfile({ name: name.value, bio: bio.value })
    success.value = true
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
      <h1>Your profile</h1>

      <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>
      <AlertBanner v-if="success" kind="success">Profile updated.</AlertBanner>

      <form @submit.prevent="onSubmit">
        <div class="field">
          <label for="email">Email</label>
          <input id="email" :value="auth.user?.email" type="email" disabled />
          <p class="field__hint">Email can't be changed in this fixture.</p>
        </div>
        <div class="field">
          <label for="name">Name</label>
          <input id="name" v-model="name" type="text" required />
        </div>
        <div class="field">
          <label for="bio">Bio</label>
          <textarea id="bio" v-model="bio" rows="4" placeholder="A short line about you." />
        </div>
        <button type="submit" class="btn btn--primary" :disabled="submitting">
          {{ submitting ? 'Saving…' : 'Save changes' }}
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.container--narrow {
  max-width: 480px;
}
</style>
