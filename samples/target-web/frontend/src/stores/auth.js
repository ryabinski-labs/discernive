import { defineStore } from 'pinia'
import { api } from '../api/client'

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null,
    status: 'idle', // idle | loading | ready
  }),
  getters: {
    isAuthenticated: (state) => !!state.user,
  },
  actions: {
    // Resolves the current session (or confirms there isn't one). Safe to
    // call more than once — later calls just refresh.
    async loadSession() {
      this.status = 'loading'
      try {
        this.user = await api.get('/api/profile')
      } catch {
        this.user = null
      } finally {
        this.status = 'ready'
      }
    },
    async signup({ email, name, password }) {
      this.user = await api.post('/api/auth/signup', { email, name, password })
      this.status = 'ready'
    },
    async login({ email, password }) {
      this.user = await api.post('/api/auth/login', { email, password })
      this.status = 'ready'
    },
    async logout() {
      try {
        await api.post('/api/auth/logout')
      } finally {
        this.user = null
      }
    },
    async updateProfile({ name, bio }) {
      this.user = await api.put('/api/profile', { name, bio })
    },
  },
})
