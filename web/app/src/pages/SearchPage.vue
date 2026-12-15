<script setup>
import { ref, watch, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useCatalogStore } from '../stores/catalog.js'
import BookCard from '../components/book/BookCard.vue'

const route = useRoute()
const router = useRouter()
const catalog = useCatalogStore()
const q = ref(route.query.q || '')
const source = ref(route.query.source || '')
const page = ref(Number(route.query.page || 1))
const data = ref({ books: [], total: 0 })
const loading = ref(false)
const error = ref('')

onMounted(async () => {
  await catalog.loadSources()
  if (!source.value) source.value = catalog.sources[0]?.id || 'lrts'
  await run()
})

watch(() => route.query, () => {
  q.value = route.query.q || ''
  source.value = route.query.source || source.value
  page.value = Number(route.query.page || 1)
  run()
}, { deep: true })

async function run() {
  if (!q.value.trim() || !source.value) return
  loading.value = true
  error.value = ''
  try {
    data.value = await catalog.search(source.value, q.value.trim(), page.value)
  } catch (e) { error.value = e.message }
  loading.value = false
}

function submit() {
  router.push({ name: 'search', query: { q: q.value.trim(), source: source.value, page: 1 } })
  if (route.query.q === q.value.trim()) run()
}
function changeSource() { submit() }
function goPage(p) { router.push({ name: 'search', query: { q: q.value.trim(), source: source.value, page: p } }) }
</script>

<template>
  <div class="page container">
    <div class="search-bar" style="margin-bottom:24px">
      <select v-model="source" @change="changeSource">
        <option v-for="s in catalog.sources" :key="s.id" :value="s.id">{{ s.name }}</option>
      </select>
      <input v-model="q" placeholder="搜索书名、作者、演播者…" @keyup.enter="submit" />
      <button class="btn primary" @click="submit">搜索</button>
    </div>

    <div v-if="loading" class="grid"><div v-for="i in 12" :key="i" class="skeleton"></div></div>
    <div v-else-if="error" class="state" style="color:var(--red)">{{ error }}</div>
    <template v-else-if="q.trim()">
      <div class="section-title"><h2>“{{ q }}” 的搜索结果</h2><span class="sub">共 {{ data.total }} 本</span></div>
      <div v-if="data.books.length" class="grid"><BookCard v-for="b in data.books" :key="b.id" :book="b" /></div>
      <div v-else class="state">没有找到相关书籍</div>
      <div style="display:flex;justify-content:center;gap:10px;margin-top:28px" v-if="data.total > 20">
        <button class="btn sm" :disabled="page<=1" @click="goPage(page-1)">上一页</button>
        <span class="muted" style="line-height:32px">第 {{ page }} 页</span>
        <button class="btn sm" :disabled="page*20>=data.total" @click="goPage(page+1)">下一页</button>
      </div>
    </template>
    <div v-else class="state">输入关键词开始搜索</div>
  </div>
</template>
