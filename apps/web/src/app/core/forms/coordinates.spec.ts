import { signal } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { form } from '@angular/forms/signals'
import { coordinatesModel, coordinatesOf, coordinatesRules } from './coordinates'

/** The error kind of each input for a typed pair. */
function errorsOf(lat: string, lng: string) {
  const fields = TestBed.runInInjectionContext(() =>
    form(signal({ lat, lng }), (path) => coordinatesRules(path.lat, path.lng))
  )
  return [fields.lat().errors()[0]?.kind, fields.lng().errors()[0]?.kind]
}

describe('coordinates', () => {
  it('both or neither: half a pair asks for the other half', () => {
    expect(errorsOf('', '')).toEqual([undefined, undefined])
    expect(errorsOf('-12.5', '130.25')).toEqual([undefined, undefined])
    expect(errorsOf('-12.5', '')).toEqual([undefined, 'required'])
    expect(errorsOf(' ', '130.25')).toEqual(['required', undefined])
  })

  it('latitude stays within 90 degrees and longitude within 180, edges included', () => {
    expect(errorsOf('90', '-180')).toEqual([undefined, undefined])
    expect(errorsOf('-90', '180')).toEqual([undefined, undefined])
    expect(errorsOf('90.1', '180.1')).toEqual(['max', 'max'])
    expect(errorsOf('-90.1', '-180.1')).toEqual(['min', 'min'])
  })

  it('text that is no number is refused', () => {
    expect(errorsOf('north', '10')).toEqual(['pattern', undefined])
  })

  it('reads and writes the stored pair, zero included, and empty is null', () => {
    expect(coordinatesModel({ lat: 0, lng: -70.5 })).toEqual({ lat: '0', lng: '-70.5' })
    expect(coordinatesModel(undefined)).toEqual({ lat: '', lng: '' })
    expect(coordinatesOf({ lat: ' 0 ', lng: '-70.5' })).toEqual({ lat: 0, lng: -70.5 })
    expect(coordinatesOf({ lat: '', lng: ' ' })).toEqual({ lat: null, lng: null })
  })
})
