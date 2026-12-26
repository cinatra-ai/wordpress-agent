import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const parts = flow.$referenced_components;

const READ_TOOL = "wordpress_site_tool_call";
const WRITE_TOOL = "wordpress_site_tool_write";

test("only the write tool calls the update ability", () => {
  assert.equal(parts.edit.data.tool, WRITE_TOOL);
  assert.equal(parts.edit.data.input.toolName, "ewpa/update-post");
  for (const node of Object.values(parts)) {
    if (node !== parts.edit) assert.doesNotMatch(JSON.stringify(node), /ewpa\/update-post/);
    assert.doesNotMatch(JSON.stringify(node), /ewpa\/create-post/);
  }
});

test("W4: the read step stays read-only and never names the write tool", () => {
  const read = parts.read_page.data.system;
  assert.ok(read.includes(READ_TOOL), "the read step reads through the read tool");
  assert.equal(read.includes(WRITE_TOOL), false, "the read step never names the write tool");
});

test("W5: the package consumes both site tools", () => {
  assert.deepEqual(
    pkg.cinatra.consumes.map((entry) => [entry.primitive, entry.requirement]),
    [
      [READ_TOOL, "required"],
      [WRITE_TOOL, "required"],
    ],
  );
});

test("W6: AGENTS.md names the write tool where it describes the write path", () => {
  const doc = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  const docSection = (from) => doc.split(from)[1]?.split("\n## ")[0] ?? "";
  const gap = docSection("## KNOWN GAP");
  const role = docSection("## Agent role");
  assert.ok(gap.length > 0 && role.length > 0, "the known-gap and role sections exist");
  // The release gate (item 2) is about a write: it must name the write tool,
  // and no sentence of AGENTS.md may send a write through the read tool.
  const gateItem = gap.split("\n").find((line) => line.startsWith("2. ")) ?? "";
  assert.ok(gateItem.includes(WRITE_TOOL), "the review-before-publish gate item names the write tool");
  assert.doesNotMatch(doc, /writes?\b[^.\n]{0,60}through `wordpress_site_tool_call`/, "no write goes through the read tool");
  // The allowlist item (3) must admit both primitives, not only the read tool.
  const allowItem = gap.split("\n").find((line) => line.startsWith("3. ")) ?? "";
  assert.ok(allowItem.includes(READ_TOOL) && allowItem.includes(WRITE_TOOL), "the allowlist item names both tools");
  assert.ok(role.includes(READ_TOOL) && role.includes(WRITE_TOOL), "the role text names both tools");
});
