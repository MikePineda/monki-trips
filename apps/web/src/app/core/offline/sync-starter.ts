import {
  DOCUMENT,
  DestroyRef,
  Injectable,
  InjectionToken,
  Injector,
  effect,
  inject,
  untracked,
} from '@angular/core'
import { SessionStore } from '../session/session.store'
import { OnlineStore } from './online.store'
import type { SyncService } from './sync.service'

/** Brings the sync loop's chunk. */
export const SYNC_LOADER = new InjectionToken<() => Promise<typeof SyncService>>('SYNC_LOADER', {
  providedIn: 'root',
  factory: () => () => import('./sync.service').then((chunk) => chunk.SyncService),
})

/**
 * Starts the sync loop once somebody is signed in (a cached session counts,
 * with or without network). The loop, the outbox and what they need are a
 * chunk of their own: a signed-out page never loads them, and neither does
 * the first paint wait for them.
 */
@Injectable({ providedIn: 'root' })
export class SyncStarter {
  private readonly session = inject(SessionStore)
  private readonly onlineStore = inject(OnlineStore)
  private readonly injector = inject(Injector)
  private readonly load = inject(SYNC_LOADER)
  private readonly document = inject(DOCUMENT)
  private readonly destroyRef = inject(DestroyRef)
  private loading: Promise<void> | null = null

  /** The app calls it once on boot. */
  start(): void {
    effect(
      () => {
        // Read on purpose: a chunk that could not be loaded is asked for again when the network returns.
        this.onlineStore.online()
        if (this.session.signedIn()) {
          untracked(() => this.begin())
        }
      },
      { injector: this.injector }
    )
    // The same when somebody comes back to the app.
    const onVisibility = () => {
      if (this.document.visibilityState === 'visible' && untracked(this.session.signedIn)) {
        this.begin()
      }
    }
    this.document.addEventListener('visibilitychange', onVisibility)
    this.destroyRef.onDestroy(() =>
      this.document.removeEventListener('visibilitychange', onVisibility)
    )
  }

  /** Once: a load under way, or done, is not repeated. */
  private begin(): void {
    this.loading ??= this.load()
      .then((service) => this.injector.get(service).start())
      .catch(() => {
        this.loading = null
      })
  }
}
