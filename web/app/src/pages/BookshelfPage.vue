<script setup>
import { ref, onMounted, computed } from 'vue'
import { useBookshelfStore } from '../stores/bookshelf.js'
import { usePlayerStore } from '../stores/player.js'
import { useCatalogStore } from '../stores/catalog.js'
import BookCard from '../components/book/BookCard.vue'

const shelf = useBookshelfStore()
const player = usePlayerStore()
const catalog = useCatalogStore()
const loading = ref(true)

onMounted(async () => {
  await Promise.all([shelf.load().catch(()=>{}), catalog.loadSources()])
  loading.value = false
})
const sources = computed(() => [{ id: 'all', name: '全部' }, ...catalog.sources])
// 标签行：全部 / 未分组 / 聚合去重后的标签
const tags = computed(() => shelf.allTags)
const hasUntagged = computed(() => shelf.items.some(i => !(i.tags || []).length))
</script>

<template>
  <div class="page container">
    <div class="section-title"><h2>我的书架</h2><span class="sub">{{ shelf.filtered.length }} 本</span></div>
    <div class="chapter-toolbar">
      <button v-for="s in sources" :key="s.id" class="chip"
        :class="{active: shelf.filter.source===s.id}" @click="shelf.filter.source=s.id">{{ s.name }}</button>
      <button class="chip" :class="{active: shelf.filter.onlyFavorite}" @click="shelf.filter.onlyFavorite=!shelf.filter.onlyFavorite">★ 收藏</button>
      <input v-model="shelf.filter.q" placeholder="筛选书名" class="btn" style="margin-left:auto;width:160px;text-align:left" />
    </div>
    <div class="chapter-toolbar tag-row" v-if="tags.length || hasUntagged">
      <button class="chip" :class="{active: !shelf.filter.tag}" @click="shelf.filter.tag=''">全部标签</button>
      <button v-if="hasUntagged" class="chip" :class="{active: shelf.filter.tag==='__none__'}" @click="shelf.filter.tag='__none__'">未分组</button>
      <button v-for="t in tags" :key="t" class="chip" :class="{active: shelf.filter.tag===t}" @click="shelf.filter.tag=t">{{ t }}</button>
    </div>

    <div v-if="loading" class="grid"><div v-for="i in 8" :key="i" class="skeleton"></div></div>
    <div v-else-if="shelf.filtered.length" class="grid"><BookCard v-for="b in shelf.filtered" :key="b.id" :book="b" /></div>
    <div v-else class="state">书架空空的，去<a href="/" style="color:var(--accent)">发现</a>页添加吧</div>
  </div>
</template>

<style scoped>
.tag-row { margin-top: -4px; flex-wrap: wrap; }
</style>
