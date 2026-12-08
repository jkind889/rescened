# Local development

The frontend is React and Vite. The API is Node.js and Express with MongoDB, and Clerk handles sign-in. Use Node.js 22+ and npm. The API and frontend have separate lockfiles:

```sh
npm ci
npm --prefix frontend ci
```

For short-lived parallel checkouts, use the [shared-development worktree workflow](WORKTREES.md). It assigns paired ports, starts only the API and frontend, and keeps credentials outside every checkout.

Point the root `.env` file's `MONGO_URI` at a dedicated development database such as `rescened_dev`, using a database user with `readWrite` access only to that database. Do not use production credentials or `readWriteAnyDatabase` for local development. A development database may share the Atlas cluster with production, but it remains an independent copy and shares cluster resources. To refresh it, keep a production dump outside the repository, review a `mongorestore --dryRun` with explicit source-to-development namespace mapping, and restore only into an empty development target. Restart the API after changing `.env` and confirm `/health` reports `status: "ok"`.

Set `MONGO_URI`, `CLERK_SECRET_KEY`, and `CLERK_PUBLISHABLE_KEY` in the root `.env`, using matching Clerk test keys. In `frontend/.env`, set `VITE_CLERK_PUBLISHABLE_KEY` to the same public key. Set `VITE_API_URL` there if your API is not at `http://localhost:3000`. Keep database credentials and the Clerk secret out of the frontend. Spotify credentials are not required.

Start the API from the root with `npm run devStart`. In another terminal, run `npm --prefix frontend run dev` and open the URL Vite prints. If the frontend uses a non-default origin, add it to the API's `CORS_ALLOWED_ORIGINS`.

## Optional features

Set `COMMUNITY_SUBMISSIONS_ENABLED=true` to enable contributor submission mutations and `COMMUNITY_MODERATION_ENABLED=true` to enable moderator commands; both are disabled by default. Set `MODERATOR_USER_IDS` to a comma-separated Clerk allowlist.

Set `SHARE_PREVIEWS_ENABLED=true` to serve crawler link-preview pages and the albums sitemap under `/share` (disabled by default), and `PUBLIC_SITE_URL` for their canonical links (default `https://rescened.com`). See [share previews and SEO](SHARE_PREVIEWS.md) for the Vercel crawler rewrites and rollout order.

`REVIEW_CURSOR_SECRET` is optional but recommended when review-pagination cursors should be rotated independently of the Clerk secret.

Set `DATA_EXPORT_ENABLED=true` to let signed-in users download their reviews, diary listens, and boards as CSV or JSON from `/account/edit`; it is disabled by default. See [the data export guide](DATA_EXPORT.md).

## Database requirements

A fresh development database starts with no catalog data. See [catalog bootstrap](APP_REFERENCE.md#catalog-bootstrap) for the import workflow. The contributor and moderator APIs support review of submissions: approval creates, links, or applies an explicit field-level correction to a usable local catalog album inside a Mongo transaction. Approval commands, review interaction mutations (deletion, review likes, and pinning), and review comment writes require a transaction-capable MongoDB replica set or sharded deployment; standalone Mongo remains safe for reads and non-publication moderation commands only. Transaction-unavailable mutations return an action-specific `503` code and do not fall back to partial writes.

See [verification](VERIFICATION.md) for test commands and prerequisites.
