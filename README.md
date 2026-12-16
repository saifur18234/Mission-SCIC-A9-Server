# PizzaHub — Backend (Server)

Express API and authentication server for PizzaHub: Better Auth (email/password + Google), MongoDB data layer, Stripe Checkout for **Vendor Premium subscriptions only**, and ImgBB image uploads. This is a separate repository/Vercel project from the Next.js frontend.

- **Production server:** https://mission-scic-a8-server.vercel.app
- **Live website (client):** https://mission-scic-a8-client.vercel.app
- **Server repository:** https://github.com/saifur18234/Mission-SCIC-A9-Server.git
- **Client repository:** https://github.com/saifur18234/Mission-SCIC-A9-Client.git

> Customer pizza orders do **not** use Stripe — they are recorded as demo orders with no real charge. Stripe exists in this codebase **only** for the one-time Vendor Premium activation.

---

## Features

- **Better Auth** mounted at `/api/auth/*`: email/password, Google OAuth, JWT plugin (`/api/auth/token`, JWKS) for token issuance, short-lived session cookie cache with fresh-from-DB role/premium reads per request.
- **Role system** on the user document: `customer (user) | vendor | admin`, plus `premium` boolean. Public signup can only create `user`/`vendor` (server create-hook coerces anything else, including `admin`, to `user` and forces `premium:false`).
- **Products** with admin approval workflow (`pending → approved/rejected`); only approved products are public or orderable; vendor edits to approved products return to `pending`.
- **Orders** with server-side price snapshots/totals, status lifecycle `pending → accepted → completed`, `pending/accepted → cancelled`, ownership checks everywhere.
- **Stripe Premium (no webhooks — by design):** Checkout Session creation with the vendor's session email pre-filled, then a dedicated `verify-payment` endpoint that re-fetches the session from Stripe and verifies mode, `payment_status`, metadata identity, line-item price/quantity, and amount before setting `premium:true`. Idempotent via a unique index on the Stripe session ID.
- **ImgBB uploads** through the server (Multer memory storage → ImgBB API), so the ImgBB key never reaches the browser.
- **Admin APIs:** platform statistics, user search/filter/pagination (safe projected fields only), product approvals, all orders, payment records (read-only).
- **Advanced search/sorting** implemented server-side (`search`, `category`, `minPrice`, `maxPrice`, `sort`, `page`/`limit` with caps and regex escaping).

## Tech stack (from `package.json`)

| Package | Purpose |
|---|---|
| `express` 5.3 | HTTP server (ESM, `index.js` exports the app for Vercel) |
| `better-auth` 1.7.30 + `@better-auth/mongo-adapter` | Auth, sessions, Google OAuth, JWT plugin |
| `mongodb` 7.9 | Driver; single cached `MongoClient` singleton (`db.js`, cached on `globalThis` so serverless invocations reuse one connection — no per-request connect/close) |
| `stripe` 23 | Checkout Sessions & price/session retrieval (server-side only) |
| `multer` 2.5 | Multipart uploads (memory storage, 5 MB, image MIME allow-list) |
| `cors` | Credentialed CORS for the deployed frontend origin |
| `dotenv` | Local env loading |

## Architecture & folder structure

```
index.js            All routes: auth mount, /api/me, upload, products, orders,
                    Stripe, admin, stats (+ 404 fallback). Exports `app` for Vercel.
auth.js             Better Auth config (Mongo adapter, Google provider,
                    additionalFields role/premium, create-hook, cookie policy)
db.js               Mongo singleton, index creation, user lookup helpers
middleware.js       requireAuth (session → fresh DB user) + requireRole(...)
middleware helpers  getFreshUser() — role/premium always re-read from MongoDB
scripts/
  migrate-db.mjs    One-off copy of the legacy studycircling DB → pizzahub
                    (timestamped JSON backup under ../backups/, verifies counts)
vercel.json         @vercel/node build for index.js, all paths → index.js
```

Request flow for protected APIs: browser cookie → `toNodeHandler(auth)` mount for `/api/auth/*`; application routes use `requireAuth`, which resolves the Better Auth session and **re-reads the user document from MongoDB** (role/premium are never trusted from the client or from the cookie cache), then `requireRole(...)` where applicable. The JWT plugin mints tokens/JWKS, but resource APIs authorize via the session cookie + DB role — see *Known limitations*.

## Environment variables (names only — never commit real `.env`)

| Variable | Purpose | Used by |
|---|---|---|
| `MONGODB_URI` | MongoDB connection string | Server |
| `MONGODB_DB` | Database name (`pizzahub`) | Server |
| `BETTER_AUTH_URL` | Public origin of **this** server; Better Auth baseURL & OAuth callback base | Server |
| `BETTER_AUTH_SECRET` | Session/OAuth signing secret | Server |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth Web client | Server |
| `CLIENT_URL` | Deployed frontend origin (CORS, trusted origins, Stripe return URLs) | Server |
| `STRIPE_SECRET_KEY` | Stripe secret key (server-only) | Server |
| `STRIPE_PRICE_ID` | One-time Premium Price ID (`price_…`, quantity 1, `mode:"payment"`) | Server |
| `IMGBB_API_KEY` | ImgBB API key (server-only) | Server |
| `PORT` | Local listen port (optional; Vercel provides its own) | Server |
| `NEXT_PUBLIC_SERVER_URL` | Same server origin, used by the **client** build | Client |

Production: set `BETTER_AUTH_URL=https://mission-scic-a8-server.vercel.app`, `CLIENT_URL=https://mission-scic-a8-client.vercel.app`, and the client's `NEXT_PUBLIC_SERVER_URL` to the server origin. Register `https://mission-scic-a8-server.vercel.app/api/auth/callback/google` as a Google Authorized redirect URI (local dev: `http://localhost:8000/api/auth/callback/google`).

`.env.example` lists these names with placeholders. Secrets must live only in this repo's `.env` / Vercel server project — never in the client repo.

## Database (`pizzahub`)

| Collection | Contents |
|---|---|
| `user` (Better Auth) | name, email, image, emailVerified, **role**, **premium**, premium/Stripe activation fields, timestamps |
| `account`, `session`, `verification`, `jwks` (Better Auth) | Credentials/OAuth accounts, sessions, verification + JWT keys |
| `products` | name, description, price, category (`Pizza`), image, vendorId/Name/Email, status (`pending|approved|rejected`), timestamps |
| `orders` | customer/vendor/product IDs + name/image/price snapshots, quantity, totalAmount, status, `paymentStatus: demo_not_charged`, timestamps |
| `payments` | userId/email, `stripeSessionId` (**unique**), paymentIntentId, priceId, amount, currency, status, created/verified timestamps |

Indexes are created at boot (`ensureIndexes`): product status/vendor, order customer/vendor/status, unique payment session, user email/role+premium.

## API overview (all under `/api/auth/*` for Better Auth itself)

| Area | Endpoints |
|---|---|
| Session profile | `GET /api/me`, `PATCH /api/me/profile` (name/image only — role/premium immutable) |
| Upload | `POST /api/upload/image` (multipart `image`, ≤5 MB, jpeg/png/webp/gif → `{url}`) |
| Products | `GET /api/products` (public, approved only; `search/category/minPrice/maxPrice/sort/page/limit`), `GET /api/products/:id`, `POST /api/products` (vendor + premium), `GET /api/vendor/products`, `PUT/DELETE /api/products/:id` (owner or admin) |
| Orders | `POST /api/orders` (auth; server-priced), `GET /api/orders/my`, `PATCH /api/orders/:id/cancel` (owner, pending only), `GET /api/vendor/orders`, `PATCH /api/vendor/orders/:id/status` (vendor/admin, transition-checked), `GET /api/vendor/stats` |
| Stripe Premium | `POST /api/stripe/create-checkout-session` (vendor, blocked if already premium), `POST /api/stripe/verify-payment`, `GET /api/stripe/payment-status` |
| Admin | `GET /api/admin/stats`, `GET /api/admin/users` (search/role/premium/pagination), `GET /api/admin/products`, `PATCH /api/admin/products/:id/status`, `GET /api/admin/orders`, `GET /api/admin/payments` (read-only) |

## Stripe flow (Vendor Premium, lifetime one-time — no webhooks)

1. Vendor clicks Upgrade → `POST /api/stripe/create-checkout-session` (authenticated vendor; server reads email from the session and sets `customer_email`, `client_reference_id`, metadata `{userId,email}`; `mode:"payment"`, env Price ID ×1).
2. Stripe redirects to `{CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}` (cancel → `/payment/cancelled`).
3. Frontend calls `POST /api/stripe/verify-payment`; the server **re-fetches the session from Stripe** (`checkout.sessions.retrieve`, expands line items) and verifies mode, `payment_status==="paid"`, metadata/client_reference match the logged-in user, expected Price ID with quantity 1, one-time price, and amount.
4. Only then: insert the `payments` record (unique `stripeSessionId` ⇒ idempotent under retries/races) and set `premium:true` on the Better Auth user. Frontend refetches `/api/me` — no relogin needed. Already-premium vendors cannot start another checkout.
5. Enable payment receipt emails in the Stripe Dashboard (sent to the vendor's account email).

No Stripe webhook endpoints, listeners, or webhook secrets exist in this codebase — activation depends solely on the password-verified backend lookup in step 3. (If you later need webhook-driven events, add them deliberately in `index.js` and keep the verify endpoint as the activation path.)

## ImgBB flow

`POST /api/upload/image` validates MIME type and a 5 MB limit (Multer memory storage — nothing touches serverless disk), forwards base64 to `https://api.imgbb.com/1/upload` with the server-only key, and returns the hosted URL used as the user's `image`. Signup with an optional profile image, profile settings, and product images all use this endpoint.

## JWT / challenge implementation (honest description)

Better Auth's `jwt()` plugin is enabled: it issues tokens (`GET /api/auth/token`) and publishes JWKS (`/api/auth/jwks`, keys stored in the `jwks` collection). Resource APIs in this server authorize via the **session cookie** (`requireAuth` → `auth.api.getSession` → fresh DB user → `requireRole`), returning 401 for unauthenticated/invalid credentials and 403 for wrong roles. If your deployment needs Bearer-JWT-only API access, add JWT verification middleware (JWKS `jwtVerify`) in front of the relevant routes — it is not currently the resource-authorization mechanism.

## Local development

```bash
npm install
cp .env.example .env   # fill in your own values (MongoDB, Better Auth secret/URL, Google, Stripe test key, ImgBB)
npm run dev            # node --watch index.js → http://localhost:8000
# or: npm start
```

Scripts: `dev` (watch) · `start`. There is no test suite (`npm test` is a placeholder); verify by running the server and exercising the flows in the client README's Testing section. Stripe CLI is not required for the verify flow (the client success page calls the verify endpoint); use test-mode keys and card `4242 4242 4242 4242` locally.

## Deployment (Vercel)

This repo is its own Vercel project (`mission-scic-a8-server`, framework *Other*). `vercel.json` builds `index.js` with `@vercel/node` and routes everything to it; the app only listens locally when `NODE_ENV !== "production"` and otherwise exports `app`. Set the production env vars above (`BETTER_AUTH_URL`, `CLIENT_URL`, secrets) in the server project, then deploy. The Mongo singleton is cached on `globalThis` for warm serverless reuse — never close clients per request.

## Admin account

No admin can self-register. Promote an existing user in MongoDB: `db.user.updateOne({email:"you@example.com"},{$set:{role:"admin"}})` in the `pizzahub` database, then log in again. No credentials are seeded or documented here.

## Known limitations

- Products have a single image and a fixed `Pizza` category; there is no location field/filter yet.
- Orders carry no delivery date/address/message fields, and there is no duplicate-order guard, own-item order block, or admin-order block yet — review `POST /api/orders` in `index.js` before adding them.
- "Rejected" orders are modelled as `cancelled` (plus `completed`); there is no separate rejected status or email notification.
- Premium vendors may create unlimited products; free vendors cannot create products until activation (there is no 3-item free tier).
- Premium is lifetime one-time pricing from `STRIPE_PRICE_ID`; there is no subscription expiry/cancellation lifecycle. Use live-mode Stripe keys for real charges (test keys are for development only).
