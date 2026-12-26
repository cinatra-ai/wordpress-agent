import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const { write_check, write_branch, edit } = flow.$referenced_components;
const edges = flow.data_flow_connections.filter(e => e.destination_node.$component_ref === "edit");
const programs = write_check.output_values;
const query = "{" + Object.entries(programs).map(([k, p]) => `${k}: (\n${p}\n)`).join(",") + "}";

function run(input, program = query) {
  const result = spawnSync("jq", ["-c", program], { input, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function next(verdict) {
  const branch = write_branch.mapping[verdict] ?? "default";
  return flow.control_flow_connections.find(e =>
    e.from_node.$component_ref === "write_branch" && e.from_branch === branch)?.to_node.$component_ref;
}

const post = { postId: "42", instanceId: "wp", postType: "post", status: "draft", address: "",
  title: "Hours", content: "Monday", excerpt: "Open", instructions: "Update", proposedFields: { title: "Times" } };
const id = "x".repeat(64);
const counted = { ...post, statusShown: "Draft", excerpt: "", artifactId: id, representationRevisionId: id,
  agent_run_id: id, proposedFields: [{ field: "content", shown: "", emptied: false }] };
const room = 65536 - Buffer.byteLength(JSON.stringify(counted));
const limit = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
const below = limit.slice(1) + "x";
const long = "x".repeat(70000);
const url = "https://example.org/";
const offline = "Draft. The post goes offline until it is published again.";
const empty = "Will be empty";
const heading = [["Hours"], ["Draft"]];
const card = [...heading, ["title", "Times"]];
const send = "Send each record's `shown` unchanged as the argument named by `field` unless `emptied` is true.";
const clear = "When `emptied` is true, send '' for that field and never write its card text `shown`.";
const stop = "If the check refuses the change, make no write.";
const invalid = "The proposed change names a field twice or a field that cannot be changed, so nothing was saved.";
const unread = ["refused", "The post could not be read, so no edit can be saved.", [], "refuses", stop];
const malformed = ["refused", invalid, [], "refuses", stop];
const blank = ["refused", "The post would have no title, no text and no excerpt, so nothing was saved.", [], "refuses", stop];
const large = ["refused", "The change is too long to be released, so nothing was saved.", [], "refuses", stop];
const same = ["no_change", "", [], "no change", "An empty `proposedFields` list means nothing needs to change."];
const title = { post_id: 42, title: "Times" };
const write = ["write", "", card, title, send];

// Only proposed fields can change. IDs, type, status, address and read fields have no proposed counterpart.
// Each row gives the input overrides, verdict, refusal, card cells, write answer and instruction.
const cases = [
  ["post id missing", { postId: undefined }, ...unread],
  ["post id null", { postId: null }, ...unread],
  ["post id empty", { postId: "" }, ...unread],
  ["post id wrong type", { postId: 42 }, ...unread],
  ["post id zero", { postId: "000" }, ...unread],
  ["post id with a suffix", { postId: "42a" }, ...unread],
  ["post id positive", { postId: "007" }, "write", "", card, { ...title, post_id: 7 }, send],
  ["instance id missing", { instanceId: undefined }, ...unread],
  ["instance id null", { instanceId: null }, ...unread],
  ["instance id empty", { instanceId: "" }, ...unread],
  ["instance id wrong type", { instanceId: 1 }, ...unread],
  ["instance id present", { instanceId: "site" }, ...write],
  ["post type missing", { postType: undefined }, ...unread],
  ["post type null", { postType: null }, ...unread],
  ["post type empty", { postType: "" }, ...write],
  ["post type wrong type", { postType: 1 }, ...unread],
  ["post type unknown", { postType: "item" }, ...unread],
  ["post type page before other checks", { postType: "page", status: "", proposedFields: null },
    "page", "", [], "refuses", "If `postType === \"page\"`, stop here and return the `page_editing_unsupported` ERROR RESULT (Rule 6)."],
  ["status missing", { status: undefined }, ...unread],
  ["status null", { status: null }, ...unread],
  ["status empty", { status: "" }, ...unread.slice(0, 4),
    "If `status` is empty, the read step could not read the post: return the ERROR RESULT with `code: \"call_failed\"` (Step 4)."],
  ["status spaces before proposal validation", { status: "  ", proposedFields: null }, ...unread],
  ["status wrong type", { status: 1 }, ...unread],
  ["status draft", {}, ...write],
  ["status pending", { status: "pending" }, "write", "", [["Hours"], ["Pending"], card[2]], title, send],
  ["status private", { status: "private" }, "write", "", [["Hours"], ["Private"], card[2]], title, send],
  ["status future", { status: "future" }, "write", "", [["Hours"], ["Scheduled"], card[2]], title, send],
  ["status of the site's own, which the write leaves as it is", { status: "unknown" }, "write", "", [["Hours"], card[2]], title,
    "When the status you read in Step 1 is anything other than `publish`, omit the `status` field."],
  ["status publish", { status: "publish" }, "write", "", [["Hours"], [offline], card[2]], { ...title, status: "draft" },
    "When the status you read in Step 1 is `publish`, also include `status: \"draft\"` in the SAME call to demote per Rule 5."],
  ["address missing", { address: undefined }, ...write],
  ["address null", { address: null }, ...write],
  ["address empty", { address: "" }, ...write],
  ["address wrong type", { address: 1 }, ...write],
  ["address present", { address: url }, "write", "", [["Hours"], [url], ...card.slice(1)], title, send],
  ["title read missing", { title: undefined }, ...unread],
  ["title read null", { title: null }, ...unread],
  ["title read empty", { title: "" }, "write", "", card.slice(1), title, send],
  ["title read already matches", { title: "Times" }, ...same],
  ["title read wrong type", { title: 1 }, ...unread],
  ["title proposed missing", { proposedFields: { title: undefined } }, ...same],
  ["title proposed null", { proposedFields: { title: null } }, ...same],
  ["title proposed empty", { proposedFields: { title: "" } }, "write", "", [...heading, ["title", empty]], { post_id: 42, title: "" }, clear],
  ["title proposed wrong type", { proposedFields: { title: 1 } }, ...malformed],
  ["title proposed unchanged", { proposedFields: { title: "Hours" } }, ...same],
  ["title proposed changed", { proposedFields: { title: "Times" } }, ...write],
  ["content read missing", { content: undefined }, ...unread],
  ["content read null", { content: null }, ...unread],
  ["content read empty", { content: "" }, ...write],
  ["content read already matches", { content: "Times", proposedFields: { content: "Times" } }, ...same],
  ["content read wrong type", { content: 1 }, ...unread],
  ["content proposed missing", { proposedFields: { content: undefined } }, ...same],
  ["content proposed null", { proposedFields: { content: null } }, ...same],
  ["content proposed empty", { proposedFields: { content: "" } }, "write", "", [...heading, ["content", empty]], { post_id: 42, content: "" }, clear],
  ["content proposed wrong type", { proposedFields: { content: 1 } }, ...malformed],
  ["content proposed unchanged", { proposedFields: { content: "Monday" } }, ...same],
  ["content proposed changed", { proposedFields: { content: "Times" } }, "write", "", [...heading, ["content", "Times"]], { post_id: 42, content: "Times" }, send],
  ["excerpt read missing", { excerpt: undefined }, ...unread],
  ["excerpt read null", { excerpt: null }, ...unread],
  ["excerpt read empty", { excerpt: "" }, ...write],
  ["excerpt read already matches", { excerpt: "Times", proposedFields: { excerpt: "Times" } }, ...same],
  ["excerpt read wrong type", { excerpt: 1 }, ...unread],
  ["excerpt proposed missing", { proposedFields: { excerpt: undefined } }, ...same],
  ["excerpt proposed null", { proposedFields: { excerpt: null } }, ...same],
  ["excerpt proposed empty", { proposedFields: { excerpt: "" } }, "write", "", [...heading, ["excerpt", empty]], { post_id: 42, excerpt: "" }, clear],
  ["excerpt proposed wrong type", { proposedFields: { excerpt: 1 } }, ...malformed],
  ["excerpt proposed unchanged", { proposedFields: { excerpt: "Open" } }, ...same],
  ["excerpt proposed changed", { proposedFields: { excerpt: "Times" } }, "write", "", [...heading, ["excerpt", "Times"]], { post_id: 42, excerpt: "Times" }, send],
  ["title proposed spaces", { proposedFields: { title: " " } }, "write", "", [...heading, ["title", empty]], { post_id: 42, title: "" }, clear],
  ["excerpt proposed spaces", { proposedFields: { excerpt: "  " } }, "write", "", [...heading, ["excerpt", empty]], { post_id: 42, excerpt: "" }, clear],
  ["content proposed literal card text", { proposedFields: { content: empty } }, "write", "", [...heading, ["content", empty]], { post_id: 42, content: empty }, send],
  ["title emptied and content changed", { proposedFields: { content: "Tuesday", title: "", excerpt: "Open" } },
    "write", "", [...heading, ["title", empty], ["content", "Tuesday"]], { post_id: 42, title: "", content: "Tuesday" }, clear],
  ["all fields changed", { proposedFields: { excerpt: "Closed", content: "Tuesday", title: "Times" } },
    "write", "", [...card, ["content", "Tuesday"], ["excerpt", "Closed"]], { ...title, content: "Tuesday", excerpt: "Closed" }, send],
  ["all fields emptied", { proposedFields: { title: "", excerpt: "", content: "" } }, ...blank],
  ["only filled field emptied", { title: "", excerpt: "", proposedFields: { content: "" } }, ...blank],
  ["empty post unchanged", { title: "", excerpt: "", content: "", proposedFields: {} }, ...same],
  ["proposedFields missing", { proposedFields: undefined }, ...malformed],
  ["proposedFields null", { proposedFields: null }, ...malformed],
  ["proposedFields a list instead of an object", { proposedFields: [] }, ...malformed],
  ["proposedFields unknown key alone", { proposedFields: { slug: null } }, ...malformed],
  ["proposedFields unknown key beside title", { proposedFields: { slug: "", title: "Times" } }, ...malformed],
  ["proposedFields empty object", { proposedFields: {} }, ...same],
  ["published post unchanged", { status: "publish", proposedFields: { title: null, content: null, excerpt: null } }, ...same],
  ["content one byte below", { proposedFields: { content: below } }, "write", "", [...heading, ["content", below]], { post_id: 42, content: below }, send],
  ["content at limit", { proposedFields: { content: limit } }, "write", "", [...heading, ["content", limit]], { post_id: 42, content: limit }, send],
  ["content one byte above", { proposedFields: { content: limit + "x" } }, ...large],
  ["title changed with long content", { content: long }, ...write],
  ["instructions too long", { instructions: long }, ...large],
];

for (const [name, overrides, verdict, refusal, rows, answer, sentence] of cases) {
  test(`${name}: ${sentence === clear ? "written as empty, the card says Will be empty" : typeof answer === "string" ? answer : "writes"}`, () => {
    const input = { ...post, ...overrides };
    const result = run(JSON.stringify(input));
    assert.equal(result.status, 0, result.stderr);
    const checked = JSON.parse(result.stdout);
    assert.equal(checked.verdict, verdict);
    assert.equal(checked.refusal, refusal);
    const target = next(checked.verdict);
    assert.equal(target, { write: "file_page", page: "refuse_page", refused: "refuse_proposal", no_change: "emit_no_change" }[verdict]);
    assert.equal(target === "file_page", typeof answer === "object");
    assert.ok(edit.data.system.includes(sentence), sentence);

    const sources = { read_page: input, start: input, write_check: checked, file_page: {} };
    const values = Object.fromEntries(edges.map(e =>
      [e.destination_input, sources[e.source_node.$component_ref][e.source_output]]));
    const drawn = target !== "file_page" ? [] : edit.metadata.cinatra.publishRows.flatMap(row => {
      const value = values[row.input];
      if (row.kind === "list") return value.map(record => row.columns.map(c => record[c.field]));
      return typeof value === "string" && value !== "" ? [[value]] : [];
    });
    assert.deepEqual(drawn, rows);
    assert.ok(drawn.flat().every(cell => typeof cell === "string" && cell.length > 0));
    assert.equal(values.content, Object.hasOwn(answer, "content") ? input.content : "");
    assert.equal(values.excerpt, Object.hasOwn(answer, "excerpt") ? input.excerpt : "");
    if (target !== "file_page") return assert.deepEqual(values.proposedFields, []);
    const args = { post_id: Number(values.postId), ...Object.fromEntries(
      values.proposedFields.map(r => [r.field, r.emptied ? "" : r.shown])) };
    if (values.status === "publish") args.status = "draft";
    assert.deepEqual(args, answer);
  });
}

test("the byte count includes every input edge into edit", () => {
  // cinatra-ai/cinatra packages/agents/src/publish-decision-actions.ts:79 and :357-372
  const inspect = programs.verdict.replace('verdict:"write"', "verdict:$edit");
  const input = { ...post, proposedFields: { content: limit } };
  const result = run(JSON.stringify(input), inspect);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), edges.map(e => e.destination_input).sort());
  assert.deepEqual(payload, { ...counted, proposedFields: [{ field: "content", shown: limit, emptied: false }] });
});

test("non-JSON text gives no output and defaults to refusal with a sentence", () => {
  const result = run("not JSON");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const defaults = Object.fromEntries(write_check.outputs.map(o => [o.title, o.default]));
  assert.deepEqual(defaults, { verdict: "", refusal: invalid, statusShown: "", proposedFields: [], contentBefore: "", excerptBefore: "" });
  assert.equal(next(defaults.verdict), "refuse_proposal");
  assert.equal(next("unknown"), "refuse_proposal");
});
