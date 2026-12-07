# Grounded Body

School of Embodied Education website: Home, Programs, About, Request Info, a Brand Kit page, and a lead database with a private `/admin`. Runs on Cloudflare Workers.

Live: https://grounded-body.realmasonpalmer.workers.dev

## How it's built

- `public/`: the pages, styles, script and logo, served as static files.
- `src/worker.js`: the Worker. It adds the shared header and footer, saves Request Info leads, gates the PDF and runs `/admin`.
- Leads are stored in a SQLite-backed Durable Object (`LeadStore`). Cloudflare creates it on deploy, so there's no database to set up.
- `private/guide.pdf`: the lead magnet. It's bundled into the Worker, not public.
- `wrangler.jsonc`: Cloudflare config.

Every push to `main` deploys automatically through Cloudflare Workers Builds.

## Set the admin password (required)

In Cloudflare: Workers & Pages > grounded-body > Settings > Variables and Secrets > Add > type **Secret**, name `ADMIN_PASS`.

`/admin` stays switched off until this secret exists. The username is `Mason` (set as `ADMIN_USER` in `wrangler.jsonc`). Changing the password signs everyone out.

## Run it locally

Requires Node 20 or newer.

```bash
npm install
```

```bash
npm run dev
```

Create a `.dev.vars` file with `ADMIN_PASS=your-local-password` for local admin login. It's gitignored.

## How leads work

1. A visitor fills out Request Info (name, phone, email).
2. The Worker checks it, saves it and sets a 30-day download cookie.
3. `/download/guide` only works after a real submission.
4. Program pages link to `/request-info?interest=massage|meditation|coaching`, so each lead is tagged with its program.
5. `?utm_source=...` on the Request Info URL is saved as the lead's source.

In `/admin` you can see totals, search by name, email or phone, and export everything to CSV.

## Swap in your real guide

Replace `private/guide.pdf` with your PDF (keep the name) and push.

## Placeholder copy to review

Program descriptions, "What you'll learn" lists, formats, the guide bullet points and the About story are concept copy. There are no prices, hours, accreditation claims or testimonials yet.
