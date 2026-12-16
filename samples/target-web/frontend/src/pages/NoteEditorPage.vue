<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api/client'
import AlertBanner from '../components/AlertBanner.vue'
import LoadingState from '../components/LoadingState.vue'

const props = defineProps({
  id: { type: String, default: '' },
})
const router = useRouter()
const isNew = computed(() => !props.id)

const title = ref('')
const body = ref('')
const status = ref(isNew.value ? 'ready' : 'loading')
const error = ref('')
const submitting = ref(false)

onMounted(async () => {
  if (isNew.value) return
  try {
    // Note: GET /api/notes/{id} answers 200 with a `null` body for a note
    // that doesn't exist or isn't yours instead of 404 (a planted
    // defect — see samples/target-web/README.md). This page does not
    // special-case that: a `null` response renders as an empty, blank
    // form rather than a clear "not found" message, which is the actual
    // user-facing symptom of the bug.
    const note = await api.get(`/api/notes/${props.id}`)
    title.value = note?.title || ''
    body.value = note?.body || ''
  } catch (err) {
    error.value = err.message
  } finally {
    status.value = 'ready'
  }
})

async function onSubmit() {
  error.value = ''
  submitting.value = true
  try {
    if (isNew.value) {
      const created = await api.post('/api/notes', { title: title.value, body: body.value })
      router.push(`/notes/${created.id}`)
    } else {
      await api.put(`/api/notes/${props.id}`, { title: title.value, body: body.value })
      router.push('/notes')
    }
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
      <h1>{{ isNew ? 'New note' : 'Edit note' }}</h1>

      <LoadingState v-if="status === 'loading'" label="Loading note…" />

      <template v-else>
        <AlertBanner v-if="error" kind="error">{{ error }}</AlertBanner>

        <form @submit.prevent="onSubmit">
          <div class="field">
            <label for="title">Title</label>
            <input id="title" v-model="title" type="text" required />
          </div>
          <div class="field">
            <label for="body">Body</label>
            <textarea id="body" v-model="body" rows="8" />
          </div>
          <div class="actions">
            <button type="submit" class="btn btn--primary" :disabled="submitting">
              {{ submitting ? 'Saving…' : 'Save note' }}
            </button>
            <router-link to="/notes" class="btn btn--secondary">Cancel</router-link>
          </div>
        </form>
      </template>
    </div>
  </div>
</template>

<style scoped>
.container--narrow {
  max-width: 560px;
}
.actions {
  display: flex;
  gap: var(--space-3);
}
</style>
