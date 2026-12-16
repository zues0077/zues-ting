<script setup>
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useCatalogStore } from '../stores/catalog.js'
import { load as loadPersist, save as savePersist } from '../composables/usePersist.js'
import BookCard from '../components/book/BookCard.vue'

const router = useRouter()
const catalog = useCatalogStore()
const kw = ref('')
const results = ref([]) // [{key, label, books}]
const loading = ref(false)

// 分类缓存：30 分钟复用（分类与词包变了改版本号即可失效）
const HOT_CACHE_KEY = 'zt_hot_cache_v4'
const HOT_TTL = 30 * 60 * 1000
const PER_SOURCE = 2 // 每类每平台取几本，交替混排（不按平台分块）
const WORDS_PER_CATEGORY = 2 // 每类取前几个搜索词（每个词各平台都搜，合并去重）

// 书名归一化用于跨平台去重：去掉括号里的补充信息、取竖线/冒号后的主标题、去掉标点空白
// 例：「白眉大侠 | 单田芳评书（喜马精制版）」「单田芳：白眉大侠（320回）」「白眉大侠|经典评书」→ 白眉大侠
function titleKey(title) {
  let s = String(title || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/[｜|].*$/, ' ')
    .replace(/^[^：:]*[：:]/, ' ')
  s = s.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
  if (!s) s = String(title || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
  return s
}

onMounted(async () => {
  await catalog.loadSources()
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
    const seenTitle = new Set()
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
          // 跨平台同名书只留一本（同一本书在不同平台重复出现会显得推荐页很水）
          const tk = titleKey(b.title)
          if (tk && seenTitle.has(tk)) continue
          seen.add(b.id)
          if (tk) seenTitle.add(tk)
          books.push({ ...b, source: b.source || id })
        }
      }
      if (books.length >= PER_SOURCE * 3) break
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

    <div v-if="loading && !results.length" class="grid">
      <div v-for="i in 12" :key="i" class="skeleton"></div>
    </div>
    <div v-for="cat in results" :key="cat.key" style="margin-bottom:32px">
      <div class="section-title"><h2>{{ cat.label }}</h2><span class="sub">{{ cat.books.length }} 本</span></div>
      <div class="grid"><BookCard v-for="b in cat.books" :key="b.id" :book="b" /></div>
    </div>
    <div v-if="loading && results.length" class="state">加载更多分类…</div>
    <div v-if="!loading && !results.length" class="state">暂无推荐，试试搜索</div>
  </div>
</template>
