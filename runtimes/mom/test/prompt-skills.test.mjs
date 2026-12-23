// system prompt 和 skill 的一致性：用 pi 真正的 loader 和 mom 真正的 buildSystemPrompt 檢查。
// 背景（#38）：skills/search、skills/fetch 的 description 以 ** 開頭，是 YAML 語法錯誤，pi 安靜地跳過了它們；
// 同時 system prompt 還寫著「沒有名為 search、fetch 的工具」，和真正註冊的工具互相矛盾。
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { loadSkillsFromDir } from "@mariozechner/pi-coding-agent";
import { buildSystemPrompt } from "../dist/agent.js";
import { createExecutor } from "../dist/sandbox.js";
import { createMomTools } from "../dist/tools/index.js";

const SKILLS_DIR = new URL("../../../skills", import.meta.url).pathname;

describe("skills/ 的每一個 skill 都能被 pi 載入", () => {
	const { skills, diagnostics } = loadSkillsFromDir({ dir: SKILLS_DIR, source: "workspace" });
	it("沒有任何警告（YAML 錯誤會讓 skill 安靜地消失）", () => {
		assert.deepEqual(diagnostics.map((d) => `${d.path}: ${d.message.split("\n")[0]}`), []);
	});
	it("每個目錄都載入成一個 skill", () => {
		const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
		assert.deepEqual(skills.map((s) => s.name).sort(), dirs);
	});
	it("search、fetch 是內建工具的實作，不列進 system prompt", () => {
		for (const name of ["search", "fetch"]) assert.equal(skills.find((s) => s.name === name)?.disableModelInvocation, true, name);
	});
});

describe("system prompt 的工具清單和真正註冊的工具一致", () => {
	const sandbox = { type: "docker", container: "x" };
	const tools = createMomTools(createExecutor(sandbox)).map((t) => t.name);
	const prompt = buildSystemPrompt("/workspace", "C1", "", sandbox, [], [], []);
	const toolSection = prompt.slice(prompt.indexOf("## Tools"));
	it("每個工具都列在 ## Tools", () => {
		for (const name of tools) assert.match(toolSection, new RegExp(`^- ${name}:`, "m"), name);
	});
	it("沒有說「某個工具不存在」", () => {
		for (const name of tools) assert.doesNotMatch(prompt, new RegExp(`no tool named[^.]*"${name}"`), name);
	});
});
