import { createRouter, createWebHistory } from 'vue-router';

const routes = [
  { path: '/', name: 'home', component: () => import('../pages/Home.vue') },
  { path: '/settings/billing', name: 'billing', component: () => import('../pages/Billing.vue') },
];

export default createRouter({
  history: createWebHistory(),
  routes,
});
