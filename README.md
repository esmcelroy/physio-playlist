# Physio Playlist

Assemble physio stretches into routines and play them hands-free: a beep (and optional spoken cue) tells you when to hold, release, switch sides, start the next set, or move to the next stretch, so you can run through it with a podcast playing.

- Stretches are tagged by position (sitting, standing, lying down), band, and left + right. Sided stretches alternate left/right within each set.
- Routines set sets, reps, hold, and rest per stretch, plus get-ready, between-set, and between-stretch times.
- Each stretch can have a photo or video (stored in IndexedDB, shown in the player; videos play muted).
- Data is stored in the browser (localStorage + IndexedDB); export/import a JSON backup, media included, in Settings.
- Installable as a PWA and works offline.

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # timeline tests
npm run build    # static site in dist/
```

Deployed at https://physio.esmcelroy.ca (homelab, behind Authelia). Issues are tracked with [beads](https://github.com/steveyegge/beads): `bd ready`.
