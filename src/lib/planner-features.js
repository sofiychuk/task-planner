// Disable at build time during a staged rollout or frontend rollback.
export const plannerQuantityEnabled = import.meta.env?.VITE_PLANNER_QUANTITY_ENABLED !== 'false'
