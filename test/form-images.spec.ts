import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRemote, resolveFormImage } from "../src/form-images.ts";

test("resolveFormImage serves only image files, relative to the project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "age-img-"));
  fs.writeFileSync(path.join(dir, "a.JPG"), "x");
  fs.writeFileSync(path.join(dir, "b.txt"), "x");
  fs.mkdirSync(path.join(dir, "c.png"));
  assert.deepEqual(resolveFormImage("a.JPG", dir), { file: path.join(dir, "a.JPG"), type: "image/jpeg" });
  assert.deepEqual(resolveFormImage(path.join(dir, "a.JPG"), "/elsewhere"), { file: path.join(dir, "a.JPG"), type: "image/jpeg" });
  assert.equal(resolveFormImage("b.txt", dir), undefined);
  assert.equal(resolveFormImage("c.png", dir), undefined, "a directory");
  assert.equal(resolveFormImage("missing.png", dir), undefined);
  assert.equal(resolveFormImage("", dir), undefined);
  assert.equal(resolveFormImage("https://x/y.png", dir), undefined, "remote sources are not files");
  assert.ok(isRemote("https://x/y.png") && !isRemote("/x/y.png"));
});
