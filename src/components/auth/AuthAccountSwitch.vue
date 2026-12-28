<script setup>
import AuthCard from './AuthCard.vue'

defineProps({
  current: { type: String, required: true },
  incoming: { type: String, required: true },
  busy: { type: Boolean, default: false },
})
defineEmits(['cancel', 'confirm'])
</script>

<template>
  <AuthCard title="Перейти до іншого акаунта?" subtitle="Це посилання належить іншому акаунту Planner.">
    <div class="space-y-4 text-sm">
      <p class="break-words">Поточний акаунт: <strong>{{ current }}</strong></p>
      <p class="break-words">Акаунт із посилання: <strong>{{ incoming }}</strong></p>
      <p>Якщо ви підтвердите перехід, активний акаунт також зміниться в інших вкладках Planner.</p>
      <button type="button" :disabled="busy" class="w-full rounded-lg border p-3 disabled:opacity-60"
        @click="$emit('cancel')">Залишитися в поточному акаунті</button>
      <button type="button" :disabled="busy" class="w-full rounded-lg bg-blue-700 p-3 text-white disabled:opacity-60"
        @click="$emit('confirm')">{{ busy ? 'Змінюємо акаунт…' : 'Перейти до іншого акаунта' }}</button>
    </div>
  </AuthCard>
</template>
