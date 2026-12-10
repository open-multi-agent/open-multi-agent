# OMA Projects clickable prototype

Static, clickable prototype of the OMA Projects desktop app (pages P01 to P08), used to settle layout and copy before the real UI is built. It is not shipped, has no real functionality, and every brand, number, and file in it is made-up sample data.

```bash
npm ci
npm run dev      # http://localhost:5173
npm run build    # type-checks, then writes one self-contained dist/index.html
```

Built with Vite, React, Tailwind CSS 4, and shadcn/ui-style components (`src/components/ui/`) so the real app can reuse the pieces. Copy and the open layout decisions live in `src/copy.ts`; sample data lives in `src/data.ts`; the simulated run (phases, timers) lives in `src/store.tsx`.

For review screenshots, the page reads a few states from the URL hash, for example `#p01&model=signInExpired`, `#p08` or `#page=p03a&slot=model`; see `stateFromHash` in `src/store.tsx`. Review notes and screenshots for a change live under `review/<issue>/`.

This folder is not an npm workspace, so the root `npm run verify` does not type-check it; `npm run build` here is its check.
