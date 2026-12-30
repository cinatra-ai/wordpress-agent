import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
  ["post id missing", { postId: undefined, readPostId: undefined }, ...unread],
  ["post id null", { postId: null, readPostId: null }, ...unread],
  ["post id empty", { postId: "", readPostId: "" }, ...unread],
  ["post id wrong type", { postId: 42, readPostId: 42 }, ...unread],
  ["post id zero", { postId: "000", readPostId: "000" }, ...unread],
  ["post id with a suffix", { postId: "42a", readPostId: "42a" }, ...unread],
  ["post id with a line break before", { postId: "\n42", readPostId: "\n42" }, ...unread],
  ["post id with a line break after", { postId: "42\n", readPostId: "42\n" }, ...unread],
  ["post id after another line", { postId: "invalid\n42", readPostId: "invalid\n42" }, ...unread],
  ["post id before another line", { postId: "42\ninvalid", readPostId: "42\ninvalid" }, ...unread],
  ["status with only a line break", { status: "\n" }, ...unread],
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
  ["the read reports a message without a code", { error: { message: "Permission denied" } }, ...unread],
  ["the read reports a reason in another member", { error: { code: "", message: "", detail: "denied" } }, ...unread],
  ["missing read id", { readPostId: "" }, ...unread],
  ["instance id missing", { instanceId: undefined, readInstanceId: undefined }, ...unread],
  ["instance id null", { instanceId: null, readInstanceId: null }, ...unread],
  ["instance id empty", { instanceId: "", readInstanceId: "" }, ...unread],
  ["instance id wrong type", { instanceId: 1, readInstanceId: 1 }, ...unread],
  ["instance id present", { instanceId: "site", readInstanceId: "site" }, ...write],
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
  ["read title inner spacing", { title: "Open  today", proposedFields: { title: "Open today" } }, "write", "",
    { post_id: 42, title: "Open today" }],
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
  ["instance id too long", { instanceId: long, readInstanceId: long }, ...large],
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

// A private-use sign is drawn by the site's own icon font: it is content.
for (const field of fields) {
  for (const value of ["\uf015", "\u{f0000}"]) {
    const answer = { post_id: 42, [field]: value };
    const proposedFields = { ...unchanged, [field]: value };
    cases.push([`${field} proposed ${JSON.stringify(value)}`, { proposedFields }, "write", "", answer]);
    cases.push([`${field} proposed ${JSON.stringify(value)} on empty`, { [field]: "", proposedFields }, "write", "", answer]);
    cases.push([`${field} ${JSON.stringify(value)} emptied`,
      { [field]: value, proposedFields: { ...unchanged, [field]: "" } }, ...blank]);
  }
}

// The one set of white space of the check and the card, sign by sign.
const WHITE_SPACE = [..."\t\n\u000b\f\r \u00a0\u1680", ...Array.from({ length: 11 }, (_, i) => String.fromCodePoint(0x2000 + i)),
  ..."\u2028\u2029\u202f\u205f\u3000\ufeff"];

test("every program of the check states one set of white space, and no other set trims", () => {
  const programsOfCheck = Object.values(programs);
  assert.equal(new Set(programsOfCheck.map(p => p.match(/^def ws: .*$/m)[0])).size, 1);
  for (const program of programsOfCheck) assert.doesNotMatch(program, /\\\\s[+*?|)]/);
});

test("every sign of the set is white space at the start, at the end and alone, in title and excerpt", () => {
  const rows = [];
  for (const field of ["title", "excerpt"]) {
    for (const sign of WHITE_SPACE) {
      for (const [where, put] of [["start", w => sign + w], ["end", w => w + sign]]) {
        rows.push([`${field} ${where} same`, { [field]: put(post[field]) }, {}, "no_change", ""]);
        rows.push([`${field} ${where} read`, { [field]: post[field] }, { [field]: put(post[field]) }, "no_change", ""]);
        rows.push([`${field} ${where} changed`, { [field]: put("Times") }, {}, "write", { post_id: 42, [field]: "Times" }]);
      }
      rows.push([`${field} alone`, { [field]: sign }, {}, "refused", ""]);
    }
  }
  assert.equal(WHITE_SPACE.length, 25);
  // One jq run for all rows: each row is the text the check gets.
  const texts = rows.map(([, proposal, read]) =>
    prepare({ ...post, ...read, missingFields: [], proposedFields: { ...unchanged, ...proposal } }).text);
  const all = `map(fromjson | {verdict: (\n${programs.verdict}\n), argsJson: (\n${programs.argsJson}\n)})`;
  const result = run(JSON.stringify(texts), all);
  assert.equal(result.status, 0, result.stderr);
  const got = JSON.parse(result.stdout);
  assert.equal(got.length, rows.length);
  for (const [index, [name, proposal, , verdict, args]] of rows.entries()) {
    const label = `${name} ${JSON.stringify(proposal)} row ${index}`;
    assert.equal(got[index].verdict, verdict, label);
    assert.deepEqual(got[index].argsJson && JSON.parse(got[index].argsJson), args, label);
  }
});

// Every field the check reads, cell by cell: what it decides when the field is missing, null, empty, of a wrong
// type, or white space only. A field that stands beside contradicting fields is in the cases above. A missing field
// takes the default its input declares, as in the flow. `error.code` and `error.message` stand for the read's error
// object with that one member.
const OK = write.slice(0, 2);
const all5 = outcome => [outcome, outcome, outcome, outcome, outcome];
const wrong = [1, false, [], {}];
const CELLS = [
  // field, wrong types, then: missing, null, empty, wrong type, white space
  ["postId", wrong, all5(unread)],
  ["instanceId", wrong, all5(unread)],
  ["cinatra_run_id", wrong, all5(unread)],
  // Both sides of a compared pair alike, so that the compare cannot be what refuses.
  ["postId+readPostId", wrong, all5(unread)],
  ["instanceId+readInstanceId", wrong, all5(unread)],
  ["requestedType", wrong, [OK, OK, OK, unread, unread]],
  ["readPostId", wrong, all5(unread)],
  ["readInstanceId", wrong, all5(unread)],
  ["postType", wrong, [OK, unread, OK, unread, unread]],
  ["title", wrong, [unread, unread, OK, unread, OK]],
  ["content", wrong, [unread, unread, OK, unread, OK]],
  ["excerpt", wrong, [unread, unread, OK, unread, OK]],
  ["status", wrong, all5(unread)],
  ["address", wrong, all5(OK)],
  ["missingFields", [1, false, {}], all5(unread)],
  ["readError", [1, false, [], "x"], [OK, OK, unread, unread, unread]],
  ["error.code", wrong, [OK, OK, OK, unread, unread]],
  ["error.message", wrong, [OK, OK, OK, unread, unread]],
  ["proposedFields", [1, false, [], "x"], all5(malformed)],
  ["proposed.title", wrong, [same, same, blank, malformed, blank]],
  ["proposed.content", wrong, [same, same, blank, malformed, blank]],
  ["proposed.excerpt", wrong, [same, same, blank, malformed, blank]],
];

test("every field the check reads, in every cell of the table", () => {
  const good = JSON.parse(prepare({ ...post, missingFields: [], proposedFields: { ...unchanged, title: "Times" } }).text);
  const defaults = Object.fromEntries(write_check_wrap.inputs
    .filter(o => Object.hasOwn(o, "default")).map(o => [o.title, o.default]));
  const rows = [];
  for (const [field, wrongTypes, expected] of CELLS) {
    const [owner, member] = field.includes(".") ? field.split(".") : [undefined, field];
    const values = [[undefined], [null], [""], wrongTypes, [" \t\ufeff "]];
    for (const [cell, options] of values.entries()) {
      for (const value of options) {
        const input = structuredClone(good);
        if (owner === "error") input.readError = value === undefined ? {} : { [member]: value };
        else if (owner === "proposed") {
          // Another field changes nothing here, so the cell alone decides.
          input.proposedFields = { ...unchanged, [member]: value };
          if (value === undefined) delete input.proposedFields[member];
        } else for (const name of member.split("+")) {
          if (value !== undefined) input[name] = value;
          else if (Object.hasOwn(defaults, name)) input[name] = defaults[name];
          else delete input[name];
        }
        rows.push([`${field} ${["missing", "null", "empty", "wrong type", "white space"][cell]} ${JSON.stringify(value)}`,
          JSON.stringify(input), expected[cell]]);
      }
    }
  }
  const decide = `map(fromjson | {verdict: (\n${programs.verdict}\n), refusal: (\n${programs.refusal}\n)})`;
  const result = run(JSON.stringify(rows.map(([, text]) => text)), decide);
  assert.equal(result.status, 0, result.stderr);
  const got = JSON.parse(result.stdout);
  assert.equal(got.length, rows.length);
  assert.deepEqual(got.map((answer, i) => [rows[i][0], answer.verdict, answer.refusal]),
    rows.map(([name, , [verdict, refusal]]) => [name, verdict, refusal]));
});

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
    assert.equal(checked.proposalId, `wp-${input.postId}-${id}`);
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

test("a text or a proposal that the compose step or the read step hands over has no default", () => {
  for (const name of [...fields, "proposedFields"]) {
    const input = write_check_wrap.inputs.find(o => o.title === name);
    assert.ok(input);
    assert.ok(!Object.hasOwn(input, "default"), name);
  }
  for (const name of [...names, "missingFields"])
    assert.ok(!Object.hasOwn(read_page.outputs.find(o => o.title === name), "default"), name);
});

// The keywords the proposal schema uses, and no other: a schema with another keyword fails here first.
function fits(schema, value) {
  const { type, properties, required = [], additionalProperties, ...rest } = schema;
  assert.deepEqual(rest, {});
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (![type].flat().includes(kind)) return false;
  if (kind !== "object") return true;
  return required.every(key => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, member]) => Object.hasOwn(properties, key)
      ? fits(properties[key], member) : additionalProperties !== false);
}

test("the declared proposal schema takes what the check takes and refuses what it calls malformed", () => {
  const schemaOf = (list) => list.find(o => o.title === "proposedFields").json_schema;
  const schema = schemaOf(parts.compose_change.outputs);
  assert.deepEqual(schemaOf(write_check_wrap.inputs), schema);
  const declared = { type: "object", ...schema };
  assert.ok(fits(declared, { title: "Times" }), "a proposal with a title only");
  let taken = 0, refused = 0;
  for (const [name, change, verdict, reason] of cases) {
    const { proposedFields } = { ...post, ...change };
    if (verdict === "write" || verdict === "no_change") {
      assert.ok(fits(declared, proposedFields), name); taken++;
    } else if (reason === invalid) {
      assert.ok(!fits(declared, proposedFields), name); refused++;
    }
  }
  assert.ok(taken > 0 && refused > 0);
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

test("a published post with only its content changed sends the id and the content, and no status", () => {
  const { sources, text } = prepare({ ...post, status: "publish", missingFields: [],
    proposedFields: { content: "Tuesday" } });
  const result = run(text);
  assert.equal(result.status, 0, result.stderr);
  sources.write_check = outputs("write_check", JSON.parse(result.stdout));
  assert.equal(next(inputs("write_branch", sources).verdict), "file_page");
  assert.deepEqual(JSON.parse(inputs("edit", sources).argsJson), { post_id: 42, content: "Tuesday" });
  // The write step sends that text as it is and adds no argument of its own.
  assert.deepEqual(flow.$referenced_components.edit.data.input,
    { instanceId: "{{ instanceId }}", toolName: "ewpa/update-post", argsJson: "{{ argsJson }}" });
});

test("non-JSON text gives no output and the declared defaults lead to the refusal", () => {
  const result = run("not JSON");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  const defaults = Object.fromEntries(write_check.outputs.map(o => [o.title, o.default]));
  assert.deepEqual(defaults, { verdict: "", refusal: invalid, argsJson: "", instanceId: "", pages: [], changes: [], proposalId: "" });
  assert.equal(next(defaults.verdict), "refuse_proposal");
  assert.equal(next("unknown"), "refuse_proposal");
});

// The check step and its branch in the real runtime, on one text. The two steps, their branch mapping and the
// edges between them are taken from cinatra/oas.json as they stand. Every branch target becomes an end step of
// the same name, so the answer says which step the flow would have run next. The program stands here as text:
// an agent ships no program file.
const extractStep = String.raw`
import json
import sys
from pathlib import Path

from wayflowcore.agentspec import AgentSpecLoader
from wayflowcore.executors.executionstatus import FinishedStatus

doc = json.loads(Path(sys.argv[1]).read_text())
parts = doc["$referenced_components"]


def ref(name):
    return {"$component_ref": name}


def source(node, title):
    return next(
        edge for edge in doc["data_flow_connections"]
        if edge["destination_node"]["$component_ref"] == node and edge["destination_input"] == title
    )


targets = {
    edge["from_branch"]: edge["to_node"]["$component_ref"]
    for edge in doc["control_flow_connections"]
    if edge["from_node"]["$component_ref"] == "write_branch"
}
refusal = next(i for i in parts["refuse_proposal"]["inputs"] if i["title"] == "refusal")
text = next(i for i in parts["write_check"]["inputs"] if i["title"] == "text")
assert source("refuse_proposal", "refusal")["source_node"] == ref("write_check")

components = {
    "start": {**parts["start"], "inputs": [text]},
    "write_check": parts["write_check"],
    "write_branch": parts["write_branch"],
}
for name in set(targets.values()):
    components[name] = {
        "component_type": "EndNode", "id": name, "name": name, "branch_name": name,
        "inputs": [refusal], "outputs": [refusal],
    }


def control(source_node, target, branch=None):
    edge = {
        "component_type": "ControlFlowEdge", "id": f"{source_node}-{branch or target}",
        "name": f"{source_node}-{branch or target}",
        "from_node": ref(source_node), "to_node": ref(target),
    }
    return {**edge, "from_branch": branch} if branch else edge


def data(source_node, output, target, input_title):
    name = f"{source_node}-{output}-{target}"
    return {
        "component_type": "DataFlowEdge", "id": name, "name": name,
        "source_node": ref(source_node), "source_output": output,
        "destination_node": ref(target), "destination_input": input_title,
    }


branch_input = parts["write_branch"]["inputs"][0]["title"]
flow = {
    "component_type": "Flow", "id": "check", "name": "check", "agentspec_version": doc["agentspec_version"],
    "start_node": ref("start"), "nodes": [ref(name) for name in components],
    "inputs": [text], "outputs": [refusal],
    "control_flow_connections": [control("start", "write_check"), control("write_check", "write_branch")]
    + [control("write_branch", target, branch) for branch, target in targets.items()],
    "data_flow_connections": [
        data("start", "text", "write_check", "text"),
        data("write_check", source("write_branch", branch_input)["source_output"], "write_branch", branch_input),
    ]
    + [data("write_check", "refusal", name, "refusal") for name in set(targets.values())],
    "$referenced_components": components,
}

loaded = AgentSpecLoader().load_json(json.dumps(flow))
status = loaded.start_conversation(inputs={"text": sys.stdin.read()}).execute()
assert isinstance(status, FinishedStatus), status
print(json.dumps({"next": status.complete_step_name, "refusal": status.output_values["refusal"]}))
`;

const python = process.env.WAYFLOW_PYTHON || "python3";
const runtime = spawnSync(python, ["-c", "import wayflowcore, pyagentspec"]).status === 0;

test("in the real runtime a failed extraction reaches the refusal",
  { skip: !runtime && "wayflowcore is not installed here" }, () => {
    const oas = fileURLToPath(new URL("../cinatra/oas.json", import.meta.url));
    const step = input => {
      const result = spawnSync(python, ["-B", "-c", extractStep, oas], { input, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim().split("\n").at(-1));
    };
    assert.deepEqual(step("not JSON"), { next: "refuse_proposal", refusal: invalid });
    // The same steps with a text that reads: another way is taken.
    assert.deepEqual(step('{"postType":"page"}'), { next: "refuse_page", refusal: "" });
  });

// The flow from its start to the branch on the verdict in the real runtime. A local server answers the two model
// steps; every branch target becomes an end step that carries the refusal.
const startSteps = String.raw`
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from wayflowcore.agentspec import AgentSpecLoader

doc = json.loads(Path(sys.argv[1]).read_text())
given = json.loads(sys.stdin.read())
parts = doc["$referenced_components"]
answers = {}


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        answer = json.dumps(answers["compose_change" if body["user"].startswith("Compose") else "read_page"])
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(answer.encode())

    def log_message(self, *args):
        pass


server = HTTPServer(("localhost", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()


def ref(name):
    return {"$component_ref": name}


def of(edge, end):
    return edge[end]["$component_ref"]


kept = [
    "start", "id_check_wrap", "id_check", "id_branch", "read_page",
    "compose_change", "write_check_wrap", "write_check", "write_branch",
]
control = [e for e in doc["control_flow_connections"] if of(e, "from_node") in kept]
ends = {of(e, "to_node") for e in control} - set(kept)
refusal = {"title": "refusal", "type": "string", "default": ""}
components = {name: parts[name] for name in kept}
for name in ends:
    components[name] = {
        "component_type": "EndNode", "id": name, "name": name, "branch_name": name,
        "inputs": [refusal], "outputs": [refusal],
    }
data = [
    e for e in doc["data_flow_connections"]
    if of(e, "source_node") in kept and of(e, "destination_node") in kept
] + [
    {
        "component_type": "DataFlowEdge", "id": f"refusal-{name}", "name": f"refusal-{name}",
        "source_node": ref("write_check"), "source_output": "refusal",
        "destination_node": ref(name), "destination_input": "refusal",
    }
    for name in ends
]
flow = {
    "component_type": "Flow", "id": "start-check", "name": "start-check",
    "agentspec_version": doc["agentspec_version"],
    "start_node": ref("start"), "nodes": [ref(name) for name in components],
    "inputs": parts["start"]["inputs"], "outputs": [refusal],
    "control_flow_connections": control, "data_flow_connections": data,
    "$referenced_components": components,
}
text = json.dumps(flow).replace("{{CINATRA_BASE_URL}}", f"http://localhost:{server.server_port}")
loaded = AgentSpecLoader().load_json(text)
results = []
for case in given["cases"]:
    answers.update(case)
    status = loaded.start_conversation(inputs=given["start"]).execute()
    results.append({"next": status.complete_step_name, "refusal": status.output_values["refusal"]})
server.shutdown()
print(json.dumps(results))
`;

test("in the real runtime, from the start of the flow, an output that a model step leaves out is refused",
  { skip: !runtime && "wayflowcore is not installed here" }, () => {
    const oas = fileURLToPath(new URL("../cinatra/oas.json", import.meta.url));
    const start = { instanceId: "wp", postId: "42", instructions: "Update", cinatra_run_id: id, postType: "", postStatus: "" };
    const read = Object.fromEntries(read_page.outputs.map(({ title }) => [title, { ...post, missingFields: [], error: {} }[title]]));
    const compose = { proposedFields: { title: "Times" } };
    const without = (answer, name) => Object.fromEntries(Object.entries(answer).filter(([key]) => key !== name));
    const left = [...names, "missingFields"];
    const cases = [
      { read_page: read, compose_change: compose },
      ...left.map(name => ({ read_page: without(read, name), compose_change: compose })),
      { read_page: read, compose_change: {} },
    ];
    const result = spawnSync(python, ["-B", "-W", "ignore", "-c", startSteps, oas],
      { input: JSON.stringify({ start, cases }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const [complete, ...short] = JSON.parse(result.stdout.trim().split("\n").at(-1));
    assert.deepEqual(complete, { next: "file_page", refusal: "" });
    const refused = reason => ({ next: "refuse_proposal", refusal: reason });
    assert.deepEqual(short, [...left.map(() => refused(unread[1])), refused(invalid)]);
  });

test("the run id has no default and stands whole in the proposal id", () => {
  const declared = [flow, ...Object.values(parts)].flatMap(node => node.inputs ?? [])
    .filter(o => o.title === "cinatra_run_id");
  assert.ok(declared.length > 1);
  for (const input of declared) assert.ok(!Object.hasOwn(input, "default"));
  const proposalId = cinatra_run_id => {
    const { text } = prepare({ ...post, missingFields: [], cinatra_run_id });
    return JSON.parse(run(text).stdout).proposalId;
  };
  const runs = ["3f2b1c9a-7d4e-4b8a-9c11-5a6f0e2d8b73", "3f2b1c9a-0c6b-4f3a-8e27-1b5d9c7a2f60", "a-b", "ab", "AB"];
  assert.deepEqual(runs.map(proposalId), runs.map(id => `wp-42-${id}`));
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
  assert.equal(sources.write_check.proposalId, "wp-42-A-b.12-CD3456");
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
