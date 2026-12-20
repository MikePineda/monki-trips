import type { Provider } from '@angular/core'
import { ACCOUNT_API } from '../app/core/api/account-api'
import { ACTIVITY_API } from '../app/core/api/activity-api'
import { ASSISTANT_API } from '../app/core/api/assistant-api'
import { AUTH_API } from '../app/core/api/auth-api'
import { DELETED_TRIPS_API } from '../app/core/api/deleted-trips-api'
import { PHRASE_CARDS_API } from '../app/core/api/phrase-cards-api'
import { PUSH_API } from '../app/core/api/push-api'
import { REMINDERS_API } from '../app/core/api/reminders-api'
import { TRIPS_API } from '../app/core/api/trips-api'
import { SESSION_API } from '../app/core/session/session-api'
import { FakeAccountApi } from './fake-account-api'
import { FakeActivityApi } from './fake-activity-api'
import { FakeAssistantApi } from './fake-assistant-api'
import { FakeAuthApi } from './fake-auth-api'
import { FakeDeletedTripsApi } from './fake-deleted-trips-api'
import { FakePhraseCardsApi } from './fake-phrase-cards-api'
import { FakePushApi } from './fake-push-api'
import { FakeRemindersApi } from './fake-reminders-api'
import { FakeSessionApi } from './fake-session-api'
import { FakeTripsApi } from './fake-trips-api'

export interface ApiFakes {
  session: FakeSessionApi
  auth: FakeAuthApi
  trips: FakeTripsApi
  deletedTrips: FakeDeletedTripsApi
  account: FakeAccountApi
  push: FakePushApi
  reminders: FakeRemindersApi
  activity: FakeActivityApi
  phraseCards: FakePhraseCardsApi
  assistant: FakeAssistantApi
}

/** One fresh fake per API, for a spec to script and inspect. */
export function apiFakes(): ApiFakes {
  return {
    session: new FakeSessionApi(),
    auth: new FakeAuthApi(),
    trips: new FakeTripsApi(),
    deletedTrips: new FakeDeletedTripsApi(),
    account: new FakeAccountApi(),
    push: new FakePushApi(),
    reminders: new FakeRemindersApi(),
    activity: new FakeActivityApi(),
    phraseCards: new FakePhraseCardsApi(),
    assistant: new FakeAssistantApi(),
  }
}

/**
 * Providers that replace every typed API token with the given fakes, so a
 * spec never loads the Tuyau client (which would reach the network).
 */
export function provideApiTesting(fakes: ApiFakes = apiFakes()): Provider[] {
  return [
    { provide: SESSION_API, useValue: fakes.session },
    { provide: AUTH_API, useValue: fakes.auth },
    { provide: TRIPS_API, useValue: fakes.trips },
    { provide: DELETED_TRIPS_API, useValue: fakes.deletedTrips },
    { provide: ACCOUNT_API, useValue: fakes.account },
    { provide: PUSH_API, useValue: fakes.push },
    { provide: REMINDERS_API, useValue: fakes.reminders },
    { provide: ACTIVITY_API, useValue: fakes.activity },
    { provide: PHRASE_CARDS_API, useValue: fakes.phraseCards },
    { provide: ASSISTANT_API, useValue: fakes.assistant },
  ]
}
