// Slack 附件要用主機路徑檢查、讀檔，給模型的路徑文字才用容器路徑（#47）。
// 對 build 後的 dist 測試：npm run build && node --test test/attachments.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { splitAttachments } from "../dist/attachments.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let host;
before(() => {
	host = mkdtempSync(join(tmpdir(), "mom-attach-"));
	mkdirSync(join(host, "D123", "attachments"), { recursive: true });
	writeFileSync(join(host, "D123/attachments/1_shot.png"), PNG);
	writeFileSync(join(host, "D123/attachments/2_photo.JPG"), "jpegbytes");
	writeFileSync(join(host, "D123/attachments/3_doc.pdf"), "%PDF");
});
after(() => rmSync(host, { recursive: true, force: true }));

test("docker 模式：主機上的圖片會附給模型（容器路徑 /workspace 在主機上不存在）", () => {
	const { images, otherPaths } = splitAttachments(
		[{ local: "D123/attachments/1_shot.png" }, { local: "D123/attachments/2_photo.JPG" }],
		host,
		"/workspace",
	);
	assert.equal(images.length, 2);
	assert.deepEqual(otherPaths, []);
	assert.equal(images[0].type, "image");
	assert.equal(images[0].mimeType, "image/png");
	assert.equal(images[0].data, PNG.toString("base64"));
	assert.equal(images[1].mimeType, "image/jpeg");
});

test("非圖片檔只給容器路徑文字", () => {
	const { images, otherPaths } = splitAttachments([{ local: "D123/attachments/3_doc.pdf" }], host, "/workspace");
	assert.equal(images.length, 0);
	assert.deepEqual(otherPaths, ["/workspace/D123/attachments/3_doc.pdf"]);
});

test("主機上找不到的圖片：給路徑文字，不丟例外", () => {
	const { images, otherPaths } = splitAttachments([{ local: "D123/attachments/missing.png" }], host, "/workspace");
	assert.equal(images.length, 0);
	assert.deepEqual(otherPaths, ["/workspace/D123/attachments/missing.png"]);
});

test("host 模式：agent 路徑和主機路徑相同", () => {
	const { images, otherPaths } = splitAttachments(
		[{ local: "D123/attachments/1_shot.png" }, { local: "D123/attachments/3_doc.pdf" }],
		host,
		host,
	);
	assert.equal(images.length, 1);
	assert.deepEqual(otherPaths, [`${host}/D123/attachments/3_doc.pdf`]);
});
