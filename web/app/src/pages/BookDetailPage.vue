<script setup>
import { ref, computed, onMounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useCatalogStore } from '../stores/catalog.js'
import { useBookshelfStore } from '../stores/bookshelf.js'
import { usePlayerStore } from '../stores/player.js'
import { formatTime } from '../utils/id.js'
import CoverImage from '../components/common/CoverImage.vue'

const route = useRoute()
const router = useRouter()
const catalog = useCatalogStore()
const shelf = useBookshelfStore()
const player = usePlayerStore()

const bookId = computed(() => route.params.id)
const book = ref(null)
const chapters = ref([])
const total = ref(0)
const loading = ref(true)
const error = ref('')
const visible = ref(60)
const order = ref('asc')

async function load() {
  loading.value = true
  error.value = ''
  // 先从书架/搜索缓存找书信息
  book.value = shelf.byId(bookId.value) || findInCache()
  try {
    const c = await catalog.loadChapters(bookId.value)
    chapters.value = c.list.slice()
    if (c.order === 'desc') chapters.value.reverse()
    order.value = c.order
    total.value = c.total
    // 回写章节 id->title 到书架条目（仅在书架内才写），供历史页显示章节标题
    if (shelf.byId(bookId.value)) shelf.cacheChapters(bookId.value, chapters.value).catch(() => {})
  } catch (e) { error.value = e.message }
  loading.value = false
}

function findInCache() {
  for (const k of Object.keys(catalog.searchCache)) {
    const b = catalog.searchCache[k].books.find(x => x.id === bookId.value)
    if (b) return b
  }
  return null
}

onMounted(async () => {
  if (!shelf.loaded) await shelf.load().catch(() => {})
  await load()
})
watch(bookId, load)

// 从历史记录跳转带 ?chapter= 时：定位到该章并高亮
const locateId = computed(() => String(route.query.chapter || ''))
const locateIndex = computed(() => chapters.value.findIndex(c => c.id === locateId.value))
watch([locateIndex, loading], async ([idx]) => {
  if (idx < 0) return
  if (idx >= visible.value) visible.value = Math.ceil((idx + 1) / 60) * 60
  await nextTick()
  document.querySelector('.chapter-row.locate')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}, { immediate: true })

function toggleOrder() {
  order.value = order.value === 'asc' ? 'desc' : 'asc'
  chapters.value.reverse()
  catalog.setOrder(bookId.value, order.value)
}

async function playChapter(ch) {
  try { await player.play(ch.id, bookId.value, chapters.value) }
  catch (e) { error.value = e.message }
}

async function addShelf() {
  if (!book.value) return
  const existed = !!shelf.byId(bookId.value)
  if (existed) await shelf.toggleFavorite(bookId.value)
  else await shelf.add({ ...book.value, id: bookId.value })
  // 首次加入书架后把已加载的章节目录补回写（否则要刷新详情页才会写）
  if (!existed && chapters.value.length) shelf.cacheChapters(bookId.value, chapters.value).catch(() => {})
}

// 返回：优先回到站内上一页（通常是搜索结果）；直接打开深链无历史时回搜索页
function goBack() {
  // vue-router 在 history.state.back 里记录站内来源，非本站进入时为 null
  if (window.history.state?.back) router.back()
  else router.push({ name: 'search' })
}

const inShelf = computed(() => !!shelf.byId(bookId.value))
const pctOf = (ch) => {
  const p = player.progress[ch.id]
  return p && p.duration ? Math.round(p.position / p.duration * 100) : 0
}
</script>

<template>
  <div class="page container">
    <button class="back-btn" @click="goBack" title="返回上一页">
      <span class="arrow">←</span> 返回
    </button>
    <div v-if="loading" class="state"><span class="spin">◌</span> 加载章节中（音源较多时可能要几秒）…</div>
    <div v-else-if="error && !chapters.length" class="state" style="color:var(--red)">{{ error }}</div>
    <template v-else>
      <div class="detail-head">
        <CoverImage class="detail-cover" :src="book?.cover" :alt="book?.title" />
        <div class="detail-info">
          <h1>{{ book?.title || '未命名书籍' }}</h1>
          <div class="muted" style="font-size:13px">
            {{ book?.narrator ? '演播：' + book.narrator : '' }}
            {{ book?.author ? '　作者：' + book.author : '' }}
            {{ total ? '　共 ' + total + ' 集' : '' }}
          </div>
          <p class="desc">{{ book?.description || '暂无简介' }}</p>
          <div class="detail-actions">
            <button class="btn primary" v-if="chapters.length" @click="playChapter(chapters.find(c=>!pctOf(c)) || chapters[0])">
              {{ pctOf(chapters.find(c=>!pctOf(c)) || chapters[0]) ? '继续播放' : '开始播放' }}
            </button>
            <button class="btn" @click="addShelf">{{ inShelf ? '已在书架' : '+ 加入书架' }}</button>
          </div>
          <div v-if="error" style="color:var(--red);font-size:12px;margin-top:10px">{{ error }}</div>
        </div>
      </div>

      <div class="chapter-toolbar">
        <h2 style="font-size:18px;margin:0">节目目录</h2>
        <button class="chip" @click="toggleOrder">{{ order==='asc' ? '正序 ↑' : '倒序 ↓' }}</button>
        <span class="sub muted">共 {{ chapters.length }} 集</span>
      </div>
      <div class="chapter-list">
        <div v-for="ch in chapters.slice(0, visible)" :key="ch.id"
          class="chapter-row" :class="{current: ch.id===player.currentChapterId, locate: ch.id===locateId}" @click="playChapter(ch)">
          <span class="num">{{ ch.section || '' }}</span>
          <span class="nm">{{ ch.title }}</span>
          <span class="pct" v-if="pctOf(ch) > 0">{{ pctOf(ch) }}%</span>
          <span class="dur" v-if="ch.duration">{{ formatTime(ch.duration) }}</span>
          <span class="dur" v-if="ch.id===player.currentChapterId && player.playing" style="color:var(--accent)">♪</span>
        </div>
      </div>
      <div style="text-align:center;margin-top:20px" v-if="visible < chapters.length">
        <button class="btn" @click="visible += 60">加载更多（还有 {{ chapters.length - visible }} 集）</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.back-btn {
  display: inline-flex; align-items: center; gap: 6px;
  margin-bottom: 16px; padding: 8px 16px;
  background: var(--bg-3); border: 1px solid var(--border); border-radius: 999px;
  color: var(--text-2); font-size: 14px; cursor: pointer; transition: .15s;
}
.back-btn:hover { color: #fff; border-color: var(--brand); background: rgba(109,108,240,.18); }
.back-btn .arrow { font-size: 18px; line-height: 1; }
.detail-cover { max-width: 180px; }
.chapter-row.locate { box-shadow: inset 2px 0 0 var(--accent); background: rgba(230,184,78,.08); }
</style>
