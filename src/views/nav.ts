export type View =
  | { name: 'routines' }
  | { name: 'routine'; id: string }
  | { name: 'play'; id: string }
  | { name: 'stretches' }
  | { name: 'settings' }

export type Go = (v: View) => void
