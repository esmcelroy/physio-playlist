import { describe, expect, it } from 'vitest'
import { buildTimeline, stepAt } from './timeline'
import type { Routine, Stretch } from './types'

const stretch = (id: string, sided: boolean): Stretch => ({
  id,
  name: id,
  position: 'sitting',
  equipment: [],
  bodyAreas: [],
  sided,
  defaultReps: 1,
  defaultHoldSec: 1,
  notes: '',
})

const routine = (over: Partial<Routine>): Routine => ({
  id: 'r',
  name: 'r',
  items: [],
  leadInSec: 5,
  setRestSec: 20,
  transitionSec: 10,
  ...over,
})

const summary = (r: Routine, s: Stretch[]) =>
  buildTimeline(r, s).steps.map(
    (st) => `${st.kind}:${st.stretchName}${st.side ? '/' + st.side[0] : ''}:${st.duration}:${st.cue}`,
  )

describe('buildTimeline', () => {
  it('alternates sides within each set and rests between every hold', () => {
    const r = routine({
      items: [{ id: 'i', stretchId: 'calf', sets: 2, reps: 2, holdSec: 30, restSec: 3 }],
    })
    expect(summary(r, [stretch('calf', true)])).toEqual([
      'rest:calf:5:stretch',
      'hold:calf/l:30:go',
      'rest:calf:3:release',
      'hold:calf/r:30:go',
      'rest:calf:3:release',
      'hold:calf/l:30:go',
      'rest:calf:3:release',
      'hold:calf/r:30:go',
      'rest:calf:20:set',
      'hold:calf/l:30:go',
      'rest:calf:3:release',
      'hold:calf/r:30:go',
      'rest:calf:3:release',
      'hold:calf/l:30:go',
      'rest:calf:3:release',
      'hold:calf/r:30:go',
    ])
  })

  it('moves the cue of a zero-length rest onto the following hold', () => {
    const r = routine({
      leadInSec: 5,
      setRestSec: 0,
      transitionSec: 0,
      items: [
        { id: 'a', stretchId: 'a', sets: 2, reps: 1, holdSec: 10, restSec: 0 },
        { id: 'b', stretchId: 'b', sets: 1, reps: 1, holdSec: 15, restSec: 0 },
      ],
    })
    const t = buildTimeline(r, [stretch('a', false), stretch('b', false)])
    expect(t.steps.map((s) => `${s.kind}:${s.stretchName}:${s.cue}`)).toEqual([
      'rest:a:stretch',
      'hold:a:go',
      'hold:a:set',
      'hold:b:stretch',
    ])
    expect(t.steps[2].say).toBe('Set 2 of 2 next.')
    expect(t.steps[3].say).toContain('Next: b')
    expect(t.starts).toEqual([0, 5, 15, 25])
    expect(t.total).toBe(40)
  })

  it('skips items whose stretch was deleted', () => {
    const r = routine({
      items: [
        { id: 'x', stretchId: 'gone', sets: 1, reps: 1, holdSec: 10, restSec: 0 },
        { id: 'a', stretchId: 'a', sets: 1, reps: 1, holdSec: 10, restSec: 0 },
      ],
    })
    const t = buildTimeline(r, [stretch('a', false)])
    expect(t.steps.map((s) => `${s.kind}:${s.duration}`)).toEqual(['rest:5', 'hold:10'])
    expect(t.steps[0].say).toContain('First: a')
  })
})

describe('playback work limits', () => {
  it('accepts the exact unsided step budget and rejects sided or non-finite expansion before allocation', () => {
    const r = routine({ leadInSec: 0, setRestSec: 0, transitionSec: 0,
      items: [{ id: 'i', stretchId: 'a', sets: 10, reps: 1000, holdSec: 1, restSec: 0 }],
    })
    expect(buildTimeline(r, [stretch('a', false)]).steps).toHaveLength(10_000)
    expect(buildTimeline(r, [stretch('a', true)])).toMatchObject({ steps: [], total: 0, error: expect.stringContaining('10,000') })
    r.items[0]!.sets = Infinity
    expect(buildTimeline(r, [stretch('a', false)])).toMatchObject({ steps: [], total: 0, error: expect.any(String) })
  })
})

describe('stepAt', () => {
  it('finds the step at a boundary and reports the end', () => {
    const r = routine({
      items: [{ id: 'i', stretchId: 'a', sets: 1, reps: 2, holdSec: 10, restSec: 4 }],
    })
    const t = buildTimeline(r, [stretch('a', false)]) // starts 0, 5, 15, 19; total 29
    expect(stepAt(t, 4.99)).toBe(0)
    expect(stepAt(t, 5)).toBe(1)
    expect(stepAt(t, 18.9)).toBe(2)
    expect(stepAt(t, 19)).toBe(3)
    expect(stepAt(t, 29)).toBe(4)
  })
})
