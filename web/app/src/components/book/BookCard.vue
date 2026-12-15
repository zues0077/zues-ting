<script setup>
import { useRouter } from 'vue-router'
import { useBookshelfStore } from '../../stores/bookshelf.js'
import { usePlayerStore } from '../../stores/player.js'
import CoverImage from '../common/CoverImage.vue'

const props = defineProps({ book: { type: Object, required: true } })
const router = useRouter()
const shelf = useBookshelfStore()
const player = usePlayerStore()

function open() { router.push({ name: 'book', params: { id: props.book.id } }) }
async function toggleFav(e) {
  e.stopPropagation()
  const inShelf = shelf.byId(props.book.id)
  if (inShelf) await shelf.toggleFavorite(props.book.id)
  else await shelf.add(props.book)
}
const pct = () => {
  const inShelf = shelf.byId(props.book.id)
  const key = inShelf?.lastChapterId || ''
  const p = key ? player.progress[key] : null
  if (!p || !p.duration) return 0
  return Math.round(p.position / p.duration * 100)
}
</script>

<template>
  <div class="book-card" @click="open">
    <div class="cover-wrap">
      <CoverImage :src="book.cover" :alt="book.title" />
      <button class="fav" :title="shelf.byId(book.id)?.favorite ? '取消收藏' : '加入书架'" @click="toggleFav">
        {{ shelf.byId(book.id)?.favorite ? '★' : '☆' }}
      </button>
      <span class="badge" v-if="pct() > 0">已听 {{ pct() }}%</span>
      <span class="badge" v-else-if="book.chaptersCount">{{ book.chaptersCount }} 集</span>
    </div>
    <div class="title">{{ book.title }}</div>
    <div class="meta">{{ book.narrator || book.author || '佚名' }}</div>
  </div>
</template>
