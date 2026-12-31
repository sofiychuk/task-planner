// The revisions describe the same server snapshot only as a pair. The
// arrival/dispatch order cannot make an ID-less answer a profile check.
export function orderPlannerZoneRead(current, reply) {
  const { zone, calendar, profile, serial, manual } = reply
  if (zone === null || calendar === null || (current.zone !== null && zone < current.zone)) return 'discard'
  if (current.calendar !== null && calendar < current.calendar) {
    return zone === current.zone && (profile || manual) ? 'refresh' : 'discard'
  }
  if (zone !== current.zone || calendar !== current.calendar || !current.projection) return 'publish'
  const previous = current.projection
  if (!profile && (manual || previous.profile)) return 'use'
  if (profile && !previous.profile) return 'publish'
  // Only comparable observations use the client serial to break ties.
  if (serial < previous.serial) return profile ? 'refresh' : 'discard'
  return 'publish'
}
