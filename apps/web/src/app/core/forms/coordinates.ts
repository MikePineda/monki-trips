import { validate, type SchemaPath } from '@angular/forms/signals'

/** Where a place is: both numbers, or neither. */
export interface Coordinates {
  lat: number | null
  lng: number | null
}

/** The same pair as a form holds it: the text of two inputs, empty when unknown. */
export interface CoordinatesModel {
  lat: string
  lng: string
}

/** The inputs' text for a stored place (a new one has none). */
export function coordinatesModel(place: Coordinates | undefined): CoordinatesModel {
  return { lat: axisText(place?.lat), lng: axisText(place?.lng) }
}

/** The numbers to store; an empty input is null, so clearing both clears the place. */
export function coordinatesOf(model: CoordinatesModel): Coordinates {
  return { lat: axisNumber(model.lat), lng: axisNumber(model.lng) }
}

/**
 * Signal Forms rules of a coordinate pair: latitude within ±90, longitude
 * within ±180, and one never without the other, since half a pair places
 * nothing on the map and gets no weather.
 */
export function coordinatesRules(lat: SchemaPath<string>, lng: SchemaPath<string>): void {
  axisRule(lat, lng, 90)
  axisRule(lng, lat, 180)
}

function axisRule(path: SchemaPath<string>, other: SchemaPath<string>, limit: number): void {
  validate(path, ({ value, valueOf }) => {
    const text = value().trim()
    if (text === '') {
      return valueOf(other).trim() === '' ? undefined : { kind: 'required' }
    }
    const degrees = Number(text)
    if (!Number.isFinite(degrees)) {
      return { kind: 'pattern' }
    }
    if (degrees < -limit) {
      return { kind: 'min', min: -limit }
    }
    return degrees > limit ? { kind: 'max', max: limit } : undefined
  })
}

function axisText(degrees: number | null | undefined): string {
  return degrees === null || degrees === undefined ? '' : String(degrees)
}

function axisNumber(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') {
    return null
  }
  const degrees = Number(trimmed)
  return Number.isFinite(degrees) ? degrees : null
}
