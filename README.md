# College Management System — Multi-tenant College Admission SaaS

A multi-tenant platform for college admissions and administration. Each college is a **tenant** with its own public website, admin portal and student portal; a platform (super admin) area manages all colleges.

- **Locally**, colleges are addressed by subdomain: `uos.localhost`, `iba.localhost`. The bare `localhost` is the platform site.
- **On the server**, colleges are addressed by path: `/cms/<college-slug>/`. `/cms/` is the platform site.

## Tech stack

| Layer    | Technology                                                                 |
| -------- | -------------------------------------------------------------------------- |
| Backend  | Laravel 11, PHP 8.2, JWT auth (`php-open-source-saver/jwt-auth`), DomPDF, Laravel Excel, HTMLPurifier |
| Frontend | React 19, Vite 6, React Router 7, Tailwind CSS 4, axios, react-hot-toast, Tiptap |
| Database | MySQL / MariaDB (shared database, shared schema; rows scoped by `college_id`) |
| Local dev | Windows + XAMPP (Apache on port 80 with a wildcard vhost)                 |

## Features

- Self-service college registration and super-admin approval, suspension and reinstatement
- Subscription plans, add-ons and free trial with feature locks and student limits
- Fail-closed RBAC: per-college roles, privileges per API route, privilege-driven sidebar menus
- Programs, courses, applications (with return-for-correction and resubmit), admission profiles with education levels and documents
- Students (with Excel import), fee challans (PDF), installments, payment slips, statements and reports
- Class timetables per academic term, program, semester and shift
- CMS for each college's public site (pages, menus, banners, announcements, media library, rich text editor)
- Per-college branding (colour, logo, favicon) and settings, with platform-wide policies
- Audit log of logins and data changes
- Dark/light mode

## Project structure

```
College-Management-System/
├── backend/                  Laravel 11 API
│   ├── app/
│   │   ├── Http/Controllers/  API controllers
│   │   ├── Http/Middleware/   ResolveTenant, CheckPrivilege, EnsureTenantContext, EnforceTenantScope
│   │   ├── Models/            Eloquent models (tenant models use the BelongsToTenant trait)
│   │   ├── Services/          CollegeInitializationService, PolicyService, PlanGate, ChallanService, ...
│   │   ├── Observers/         AuditObserver
│   │   └── Console/Commands/  Artisan commands
│   ├── bootstrap/app.php      Middleware aliases and the global API stack
│   ├── config/                Including tenant.php, admission.php, timetable.php, site.php
│   ├── database/              Migrations and idempotent seeders
│   └── routes/api.php         All API routes
├── frontend/                 React SPA
│   └── src/
│       ├── api.js             axios instance (auth token, X-College header, error toasts)
│       ├── config/tenant.js   Detects the current college from subdomain or path
│       ├── context/           AuthContext, AppConfigContext, PublicSiteContext
│       ├── components/        DataTable, Sidebar, Topbar, PrivilegeRoute, RichTextEditor, ...
│       ├── layouts/           DashboardLayout
│       └── pages/             auth, platform, public, super-admin, college-admin, student, shared
├── docs/                     BACKEND.md, FRONTEND.md, HANDOFF.md, deploy/
├── CLAUDE.md                 Architecture rules and conventions
└── RBAC_GUIDE.md, RBAC_QUICK_REFERENCE.md
```

## How the frontend and backend connect

1. **API calls.** The SPA calls `/api/...`. In development, Vite (port 3000) proxies `/api` to Apache on port 80 with `changeOrigin: false`, so the original `Host` header (e.g. `uos.localhost:3000`) reaches Laravel.
2. **Tenant resolution.** The `ResolveTenant` middleware runs first on every API request and binds the college as `app('current_college')`:
   - `TENANT_MODE=subdomain` (local): the college comes from the host's subdomain.
   - `TENANT_MODE=path` (server): the college comes from the `X-College` header, which the frontend derives from the URL path.
   - No college slug resolves to the platform tenant. Unknown colleges return 404 and suspended colleges return 403; the frontend shows a dedicated page for each.
3. **Authentication.** Login is by CNIC and password and returns a JWT. The frontend stores it and sends it as a `Bearer` token.
4. **Authorization.** Every API route must have a matching `privileges` row (route + method) or `CheckPrivilege` returns 403. `GET /api/me` returns the user's privileges and menu; the frontend gates pages with `PrivilegeRoute` and buttons with `hasPrv(slug)`.
5. **Data isolation.** Tenant models use the `BelongsToTenant` trait, which scopes queries by `college_id`, fills it in on create and checks it on route-model binding.

## API overview

All routes are in [backend/routes/api.php](backend/routes/api.php) under the `/api` prefix. They fall into these middleware groups:

| Group | Middleware | Examples |
| ----- | ---------- | -------- |
| Open | none | `GET /app-config` (name, colour, logo for the current site), `POST /colleges/register`, `GET /public/colleges` |
| Auth (rate-limited) | `throttle:5,1` | `POST /login`, `/forgot-password`, `/reset-password` |
| College public site | `tenant` + throttle | `POST /register` (student sign-up), `GET /college-info`, `GET /public/settings`, `/public/pages`, `/public/menus`, `/public/banners`, `/public/announcements`, `/public/programs` |
| Platform | `auth:api`, `privilege` | `GET /me`, `/logout`, `/refresh`, `/change-password`, `/change-role`; users, roles, privileges, privilege groups; colleges (approve, reject, suspend, reinstate, plan); college admins; plans and add-ons; required document types; audit logs |
| College (tenant-scoped) | `auth:api`, `privilege`, `tenant`, `tenant.scope` | programs and fee structures, courses, timetable, profile, applications, students (incl. import), challans (incl. bulk, PDF, slips), payments, reports, dashboard, CMS (pages, menus, banners, announcements, media), settings, student `my-*` endpoints |

For the full, current list run `php artisan route:list --path=api`. Every route outside the open, auth and public groups needs a matching `privileges` row (see [RBAC_GUIDE.md](RBAC_GUIDE.md)).

## Running locally (Windows + XAMPP)

### Prerequisites

- XAMPP with PHP 8.2 and MySQL/MariaDB
- Composer
- Node.js 18+ and npm
- PHP extensions enabled in `php.ini`: `gd`, `zip`, `mbstring`, `openssl`, `pdo_mysql`, `fileinfo`, `intl`

### 1. Database

In phpMyAdmin, create an empty database named **`college-system`** with collation `utf8mb4_unicode_ci`.

### 2. Backend

```
cd backend
composer install
copy .env.example .env
```

Edit `backend/.env` and set:

```env
DB_CONNECTION=mariadb
DB_DATABASE=college-system
TENANT_MODE=subdomain
```

Fill in your own local database username and password. Then:

```
php artisan key:generate
php artisan jwt:secret
php artisan migrate --seed
php artisan storage:link
```

### 3. Apache virtual host

The backend is served by XAMPP's Apache, **not** `php artisan serve`. In `xampp/apache/conf/extra/httpd-vhosts.conf`, add this as the **first** active vhost (adjust the path to your checkout):

```apache
<VirtualHost *:80>
    ServerName localhost
    ServerAlias *.localhost
    DocumentRoot "E:/XAMPP-NOV-2025/htdocs/College-Management-System/backend/public"
    <Directory "E:/XAMPP-NOV-2025/htdocs/College-Management-System/backend/public">
        AllowOverride All
        Require all granted
    </Directory>

    # Keep phpMyAdmin reachable
    Alias /phpmyadmin "E:/XAMPP-NOV-2025/phpMyAdmin"
    <Directory "E:/XAMPP-NOV-2025/phpMyAdmin">
        AllowOverride All
        Require all granted
    </Directory>
</VirtualHost>
```

Restart Apache from the XAMPP control panel.

### 4. Frontend

```
cd frontend
npm install
npm run dev
```

The dev server runs on port 3000. No frontend `.env` file is needed for development. If `npm install` changes `frontend/package-lock.json`, don't commit that change (`git restore frontend/package-lock.json`).

### 5. Open the app

| Area                     | URL                          |
| ------------------------ | ---------------------------- |
| Platform site / super admin | http://localhost:3000     |
| College "uos"            | http://uos.localhost:3000    |
| College "iba"            | http://iba.localhost:3000    |

The seeders create a super admin and test accounts for the seeded colleges. See `backend/database/seeders/` for the accounts, and change the seeded passwords before any real use.

## Configuration

### Site branding (`SITE_*`)

These `backend/.env` keys feed `config/site.php` and are returned by `GET /api/app-config`. They are **defaults only**: most branding now comes from the database.

```env
SITE_NAME="Admin Panel"
SITE_SHORT_NAME="AP"
SITE_ICON="shield"
SITE_PRIMARY_COLOR="#4f46e5"
```

| Key | Used when |
| --- | --------- |
| `SITE_NAME`, `SITE_SHORT_NAME` | Only if there is no platform tenant or it has no name. Colleges use their own name and slug; the main site uses the platform college's name and initials. |
| `SITE_ICON` | The app icon when no logo is set. One of `shield`, `lock`, `cube`, `bolt`, `star`. |
| `SITE_PRIMARY_COLOR` | The main site's colour, and any college that hasn't set a `primary_color` in Settings. |

Each college's colour, logo and favicon are set in the app under **Settings → Branding**.

### Frontend URL (`FRONTEND_URL`)

```env
FRONTEND_URL=http://localhost:3000
```

Used for:
- The allowed CORS origin (`config/cors.php`).
- The link in password-reset emails (`/reset-password?token=...`).
- The redirect from the backend's web root (`/`) to the frontend.

In development the Vite proxy makes API calls same-origin, so CORS rarely matters locally. On the server, set it to the deployed frontend URL.

## Common tasks

- **After adding routes:** `php artisan route:clear`
- **After changing config or seeing stale behaviour:** `php artisan config:clear` and `php artisan cache:clear`
- **Running one seeder:** `php artisan db:seed --class=SeederName`
- **Adding a privilege or menu:** add it to a seeder registered in `DatabaseSeeder` *and* to the role map in `CollegeInitializationService::seedRolePrivileges()`, run the seeder, then log in again (privileges load at `/me`).
- **Tinker on Windows:** `cmd` mangles `php artisan tinker --execute` with `$`; use interactive `php artisan tinker` instead.

## Deployment

Production runs in path mode (`TENANT_MODE=path`) under `/cms/`. The frontend is built locally with `VITE_BASE_PATH` and `VITE_API_BASE_URL` set in `frontend/.env.production` (git-ignored) and uploaded to the server. See [docs/deploy/DEPLOY.md](docs/deploy/DEPLOY.md) and [docs/deploy/cms.htaccess.example](docs/deploy/cms.htaccess.example).

## Further documentation

- [CLAUDE.md](CLAUDE.md) — architecture rules and frontend conventions
- [docs/HANDOFF.md](docs/HANDOFF.md) — project status, setup notes and feature history
- [docs/BACKEND.md](docs/BACKEND.md), [docs/FRONTEND.md](docs/FRONTEND.md)
- [RBAC_GUIDE.md](RBAC_GUIDE.md), [RBAC_QUICK_REFERENCE.md](RBAC_QUICK_REFERENCE.md)

## License

MIT
