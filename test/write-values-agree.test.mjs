import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const parts = flow.$referenced_components;
const { read_page, write_check_wrap, write_check, write_branch, edit } = parts;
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
    const value = sources[edge.source_node.$component_ref][edge.source_output];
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
    start: { instructions: input.instructions, cinatra_run_id: id },
    read_page: outputs("read_page", input),
    compose_change: outputs("compose_change", { proposedFields: input.proposedFields }),
    file_page: { artifactId: id, representationRevisionId: id },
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
const counted = { ...post, statusShown: "Draft", excerpt: "", artifactId: id, representationRevisionId: id,
  agent_run_id: id, proposedFields: [{ field: "content", value: "" }] };
const room = 65536 - Buffer.byteLength(JSON.stringify(counted));
const limit = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
const below = limit.slice(1) + "x";
const long = "x".repeat(70000);
const url = "https://example.org/";
const offline = "Draft. The post goes offline until it is published again.";
const heading = [["Hours"], ["Draft"]];
const card = [...heading, ["title", "Times"]];
const send = "Send each record's `value` unchanged as the argument named by `field`.";
const stop = "If the check refuses the change, make no write.";
const invalid = "The proposed change names a field twice or a field that cannot be changed, so nothing was saved.";
const unread = ["refused", "The post could not be read, so no edit can be saved.", [], "refuses", stop];
const malformed = ["refused", invalid, [], "refuses", stop];
const blank = ["refused", "A field cannot be emptied by this agent, so nothing was saved.", [], "refuses", stop];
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
  ["post id with a line break before", { postId: "\n42" }, ...unread],
  ["post id with a line break after", { postId: "42\n" }, ...unread],
  ["post id after another line", { postId: "invalid\n42" }, ...unread],
  ["post id before another line", { postId: "42\ninvalid" }, ...unread],
  ["status with only a line break", { status: "\n" }, ...unread],
  ["title with a line break outside", { proposedFields: { ...unchanged, title: "\nHours\n" } }, ...same],
  ["excerpt with a line break outside", { proposedFields: { ...unchanged, excerpt: "\nOpen\n" } }, ...same],
  ["content with a blank first line", { proposedFields: { ...unchanged, content: "\nTuesday" } }, "write", "",
    [...heading, ["content", "\nTuesday"]], { post_id: 42, content: "\nTuesday" }, send],
  ["post id positive", { postId: "007" }, "write", "", card, { ...title, post_id: 7 }, send],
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
  ["title spacing", { title: "Open today", proposedFields: { title: "Open  today" } }, ...same],
  ["read title spacing", { title: " Open  today ", proposedFields: { title: "Open today" } }, ...same],
  ["read excerpt spacing", { excerpt: " Open ", proposedFields: { excerpt: "Open" } }, ...same],
  ["read blank content", { content: " \n ", proposedFields: { content: "" } }, ...same],
  ["empty title with changed content", { proposedFields: { ...unchanged, title: "", content: "Tuesday" } }, ...blank],
  ["empty before size", { proposedFields: { ...unchanged, title: "", content: long } }, ...blank],
  ["malformed before empty", { proposedFields: { title: "", slug: null } }, ...malformed],
  ["all changed", { proposedFields: { excerpt: " Closed  today ", content: "Tuesday", title: " New\t  hours " } },
    "write", "", [...heading, ["title", "New hours"], ["content", "Tuesday"], ["excerpt", "Closed  today"]],
    { post_id: 42, title: "New hours", content: "Tuesday", excerpt: "Closed  today" }, send],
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
  ["content one byte below", { proposedFields: { content: below } }, "write", "", [...heading, ["content", below]], { post_id: 42, content: below }, send],
  ["content at limit", { proposedFields: { content: limit } }, "write", "", [...heading, ["content", limit]], { post_id: 42, content: limit }, send],
  ["content one byte above", { proposedFields: { content: limit + "x" } }, ...large],
  ["title changed with long content", { content: long }, ...write],
  ["instructions too long", { instructions: long }, ...large],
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
  const changed = value => ["write", "", [...heading, [field, value]], { post_id: 42, [field]: value }, send];
  const padded = " " + post[field] + " ";
  cases.push(
    [`${field} read null`, { [field]: null }, ...unread],
    [`${field} read wrong type`, { [field]: 1 }, ...unread],
    [`${field} read empty`, { [field]: "" }, "write", "", field === "title" ? card.slice(1) : card, title, send],
    [`${field} unchanged`, propose(post[field]), ...same],
    [`${field} null`, propose(null), ...same],
    [`${field} key missing`, { proposedFields: Object.fromEntries(fields.filter(k => k !== field).map(k => [k, null])) }, ...same],
    [`${field} wrong type`, propose(1), ...malformed],
    [`${field} changed`, propose("Times"), ...changed("Times")],
    [`${field} literal words`, propose("Will be empty"), ...changed("Will be empty")],
    [`${field} backtick`, propose("A`B"), ...changed("A`B")],
    [`${field} outer spaces`, propose(padded), ...(field === "content" ? changed(padded) : same)],
  );
  for (const value of ["", " ", "\t\n "]) {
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

for (const [name, overrides, verdict, refusal, rows, answer, sentence] of cases) {
  const input = { ...post, missingFields: [], ...overrides };
  const note = impossibleRead(input)
    ? verdict === "refused" ? " (not possible through the read step; the check still refuses)"
      : " (not possible through the read step)" : "";
  const scope = verdict === "write" ? "proves the records and the instructions, not what the model sends" : verdict;
  test(`${name}${note} - ${scope}`, () => {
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
    assert.ok(edit.data.system.includes(sentence), sentence);

    const values = inputs("edit", sources);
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
    assert.ok(edit.data.system.includes(send));
    assert.ok(edit.data.system.includes("Omit a field without a record."));
    assert.ok(edit.data.system.includes("Never pass an empty string for `content`, `excerpt` or `title`."));
    assert.deepEqual(values.proposedFields, fields.filter(k => Object.hasOwn(answer, k))
      .map(field => ({ field, value: answer[field] })));
    const args = { post_id: Number(values.postId), ...Object.fromEntries(
      values.proposedFields.map(r => [r.field, r.value])) };
    if (values.status === "publish") args.status = "draft";
    assert.deepEqual(args, answer);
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
  assert.deepEqual(payload, { ...counted, proposedFields: [{ field: "content", value: limit }] });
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
