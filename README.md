# WordPress Agent

Edit the title, content or excerpt of a WordPress post from a plain-language request. Pages are read-only.

**Usage.** Install `@cinatra-ai/wordpress-agent` from the Cinatra marketplace. Use the content editor or `/api/agents/wordpress-content-editor/stream`. Supply the strings `instanceId`, `postId` (numeric) and `instructions`; `postType` defaults to `post`, `postStatus` is optional.

The agent proposes edits, and a fixed step builds the review from the same fields it saves. A review remark starts a new run. The publish card shows each changed field's page text, before and after, with markup as text. Unusual white space is shown as signs; unseen characters and private-use signs (site icons) as their code. Select **Allow** to save. A published post changes at once; a draft stays a draft.

The agent cannot empty a field. It refuses incomplete reads, hidden text and invalid proposals. It reads nothing for a post id that is not a whole number up to 9007199254740991.

**Limits.** The card does not show which field a row belongs to or where the change is; unchanged lines between two edits share a row. Look-alike characters look alike, and mixed right-to-left text follows the browser. A change made on the site while the review waits is overwritten. The read step answers through a model. The site can filter markup on save.

**Result.** `postId`, `instanceId`, `changes` (`field`, `before`, `after`) and, on a confirmed save, `proposalId`.

If `changes` is empty, check `error.code`. A failure can report `unsupported_post_type`, `page_editing_unsupported`, `post_id_unsupported`, `proposal_refused` or `call_failed`. Without an error, nothing changed.

**Run scenario.** `test/run-scenario.json` is a made-up run of this agent: its start values, what a person answers, what each step gets back and the one call that goes to the site. Cinatra's checks can run the whole flow with it, and it is not part of the published package.

**Development.** Start the local stack with `docker compose --profile wordpress up -d`. The agent uses port 3021. Set `WP_CONTENT_EDITOR_A2A_URL` in `.env.local` to override the URL.

## Works with
- WordPress

## Capabilities
- Edit a WordPress post from a natural-language instruction
- Return a precise before-and-after diff of every field that changed
- Touch only the fields you asked to change and leave the rest untouched
- Read a page for reference (`postType: "page"`); page editing is not yet supported
