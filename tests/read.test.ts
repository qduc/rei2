import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readText } from "../src/tools/read.ts";

test("readText safely reads bounded UTF-8 files within its root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rei2-read-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, "nested"));
  const text = "héllo\n世界";
  await writeFile(join(root, "nested", "note.txt"), text, "utf8");
  const bytes = Buffer.byteLength(text, "utf8");
  const active = new AbortController();
  assert.equal(await readText(root, "nested/note.txt", bytes, active.signal), text);

  await writeFile(join(root, "large.txt"), "12345", "utf8");
  await writeFile(join(root, "binary-nul.bin"), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(join(root, "binary-utf8.bin"), Buffer.from([0x61, 0xff, 0x62]));
  for (const path of ["large.txt", "binary-nul.bin", "binary-utf8.bin"]) {
    await assert.rejects(readText(root, path, 4, active.signal), `${path} must be refused`);
  }
  // The binary files are below the byte limit, so refusal is for their contents.
  await assert.rejects(readText(root, "binary-nul.bin", 3, active.signal));
  await assert.rejects(readText(root, "binary-utf8.bin", 3, active.signal));

  await writeFile(join(root, "target.txt"), "target", "utf8");
  await symlink(join(root, "target.txt"), join(root, "file-link"));
  await mkdir(join(root, "real-dir"));
  await symlink(join(root, "real-dir"), join(root, "dir-link"));
  // This alias stays lexically inside root but points to an outside file.
  const outside = join(tmpdir(), `rei2-read-outside-${process.pid}-${Date.now()}.txt`);
  await writeFile(outside, "outside", "utf8");
  try {
    await symlink(outside, join(root, "outside-alias"));
    for (const path of ["file-link", "dir-link/ignored.txt", "outside-alias"]) {
      await assert.rejects(readText(root, path, 100, active.signal));
    }
  } finally {
    await rm(outside, { force: true });
  }

  await link(join(root, "target.txt"), join(root, "hard-link.txt"));
  const stat = await import("node:fs/promises").then(({ stat }) => stat(join(root, "target.txt")));
  assert.ok(stat.nlink > 1);
  await assert.rejects(readText(root, "hard-link.txt", 100, active.signal));

  for (const path of ["../escape", "nested/../target.txt", join(root, "target.txt"), ""]) {
    await assert.rejects(readText(root, path, 100, active.signal));
  }
  await assert.rejects(readText(root, "real-dir", 100, active.signal));

  const fifo = join(root, "pipe");
  execFileSync("mkfifo", [fifo]);
  // A FIFO must be rejected without opening it for reading, which could block forever.
  await assert.rejects(readText(root, "pipe", 100, active.signal));

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(readText(root, "nested/note.txt", bytes, aborted.signal));
  assert.equal((await readFile(join(root, "nested", "note.txt"), "utf8")), text);
});
