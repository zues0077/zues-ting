<script setup>
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useCatalogStore } from '../stores/catalog.js'
import { useBookshelfStore } from '../stores/bookshelf.js'
import { load as loadPersist, save as savePersist } from '../composables/usePersist.js'
import BookCard from '../components/book/BookCard.vue'

const router = useRouter()
const catalog = useCatalogStore()
const shelf = useBookshelfStore()
const kw = ref('')
const results = ref({})
const loading = ref(false)
const tabs = ref([{ key: 'hot', label: '热门推荐' }, { key: 'shelf', label: '我的书架' }])
const active = ref('hot')

const HOT_CACHE_KEY = 'zt_hot_cache_v2'
const HOT_TTL = 30 * 60 * 1000
const PER_SOURCE = 2 // 每个平台从每个热词里取几本，交替混排（不按平台分块）

onMounted(async () => {
  await catalog.loadSources()
  shelf.load().catch(() => {})
  loadHot()
})

function readHotCache() {
  const o = loadPersist(HOT_CACHE_KEY, null)
  if (o && Date.now() - o.at < HOT_TTL && o.results && Object.keys(o.results).length) return o
  return null
}

async function loadHot() {
  const hit = readHotCache()
  if (hit) { results.value = hit.results; return }
  loading.value = true
  const out = {}
  const words = catalog.hotWords.slice(0, 4)
  for (const w of words) {
    // 各平台并行搜；某平台失败/风控不影响其它平台
    const settled = await Promise.all(catalog.sources.map(s =>
      catalog.search(s.id, w, 1).then(r => ({ id: s.id, books: (r.books || []).slice(0, PER_SOURCE) })).catch(() => ({ id: s.id, books: [] }))
    ))
    // 按平台轮流各取一本，再各取第二本（混排分散来源，不按平台分块）
    const books = []
    const seen = new Set()
    for (let round = 0; round < PER_SOURCE; round++) {
      for (const { id, books: list } of settled) {
        const b = list[round]
        if (!b || seen.has(b.id)) continue
        seen.add(b.id)
        books.push({ ...b, source: b.source || id })
      }
    }
    if (books.length) out[w] = { source: '', books }
  }
  results.value = out
  loading.value = false
  savePersist(HOT_CACHE_KEY, { at: Date.now(), results: out })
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
        <div class="section-title"><h2>{{ word }}</h2><span class="sub">{{ v.books.length }} 本</span></div>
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
