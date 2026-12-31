/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = path.resolve(__dirname, "../../..");
const yaml = readFileSync(path.join(root, "common/config/azure-pipelines/jobs/fast-ci.yaml"), "utf8");
const check = yaml.split("  - job: CheckLinkedPR")[1].split("      - bash: |")[1].split("        displayName:")[0];
const version = require("../../../core/backend/package.json").dependencies["@bentley/imodeljs-native"];
const publicLink = "imodel-native: https://github.com/iTwin/imodel-native/pull/1756";
const internalLink = "imodel-native-internal: https://github.com/iTwin/imodel-native-internal/pull/123";
const both = `${publicLink}\r\n${internalLink}\r\n`;

function run(body, releases = "", published = version, reason = "PullRequest") {
  const stubs = `
    gh() {
      if [[ $1 == pr ]]; then
        jq -n --arg body "$BODY" '{body:$body,createdAt:"2026-12-01T00:00:00Z"}'
      else
        echo "$RELEASES"
      fi
    }
    npm() { echo "$PUBLISHED"; }
  `;
  const result = spawnSync("bash", ["-c", stubs + check], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, BUILD_REASON: reason, PR_NUMBER: "10076", BODY: body, RELEASES: releases, PUBLISHED: published },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  return result;
}

test("unlinked PRs and non-PR builds keep ordinary status handling", () => {
  for (const result of [run("ordinary PR"), run(both, "", "", "IndividualCI")]) {
    assert.equal(result.status, 0);
    assert.match(result.stdout, /POST_STATUS;isoutput=true\]true/);
  }
});

test("incidental native URLs do not declare dependencies or interfere with an official link", () => {
  const references = [
    `See ${publicLink}`,
    "imodel-native: https://github.com/iTwin/imodel-native/issues/42",
    "imodel-native-internal: https://github.com/iTwin/imodel-native-internal/pull/456 (background only)",
  ].join("\n");
  const ordinary = run(references);
  assert.equal(ordinary.status, 0);
  assert.match(ordinary.stdout, /POST_STATUS;isoutput=true\]true/);

  const linked = run(`${references}\n${internalLink}`);
  assert.equal(linked.status, 1);
  assert.match(linked.stdout, /Waiting for .*imodel-native-internal\/pull\/123/);
  assert.doesNotMatch(linked.stdout, /1756|456|issues\/42/);
});

test("an unrelated release fails immediately and identifies every outstanding native PR", () => {
  const result = run(both, `${version} [itwinjsPR:100760]`);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /##\[error\]Waiting for the native addon/);
  for (const link of [publicLink, internalLink])
    assert.ok(result.stdout.includes(link.split(" ")[1]));
  assert.ok(result.stdout.includes(version));
  assert.match(result.stdout, /automatically trigger a new CI run/);
});

test("the published linked version and later versions containing it allow CI without taking status ownership", () => {
  for (const result of [run(internalLink, `${version} [itwinjsPR:10076]`), run(publicLink, `${version}\n5.17.25 [itwinjsPR:10076]`)]) {
    assert.equal(result.status, 0);
    assert.match(result.stdout, /POST_STATUS;isoutput=true\]false/);
  }
});

test("a tag without a published package is insufficient", () => {
  const result = run(publicLink, `${version} [itwinjsPR:10076]`, "");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Could not verify publication/);
});
