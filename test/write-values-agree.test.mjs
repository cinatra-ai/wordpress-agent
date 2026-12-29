import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const parts = flow.$referenced_components;
const { read_page, write_check_wrap, write_check, write_branch } = parts;
const programs = write_check.output_values;
const query = "{" + Object.entries(programs).map(([k, p]) => `${k}: (\n${p}\n)`).join(",") + "}";

function run(input, program = query) {
  const result = spawnSync("jq", ["-c", program], { input, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function outputs(node, data) {
  return Object.fromEntries(parts[node].outputs
    .filter(({ title }) => data[title] !== undefined)
    .map(({ title }) => [title, data[title]]));
}

function inputs(node, sources) {
  const values = {};
  for (const edge of flow.data_flow_connections) {
    if (edge.destination_node.$component_ref !== node) continue;
    // The filing step is not run here: its ids are there only when a test puts them in.
    const value = sources[edge.source_node.$component_ref]?.[edge.source_output];
    if (value !== undefined) values[edge.destination_input] = value;
  }
  return values;
}

function render(values) {
  const defaults = Object.fromEntries(write_check_wrap.inputs
    .filter(o => Object.hasOwn(o, "default")).map(o => [o.title, o.default]));
  const data = { ...defaults, ...values };
  return write_check_wrap.template.replace(/{#[\s\S]*?#}/g, "")
    .replace(/{{ (\w+) \| tojson \| replace\('`', '\\\\u0060'\) }}/g, (_, key) => {
      assert.ok(Object.hasOwn(data, key));
      return JSON.stringify(data[key]).replaceAll("`", "\\u0060");
    });
}

function prepare(input) {
  const sources = {
    start: { postId: input.postId, instanceId: input.instanceId, postType: input.requestedType, cinatra_run_id: input.cinatra_run_id ?? id },
    read_page: outputs("read_page", { ...input, postId: input.readPostId ?? input.postId,
      instanceId: "readInstanceId" in input ? input.readInstanceId : input.instanceId }),
    compose_change: { ...outputs("compose_change", input), pageForm: input.pageForm },
  };
  const output = render(inputs("write_check_wrap", sources));
  assert.ok(!output.includes("`"));
  sources.write_check_wrap = outputs("write_check_wrap", { output });
  return { sources, text: inputs("write_check", sources).text };
}

function next(verdict) {
  const branch = write_branch.mapping[verdict] ?? "default";
  return flow.control_flow_connections.find(e =>
    e.from_node.$component_ref === "write_branch" && e.from_branch === branch)?.to_node.$component_ref;
}

const fields = ["title", "content", "excerpt"];
const names = [...fields, "status"];
test("the read lists missing fields and text hidden on a protected post", () => {
  const output = read_page.outputs.find(o => o.title === "missingFields");
  assert.deepEqual(output, { title: "missingFields", type: "array",
    json_schema: { items: { type: "string", enum: names } } });
  assert.deepEqual(write_check_wrap.inputs.find(o => o.title === output.title),
    { ...output, default: ["status"] });
  const system = read_page.data.system;
  const rule = system.slice(system.indexOf("3. **Read fields"), system.indexOf("## Steps"));
  assert.match(rule, /For `title`, `content`, `excerpt` and `status`, list each field absent from every name in its list in `missingFields`/);
  assert.match(rule, /If `data.password_protected` is true, also list `content` and `excerpt` individually when their value is empty/);
  assert.doesNotMatch(system, /empty string for an absent excerpt/);
  assert.match(system, /Return `missingFields` as `\[\]` on a complete or failed read/);
});

const unchanged = { title: null, content: null, excerpt: null };
const post = { postId: "42", instanceId: "wp", postType: "post", status: "draft", address: "",
  title: "Hours", content: "Monday", excerpt: "Open", instructions: "Update",
  proposedFields: { ...unchanged, title: "Times" } };
const id = "x".repeat(64);
const counted = { instanceId: post.instanceId, agent_run_id: id, argsJson: JSON.stringify({ post_id: 42, content: "" }) };
// 512 bytes of the 64 KB release record are kept for the ids of the filed post on the card.
const room = 65536 - 512 - Buffer.byteLength(JSON.stringify(counted));
const limit = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
const below = limit.slice(1) + "x";
const long = "x".repeat(70000);
const url = "https://example.org/";
const invalid = "The proposed change names a field twice or a field that cannot be changed, so nothing was saved.";
const unread = ["refused", "The post could not be read, so no edit can be saved."];
const malformed = ["refused", invalid];
const blank = ["refused", "A field cannot be emptied by this agent, so nothing was saved."];
const large = ["refused", "The change is too long to be released, so nothing was saved."];
const same = ["no_change", ""];
const title = { post_id: 42, title: "Times" };
const write = ["write", "", title];

const cases = [
  ["post id missing", { postId: undefined }, ...unread],
  ["post id null", { postId: null }, ...unread],
  ["post id empty", { postId: "" }, ...unread],
  ["post id wrong type", { postId: 42 }, ...unread],
  ["post id zero", { postId: "000" }, ...unread],
  ["post id with a suffix", { postId: "42a" }, ...unread],
  ["post id with a line break before", { postId: "\n42" }, ...unread],
  ["post id with a line break after", { postId: "42\n" }, ...unread],
  ["post id after another line", { postId: "invalid\n42" }, ...unread],
  ["post id before another line", { postId: "42\ninvalid" }, ...unread],
  ["status with only a line break", { status: "\n" }, ...unread],
  ["title with a line break outside", { proposedFields: { ...unchanged, title: "\nHours\n" } }, ...same],
  ["excerpt with a line break outside", { proposedFields: { ...unchanged, excerpt: "\nOpen\n" } }, ...same],
  ["content with a blank first line", { proposedFields: { ...unchanged, content: "\nTuesday" } }, "write", "",
    { post_id: 42, content: "\nTuesday" }],
  ["post id positive", { postId: "007", readPostId: "7" }, "write", "", { ...title, post_id: 7 }],
  ["another post", { readPostId: "43" }, ...unread],
  ["the same post id of another site", { readInstanceId: "other" }, ...unread],
  ["site not answered by the read", { readInstanceId: undefined }, ...unread],
  ["site answered empty", { readInstanceId: "" }, ...unread],
  ["a page asked for and read as a post", { requestedType: "page" }, "page", ""],
  ["a post asked for and read as a page", { requestedType: "post", postType: "page" }, "page", ""],
  ["another type asked for and read as a post", { requestedType: "product" }, ...unread],
  ["the read reports an error beside its fields", { error: { code: "not_found", message: "No post" } }, ...unread],
  ["the read reports an empty error", { error: { code: "", message: "" } }, ...write],
  ["missing read id", { readPostId: "" }, ...unread],
  ["instance id missing", { instanceId: undefined }, ...unread],
  ["instance id null", { instanceId: null }, ...unread],
  ["instance id empty", { instanceId: "" }, ...unread],
  ["instance id wrong type", { instanceId: 1 }, ...unread],
  ["instance id present", { instanceId: "site" }, ...write],
  ["post type missing defaults to empty", { postType: undefined }, ...write],
  ["post type null", { postType: null }, ...unread],
  ["post type empty", { postType: "" }, ...write],
  ["post type wrong type", { postType: 1 }, ...unread],
  ["post type unknown", { postType: "item" }, ...unread],
  ["post type page before other checks", { postType: "page", status: "", proposedFields: null },
    "page", ""],
  ["status missing", { status: undefined }, ...unread],
  ["status null", { status: null }, ...unread],
  ["status empty", { status: "" }, ...unread],
  ["status spaces before proposal validation", { status: "  ", proposedFields: null }, ...unread],
  ["status wrong type", { status: 1 }, ...unread],
  ["status draft", {}, ...write],
  ["status pending", { status: "pending" }, ...write],
  ["status private", { status: "private" }, ...write],
  ["status future", { status: "future" }, ...write],
  ["status of the site's own", { status: "unknown" }, ...write],
  ["status publish", { status: "publish" }, ...write],
  ["address missing", { address: undefined }, ...write],
  ["address null", { address: null }, ...write],
  ["address empty", { address: "" }, ...write],
  ["address wrong type", { address: 1 }, ...write],
  ["address present", { address: url }, ...write],
  ["title inner spacing", { title: "Open today", proposedFields: { title: "Open  today" } }, "write", "",
    { post_id: 42, title: "Open  today" }],
  ["read title outer spacing", { title: " Open today ", proposedFields: { title: "Open today" } }, ...same],
  ["read title inner spacing", { title: "Open  today", proposedFields: { title: "Open today" } }, "write", "",
    { post_id: 42, title: "Open today" }],
  ["read excerpt spacing", { excerpt: " Open ", proposedFields: { excerpt: "Open" } }, ...same],
  ["read blank content", { content: " \n ", proposedFields: { content: "" } }, ...same],
  ["empty title with changed content", { proposedFields: { ...unchanged, title: "", content: "Tuesday" } }, ...blank],
  ["empty before size", { proposedFields: { ...unchanged, title: "", content: long } }, ...blank],
  ["malformed before empty", { proposedFields: { title: "", slug: null } }, ...malformed],
  ["all changed", { proposedFields: { excerpt: " Closed  today ", content: "Tuesday", title: " New\t  hours " } },
    "write", "", { post_id: 42, title: "New\t  hours", content: "Tuesday", excerpt: "Closed  today" }],
  ["missingFields null", { missingFields: null }, ...unread],
  ["missingFields text", { missingFields: "title" }, ...unread],
  ["missingFields empty text", { missingFields: "" }, ...unread],
  ["missingFields omitted", { missingFields: undefined }, ...unread],
  ["incomplete before malformed", { missingFields: ["excerpt"], excerpt: "", proposedFields: null }, ...unread],
  ["hidden text", { missingFields: ["content", "excerpt"], content: "", excerpt: "" }, ...unread],
  ["empty post unchanged", { title: "", excerpt: "", content: "", proposedFields: {} }, ...same],
  ["proposedFields null", { proposedFields: null }, ...malformed],
  ["proposedFields a list instead of an object", { proposedFields: [] }, ...malformed],
  ["proposedFields unknown key alone", { proposedFields: { slug: null } }, ...malformed],
  ["proposedFields unknown key beside title", { proposedFields: { slug: "", title: "Times" } }, ...malformed],
  ["proposedFields empty object", { proposedFields: {} }, ...same],
  ["published post unchanged", { status: "publish", proposedFields: { title: null, content: null, excerpt: null } }, ...same],
  ["content one byte below", { proposedFields: { content: below } }, "write", "", { post_id: 42, content: below }],
  ["content at limit", { proposedFields: { content: limit } }, "write", "", { post_id: 42, content: limit }],
  ["content one byte above", { proposedFields: { content: limit + "x" } }, ...large],
  ["title changed with long content", { content: long }, ...write],
  ["instructions outside save", { instructions: long }, ...write],
  ["instance id too long", { instanceId: long }, ...large],
];

for (const field of names) {
  const other = field === "title" ? "content" : "title";
  cases.push([`missingFields includes ${field}`, {
    [field]: "", missingFields: [field], proposedFields: { ...unchanged, [other]: "Updated" },
  }, ...unread]);
  cases.push([`missingFields includes ${field} despite a filled output`, {
    missingFields: [field], proposedFields: { ...unchanged, [other]: "Updated" },
  }, ...unread]);
}

for (const field of fields) {
  const propose = value => ({ proposedFields: { ...unchanged, [field]: value } });
  const changed = value => ["write", "", { post_id: 42, [field]: value }];
  const padded = " " + post[field] + " ";
  cases.push(
    [`${field} read null`, { [field]: null }, ...unread],
    [`${field} read wrong type`, { [field]: 1 }, ...unread],
    [`${field} read empty`, { [field]: "" }, ...write],
    [`${field} unchanged`, propose(post[field]), ...same],
    [`${field} null`, propose(null), ...same],
    [`${field} key missing`, { proposedFields: Object.fromEntries(fields.filter(k => k !== field).map(k => [k, null])) }, ...same],
    [`${field} wrong type`, propose(1), ...malformed],
    [`${field} changed`, propose("Times"), ...changed("Times")],
    [`${field} literal words`, propose("Will be empty"), ...changed("Will be empty")],
    [`${field} backtick`, propose("A`B"), ...changed("A`B")],
    [`${field} outer spaces`, propose(padded), ...(field === "content" ? changed(padded) : same)],
  );
  // Nothing that draws is as empty as no sign at all.
  for (const value of ["", " ", "\t\n ", "\ufeff", "\u200b\n", "\u2800", "\u3164", "\u0085", "\u{13441}", "\u{16fe4}"]) {
    const name = `${field} proposed ${JSON.stringify(value)}`;
    cases.push([name, propose(value), ...blank]);
    for (const status of ["draft", "publish"])
      cases.push([`${name} on empty ${status}`, { [field]: "", status, ...propose(value) }, ...same]);
  }
}

function impossibleRead(input) {
  return read_page.outputs.some(({ title, type }) => type === "string" && typeof input[title] !== "string")
    || !Array.isArray(input.missingFields) || input.missingFields.some(field => input[field] !== "")
    || !["post", "", "page"].includes(input.postType);
}

for (const [name, overrides, verdict, refusal, answer] of cases) {
  const input = { ...post, missingFields: [], ...overrides };
  const note = impossibleRead(input)
    ? verdict === "refused" ? " (not possible through the read step; the check still refuses)"
      : " (not possible through the read step)" : "";
  test(`${name}${note} - ${verdict}`, () => {
    const { sources, text } = prepare(input);
    const result = run(text);
    assert.equal(result.status, 0, result.stderr);
    const checked = JSON.parse(result.stdout);
    sources.write_check = outputs("write_check", checked);
    const branch = inputs("write_branch", sources);
    assert.equal(branch.verdict, verdict);
    assert.equal(checked.refusal, refusal);
    const target = next(branch.verdict);
    assert.equal(target, { write: "file_page", page: "refuse_page", refused: "refuse_proposal", no_change: "emit_no_change" }[verdict]);
    assert.equal(target === "file_page", typeof answer === "object");
    const values = inputs("edit", sources);
    if (!answer) {
      assert.equal(values.argsJson, "");
      assert.deepEqual(checked.pages, []);
      assert.deepEqual(checked.changes, []);
      assert.equal(checked.proposalId, "");
      return;
    }
    assert.equal(values.instanceId, input.instanceId);
    assert.deepEqual(JSON.parse(values.argsJson), answer);
    assert.deepEqual(checked.changes, fields.filter(k => Object.hasOwn(answer, k))
      .map(field => ({ field, before: input[field], after: answer[field] })));
    assert.equal(checked.proposalId, `wp-${input.postId}-xxxxxxxx`);
    assert.equal(checked.pages.length, 1);
    const page = JSON.parse(checked.pages[0].content);
    assert.equal(page.page.address, input.address === url ? url : null);
    // The filed page holds exactly what the saving step hands to the site.
    const { agent_run_id, ...call } = values;
    assert.deepEqual(page.cinatraCall, call);
    // The review names the page as it will be: a changed title is the new one.
    assert.equal(checked.pages[0].title, answer.title ?? (input.title || input.postId));
    assert.deepEqual([...new Set(page.excerpts.map(e => e.region))], checked.changes.map(c => c.field));
  });
}

test("a text or a proposal that no step hands over has no default, so it is never taken as empty", () => {
  for (const name of [...fields, "proposedFields"]) {
    const input = write_check_wrap.inputs.find(o => o.title === name);
    assert.ok(input);
    assert.ok(!Object.hasOwn(input, "default"), name);
    assert.throws(() => prepare({ ...post, missingFields: [], [name]: undefined }));
  }
  for (const name of [...names, "missingFields"])
    assert.ok(!Object.hasOwn(read_page.outputs.find(o => o.title === name), "default"), name);
});

test("the byte count includes every input edge into edit", () => {
  const inspect = programs.verdict.replace('verdict:"write"', "verdict:$edit");
  const { sources, text } = prepare({ ...post, missingFields: [], proposedFields: { content: limit } });
  const result = run(text, `{payload: (\n${inspect}\n), checked: (\n${query}\n)}`);
  assert.equal(result.status, 0, result.stderr);
  const { payload, checked } = JSON.parse(result.stdout);
  sources.write_check = outputs("write_check", checked);
  assert.equal(next(inputs("write_branch", sources).verdict), "file_page");
  assert.deepEqual(payload, inputs("edit", sources));
  assert.deepEqual(payload, { ...counted, argsJson: JSON.stringify({ post_id: 42, content: limit }) });
  // The whole release record at the border, with the filed post's ids as the filing step answers them.
  const filed = { artifactId: "3f2b1c9a-7d4e-4b8a-9c11-5a6f0e2d8b73",
    representationRevisionId: "9a1e4d52-0c6b-4f3a-8e27-1b5d9c7a2f60", deduped: false };
  sources.file_page = { artifacts: [filed] };
  const released = inputs("edit", sources);
  assert.deepEqual(released, { ...payload, changedPost: [filed] });
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) === 65536 - 512);
  assert.ok(Buffer.byteLength(JSON.stringify(released)) <= 65536);
});

test("non-JSON text gives no output and defaults to refusal with a sentence", () => {
  const result = run("not JSON");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const defaults = Object.fromEntries(write_check.outputs.map(o => [o.title, o.default]));
  assert.deepEqual(defaults, { verdict: "", refusal: invalid, argsJson: "", instanceId: "", pages: [], changes: [], proposalId: "" });
  assert.equal(next(defaults.verdict), "refuse_proposal");
  assert.equal(next("unknown"), "refuse_proposal");
});

test("the filed words come from the save arguments even if the model describes a different change", () => {
  const proposedFields = {
    title: "  New   hours  ", content: "<p>Open <b>Monday</b> &amp; Friday</p>", excerpt: "  Come  in  ",
  };
  const pageForm = { excerpts: fields.map(region => ({ region, proposed: "Closed" })) };
  const { sources, text } = prepare({
    ...post, proposedFields, pageForm, missingFields: [], cinatra_run_id: "A-b.12-CD3456",
  });
  assert.doesNotMatch(text, /Closed/);
  const result = run(text);
  assert.equal(result.status, 0, result.stderr);
  sources.write_check = outputs("write_check", JSON.parse(result.stdout));
  assert.equal(sources.write_check.proposalId, "wp-42-ab12cd34");
  const args = JSON.parse(inputs("edit", sources).argsJson);
  assert.deepEqual(args, { post_id: 42, title: "New   hours", content: proposedFields.content, excerpt: "Come  in" });
  const { pages } = inputs("file_page", sources);
  assert.equal(pages.length, 1);
  const form = JSON.parse(pages[0].content);
  // The rows hold the saved text as written; a run of spaces is shown as signs.
  const shown = { title: "New ␣␣␣ hours", content: args.content, excerpt: "Come ␣␣ in" };
  assert.deepEqual(form.excerpts, fields.map(region => ({
    region, position: 0, kind: region === "title" ? "heading" : "paragraph",
    level: region === "title" ? 1 : null, published: post[region], proposed: shown[region],
  })));
});
