# Grounded Body

School of Embodied Education website: Home, Programs, About, Request Info, a Brand Kit page, and a lead database with a private `/admin`.

## Run it

Requires Node 22.13 or newer. No packages to install.

```bash
npm start
```

- Site: http://localhost:3000
- Brand kit: http://localhost:3000/brand-kit
- Admin: http://localhost:3000/admin (username `Mason`, password `password123`)

## How leads work

1. A visitor fills out Request Info (name, phone, email).
2. The server checks it, saves it to SQLite at `data/grounded-body.db` and sets a 30-day download cookie.
3. The visitor gets a "Download the guide" button. `/download/guide` only works after a real submission.
4. Program pages link to `/request-info?interest=massage|meditation|coaching`, so each lead is tagged with its program.
5. `?utm_source=...` on the Request Info URL is saved as the lead's source.

In `/admin` you can see totals, search by name, email or phone, and export everything to CSV.

## Swap in your real guide

Replace `private/guide.pdf` with your PDF (keep the name). The current file is a branded placeholder.

## Before going live

- Set a real password: `ADMIN_PASS="something-long" NODE_ENV=production npm start`
- Optional: `ADMIN_USER`, `PORT`
- Run behind HTTPS (Render, Railway, Fly.io or a VPS all work). `NODE_ENV=production` turns on secure cookies.
- Back up `data/`. It holds every lead.

## Placeholder copy to review

Program descriptions, "What you'll learn" lists, formats, the guide bullet points and the About story are concept copy. There are no prices, hours, accreditation claims or testimonials yet. Add real details before launch.

## Files

- `server.js`: server, database, admin, PDF gating
- `public/*.html`: pages (header and footer come from `public/partials/`)
- `public/css/styles.css`: the full design system (colors, type, components)
- `public/assets/`: logo mark and favicon SVGs
