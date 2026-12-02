import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { UploadStore } from "../../src/transfer/upload-store.js";
import { removeAfterTests } from "../support/cleanup.js";

test("upload store streams validated JSONL into a private owner-bound file", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-upload-"));
  removeAfterTests(root);
  const store = new UploadStore({ root, maxBytes: 1024 });
  const upload = await store.ingest(
    "client-a",
    Readable.from([
      '{"type":"user","sessionId":"77777777-7777-4777-8777-777777777777"}\n',
      '{"type":"assistant","sessionId":"77777777-7777-4777-8777-777777777777"}\n'
    ])
  );
  // Windows has no permission bits: a file there takes the access list of its folder.
  if (process.platform !== "win32") assert.equal(statSync(upload.path).mode & 0o777, 0o600);
  assert.match(readFileSync(upload.path, "utf8"), /assistant/);
  assert.equal(path.basename(upload.path), "77777777-7777-4777-8777-777777777777.jsonl");
  assert.throws(() => store.take("client-b", upload.uploadId), /does not belong/);
  assert.equal(store.take("client-a", upload.uploadId).path, upload.path);
  assert.throws(() => store.take("client-a", upload.uploadId), /Unknown upload/);
});

test("upload store rejects malformed and oversized transcripts without residue", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-upload-invalid-"));
  removeAfterTests(root);
  const store = new UploadStore({ root, maxBytes: 20 });
  await assert.rejects(() => store.ingest("a", Readable.from(["not-json\n"])), /Invalid JSONL/);
  await assert.rejects(
    () => store.ingest("a", Readable.from(['{"sessionId":"x","text":"01234567890123456789"}\n'])),
    /too large/
  );
});

test("abandoned uploads are swept on TTL and after daemon restart", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-upload-expiry-"));
  removeAfterTests(root);
  let now = 1_000;
  const store = new UploadStore({ root, ttlMs: 10, now: () => now });
  const first = await store.ingest(
    "client",
    Readable.from(['{"sessionId":"88888888-8888-4888-8888-888888888888"}\n'])
  );
  now = 1_011;
  assert.equal(await store.sweepExpired(), 1);
  assert.equal(existsSync(first.cleanupRoot), false);
  const second = await store.ingest(
    "client",
    Readable.from(['{"sessionId":"99999999-9999-4999-8999-999999999999"}\n'])
  );
  assert.equal(existsSync(second.cleanupRoot), true);
  new UploadStore({ root, preserveRoots: [second.cleanupRoot] });
  assert.equal(existsSync(second.cleanupRoot), true);
  new UploadStore({ root });
  assert.equal(existsSync(second.cleanupRoot), false);
});

test("upload validation decodes UTF-8 characters split across transport chunks", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "companion-upload-utf8-"));
  removeAfterTests(root);
  const store = new UploadStore({ root });
  const body = Buffer.from('{"sessionId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","text":"中文"}\n');
  const split = body.indexOf(Buffer.from("中")) + 1;
  const upload = await store.ingest("client", Readable.from([body.subarray(0, split), body.subarray(split)]));
  assert.deepEqual(readFileSync(upload.path), body);
});
