<script setup>
import { ref, watch } from 'vue'
const props = defineProps({ src: { type: String, default: '' }, alt: { type: String, default: '' } })
const failed = ref(false)
watch(() => props.src, () => { failed.value = false })
</script>

<template>
  <img v-if="src && !failed" :src="src" :alt="alt" loading="lazy" referrerpolicy="no-referrer" @error="failed = true" />
  <div v-else class="cover-fallback" aria-hidden="true">♪</div>
</template>

<style scoped>
.cover-fallback {
  width: 100%; height: 100%; min-height: 60px;
  display: grid; place-items: center; font-size: 36px;
  background: linear-gradient(145deg, #2c2f57, #171a33); color: var(--accent);
}
</style>
