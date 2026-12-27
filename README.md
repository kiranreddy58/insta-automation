# Instagram Reel replies

Standalone Cloudflare Worker for Unified Login. The home page is a public keyword tester. It cannot change settings or send a message. The webhook is /webhooks/instagram and health is /healthz.

Run node --test worker.test.mjs with Node 24.12+ for offline tests. Deploy worker.mjs as a module. Bind a dedicated D1 database as DB and add a scheduled trigger every minute to recover pending work. The first matching signed notification creates the tables. D1 provides the queue. Each invocation claims at most one row, so monitor backlog on busy accounts. Disable request URL logging to protect the verification query.

In Cloudflare set META_APP_SECRET, META_ACCESS_TOKEN and an independent random WEBHOOK_VERIFY_TOKEN as encrypted secrets. Set META_APP_ID, INSTAGRAM_ACCOUNT_ID, INSTAGRAM_USERNAME, REEL_IDS (comma-separated numeric IDs), KEYWORDS (default GUIDE) and REPLY_TEXT as variables. GRAPH_VERSION defaults to v27.0. MATCH_MODE accepts word, exact and contains. CASE_INSENSITIVE defaults to true. Verify actual grants and assignment first. Never put credentials in Git.

Subscribe the app and account to comments after configuring the HTTPS callback. Begin with CAPTURE_TEST=true, ENABLED=false and PUBLIC_SEND=false. Inspect the replies table privately in D1. For one authorized test set TEST_COMMENT_ID and TEST_RECIPIENT_ID from a confirmed held comment, set CAPTURE_TEST=false and ENABLED=true. This can immediately send one real private reply. Only for approved public launch clear both test IDs and set PUBLIC_SEND=true. Stop sending with ENABLED=false. Public jobs use the current reply. Do not replay uncertain jobs. Check the Instagram inbox and preserve deduplication records.

See [Meta setup](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup/) and [private replies](https://developers.facebook.com/documentation/instagram-platform/private-replies).
