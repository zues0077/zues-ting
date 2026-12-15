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

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'discover', component: DiscoverPage },
    { path: '/find', name: 'search', component: SearchPage },
    { path: '/book/:id', name: 'book', component: BookDetailPage },
    { path: '/shelf', name: 'shelf', component: BookshelfPage },
    { path: '/history', name: 'history', component: HistoryPage },
    { path: '/admin', name: 'admin', component: AdminPage },
    { path: '/admin/logs', name: 'admin-logs', component: LogsPage },
    { path: '/admin/api', name: 'admin-api', component: ApiPlaygroundPage },
    { path: '/admin/settings', name: 'admin-settings', component: SettingsPage },
    { path: '/:pathMatch(.*)*', name: 'notfound', component: NotFound },
  ],
  scrollBehavior() { return { top: 0 } },
})
