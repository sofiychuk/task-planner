<script setup>
import { computed, ref, useId } from 'vue'
import { plannerTextError, unitLabelRules } from '../lib/planner-text.js'
import { plannerTextView, submitPlannerTextOnEnter } from '../lib/planner-text-input.js'

const fields = defineModel({ type: Object, required: true })
const unitView = plannerTextView(() => fields.value.unit, value => { fields.value.unit = value })
const props = defineProps({ goalOnly: Boolean, disabled: Boolean, checkUnit: Boolean })
const touched = ref(false)
const unitErrorId = useId()
const unitError = computed(() => props.checkUnit || touched.value
  ? plannerTextError(fields.value.unit, unitLabelRules) : '')
</script>

<template>
  <fieldset :disabled="disabled" class="space-y-3">
    <div v-if="!goalOnly" class="grid gap-3 sm:grid-cols-2">
      <label class="block min-w-0">
        <span class="block text-sm font-medium">Одиниця вимірювання</span>
        <textarea v-model="unitView" rows="1" aria-required="true" :aria-invalid="Boolean(unitError)"
          :aria-describedby="unitError ? unitErrorId : undefined" placeholder="Наприклад, сторінки"
          class="block w-full resize-none rounded border border-slate-300 p-2" @input="touched = true" @blur="touched = true"
          @keydown.enter.exact="submitPlannerTextOnEnter" />
        <span v-if="unitError" :id="unitErrorId" role="alert" class="block text-sm text-red-700">{{ unitError }}</span>
      </label>
      <label class="block min-w-0">
        <span class="block text-sm font-medium">Крок кнопок +/−</span>
        <input v-model="fields.step" type="text" inputmode="decimal" required
          class="w-full rounded border border-slate-300 p-2" />
      </label>
    </div>
    <label class="block">
      <span class="block text-sm font-medium">Тип цілі</span>
      <select v-model="fields.mode" required class="w-full rounded border border-slate-300 p-2">
        <option disabled value="">Оберіть ціль</option>
        <option value="none">Без цілі</option>
        <option value="range">Діапазон</option>
        <option value="exact">Точне значення</option>
        <option value="min">Тільки мінімум</option>
        <option value="max">Тільки максимум</option>
      </select>
    </label>
    <div v-if="fields.mode !== 'none'" class="grid gap-3 sm:grid-cols-2">
      <label v-if="['range', 'exact', 'min'].includes(fields.mode)" class="block min-w-0">
        <span class="block text-sm font-medium">{{ fields.mode === 'exact' ? 'Значення' : 'Мінімум' }}</span>
        <input v-model="fields.minimum" type="text" inputmode="decimal" required
          class="w-full rounded border border-slate-300 p-2" />
      </label>
      <label v-if="['range', 'max'].includes(fields.mode)" class="block min-w-0">
        <span class="block text-sm font-medium">Максимум</span>
        <input v-model="fields.maximum" type="text" inputmode="decimal" required
          class="w-full rounded border border-slate-300 p-2" />
      </label>
    </div>
    <p class="text-sm text-slate-600">До 4 знаків після коми або крапки. Межі й крок мають бути більшими за нуль.</p>
  </fieldset>
</template>
