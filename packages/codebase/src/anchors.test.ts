import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAnchorChecker } from "./anchors.js";

const QUOTE = "const limit = 50;";
const checker = new FileAnchorChecker();

function setup(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-anchors-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, "main");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  mkdirSync(join(main, "src"), { recursive: true });
  writeFileSync(join(main, "src", "a.ts"), `${QUOTE}\n`);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, main, git, file: join(main, "src", "a.ts") };
}

test("anchors are stored relative to the repository root, even from a subdirectory", async (t) => {
  const { main } = setup(t);
  assert.deepEqual(await checker.verify(join(main, "src"), [{ path: "a.ts", quote: "const  limit =\n 50;" }]), {
    anchors: [{ repository: main, path: "src/a.ts", quote: QUOTE }],
    unconfirmed: [],
  });
});

test("quotes that are absent, outside the repository or behind a network path are not confirmed", async (t) => {
  const { dir, main } = setup(t);
  writeFileSync(join(dir, "outside.ts"), QUOTE);
  const paths = ["src/none.ts", "../outside.ts", join(main, "src", "a.ts"), "src"];
  const result = await checker.verify(main, paths.map((path) => ({ path, quote: QUOTE })));
  assert.deepEqual(result, { anchors: [], unconfirmed: paths });
  assert.deepEqual((await checker.verify(main, [{ path: "src/a.ts", quote: "const limit = 99;" }])).unconfirmed, ["src/a.ts"]);
  for (const root of ["//host/share", "\\\\host\\share", "relative", join(dir, "gone")]) {
    assert.deepEqual((await checker.verify(root, [{ path: "src/a.ts", quote: QUOTE }])).anchors, [], root);
  }
});

test("a linked worktree shares the repository identity and is checked in place of the main checkout", async (t) => {
  const { dir, main, git, file } = setup(t);
  const worktree = join(dir, "feature");
  git("worktree", "add", "-q", worktree, "-b", "feature");
  const { anchors } = await checker.verify(worktree, [{ path: "src/a.ts", quote: QUOTE }]);
  assert.equal(anchors[0]?.repository, main);

  writeFileSync(join(worktree, "src", "a.ts"), "const limit = 10;\n");
  assert.deepEqual(await checker.findDrift(anchors, worktree), [{ path: "src/a.ts", status: "changed" }]);
  assert.deepEqual(await checker.findDrift(anchors, main), []);
  assert.deepEqual(await checker.findDrift(anchors), []);

  rmSync(file);
  assert.deepEqual(await checker.findDrift(anchors), [{ path: "src/a.ts", status: "missing" }]);
});

test("another repository or a repository that is not on this machine never counts as drift", async (t) => {
  const { dir, main } = setup(t);
  const other = join(dir, "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  const { anchors } = await checker.verify(main, [{ path: "src/a.ts", quote: QUOTE }]);
  assert.deepEqual(await checker.findDrift(anchors, other), []);
  assert.deepEqual(await checker.findDrift(anchors.map((anchor) => ({ ...anchor, repository: join(dir, "moved") }))), []);
});
