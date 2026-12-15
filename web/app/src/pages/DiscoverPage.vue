<script setup>
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useCatalogStore } from '../stores/catalog.js'
import { useBookshelfStore } from '../stores/bookshelf.js'
import BookCard from '../components/book/BookCard.vue'

const router = useRouter()
const catalog = useCatalogStore()
const shelf = useBookshelfStore()
const kw = ref('')
const results = ref({})
const loading = ref(false)
const tabs = ref([{ key: 'hot', label: '热门推荐' }, { key: 'shelf', label: '我的书架' }])
const active = ref('hot')

onMounted(async () => {
  await catalog.loadSources()
  shelf.load().catch(() => {})
  loadHot()
})

async function loadHot() {
  loading.value = true
  const out = {}
  for (const w of catalog.hotWords.slice(0, 4)) {
    for (const s of catalog.sources) {
      try {
        const r = await catalog.search(s.id, w, 1)
        if (r.books.length) { out[w] = { source: s.id, books: r.books.slice(0, 6) }; break }
      } catch {}
    }
  }
  results.value = out
  loading.value = false
}

function goSearch() {
  if (kw.value.trim()) router.push({ name: 'search', query: { q: kw.value.trim(), source: catalog.sources[0]?.id || 'lrts' } })
}
</script>

<template>
  <div class="page container">
    <div style="text-align:center;padding:28px 0 34px">
      <h1 style="font-size:32px;margin:0 0 8px">想听什么，就搜什么</h1>
      <p class="muted" style="margin:0 0 24px">在线听书 · 多插件音源 · 断点续播</p>
      <div class="search-bar">
        <input v-model="kw" placeholder="搜索书名、作者、演播者…" @keyup.enter="goSearch" />
        <button class="btn primary" @click="goSearch">搜索</button>
      </div>
    </div>

    <div class="chapter-toolbar">
      <button v-for="t in tabs" :key="t.key" class="chip" :class="{active: active===t.key}" @click="active=t.key">{{ t.label }}</button>
    </div>

    <template v-if="active==='hot'">
      <div v-if="loading && !Object.keys(results).length" class="grid">
        <div v-for="i in 12" :key="i" class="skeleton"></div>
      </div>
      <div v-for="(v, word) in results" :key="word" style="margin-bottom:32px">
        <div class="section-title"><h2>{{ word }}</h2><span class="sub">{{ v.source }}</span></div>
        <div class="grid"><BookCard v-for="b in v.books" :key="b.id" :book="b" /></div>
      </div>
      <div v-if="!loading && !Object.keys(results).length" class="state">暂无推荐，试试搜索</div>
    </template>

    <template v-else>
      <div v-if="shelf.filtered.length" class="grid">
        <BookCard v-for="b in shelf.filtered" :key="b.id" :book="b" />
      </div>
      <div v-else class="state">书架还是空的，去搜索添加吧</div>
    </template>
  </div>
</template>
