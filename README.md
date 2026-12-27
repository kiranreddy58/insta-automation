# Instagram Reel guide delivery

Cloudflare Worker for a single Reel and Meta Unified Login. The public page tests keyword matching without sending messages. The guide URL is kept out of the dashboard and repository.

1. Comment ROADMAP on the configured Reel. The match is case insensitive and requires a whole word.
2. The app sends a private invitation with the profile link. Follow the account and reply ROADMAP in that conversation.
3. The Worker checks the Instagram-scoped sender against a successful invitation, then asks Meta for is_user_follow_business. Only a true result releases the Google Doc. A false result gets one reminder. If the lookup is unavailable, the link is withheld. A new ROADMAP DM can retry a check.

## Setup

Run node --test worker.test.mjs with Node 24.12 or later. Deploy worker.mjs as an ES module. Bind a dedicated Cloudflare D1 database named DB. Schedule the Worker every minute for queue recovery and hourly retention cleanup. Keep URL logging disabled to protect the verification query.

Configure META_APP_SECRET, META_ACCESS_TOKEN, WEBHOOK_VERIFY_TOKEN and GUIDE_URL as encrypted secrets. Use an independent random verification token and a view-only Google Docs link. Set META_APP_ID, INSTAGRAM_ACCOUNT_ID, INSTAGRAM_USERNAME and REEL_IDS (one numeric media ID, never the shortcode). Graph defaults to v27.0. Check app grants, account assignments and token expiry. Configure /webhooks/instagram and subscribe to comments and messages for the app and account. Register /privacy and /deletion in Meta. The health endpoint /healthz indicates HTTP availability only.

## Testing and release

Start with ENABLED=false, PUBLIC_SEND=false and CAPTURE_TEST=true. Inspect the replies table privately. Use TEST_COMMENT_ID and TEST_RECIPIENT_ID from an authorized held comment, turn off capture and enable processing for a restricted test. Confirm invitation, reply, follow check and guide in Instagram. To launch, clear both test IDs, keep capture off and set ENABLED=true and PUBLIC_SEND=true. Disable with ENABLED=false. Verify that Meta permits live events. Only newly delivered matching events are processed. Check the inbox manually for existing requests.

Invitations expire after seven days. A reply must be recent enough for the 24-hour messaging window. A sent guide is deduplicated within a campaign until cleanup. Repeat comments can receive separate invitations. The queue claims one opening reply per invocation. Monitor backlog, failed or uncertain deliveries and token status. Never replay ambiguous sends automatically. The app cannot detect a follow without a reply.

## Data handling

Keep D1 and credentials private. The hourly job purges request records after 30 days and delivery records 30 days after their last update. Review deletion DMs manually from the owner inbox. Verify the requester, locate the related comment IDs and remove matching delivery rows. For request records, use the scoped sender ID and the private identify function with the same campaign configuration in a trusted environment to locate and delete the matching pseudonymous row. Never put credentials into SQL, logs, support tickets or commits.

[Meta private replies](https://developers.facebook.com/documentation/instagram-platform/private-replies) · [Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/)

