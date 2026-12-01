import { describe, expect, it } from 'vitest'
import { Availability } from './availability'
import {
  at,
  CLARION,
  ESPOO,
  gigA,
  gigBResolved,
  gigC,
  gigE,
  gigF,
  items,
  OWN_STUDIO_IDS,
  STUDIO,
} from './__fixtures__/scenario'
import { dayRange, parseDate } from './time'
import type { Gig, Item } from './types'
import { moves, whereabouts } from './whereabouts'

const model = (gigs: Gig[], now = at('2026-11-23 12:00'), its: Item[] = items) =>
  new Availability({ items: its, gigs, ownStudioLocationIds: OWN_STUDIO_IDS, now })

const departedB = (): Gig => ({ ...gigBResolved(), departedAt: at('2026-11-30 14:10') })

describe('whereabouts (Missä nyt)', () => {
  it('a device follows its gigs: studio gig, transit, external venue', () => {
    const m = model([gigA(), departedB(), gigC()])
    expect(whereabouts(m, 'ptz01', at('2026-11-30 16:00'))?.places).toEqual([
      { qty: 1, where: { kind: 'at-gig', gigId: 'A', locationId: STUDIO, room: 'Iso studio' } },
    ])
    expect(whereabouts(m, 'ptz01', at('2026-11-30 17:15'))?.places).toEqual([
      {
        qty: 1,
        where: {
          kind: 'in-transit',
          fromGigId: 'A',
          toGigId: 'B',
          arrivesAt: at('2026-11-30 17:30'),
        },
      },
    ])
    expect(whereabouts(m, 'ptz01', at('2026-12-01 12:00'))?.places).toEqual([
      { qty: 1, where: { kind: 'at-gig', gigId: 'B', locationId: CLARION, room: 'Bysa 2' } },
    ])
  })

  it('an external gig that has not left is "lähdössä" from home', () => {
    const m = model([gigA(), gigBResolved()])
    expect(whereabouts(m, 'kam04', at('2026-11-30 13:30'))?.places).toEqual([
      { qty: 1, where: { kind: 'home', locationId: STUDIO } },
    ])
    expect(whereabouts(m, 'kam04', at('2026-11-30 15:00'))?.places).toEqual([
      {
        qty: 1,
        where: {
          kind: 'leaving',
          locationId: STUDIO,
          gigId: 'B',
          departsAt: at('2026-11-30 14:00'),
        },
      },
    ])
    const departed = model([gigA(), departedB()])
    expect(whereabouts(departed, 'kam04', at('2026-11-30 15:00'))?.places[0]?.where).toMatchObject({
      kind: 'at-gig',
      gigId: 'B',
    })
  })

  it('unreturned equipment shows as "Palauttamatta" after its due time', () => {
    const thu = at('2026-12-03 09:00')
    const m = model([gigA(), departedB()], thu)
    expect(whereabouts(m, 'kam04', thu)?.places).toEqual([
      { qty: 1, where: { kind: 'unreturned', gigId: 'B', dueAt: at('2026-12-02 12:00') } },
    ])
  })

  it('a quantity item is split by place', () => {
    const m = model([gigA(), departedB(), gigC()])
    const w = whereabouts(m, 'xlr', at('2026-12-01 17:20'))
    expect(w?.places).toEqual(
      expect.arrayContaining([
        { qty: 8, where: { kind: 'at-gig', gigId: 'B', locationId: CLARION, room: 'Bysa 2' } },
        {
          qty: 12,
          where: {
            kind: 'in-transit',
            fromGigId: 'B',
            toGigId: 'C',
            arrivesAt: at('2026-12-01 17:35'),
          },
        },
        { qty: 20, where: { kind: 'home', locationId: STUDIO } },
      ]),
    )
    expect(w?.places.reduce((s, p) => s + p.qty, 0)).toBe(40)
  })

  it('a "Siirretty tänne" note shows only while it is newer than the last fact', () => {
    const note = { text: 'Mikon auto', at: at('2026-11-30 15:00'), by: 'mikko@example.com' }
    const its = items.map((i) => (i.id === 'kam04' ? { ...i, locationOverride: note } : i))
    const m = model([gigA(), departedB()], at('2026-11-30 16:00'), its)
    expect(whereabouts(m, 'kam04', at('2026-11-30 16:00'))?.override).toEqual(note)
    const later = { ...departedB(), returnedAt: at('2026-12-02 12:30') }
    const m2 = model([gigA(), later], at('2026-12-02 13:00'), its)
    expect(whereabouts(m2, 'kam04', at('2026-12-02 13:00'))?.override).toBeUndefined()
  })

  it('a line leaving a multi-day gig early is home again once marked returned', () => {
    const e = { ...gigE(), departedAt: at('2026-12-06 14:05') }
    const marked = { ...e, lineMarks: { e3: { returnedAt: at('2026-12-07 19:20') } } }
    expect(
      whereabouts(model([e, gigF(true)], at('2026-12-07 20:00')), 'ptz03', at('2026-12-07 20:00'))
        ?.places[0]?.where,
    ).toMatchObject({ kind: 'unreturned', gigId: 'E' })
    expect(
      whereabouts(
        model([marked, gigF(true)], at('2026-12-07 20:00')),
        'ptz03',
        at('2026-12-07 20:00'),
      )?.places,
    ).toEqual([{ qty: 1, where: { kind: 'home', locationId: STUDIO } }])
  })
})

describe('moves (Roudaukset)', () => {
  const week = {
    start: dayRange(parseDate('2026-11-30')!).start,
    end: dayRange(parseDate('2026-12-04')!).end,
  }

  it('lists departures, direct transfers and returns with grouped lines (plan 4.4)', () => {
    const m = model([gigA(), gigBResolved(), gigC()])
    const list = moves(m, week).map((x) => ({
      kind: x.kind,
      at: x.at,
      gigId: x.gigId,
      from: x.fromLocationId,
      to: x.toLocationId,
      items: x.lines.map((l) => `${l.itemId}×${l.qty}`).sort(),
    }))
    expect(list).toEqual([
      {
        kind: 'departure',
        at: at('2026-11-30 14:00'),
        gigId: 'B',
        from: STUDIO,
        to: CLARION,
        items: ['kam04×1', 'xlr×20'],
      },
      {
        kind: 'transfer',
        at: at('2026-11-30 17:00'),
        gigId: 'B',
        from: STUDIO,
        to: CLARION,
        items: ['ptz01×1', 'ptz02×1'],
      },
      {
        kind: 'transfer',
        at: at('2026-12-01 17:00'),
        gigId: 'C',
        from: CLARION,
        to: ESPOO,
        items: ['ptz01×1', 'ptz02×1', 'xlr×12'],
      },
      {
        kind: 'return',
        at: at('2026-12-02 12:00'),
        gigId: 'B',
        from: CLARION,
        to: STUDIO,
        items: ['kam04×1', 'xlr×8'],
      },
      {
        kind: 'return',
        at: at('2026-12-03 12:00'),
        gigId: 'C',
        from: ESPOO,
        to: STUDIO,
        items: ['ptz01×1', 'ptz02×1', 'xlr×12'],
      },
    ])
  })

  it('marks departures and returns done from the gig marks; studio-only moves are not listed', () => {
    const m = model([gigA(), departedB()])
    const dep = moves(m, week).find((x) => x.kind === 'departure')
    expect(dep?.done).toBe(true)
    expect(moves(model([gigA()]), week)).toEqual([])
  })

  it('an early-returning line has its own return with a line mark', () => {
    const range = { start: at('2026-12-06 00:00'), end: at('2026-12-10 00:00') }
    const ret = moves(model([gigE(), gigF(true)]), range).filter((x) => x.kind === 'return')
    expect(ret.map((r) => [r.at, r.lineMark, r.lines.map((l) => l.itemId)])).toEqual([
      [at('2026-12-07 19:00'), true, ['ptz03']],
      [at('2026-12-09 12:00'), false, ['kam02', 'xlr']],
    ])
  })
})
