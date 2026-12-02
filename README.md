# echatbot (E. Chabot PLM)

Internal product-lifecycle web app (React + Vite) backed by Supabase, plus a separate
vendor portal entry (`vendor.html`, built from `src/vendor/`). It covers designs, quotes,
samples and tags, purchase orders, shipments, and related tooling.

## Tech stack

- React 19, React Router, Zustand, Tailwind CSS 3, Headless UI, Vite 6
- Supabase (Postgres, auth, storage, edge functions) via `@supabase/supabase-js`
- Netlify (static hosting plus Netlify functions in `netlify/functions`)
- Tests use the Node built-in test runner

## Commands

```
npm install
npm run dev      # Vite dev server on http://localhost:5174
npm run build    # production build into dist/ (main app and vendor portal)
npm test         # node --test "test/**/*.test.mjs" (needs Node 22+ for the glob)
npm run lint     # eslint .
```

## Environment variables

Browser app (set in a local `.env` or in the Netlify site settings; all must be `VITE_` prefixed):

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_DB_HOST_URL` (prefix for stored image paths)

Netlify functions read (see the files under `netlify/`): `SUPABASE_URL`, `SUPABASE_ANON_KEY`
(falling back to the `VITE_` versions), `SSP_FILL_ALLOWED_ORIGINS`, `SSP_IMAGE_HOSTS`, `SUPABASE_SERVICE_ROLE_KEY`, `STAFF_ADMIN_EMAILS`, `STAFF_ALLOWED_EMAILS`, plus
Netlify's built-in `URL` and `DEPLOY_PRIME_URL`. Other function-specific secrets are in the
function source.

Supabase edge functions (`supabase/functions/*`) read: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
(or `SUPABASE_SECRET_KEYS`), `ORDERSTREAM_EMAIL`, `ORDERSTREAM_PASSWORD`, `STAFF_ALLOWED_EMAILS`,
`UPS_SHIP_ALLOWED_EMAILS`, `OS_QUICKINVOICE_URL`.

Staff access: a signed-in Supabase user is not enough. `STAFF_ADMIN_EMAILS` (comma separated) is the
one-time bootstrap of the first admin(s); after that, add and remove people in Settings > Staff access
(table `staff_access`). `STAFF_ALLOWED_EMAILS` still works as a static extra allow-list. A user whose
JWT `app_metadata.role` is `staff` or `admin` also passes. In Settings > Staff access each person is
No access, Staff or Admin, and staff can be given per-area permissions (currently Signet AP). Staff
without the Signet AP permission can use everything else but get no Signet AP data (enforced by RLS via
`public.has_permission`); admins have every permission. People allowed only through the env variables
are not in the table and therefore do not get Signet AP either.

## Database

`supabase/migrations/` is the source of truth for the schema. `prisma/` only holds old
historical SQL and a stale schema snapshot; nothing uses Prisma.

## Deployment (as far as the repo shows)

- Netlify builds with `npm run build` and publishes `dist/` (see `netlify.toml`); functions come from
  `netlify/functions`.
- Edge functions live in `supabase/functions/` and are deployed with the Supabase CLI.
- Vendor portal setup and go-live steps: `docs/vendor-portal-setup.md`. After a build, run
  `node scripts/check-vendor-bundle.mjs` to confirm the vendor bundle contains none of the internal app.
- `.github/workflows/test.yml` runs install, lint, build and tests; `morning-weather.yml` is an unrelated scheduled job.
