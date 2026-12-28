# A2 TECH — first implementation stage

This update keeps the existing A2 Builder frontend, Node.js backend, and Android runner. It adds a PostgreSQL-backed account and project foundation rather than replacing the application.

## Added in this stage

- PostgreSQL connection module and repeatable SQL migration runner.
- User accounts with roles: owner, super admin, technical staff, support staff, finance staff, monitoring staff, and ordinary user.
- Password storage using Node.js `scrypt` with a unique random salt; plaintext passwords are never stored.
- One-time owner bootstrap protected by `OWNER_BOOTSTRAP_EMAIL` and a 32+ character `OWNER_BOOTSTRAP_SECRET`.
- Email-verification registration, password reset, server-side sessions, logout, session listing/revocation, rate-limited authentication routes, and invitation-only staff accounts.
- Backend role checks for staff and the initial admin monitoring summary endpoint.
- Database-backed project create/read/update/delete APIs with ownership checks and version snapshots/restore.
- Database-backed Android build request/job ownership and status metadata, plus per-user idempotency, account-scoped build-history API, and owner checks on polling/download routes. The runner now has file-backed job-state recovery and artifact persistence when a persistent disk is mounted at `RUNNER_DATA_DIR`.
- Frontend sign-in/registration/owner setup gate. When an account database is empty and this browser contains older projects, the user is asked to confirm that the projects belong to them before importing. The browser copy is removed only after the confirmed import succeeds.
- Projects are then saved to the account database. The old `saveProjectsToLocalStorage()` function name remains only for compatibility with existing editor code; it now queues a database save and does not persist project contents to localStorage.
- AI-provider keys are no longer saved in browser localStorage. The existing GitHub PAT field is memory-only for this stage and is cleared on sign-out/reload; a server-side encrypted credential vault and GitHub publishing proxy are still required before treating GitHub credentials as production-ready.
- AI generation, image generation/media search, website publishing, and Android build endpoints now require an authenticated account.

## Free local development setup

PostgreSQL itself is free and open source. You can run it on your computer without paying for a hosted database. A hosted free tier may also be used, subject to that provider's limits and current terms.

1. Install PostgreSQL locally and create an empty database and database user for A2 TECH.
2. Open a terminal in this `backend` folder and run:

   ```bash
   npm install
   ```

3. Copy `env.example.txt` to `.env`. Fill in `DATABASE_URL`, `OWNER_BOOTSTRAP_EMAIL`, and a long randomly generated `OWNER_BOOTSTRAP_SECRET`. Keep `.env` private and do not commit it.
4. For local development, keep `NODE_ENV=development`, `COOKIE_SECURE=false`, `COOKIE_SAME_SITE=Lax`, and set `ALLOWED_ORIGIN` to the exact origin serving `frontend/index.html` (for example `http://localhost:5500`). In `frontend/a2-config.js`, change the API URL to `http://localhost:3000`. Do not open the HTML using `file://`; serve it through a local web server.
5. Run the schema migrations:

   ```bash
   npm run migrate
   ```

6. Start the backend:

   ```bash
   npm start
   ```

7. Open the frontend through the same local web server, use **First owner setup**, enter the owner email/password and the same one-time secret configured in the backend, then sign in.

The first owner bootstrap endpoint is `POST /api/auth/bootstrap-owner`. It refuses to create an additional owner. The first owner can invite staff at `POST /api/auth/staff/invitations` after email delivery has been configured.

## Production configuration

For a deployed backend, set the environment variables in the hosting dashboard, not in source code. At minimum configure:

- `DATABASE_URL` for a PostgreSQL database.
- `DATABASE_SSL=true` if the selected hosted PostgreSQL provider requires TLS.
- `ALLOWED_ORIGIN` with the exact production frontend origin(s), separated by commas.
- `OWNER_BOOTSTRAP_EMAIL` and `OWNER_BOOTSTRAP_SECRET` for the first owner setup; remove/rotate the bootstrap secret after the owner is created.
- `AUTH_PUBLIC_URL` as the public HTTPS backend URL so verification/reset links work.
- SMTP values (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) for registration verification, password recovery and staff invitations.
- `COOKIE_SECURE=true` and HTTPS. For cross-site frontend/API hosting, `COOKIE_SAME_SITE=None` is required, but browsers may block third-party cookies. A same-site API hostname or reverse proxy (for example `app.your-domain` and `api.your-domain`) is the preferred production arrangement.

Run `npm run migrate` once against the configured database before serving authenticated requests. The health endpoint reports the database connection state at `/api/health`.

## API routes added

### Authentication

- `GET /api/auth/status`
- `POST /api/auth/bootstrap-owner`
- `POST /api/auth/register`
- `GET /api/auth/verify-email?token=...`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/auth/sessions`
- `DELETE /api/auth/sessions/:id`
- `POST /api/auth/forgot-password`
- `GET /api/auth/reset-password?token=...` and `POST /api/auth/reset-password`
- `POST /api/auth/staff/invitations`
- `GET /api/auth/accept-staff-invite?token=...` and `POST /api/auth/accept-staff-invite`
- `GET /api/auth/staff`
- `PATCH /api/auth/staff/:id/role` (owner only)
- `PATCH /api/auth/staff/:id/status` (owner only)
- `GET /api/auth/monitoring/overview`
- `GET /api/auth/audit-logs` (owner only)

### Projects

- `GET /api/projects`
- `POST /api/projects`
- `GET /api/projects/:id`
- `PUT /api/projects/:id`
- `DELETE /api/projects/:id`
- `GET /api/projects/:id/versions`
- `POST /api/projects/:id/restore/:versionNumber`

### Android builds

- `GET /api/android/status`
- `GET /api/android/builds` (returns only the signed-in user's latest 100 build records)
- `POST /api/android/build`
- `GET /api/android/build/:jobId`
- `GET /api/android/build/:jobId/download`
- `GET /api/android/build/:jobId/download/:kind`

Project endpoints always scope database reads/writes by the signed-in user ID. An account cannot retrieve another user's projects by changing an ID.

## Staff roles and access

- Owner: owner-level settings and full staff administration.
- Super admin: limited staff invitation and broad operational access, but cannot change ownership or owner-only staff controls.
- Technical staff: technical and operational monitoring summary.
- Monitoring staff: operational monitoring summary.
- Support staff and finance staff: no access to the central monitoring endpoint in this first stage; their dedicated workflows are not yet built.
- Ordinary users: no admin routes.

The initial Monitoring Centre UI returns operational aggregate counts only. It is not yet the full live Monitoring Centre, and there is no background website-check scheduler in this stage. The staff panel supports invitations and owner-controlled role/status changes; support-ticket, finance, and staff activity workflows are not built yet.

Android build history is stored in PostgreSQL and scoped to the signed-in account. Build configuration preferences are stored on the current device using an account-specific browser key; they are not synced between devices yet. Old unscoped device-only build-history records are not imported.

## Not yet completed — do not treat as live

- Full Google sign-in, 2FA, device risk detection, account export/deletion workflows, and complete Account & Trust Centre UI.
- Full Monitoring Centre dashboard, alert delivery, website monitoring scheduler, historical charts, incident workflow, and expanded staff activity reports.
- Encrypted per-user GitHub credential vault and server-side GitHub publishing integration.
- Shared multi-runner job coordination and managed object storage for APK/AAB/OBB artifacts. The current runner saves job metadata and artifacts to its configured data directory, but it still requires a persistent disk and is designed for a single runner instance; this is not a shared database/object-storage architecture.
- Persistent Cloudflare Pages project registry and publishing history. The existing deploy route is now authenticated, but stable per-user project publishing remains a later task.
- Subscriptions, payment processing, advertising/reward credits, premium preview controls, and the advanced tools roadmap.

Do not enable or advertise these unfinished features as working. This stage has passed JavaScript syntax checks only; a real PostgreSQL migration, email delivery, browser cookie test, deployed Render test, and end-to-end feature test must still be run using your own development environment.
