import { createRouter, createWebHistory } from 'vue-router'
import DiscoverPage from '../pages/DiscoverPage.vue'
import SearchPage from '../pages/SearchPage.vue'
import BookDetailPage from '../pages/BookDetailPage.vue'
import BookshelfPage from '../pages/BookshelfPage.vue'
import NotFound from '../pages/NotFound.vue'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'discover', component: DiscoverPage },
    { path: '/find', name: 'search', component: SearchPage },
    { path: '/book/:id', name: 'book', component: BookDetailPage },
    { path: '/shelf', name: 'shelf', component: BookshelfPage },
    { path: '/:pathMatch(.*)*', name: 'notfound', component: NotFound },
  ],
  scrollBehavior() { return { top: 0 } },
})
