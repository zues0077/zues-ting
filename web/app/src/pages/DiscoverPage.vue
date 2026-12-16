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
const results = ref([]) // [{key, label, books}]
const loading = ref(false)
const tabs = ref([{ key: 'hot', label: '热门推荐' }, { key: 'shelf', label: '我的书架' }])
const active = ref('hot')

// 分类缓存：30 分钟复用（分类与词包变了改版本号即可失效）
const HOT_CACHE_KEY = 'zt_hot_cache_v3'
const HOT_TTL = 30 * 60 * 1000
const PER_SOURCE = 2 // 每类每平台取几本，交替混排（不按平台分块）
const WORDS_PER_CATEGORY = 2 // 每类取前几个搜索词（每个词各平台都搜，合并去重）

onMounted(async () => {
  await catalog.loadSources()
  shelf.load().catch(() => {})
  loadHot()
})

function readHotCache() {
  const o = loadPersist(HOT_CACHE_KEY, null)
  if (o && Date.now() - o.at < HOT_TTL && Array.isArray(o.results) && o.results.length) return o
  return null
}

async function loadHot() {
  const hit = readHotCache()
  if (hit) { results.value = hit.results; return }
  loading.value = true
  const out = []
  // 逐分类加载（屏幕上逐步出现），避免 12 类 × N 词 × 3 平台瞬间打出上百请求：
  // 番茄是串行队列（一眼词 1~2s），并行打只会排队。
  for (const cat of catalog.categories) {
    const books = []
    const seen = new Set()
    // 取该分类的词包（主词优先），一轮后不足 6 本再补下一个词；够 6 本就停
    for (const w of cat.words.slice(0, WORDS_PER_CATEGORY)) {
      // 各平台并行搜；某平台失败/风控不影响其它平台
      const perPlatform = await Promise.all(catalog.sources.map(async (s) => {
        try {
          const r = await catalog.search(s.id, w, 1)
          return { id: s.id, books: (r.books || []).slice(0, PER_SOURCE) }
        } catch { return { id: s.id, books: [] } }
      }))
      // 按平台轮流各取一本，再各取第二本（混排分散来源，不按平台分块）
      for (let round = 0; round < PER_SOURCE; round++) {
        for (const { id, books: list } of perPlatform) {
          const b = list[round]
          if (!b || seen.has(b.id)) continue
          seen.add(b.id)
          books.push({ ...b, source: b.source || id })
        }
      }
      if (books.length >= PER_SOURCE * 2) break
    }
    if (books.length) out.push({ key: cat.key, label: cat.label, books })
    results.value = out.slice()
  }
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
      <div v-if="loading && !results.length" class="grid">
        <div v-for="i in 12" :key="i" class="skeleton"></div>
      </div>
      <div v-for="cat in results" :key="cat.key" style="margin-bottom:32px">
        <div class="section-title"><h2>{{ cat.label }}</h2><span class="sub">{{ cat.books.length }} 本</span></div>
        <div class="grid"><BookCard v-for="b in cat.books" :key="b.id" :book="b" /></div>
      </div>
      <div v-if="loading && results.length" class="state">加载更多分类…</div>
      <div v-if="!loading && !results.length" class="state">暂无推荐，试试搜索</div>
    </template>

    <template v-else>
      <div v-if="shelf.filtered.length" class="grid">
        <BookCard v-for="b in shelf.filtered" :key="b.id" :book="b" />
      </div>
      <div v-else class="state">书架还是空的，去搜索添加吧</div>
    </template>
  </div>
</template>
