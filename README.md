# WordPress Agent

Edit the title, content or excerpt of a WordPress post from a plain-language request. Pages are read-only.

**Usage.** Install `@cinatra-ai/wordpress-agent` from the Cinatra marketplace. Use the content editor or send a request to `/api/agents/wordpress-content-editor/stream`. Supply the connected `instanceId`, the numeric `postId` and your `instructions` as strings. The optional strings `postType` and `postStatus` default to `post` and an empty string.

The agent reads the post and proposes edits. A fixed step builds the review and the save arguments from the same changed fields. A review remark starts a new run that checks the revised proposal again. The publish card shows one row for each changed field: the page text as written, from the first line that differs to the last, on both sides. Markup is shown as text, not drawn. Line breaks, and any white space other than one space, are shown as signs. Characters that cannot be seen are shown as their code, and so is a sign or a code that is written in the text itself. Select **Allow** to save. A published post changes immediately. A draft stays a draft.

The agent cannot empty a field. It refuses incomplete reads, hidden text and invalid proposals. A null proposal value leaves the field alone. It reads nothing for a post id that is not a whole number up to 9007199254740991.

**Limits.** Unchanged lines between two edits of one field stand in the same row. The card does not show which field a row belongs to or where in the text the change is. Characters that look alike are shown as they look, and text that mixes right-to-left letters and digits is drawn in the order the browser gives it. The post is read once: a change made on the site while the review waits is overwritten in the changed fields. The read step answers through a model. The site can still filter markup when it saves.

**Result.** The response includes `postId`, `instanceId` and `changes`. On a confirmed save, it includes a `proposalId`. Each change lists the `field`, its value `before` and the value sent as `after`. The agent does not read the post again.

If `changes` is empty, check `error.code`. A failure can report `unsupported_post_type`, `page_editing_unsupported`, `post_id_unsupported`, `proposal_refused` or `call_failed`. Without an error, nothing changed.

**Development.** Start the local stack with `docker compose --profile wordpress up -d`. The agent uses port 3021. Set `WP_CONTENT_EDITOR_A2A_URL` in `.env.local` to override the URL.

## Works with
- WordPress

## Capabilities
- Edit a WordPress post from a natural-language instruction
- Return a precise before-and-after diff of every field that changed
- Touch only the fields you asked to change and leave the rest untouched
- Read a page for reference (`postType: "page"`); page editing is not yet supported
