<script setup>
import { ref, computed, onBeforeUnmount, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { useBookshelfStore } from '../../stores/bookshelf.js'
import { usePlayerStore } from '../../stores/player.js'
import { useCatalogStore } from '../../stores/catalog.js'
import CoverImage from '../common/CoverImage.vue'

const props = defineProps({ book: { type: Object, required: true } })
const router = useRouter()
const shelf = useBookshelfStore()
const player = usePlayerStore()
const catalog = useCatalogStore()

// 封面角标：出处（插件显示名，如 番茄听书/懒人听书/蜻蜓FM）
const sourceId = computed(() => props.book.source || String(props.book.id || '').split(':')[0] || '')
const sourceName = computed(() => {
  if (!catalog.sources.length) catalog.loadSources().catch(() => {})
  return catalog.sources.find(s => s.id === sourceId.value)?.name || ''
})

function open() {
  if (suppressClick) { suppressClick = false; return }
  router.push({ name: 'book', params: { id: props.book.id } })
}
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

// ---- 长按/右键/角标入口的小菜单（仅书架内的书可用） ----
const inShelf = computed(() => !!shelf.byId(props.book.id))
const menuOpen = ref(false)
const editing = ref(false)
const tagInput = ref('')
const draftTags = ref([])
const tagInputEl = ref(null)

function openMenu(e) {
  if (e) e.stopPropagation()
  if (!inShelf.value) return
  menuOpen.value = true
  editing.value = false
  closeOnOutside()
}
function closeMenu() {
  menuOpen.value = false
  editing.value = false
  document.removeEventListener('pointerdown', closeMenu)
}
// 用 pointerdown 而不是 click：避免长按 touchend 之后紧跟的 click 把刚开的菜单立刻关掉
function closeOnOutside() {
  document.removeEventListener('pointerdown', closeMenu)
  document.addEventListener('pointerdown', closeMenu)
}
onBeforeUnmount(() => document.removeEventListener('pointerdown', closeMenu))

// 长按（触屏）：500ms 触发菜单，移动/抬起取消；长按后的松手 click 不再跳转
let pressTimer = 0
let suppressClick = false
function onTouchStart() {
  if (!inShelf.value) return
  clearTimeout(pressTimer)
  pressTimer = setTimeout(() => {
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 600)
    openMenu()
  }, 500)
}
function cancelPress() { clearTimeout(pressTimer) }
function onContextMenu(e) {
  if (!inShelf.value) return
  e.preventDefault()
  openMenu(e)
}

async function removeFromShelf() {
  closeMenu()
  await shelf.remove(props.book.id).catch(() => {})
}

async function startEditTags() {
  editing.value = true
  draftTags.value = [...(shelf.byId(props.book.id)?.tags || [])]
  tagInput.value = ''
  await nextTick()
  tagInputEl.value?.focus()
}
function addTag(txt) {
  for (const raw of String(txt || '').split(/[,，]/)) {
    const t = raw.trim()
    if (t && !draftTags.value.includes(t)) draftTags.value.push(t)
  }
}
function onTagInput(e) {
  // 逗号直接成 chip：剥掉分隔符后留在输入框里的作为新输入
  const v = e.target.value
  if (/[,，]/.test(v)) {
    addTag(v)
    tagInput.value = ''
  } else {
    tagInput.value = v
  }
}
function onTagKeydown(e) {
  if (e.key === 'Enter') { e.preventDefault(); addTag(tagInput.value); tagInput.value = '' }
  else if (e.key === 'Backspace' && !tagInput.value && draftTags.value.length) draftTags.value.pop()
}
function removeDraftTag(t) { draftTags.value = draftTags.value.filter(x => x !== t) }
async function saveTags() {
  addTag(tagInput.value); tagInput.value = ''
  await shelf.setTags(props.book.id, draftTags.value).catch(() => {})
  closeMenu()
}
</script>

<template>
  <div class="book-card" @click="open" @contextmenu="onContextMenu" @touchstart.passive="onTouchStart" @touchend="cancelPress" @touchmove="cancelPress" @touchcancel="cancelPress">
    <div class="cover-wrap">
      <CoverImage :src="book.cover" :alt="book.title" />
      <button class="fav" :title="shelf.byId(book.id)?.favorite ? '取消收藏' : '加入书架'" @click="toggleFav">
        {{ shelf.byId(book.id)?.favorite ? '★' : '☆' }}
      </button>
      <button v-if="inShelf" class="more" title="更多" @click="openMenu">⋯</button>
      <span class="badge" v-if="pct() > 0">已听 {{ pct() }}%</span>
      <span class="badge" v-else-if="book.chaptersCount">{{ book.chaptersCount }} 集</span>
      <span class="src-badge" v-if="sourceName">{{ sourceName }}</span>
    </div>
    <div class="title">{{ book.title }}</div>
    <div class="meta">{{ book.narrator || book.author || '佚名' }}</div>

    <div v-if="menuOpen" class="card-menu" @click.stop @pointerdown.stop>
      <template v-if="!editing">
        <button class="menu-item" @click="startEditTags">编辑标签</button>
        <button class="menu-item danger" @click="removeFromShelf">移出书架</button>
      </template>
      <template v-else>
        <div class="menu-label">编辑标签</div>
        <div class="tag-editor">
          <span v-for="t in draftTags" :key="t" class="chip active tag-chip">
            {{ t }}<button class="tag-x" title="移除" @click="removeDraftTag(t)">×</button>
          </span>
          <input ref="tagInputEl" class="tag-input" :value="tagInput" placeholder="输入标签，回车/逗号添加"
            @input="onTagInput" @keydown="onTagKeydown" />
        </div>
        <div class="menu-actions">
          <button class="btn sm primary" @click="saveTags">保存</button>
          <button class="btn sm ghost" @click="closeMenu">取消</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.book-card { position: relative; }
.book-card .more {
  position: absolute; right: 8px; top: 8px; width: 28px; height: 28px; border-radius: 50%;
  background: rgba(0,0,0,.6); display: grid; place-items: center; color: var(--text);
  border: none; font-size: 16px; line-height: 1;
}
.book-card .more:hover { color: var(--accent); }
.book-card .src-badge {
  position: absolute; left: 8px; bottom: 8px; background: rgba(45,35,90,.72);
  color: #e6e2ff; font-size: 11px; padding: 3px 8px; border-radius: 999px;
  backdrop-filter: blur(4px); pointer-events: none; max-width: calc(100% - 16px);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.card-menu {
  position: absolute; right: 0; top: 42px; z-index: 20; width: max-content; max-width: 240px;
  background: var(--card); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: var(--shadow); padding: 6px; display: flex; flex-direction: column; gap: 2px;
}
.menu-item {
  text-align: left; padding: 8px 10px; border: none; background: transparent; color: var(--text);
  border-radius: 8px; font-size: 13px;
}
.menu-item:hover { background: var(--bg-3); }
.menu-item.danger { color: var(--red); }
.menu-label { font-size: 12px; color: var(--text-3); padding: 4px 8px; }
.tag-editor { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 8px; max-width: 220px; }
.tag-chip { padding: 3px 8px; font-size: 12px; }
.tag-x { border: none; background: transparent; color: inherit; padding: 0; margin-left: 2px; font-size: 13px; }
.tag-input {
  min-width: 120px; flex: 1; background: var(--bg-3); border: 1px solid var(--border); color: var(--text);
  border-radius: 8px; padding: 5px 8px; font-size: 12px; outline: none;
}
.tag-input:focus { border-color: var(--brand); }
.menu-actions { display: flex; gap: 6px; padding: 6px 8px 2px; }
</style>
