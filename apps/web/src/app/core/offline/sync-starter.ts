import { Injectable, Injector, effect, inject, untracked } from '@angular/core'
import { SessionStore } from '../session/session.store'
import { OnlineStore } from './online.store'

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
  private loading: Promise<void> | null = null

  /** The app calls it once on boot. */
  start(): void {
    effect(
      () => {
        // Read on purpose: a chunk that could not be loaded is asked for again when the network returns.
        this.onlineStore.online()
        if (this.session.signedIn()) {
          untracked(() => this.load())
        }
      },
      { injector: this.injector }
    )
  }

  private load(): void {
    this.loading ??= import('./sync.service')
      .then(({ SyncService }) => this.injector.get(SyncService).start())
      .catch(() => {
        this.loading = null
      })
  }
}
