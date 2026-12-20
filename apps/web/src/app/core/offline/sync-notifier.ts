import { InjectionToken } from '@angular/core'

/** What the sync loop tells the UI; the app wires it to the toast service. */
export interface SyncNotifier {
  /** A local change lost against the server's newer row (server wins). */
  conflictResolved(): void
}

export const SYNC_NOTIFIER = new InjectionToken<SyncNotifier>('SYNC_NOTIFIER', {
  providedIn: 'root',
  factory: () => ({
    conflictResolved: () => undefined,
  }),
})
