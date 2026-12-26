# Instaverse API

Express + TypeScript API for [Instaverse](https://github.com/teemo007/Instaverse).
It supports password and Google authentication through revocable MongoDB
sessions, plus direct-to-ImageKit story uploads.

Use Node.js 24 to match CI. Copy `.env.example` to `.env` locally and provide
values through Render environment variables in production. Never put MongoDB,
ImageKit, or other server credentials in the Vite environment.

## Authentication architecture

```mermaid
sequenceDiagram
    autonumber
    actor Browser
    participant Static as Render Static Site<br/>/api rewrite
    participant API as Express API
    participant Google as Google Identity
    participant DB as MongoDB<br/>Users + Sessions
    participant IK as ImageKit

    alt Password sign-in
        Browser->>Static: POST /api/user/signin<br/>email + password
        Static->>API: POST /user/signin
        API->>DB: Find normalized email + selected bcrypt hash
        API->>API: Compare password with bcrypt
    else Google sign-in
        Browser->>Google: Render GIS button
        Google-->>Browser: Signed ID credential
        Browser->>Static: POST /api/user/google<br/>credential
        Static->>API: POST /user/google
        API->>Google: Verify signature, issuer, expiry, audience
        Google-->>API: Verified sub + verified email
        API->>DB: Find googleSubject, then normalized email
        alt Existing email needs linking
            API-->>Static: 409 ACCOUNT_LINK_REQUIRED
            Static-->>Browser: JSON response
            Browser->>Static: POST /api/user/google/link<br/>credential + existing password
            Static->>API: POST /user/google/link
            API->>Google: Re-verify credential
            API->>DB: Verify password and atomically bind sub
        end
    end

    API->>DB: Store SHA-256 session token hash + CSRF token + expiry
    API-->>Static: user + CSRF token<br/>Set-Cookie: HttpOnly#59; Secure#59; SameSite=Lax
    Static-->>Browser: Same-origin response#59; host-only session cookie
    Note over Browser: Cookie has no Domain, Expires, or Max-Age<br/>CSRF token stays only in Redux memory

    Browser->>Static: Unsafe /api request<br/>cookie + Origin + X-CSRF-Token
    Static->>API: Rewrite to API path
    API->>DB: Hash cookie and resolve unexpired session
    API->>API: Check user, Origin, CSRF, JSON
    API-->>Static: Protected response
    Static-->>Browser: Same-origin response

    opt New story image
        Browser->>Static: POST /api/images/upload-auth
        Static->>API: POST /images/upload-auth
        API-->>Static: Five-minute ImageKit upload authorization
        Static-->>Browser: Signed upload fields
        Browser->>IK: Direct binary multipart upload
        Browser->>Static: POST /api/stories with fileId
        Static->>API: POST /stories with fileId
        API->>IK: Verify provider metadata and owner folder
        API->>DB: Save verified image metadata
    end
```

The browser never stores or reads a session token, JWT, Google access token, or
Google refresh token. Only Google's stable `sub` is stored on a user. Session
documents contain the hash of a random cookie token, a separate CSRF token, and
a 24-hour expiry. Password hashes are excluded from normal user queries.

The session cookie is browser-session scoped because it has no `Expires` or
`Max-Age`. Browser “restore previous session” settings can restore session
cookies after a restart; the server cannot reliably observe a browser-close
event. Sign out explicitly revokes the session immediately.

## Environment

| Variable | Purpose |
|---|---|
| `MONGO_URI` | MongoDB connection string (secret) |
| `PORT` | Local/server port; Render normally provides it |
| `GOOGLE_CLIENT_ID` | Google Web OAuth client ID used as ID-token audience |
| `FRONTEND_ORIGIN` | Exact frontend origin, for example `https://your-site.onrender.com` |
| `JWT_SECRET` | Temporary rollback compatibility only; retain until rollout verification is complete |
| `IMAGEKIT_PUBLIC_KEY` | ImageKit public key |
| `IMAGEKIT_PRIVATE_KEY` | ImageKit private key (secret) |
| `IMAGEKIT_URL_ENDPOINT` | ImageKit delivery endpoint |

Production startup fails if `GOOGLE_CLIENT_ID` or `FRONTEND_ORIGIN` is absent.
Do not add a Google client secret: this flow verifies browser-issued ID
credentials and does not exchange authorization codes.

## Run and verify

```bash
npm install
npm run dev
npm test
npm run typecheck
npm run build
```

GitHub Actions runs lint, type checking, the build, tests, and a dependency
audit on pull requests to `main` and pushes to `main`. Run `npm run lint` and
`npm audit --audit-level=high` locally to reproduce those checks. The test job
sets `PASSWORD_RESET_TEST_URI` and `STORY_DELETION_TEST_URI` to a temporary
MongoDB replica set on the runner so integration tests run on every CI build.

Before enabling the unique normalized-email index, run the read-only preflight:

```bash
npm run check:duplicate-emails
```

Resolve every reported duplicate deliberately, then create the index:

```bash
npm run create:user-indexes
```

The index command refuses to proceed while duplicates remain.

## Story comment cleanup

Deleting a story and creating comments or replies use MongoDB transactions.
Use a replica set or sharded cluster for these operations, including in local development.
To run the story-deletion integration test, set `STORY_DELETION_TEST_URI` to a local
replica set and run `npm test`. The test creates and drops its own temporary database.

After deploying the updated API, run the cleanup against the intended database
using `MONGO_URI`. The first command reports how many comments and replies have
no matching story. The second deletes those records in batches and can be rerun.

```bash
npm run cleanup:orphan-comments
npm run cleanup:orphan-comments -- --apply
```

## Render web service

Configure the API as a Render Web Service:

```text
Build Command: npm ci --include=dev && npm run build
Start Command: npm start
Health/diagnostic origin: https://<api-service>.onrender.com
```

The build requires dev dependencies for TypeScript and the Node and Express
type definitions. `--include=dev` installs them when `NODE_ENV=production`.

Add all server environment variables from the table above in Render. Set
`NODE_ENV=production`, set `FRONTEND_ORIGIN` to the frontend's exact HTTPS
origin without a path, and use the same Google Web client ID as the frontend.
Keep `JWT_SECRET` during the rollback window even though the new session flow
does not read it.

The frontend must proxy `/api/*` through its Static Site rewrite. Direct
cross-origin calls to the API origin are not the supported authenticated browser
path because the host-only cookie belongs to the frontend host.

## Release verification and rollback

After both services deploy:

1. Verify password sign-up/sign-in and Google-only sign-in.
2. Verify an existing password account receives the linking prompt, rejects a
   wrong password, then links with the correct password.
3. Refresh the page and confirm `GET /api/user/session` restores the user.
4. In browser DevTools, inspect the frontend-origin cookie: `HttpOnly`,
   `Secure`, `SameSite=Lax`, no `Domain`, no `Expires`, and no `Max-Age`.
5. Confirm unsafe calls send `Origin` and `X-CSRF-Token`, while foreign origins
   and missing/wrong CSRF tokens are rejected.
6. Sign out and confirm the session can no longer restore.
7. Close and reopen the browser to test its session-cookie behavior, noting the
   browser session-restore limitation described above.

For rollback, keep `JWT_SECRET`, restore the last JWT-capable backend release,
then immediately restore the matching legacy frontend release. Do not delete
new session or Google user fields; older code ignores them. Remove `JWT_SECRET`
only after the new deployment and rollback window are both complete.

## Image uploads

The signed upload endpoint requires an active session, valid Origin and CSRF
token, and disables caching. Files upload directly to ImageKit under
`/instaverse/stories/<userId>`. Saving a new image verifies provider metadata
and the user folder; client-supplied URLs and dimensions are never trusted.
Accepted images are JPEG, PNG, WebP, GIF, and AVIF up to 5 MB.

The existing `image` field contains a CDN URL. Optional `imageFileId`,
`imageWidth`, and `imageHeight` accompany new images. Legacy Base64 stories
still render and support caption/tag edits; new Base64 submissions are rejected.

Run the live ImageKit probe only with local credentials and network access:

```bash
npm run verify:imagekit
```

It uploads a temporary frontend logo, verifies signed-folder and CDN behavior,
and deletes the temporary file in `finally`. It never modifies MongoDB.

## Migrate legacy Base64 images

Read-only preflight:

```bash
npm run migrate:images
```

Apply uploads and database replacements:

```bash
npm run migrate:images -- --apply
```

The script backs up original image fields under `.image-migrations/run-*`,
verifies every upload before changing MongoDB, and protects concurrent edits.
Keep that ignored backup directory until the migration is accepted; it contains
original images, not credentials.

Resume or restore with the exact reported run directory:

```bash
npm run migrate:images -- --resume .image-migrations/run-EXAMPLE --apply
npm run migrate:images -- --restore .image-migrations/run-EXAMPLE
npm run migrate:images -- --restore .image-migrations/run-EXAMPLE --apply
```

Rollback restores only image records that still match the migration's verified
URL and file ID. It does not overwrite later edits or delete ImageKit media.

## Password recovery

Configure `FRONTEND_ORIGIN` with the production HTTPS frontend origin.
Set `GMAIL_USER` to the sending mailbox and configure `GMAIL_CLIENT_ID`,
`GMAIL_CLIENT_SECRET`, and `GMAIL_REFRESH_TOKEN` on the API service.
The refresh token must belong to that OAuth client and authorize the mailbox
with the `https://www.googleapis.com/auth/gmail.send` scope. Enable the Gmail
API for the client project. MongoDB must support transactions (replica set or
sharded cluster).

`POST /user/password/forgot` accepts `{ "email": "..." }` and returns 202 for
all accounts. Only password accounts receive a link. Each new request replaces
the previous token. The frontend reads it from `/reset-password#token=...`.
`POST /user/password/reset` accepts `{ "token": "...", "password": "..." }`.
On success it returns 204 after consuming the token and deleting the user's
sessions in the same transaction. Links expire after 30 minutes. Both endpoints
require JSON and share a limit of five requests per IP per 15 minutes.

Set `PASSWORD_RESET_TEST_URI` to a local MongoDB replica set to include the
database-backed recovery and email verification tests in `npm test`. Each test
uses a fresh temporary database.

## Password sign-up verification

Deploy the frontend verification pages before enabling this API version.
The API reuses the Gmail configuration above and requires the unique email
index from `npm run create:user-indexes`.

- `POST /user/signup` returns 201 with `{ "verificationRequired": true }` and
  a temporary browser cookie. New password accounts can sign in after verification.
- The email links to `/verify-email#token=...`. Confirming in the registration
  browser posts `{ "token": "..." }` to `/user/verify-email`. The endpoint returns
  204 when verified, 410 when the link expired, and 400 when the token or
  browser proof is missing or invalid. Links last 24 hours and are single use.
- `POST /user/resend-verification` accepts `{ "email": "..." }` and responds
  uniformly with 202. Requests are limited by IP and sends are limited to one
  per minute per email. A new link replaces the previous one.
- Use **Forgot password** to finish from another browser. A successful reset
  verifies mailbox ownership, changes the password and revokes previous sessions.
  Existing password accounts can still sign in. If Google sign-in finds an
  existing unverified account, use mailbox recovery before linking. For a new
  pending registration, Google can establish ownership of a Gmail or Workspace
  address and atomically discard the pending password and tokens.

### Friends and private conversations

Use the existing session cookie on all routes. Writes require the normal origin and
CSRF headers. Send JSON for conversation writes. User IDs identify people even
when usernames match.

| Method and path | Behavior |
| --- | --- |
| `GET /user/search?q=prefix` | Literal username prefix, up to 20 public profiles |
| `GET /user/:id` | `{ id, username, relationship }`, where `relationship` is `self`, `none`, `incoming`, `outgoing`, `friends` or `blocked` |
| `GET /friends`, `GET /friends/requests` | Friends, or incoming and outgoing requests |
| `POST /friends/requests/:peer` | Send a request, returning its current state |
| `POST /friends/requests/:peer/accept`, `/decline`, `/cancel` | Accept or decline an incoming request, or cancel an outgoing request |
| `DELETE /friends/:peer` | Remove a friendship |
| `POST /friends/blocks/:peer`, `DELETE /friends/blocks/:peer` | Set or clear your own block |
| `POST /conversations` | Open the unique conversation with `{ "peerId": "…" }`; returns `{ "id": "…" }` |
| `GET /conversations` | Inbox with peer ID, last message and incoming unread count |
| `POST /conversations/:id/messages` | Send `{ "clientMessageId": "…", "text": "…" }`; reuse the same ID and text after a timeout |
| `GET /conversations/:id/messages` | Up to 30 messages in ascending sequence order. Use `before=N` for older messages or `after=N` for polling. Both bounds are exclusive. |
| `POST /conversations/:id/read` | Mark incoming messages through `{ "sequence": 42 }` as read |

Generate a client message ID of 1–128 ASCII letters, digits, underscores or
hyphens (a UUID works). Messages accept up to 2,000 Unicode code points.
Search and send have separate per-account limits of 30 requests per minute,
and profile lookups allow 60 per minute.
After a full polling page, request the next page using its final sequence.

`blocked` means the viewer blocked that user. A block set only by the other user
reads as `none`, and a new request then returns 403.

Removing a friend or blocking hides the conversation for both participants.
Re-establishing the friendship restores history. The API processes message text
in plaintext. Use HTTPS in production. Chat responses set `Cache-Control: no-store`.
Set `SOCIAL_TEST_URI` to a loopback MongoDB replica set to run these HTTP
integration tests locally. Each suite uses its own temporary database.

### Share a post with friends

The share panel offers three paths. Signed-in users can send a post to one or
more friends without leaving the feed. Each recipient gets a separate message
in their one-to-one conversation. Copying the link and opening the system share
sheet also work for signed-out visitors.

```mermaid
flowchart TD
    Share[Share post] --> Panel[Share panel]
    Panel --> Copy[Copy public link]
    Panel --> Native[System share sheet]
    Panel --> Friend[Choose a friend]
    Friend --> Open[Open or reuse conversation]
    Open --> Send[Send post ID and client message ID]
    Send --> Check{Participants, friendship and post access valid?}
    Check -->|No| Error[Show error for this recipient]
    Check -->|Yes| Store[(MongoDB transaction)]
    Store --> Inbox[Update conversation summary and unread state]
    Inbox --> Poll[Recipient polls for messages]
    Poll --> Access{Still friends and authorized?}
    Access -->|No| Closed[Hide conversation]
    Access -->|Yes| Lookup[Load current posts and avatars in batches]
    Lookup --> Visible{Post available?}
    Visible -->|No| Missing[Show unavailable card]
    Visible -->|Yes| Card[Render post card]
    Card --> Detail[Open original post]
```

1. Call `POST /conversations` with the friend's `peerId`. Send the following
   body to `POST /conversations/:id/messages` using the normal session and CSRF headers.

   ```json
   {
     "type": "post",
     "storyId": "507f191e810c19729de860ea",
     "clientMessageId": "7bdd799a-7c57-4b71-9aac-fb580ba8811c"
   }
   ```

2. Retry a timed-out send with the same ID and payload. A different post or
   message type under that ID returns `409`. The API checks friendship inside
   the send transaction. A missing post on a new send returns `410 POST_UNAVAILABLE`.
3. The message stores a reference to the post. The inbox summary uses
   `Shared a post`. Unread counts come from the same read receipts as text messages.
   Existing messages and requests without a type continue to work as text.
4. On each message page the API resolves public posts and author avatars in
   batches. The `post` field contains the current username, avatar when available,
   image, optional image file ID and a caption of up to 120 Unicode code points.
   A deleted post yields `post: null`. The client opens available cards at
   `/p/:storyId`. The conversation is private to the two friends. The original
   post follows the public feed's visibility rules.

## Story pagination

During the transition, `GET /stories` returns the full array in newest-first
order. It and `GET /stories/:id` retain populated `comments` with each comment
author's username and avatar. Creating, editing and liking a story retain the
array of comment IDs. All these responses also include `commentCount` for
top-level comments.

`GET /v2/stories` returns `{ items, nextCursor }` in descending `postDate`, then
descending `_id` order. Each item includes `commentCount` and omits `comments`.
Use authenticated `GET /comments/:story_id` when opening the discussion.
Pass the previous page's `nextCursor` as the URL-encoded `before` parameter.
A null cursor marks the last page. The default `limit` is 20 and the allowed
range is 1–50. An optional `userId` filters by author and adds the author's
`total` post count. Keep that filter on subsequent pages.
Captions are limited to 2,200 UTF-16 code units.

Release the compatible API first. Verify both list formats before switching
the web client to `/v2/stories`. Keep both formats available while old tabs
or a frontend rollback may still use the original endpoint.

## Production checks for API issue 12

- Verify the effective API `NODE_ENV` equals `production` and inspect the live
  user collection for the unique email index. Check Atlas access roles,
  credential rotation and network allowlists with the service owner.
- Verify the four response headers in the frontend README on both the static
  site root and a rewritten page.
- Before changing Express proxy trust, compare the direct and rewritten paths
  from two known clients. Check the socket peer, `req.ips`, `X-Forwarded-For`
  and `CF-Connecting-IP` during an approved diagnostic window. Confirm which
  hops overwrite incoming headers and whether a shorter route is possible.
  Use only verified proxy boundaries. Confirm that one visitor keeps a single
  rate-limit budget, two visitors have independent budgets, and spoofed
  headers cannot reset the counter. Remove temporary diagnostics afterwards.
