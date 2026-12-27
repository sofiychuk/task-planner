<script setup>
defineProps({ access: Object })
</script>

<template>
  <div v-if="access?.message" class="space-y-1 rounded border border-amber-300 p-3 text-sm">
    <p role="status">{{ access.message }}</p>
    <button type="button" class="text-blue-700 underline disabled:opacity-50"
      :disabled="access.checking" @click="access.check()">
      Перевірити журнал
    </button>
  </div>
</template>
