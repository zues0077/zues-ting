<script setup>
import { ref } from 'vue'
import { useAuthStore } from './stores/auth.js'
import { usePlayerStore } from './stores/player.js'
import AppHeader from './components/layout/AppHeader.vue'
import BottomPlayer from './components/player/BottomPlayer.vue'
import PlayerSheet from './components/player/PlayerSheet.vue'
import LoginGate from './components/common/LoginGate.vue'

const auth = useAuthStore()
const player = usePlayerStore()
</script>

<template>
  <LoginGate v-if="auth.ready && !auth.loggedIn" />
  <template v-else>
    <AppHeader />
    <RouterView />
    <BottomPlayer v-if="player.hasCurrent" />
    <PlayerSheet v-if="player.sheetOpen" />
  </template>
</template>
