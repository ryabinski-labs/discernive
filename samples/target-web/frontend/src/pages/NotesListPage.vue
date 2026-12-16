<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { api } from '../api/client'
import AlertBanner from '../components/AlertBanner.vue'
import LoadingState from '../components/LoadingState.vue'
import EmptyState from '../components/EmptyState.vue'
import Pagination from '../components/Pagination.vue'

const notes = ref([])
const meta = ref({ page: 1, page_size: 5, total_count: 0, total_pages: 1 })
const status = ref('loading') // loading | ready | error
const error = ref('')
const page = ref(1)
const query = ref('')
const searchMode = ref(false)
const deletingId = ref('')

const isFiltered = computed(() => searchMode.value && query.value.trim() !== '')

async function loadPage() {
  status.value = 'loading'
  error.value = ''
  try {
    const data = await api.get(`/api/notes?page=${page.value}&page_size=5`)
    notes.value = data.notes
    meta.value = data.meta
    status.value = 'ready'
  } catch (err) {
    error.value = err.message
    status.value = 'error'
  }
}

async function runSearch() {
  const q = query.value.trim()
  if (!q) {
    searchMode.value = false
    return loadPage()
  }
  searchMode.value = true
  status.value = 'loading'
  error.value = ''
  try {
    const data = await api.get(`/api/notes/search?q=${encodeURIComponent(q)}`)
    notes.value = data.notes
    status.value = 'ready'
  } catch (err) {
    error.value = err.message
    status.value = 'error'
  }
}

function clearSearch() {
  query.value = ''
  searchMode.value = false
  loadPage()
}

async function removeNote(id) {
  deletingId.value = id
  try {
    await api.del(`/api/notes/${id}`)
    await (searchMode.value ? runSearch() : loadPage())
  } catch (err) {
    error.value = err.message
  } finally {
    deletingId.value = ''
  }
}

watch(page, () => {
  if (!searchMode.value) loadPage()
})

onMounted(loadPage)
</script>

<template>
  <div class="container">
    <div class="notes-header">
      <div>
        <h1>Your notes</h1>
        <p class="notes-header__sub">{{ meta.total_count }} note{{ meta.total_count === 1 ? '' : 's' }} total</p>
      </div>
      <router-link to="/notes/new" class="btn btn--primary">+ New note</router-link>
    </div>

    <form class="search" role="search" @submit.prevent="runSearch">
      <label for="search" class="visually-hidden">Search notes</label>
      <input id="search" v-model="query" type="search" placeholder="Search title or body…" />
      <button type="submit" class="btn btn--secondary">Search</button>
      <button v-if="searchMode" type="button" class="btn btn--secondary" @click="clearSearch">Clear</button>
    </form>

    <AlertBanner v-if="status === 'error'" kind="error">
      {{ error }}
      <button type="button" class="btn btn--secondary retry" @click="searchMode ? runSearch() : loadPage()">
        Try again
      </button>
    </AlertBanner>

    <LoadingState v-if="status === 'loading'" label="Loading notes…" />

    <template v-else-if="status === 'ready'">
      <EmptyState
        v-if="notes.length === 0 && isFiltered"
        title="No notes match your search"
        hint="Try a different term, or clear the filter to see every note."
      >
        <button type="button" class="btn btn--secondary" @click="clearSearch">Clear search</button>
      </EmptyState>

      <EmptyState
        v-else-if="notes.length === 0"
        title="No notes yet"
        hint="Create your first note to get started."
      >
        <router-link to="/notes/new" class="btn btn--primary">+ New note</router-link>
      </EmptyState>

      <ul v-else class="note-grid">
        <li v-for="note in notes" :key="note.id" class="note-card">
          <router-link :to="`/notes/${note.id}`" class="note-card__link">
            <span class="note-card__icon" aria-hidden="true">{{ note.icon }}</span>
            <div class="note-card__body">
              <h3>{{ note.title }}</h3>
              <p>{{ note.excerpt }}</p>
            </div>
          </router-link>
          <button
            type="button"
            class="btn btn--danger note-card__delete"
            :disabled="deletingId === note.id"
            @click="removeNote(note.id)"
          >
            {{ deletingId === note.id ? 'Deleting…' : 'Delete' }}
          </button>
        </li>
      </ul>

      <Pagination v-if="!searchMode && meta.total_pages > 1" :page="meta.page" :total-pages="meta.total_pages" @change="(p) => (page = p)" />
    </template>
  </div>
</template>

<style scoped>
.notes-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
  margin-bottom: var(--space-5);
}
.notes-header__sub {
  color: var(--ink-soft);
  margin: 0;
  font-size: 0.85rem;
}
.search {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-5);
}
.search input {
  flex: 1;
}
.retry {
  margin-left: var(--space-3);
}
.note-grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: var(--space-3);
}
.note-card {
  display: flex;
  align-items: stretch;
  gap: var(--space-3);
  background: var(--paper-raised);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: var(--space-3) var(--space-4);
}
.note-card__link {
  display: flex;
  gap: var(--space-3);
  flex: 1;
  min-width: 0;
  text-decoration: none;
  color: inherit;
}
.note-card__icon {
  flex: none;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: var(--font-display);
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.note-card__body {
  min-width: 0;
}
.note-card__body h3 {
  margin: 0 0 var(--space-1);
}
.note-card__body p {
  margin: 0;
  color: var(--ink-soft);
  font-size: 0.85rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.note-card__delete {
  align-self: center;
  flex: none;
}
</style>
