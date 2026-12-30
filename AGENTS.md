# WordPress agent

Read this guide with the repo instructions and the flow in `cinatra/oas.json`.

## Tool access and the write

A run that this agent serves for the in-admin assistant may call only the tools that the active content-editor agents declare in `cinatra.consumes`; the application keeps no list of its own. This agent declares `wordpress_site_tool_call` for reads and `wordpress_site_tool_write` for the write. `wordpress_site_tool_write` writes outside, so the application lets only a top-level publishing step of a flow call it, and the write waits for the publish decision and the page review.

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

A no-op returns empty `changes` without a proposal ID. A failure also includes an `error` with a code and message. Codes are `unsupported_post_type`, `page_editing_unsupported`, `post_id_unsupported`, `proposal_refused` and `call_failed`. An unconfirmed save uses `call_failed`.

## Timeout

Keep the five-minute timeout for `wordpress_content_editor_run` and the ten-minute A2A timeout for the SSE gateway. Test the full flow before reducing either.

## Local dev URL

Default WayFlow agent URL: `http://localhost:3021`. Start with:

```bash
docker compose --profile wordpress up -d
```

Override via `WP_CONTENT_EDITOR_A2A_URL` in `.env.local` (e.g. `http://wayflow-wordpress-content-editor:3021` when Cinatra itself runs inside Docker).
