import { createRouter, createWebHistory } from 'vue-router'
import DiscoverPage from '../pages/DiscoverPage.vue'
import SearchPage from '../pages/SearchPage.vue'
import BookDetailPage from '../pages/BookDetailPage.vue'
import BookshelfPage from '../pages/BookshelfPage.vue'
import HistoryPage from '../pages/HistoryPage.vue'
import AdminPage from '../pages/AdminPage.vue'
import LogsPage from '../pages/LogsPage.vue'
import ApiPlaygroundPage from '../pages/ApiPlaygroundPage.vue'
import SettingsPage from '../pages/SettingsPage.vue'
import NotFound from '../pages/NotFound.vue'
import AdminUsersPage from '../pages/AdminUsersPage.vue'
import { useAuthStore } from '../stores/auth.js'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'discover', component: DiscoverPage },
    { path: '/find', name: 'search', component: SearchPage },
    { path: '/book/:id', name: 'book', component: BookDetailPage },
    { path: '/shelf', name: 'shelf', component: BookshelfPage },
    { path: '/history', name: 'history', component: HistoryPage },
    { path: '/admin', name: 'admin', component: AdminPage, meta: { requiresAdmin: true } },
    { path: '/admin/logs', name: 'admin-logs', component: LogsPage, meta: { requiresAdmin: true } },
    { path: '/admin/api', name: 'admin-api', component: ApiPlaygroundPage, meta: { requiresAdmin: true } },
    { path: '/admin/users', name: 'admin-users', component: AdminUsersPage, meta: { requiresAdmin: true } },
    { path: '/admin/settings', name: 'admin-settings', component: SettingsPage, meta: { requiresAdmin: true } },
    { path: '/:pathMatch(.*)*', name: 'notfound', component: NotFound },
  ],
  scrollBehavior() { return { top: 0 } },
})

router.beforeEach((to) => {
  if (!to.meta?.requiresAdmin) return true
  const auth = useAuthStore()
  if (!auth.enabled) return true
  if (!auth.isAdmin) return { name: 'discover' }
  return true
})
