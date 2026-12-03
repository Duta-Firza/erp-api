import { toAttendanceDayLeave } from '../leave/leave-day.schemas';
import type { EventView, TodayView } from './clock.service';

export function toAttendanceEvent(view: EventView) {
  const { row } = view;
  return {
    id: row.id,
    kind: row.kind,
    occurredAt: row.occurredAt.toISOString(),
    deviceTime: row.deviceTime?.toISOString() ?? null,
    localDate: row.localDate,
    timezone: row.timezone,
    location:
      row.latitude === null || row.longitude === null
        ? null
        : { latitude: row.latitude, longitude: row.longitude, accuracyM: row.accuracyM },
    nearestLocation: view.nearestLocation,
    distanceM: row.distanceM,
    withinLocation: row.withinLocation,
    flags: row.flags,
    source: row.source,
    note: row.note,
    device: row.device,
    address: row.address,
    anonymizedAt: row.anonymizedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    correctionId: row.correctionId,
    correctionApprovedBy: view.correctionApprovedBy,
    voided: view.voidedByCorrectionId !== null,
    voidedByCorrectionId: view.voidedByCorrectionId,
  };
}

export function toAttendanceToday(view: TodayView) {
  return {
    serverTime: view.serverTime.toISOString(),
    localDate: view.localDate,
    timezone: view.timezone,
    schedule:
      view.schedule === null
        ? null
        : {
            id: view.schedule.resolved.schedule.id,
            code: view.schedule.resolved.schedule.code,
            name: view.schedule.resolved.schedule.name,
            type: view.schedule.resolved.schedule.type,
            source: view.schedule.resolved.source,
            day: view.schedule.day,
          },
    holiday:
      view.holiday === null
        ? null
        : {
            id: view.holiday.id,
            name: view.holiday.name,
            type: view.holiday.type,
            scope: view.holiday.scope,
          },
    leave: toAttendanceDayLeave(view.leave),
    expectedToWork: view.expectedToWork,
    state: view.state,
    openEvent: view.openEvent === null ? null : toAttendanceEvent(view.openEvent),
    events: view.events.map(toAttendanceEvent),
    policy: {
      requireLocation: view.policy.requireLocation,
      accuracyThresholdM: view.policy.accuracyThresholdM,
      noteRequiredWhenFlagged: view.policy.noteRequiredWhenFlagged,
      locationMode: view.policy.locationMode,
      locationRetentionDays: view.policy.locationRetentionDays,
      allowOffline: view.policy.allowOffline,
      offlineMaxAgeHours: view.policy.offlineMaxAgeHours,
    },
    consent: view.consent,
    incompleteDays: view.incompleteDays.map((date) => ({ date })),
  };
}
