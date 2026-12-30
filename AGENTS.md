# WordPress agent

Read this guide with the repo instructions and the flow in `cinatra/oas.json`.

## KNOWN GAP — do not merge/deploy this cutover until ALL THREE close (cinatra-ai/cinatra#2022, #2043)

This repo's manifest and flow now target the generic connector-instance invokers (`wordpress_site_tool_call` for reads, `wordpress_site_tool_write` for the post update) instead of the named `wordpress_post_get`/`wordpress_post_update` tools. Three things must be true before this actually ships to real traffic, not just "code exists":

1. **wordpress-mcp-connector's transport retarget merges and soaks first.** This flow assumes `ewpa/get-post` / `ewpa/get-page` / `ewpa/update-post` exist and behave as wordpress-mcp-connector's own retarget PR documents (branch `feat/2022-s7-tau-review-gate`) — if that approach changes before it merges, this flow needs a matching follow-up.
2. **The review-before-publish gate (`evaluateStagedContentWrite`, cinatra#2043) must be reachable from this agent's new call path — it is NOT, yet.** Today that gate is wired INLINE inside wordpress-mcp-connector's `wordpress_post_update` handler, which is the exact handler this agent is being moved OFF of. wordpress-mcp-connector's transport-retarget PR explicitly does not migrate the gate onto the generic invoker's shared review-hook slot — it's a disclosed, deferred follow-up (binding a WordPress-specific hook into cinatra core's `register-host-connector-services.ts`, alongside where the existing destructive-confirmation hook is bound today, since a connector-only package cannot make that host-side edit). Until that binding lands AND is verified to fire for a write reaching WordPress through `wordpress_site_tool_write` (not just through the old named tool), deploying this agent's rewrite lets it apply real content writes with **no review-before-publish enforcement at all** — a silent regression, not a cosmetic one. Confirm that binding is live and tested before merging/cutting this agent over.
3. **cinatra core's in-admin CMS tool allowlist must admit the generic primitives — it does NOT, yet.** This agent's runs are classified host-side as in-admin CMS content-editor dispatches, and the hosted-MCP relay only advertises/permits tools named in `IN_ADMIN_CMS_MCP_ALLOWED_TOOLS` (`packages/mcp-server/src/in-admin-cms-tool-policy.ts` in the cinatra monorepo) — which today lists `wordpress_post_get`/`wordpress_post_update`, neither `wordpress_site_tool_call` (reads) nor `wordpress_site_tool_write` (the post update). Declaring a primitive in this repo's `consumes[]` is an install-time dependency check only; it grants nothing at runtime. Until the cinatra-core allowlist swaps in both `wordpress_site_tool_call` and `wordpress_site_tool_write` (planned to land together with the facade-deletion PR and this cutover, per the program's design), every call this flow makes is rejected by the relay with a structured denial — the agent simply cannot work. A connector/agent-repo PR structurally cannot make that edit; it must ship as its own cinatra-core change.

## Repair capability (cinatra-ai/cinatra#2286)

The manifest declares `repairCapable`. A repair run uses the same inputs with reviewer findings in `instructions`. The composer applies only those findings. The revised proposal goes through the same checks and review. Dispatch depends on the repair bridge in Cinatra core and its package pin.

## Agent role

This WayFlow leaf agent runs from `/api/agents/wordpress-content-editor/stream` or `wordpress_content_editor_run`. The model in `read_page` uses `wordpress_site_tool_call` for `ewpa/get-post` or `ewpa/get-page`. The model in `compose_change` returns only `proposedFields`. The fixed `edit` step calls `wordpress_site_tool_write` with `ewpa/update-post`.

## Publishing step

`write_check` uses the site and post IDs from the start. It checks the read post number, rejects incomplete or hidden text and checks the proposal. Pages are read-only. A null value leaves a field alone. The agent cannot empty a field.

The check builds one page snapshot, the save arguments and the result changes from the same fields. The application reviews the filed snapshot and shows it on the publish card. After release, `edit` sends the numeric `post_id` and only the changed title, content or excerpt. Never send status or metadata, create a post or make a draft revision. Published edits are live at once. All posts keep their status.

## A2A input contract

The caller sends a single `user` message whose text is a JSON-stringified object:

```json
{
  "instanceId": "wp-prod",
  "postId": "42",
  "postType": "post",
  "postStatus": "publish",
  "instructions": "Change the title to 'New headline' and fix the second paragraph."
}
```

All inputs are strings. The post ID must represent a positive integer. The post type defaults to `post` and the status hint is optional.

## A2A output contract

```json
{
  "postId": "42",
  "instanceId": "wp-prod",
  "proposalId": "wp-42-3f2b1c9a-7d4e-4b8a-9c11-5a6f0e2d8b73",
  "changes": [
    { "field": "title", "before": "Old headline", "after": "New headline" },
    { "field": "content", "before": "Old paragraph...", "after": "Fixed paragraph..." }
  ]
}
```

Read the response from `task.history`. Only a boolean `success: true` confirms a save. On confirmation, `proposalId` identifies the change. It holds the post id and the whole run id, which the platform writes into the start message. The flow leaves `changeSetId` empty and omits it from the message.

`changes` compares the read values with the values sent. The agent does not read the post again. The site can still filter markup when it saves.

A no-op returns empty `changes` without a proposal ID. A failure also includes an `error` with a code and message. Codes are `unsupported_post_type`, `page_editing_unsupported`, `proposal_refused` and `call_failed`. An unconfirmed save uses `call_failed`.

## Timeout

Keep the five-minute timeout for `wordpress_content_editor_run` and the ten-minute A2A timeout for the SSE gateway. Test the full flow before reducing either.

## Local dev URL

Default WayFlow agent URL: `http://localhost:3021`. Start with:

```bash
docker compose --profile wordpress up -d
```

Override via `WP_CONTENT_EDITOR_A2A_URL` in `.env.local` (e.g. `http://wayflow-wordpress-content-editor:3021` when Cinatra itself runs inside Docker).
