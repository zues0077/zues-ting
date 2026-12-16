<script setup>
import { ref, computed, watch } from 'vue'
const props = defineProps({ src: { type: String, default: '' }, alt: { type: String, default: '' } })
const failed = ref(false)
watch(() => props.src, () => { failed.value = false })

// 第三方封面走网关 /cover 代理：统一转成浏览器能显示的 JPEG（番茄封面是 HEIC，Chrome 不解码）
// 只代理白名单域名（与 src/cover.js 一致），其它地址原样直连
const COVER_HOSTS = /(^|\.)(fqnovelpic\.com|qtfm\.cn|lrts\.me|gzlzfm\.com|bookan\.com\.cn)$/i
const url = computed(() => {
  const s = props.src || ''
  if (!/^https?:\/\//i.test(s)) return s
  try {
    if (COVER_HOSTS.test(new URL(s).hostname)) return '/cover?u=' + encodeURIComponent(s)
  } catch {}
  return s
})
</script>

<template>
  <img v-if="url && !failed" :src="url" :alt="alt" loading="lazy" referrerpolicy="no-referrer" @error="failed = true" />
  <div v-else class="cover-fallback" aria-hidden="true">♪</div>
</template>

<style scoped>
.cover-fallback {
  width: 100%; height: 100%; min-height: 60px;
  display: grid; place-items: center; font-size: 36px;
  background: linear-gradient(145deg, #2c2f57, #171a33); color: var(--accent);
}
</style>
