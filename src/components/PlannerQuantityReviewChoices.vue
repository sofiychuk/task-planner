<script setup>
import { describeQuantityValue } from '../lib/planner-quantity.js'

defineProps({ conflicts: { type: Array, required: true }, disabled: Boolean })
const choices = defineModel({ type: Object, required: true })
</script>

<template>
  <fieldset v-for="conflict in conflicts" :key="conflict.key" :disabled="disabled" class="space-y-2 rounded border p-2">
    <legend>{{ conflict.label }}</legend>
    <p>Початкове: {{ describeQuantityValue(conflict.base) }}</p>
    <label class="block">
      <input v-model="choices[conflict.key]" type="radio" :name="`review-${conflict.key}`" value="latest" />
      Залишити актуальне: {{ describeQuantityValue(conflict.latest) }}
    </label>
    <label class="block">
      <input v-model="choices[conflict.key]" type="radio" :name="`review-${conflict.key}`" value="mine" />
      Застосувати запропоноване: {{ describeQuantityValue(conflict.mine) }}
    </label>
  </fieldset>
</template>
