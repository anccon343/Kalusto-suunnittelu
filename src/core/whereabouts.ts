/**
 * "Missä nyt" and "Roudaukset" (plan sections 4.4–4.6 and 5.2): where equipment is at
 * a given instant, and which moves happen in a time window, derived from bookings,
 * direct transfers and the Lähti / Palautettu marks. Nothing here is stored.
 */
import { type Availability, type LineRef, isLive } from './availability'
import { MINUTE, type Ms } from './time'
import type { Gig, Item, Marks } from './types'

export type Whereabouts =
  /** Not booked: at its home location. */
  | { kind: 'home'; locationId: string }
  /** Booked on an external gig that has not left yet. */
  | { kind: 'leaving'; locationId: string; gigId: string; departsAt: Ms }
  /** At a gig's place (own studio room or external venue). */
  | { kind: 'at-gig'; gigId: string; locationId: string; room?: string }
  /** Being moved directly from one gig to the next. */
  | { kind: 'in-transit'; fromGigId: string; toGigId: string; arrivesAt: Ms }
  /** Should have come back from a gig but is not marked returned. */
  | { kind: 'unreturned'; gigId: string; dueAt: Ms }

export interface ItemWhereabouts {
  /** For a device, one entry; for a quantity item, one entry per place with its quantity. */
  places: { qty: number; where: Whereabouts }[]
  /** The manual "Siirretty tänne" note, when it is newer than the last recorded fact. */
  override?: { text: string; at: Ms; by: string }
}

/** Departure / return marks that apply to a line (own-time lines have their own). */
function marksFor(ref: LineRef): Marks {
  const { gig, line } = ref
  const own = gig.lineMarks?.[line.id]
  const departedAt = line.start !== undefined && !line.from ? own?.departedAt : gig.departedAt
  const returnedAt = line.end !== undefined ? (own?.returnedAt ?? gig.returnedAt) : gig.returnedAt
  return {
    ...(departedAt === undefined ? {} : { departedAt }),
    ...(returnedAt === undefined ? {} : { returnedAt }),
  }
}

function placeOf(gig: Gig): { locationId: string; room?: string } {
  return gig.room === undefined
    ? { locationId: gig.locationId }
    : { locationId: gig.locationId, room: gig.room }
}

/** Where `qty` units booked by one demand of `ref` are at instant `t`. */
function demandPlace(
  av: Availability,
  item: Item,
  ref: LineRef,
  t: Ms,
  dueAt: Ms | undefined,
  start: Ms,
): Whereabouts {
  const { gig, line } = ref
  if (dueAt !== undefined && t >= dueAt) return { kind: 'unreturned', gigId: gig.id, dueAt }
  // Arriving through a direct transfer.
  if (line.from && av.chainCheck(ref).ok) {
    const arrivesAt = line.from.handoverAt + (line.from.travelMin ?? 0) * MINUTE
    if (t < arrivesAt) {
      return { kind: 'in-transit', fromGigId: line.from.gigId, toGigId: gig.id, arrivesAt }
    }
    return { kind: 'at-gig', gigId: gig.id, ...placeOf(gig) }
  }
  if (av.isOwnStudio(gig)) return { kind: 'at-gig', gigId: gig.id, ...placeOf(gig) }
  if (marksFor(ref).departedAt === undefined) {
    return { kind: 'leaving', locationId: item.homeLocationId, gigId: gig.id, departsAt: start }
  }
  return { kind: 'at-gig', gigId: gig.id, ...placeOf(gig) }
}

/** Where an item is at instant `t` ("Missä nyt", or "Missä huomenna" with a later t). */
export function whereabouts(av: Availability, itemId: string, t: Ms): ItemWhereabouts | undefined {
  const item = av.item(itemId)
  if (!item) return undefined
  const places: { qty: number; where: Whereabouts }[] = []
  let booked = 0
  for (const d of av.demandsFor(itemId)) {
    if (d.lineId === undefined || !(d.start <= t && t < d.end)) continue
    const ref = av.line(d.src, d.lineId)
    if (!ref || !isLive(ref.gig)) continue
    booked += d.qty
    places.push({ qty: d.qty, where: demandPlace(av, item, ref, t, d.dueAt, d.start) })
  }
  const homeQty = item.quantity - booked
  if (homeQty > 0 || places.length === 0) {
    places.push({
      qty: Math.max(homeQty, 0),
      where: { kind: 'home', locationId: item.homeLocationId },
    })
  }
  const merged = mergePlaces(places)
  const override = item.locationOverride
  if (override && override.at > lastFactAt(av, itemId, t)) return { places: merged, override }
  return { places: merged }
}

function mergePlaces(places: { qty: number; where: Whereabouts }[]) {
  const out = new Map<string, { qty: number; where: Whereabouts }>()
  for (const p of places) {
    const key = JSON.stringify(p.where)
    const prev = out.get(key)
    if (prev) prev.qty += p.qty
    else out.set(key, { ...p })
  }
  return [...out.values()]
}

/** The latest recorded fact (mark or passed handover) for an item, up to `t`. */
function lastFactAt(av: Availability, itemId: string, t: Ms): Ms {
  let last = -Infinity
  for (const g of av.gigs) {
    for (const line of g.lines) {
      if (line.itemId !== itemId) continue
      const m = marksFor({ gig: g, line })
      for (const at of [m.departedAt, m.returnedAt])
        if (at !== undefined && at <= t) last = Math.max(last, at)
      if (line.from && line.from.handoverAt <= t) last = Math.max(last, line.from.handoverAt)
    }
  }
  return last
}

// ---------------------------------------------------------------------------
// Roudaukset: moves in a window
// ---------------------------------------------------------------------------

export type MoveKind = 'departure' | 'transfer' | 'return'

export interface MoveLine {
  gigId: string
  lineId: string
  itemId: string
  qty: number
}

export interface Move {
  kind: MoveKind
  at: Ms
  /** Gig the move belongs to (for a transfer: the receiving gig). */
  gigId: string
  /** For a transfer: the gig the equipment comes from. */
  fromGigId?: string
  fromLocationId: string
  toLocationId: string
  travelMin?: number
  /** Responsible person: the gig's (for a transfer, the receiving gig's). */
  responsible: string
  lines: MoveLine[]
  /** Departure or return already marked. Transfers are facts once their time has passed. */
  done: boolean
  /** Lines with their own start or end get their own mark (plan 2.3, lineMarks). */
  lineMark: boolean
}

/**
 * All moves whose time falls in `[window.start, window.end)`, sorted by time. A move is
 * listed when either end is outside the own studio; moves inside the studio are not.
 */
export function moves(av: Availability, window: { start: Ms; end: Ms }): Move[] {
  const byKey = new Map<string, Move>()
  const add = (m: Omit<Move, 'lines'>, line: MoveLine) => {
    if (!(window.start <= m.at && m.at < window.end)) return
    const key = [
      m.kind,
      m.at,
      m.gigId,
      m.fromGigId ?? '',
      m.fromLocationId,
      m.toLocationId,
      m.lineMark ? line.lineId : '',
    ].join('|')
    const prev = byKey.get(key)
    if (prev) prev.lines.push(line)
    else byKey.set(key, { ...m, lines: [line] })
  }

  for (const gig of av.gigs) {
    if (!isLive(gig)) continue
    const external = !av.isOwnStudio(gig)
    for (const line of gig.lines) {
      const ref: LineRef = { gig, line }
      const item = av.item(line.itemId)
      if (!item) continue
      const marks = marksFor(ref)
      const ownMark = (k: 'start' | 'end') => line[k] !== undefined && !line.from
      const receiver = av.validReceiver(ref)
      const sent = receiver ? receiver.line.qty : 0

      // Departure from home (not for lines that arrive through a direct transfer).
      if (!(line.from && av.chainCheck(ref).ok) && external) {
        add(
          {
            kind: 'departure',
            at: av.lineStart(ref),
            gigId: gig.id,
            fromLocationId: item.homeLocationId,
            toLocationId: gig.locationId,
            responsible: gig.responsible,
            done: marks.departedAt !== undefined,
            lineMark: ownMark('start'),
          },
          { gigId: gig.id, lineId: line.id, itemId: line.itemId, qty: line.qty },
        )
      }
      // Direct transfer into this gig.
      if (line.from && av.chainCheck(ref).ok) {
        const source = av.gig(line.from.gigId)
        if (source && (external || !av.isOwnStudio(source))) {
          add(
            {
              kind: 'transfer',
              at: line.from.handoverAt,
              gigId: gig.id,
              fromGigId: source.id,
              fromLocationId: source.locationId,
              toLocationId: gig.locationId,
              ...(line.from.travelMin === undefined ? {} : { travelMin: line.from.travelMin }),
              responsible: gig.responsible,
              done: av.now >= line.from.handoverAt,
              lineMark: false,
            },
            { gigId: gig.id, lineId: line.id, itemId: line.itemId, qty: line.qty },
          )
        }
      }
      // Return home for the quantity that does not continue to another gig.
      if (external && line.qty - sent > 0) {
        add(
          {
            kind: 'return',
            at: av.lineEnd(ref),
            gigId: gig.id,
            fromLocationId: gig.locationId,
            toLocationId: item.homeLocationId,
            responsible: gig.responsible,
            done: marks.returnedAt !== undefined,
            lineMark: ownMark('end'),
          },
          { gigId: gig.id, lineId: line.id, itemId: line.itemId, qty: line.qty - sent },
        )
      }
    }
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind))
}
