import { provideTranslocoScope } from '@jsverse/transloco'

/** The `pending` Transloco scope: the sheet with the changes the server refused. */
export function providePendingI18n() {
  return provideTranslocoScope({
    scope: 'pending',
    loader: {
      en: () => import('./i18n/en.json'),
      es: () => import('./i18n/es.json'),
    },
  })
}
