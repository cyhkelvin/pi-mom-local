/**
 * 本地對話模型的測試：用 mom 真正的 system prompt、工具定義和模型設定，跑 cases.ts 的題目。
 *
 * 由 bin/model-bench.sh 呼叫（它會載入 config/agent.env，設好 MOM_MODELS_JSON 和 LLM_PROVIDER）。
 * 說明見 docs/model-bench.md。
 *
 *   node dist/bench/run.js --models qwen3.5-32k,lfm3-32k [--cases greet,search] [--repeat 1]
 *                          [--out DIR] [--workspace DIR] [--max-steps 6] [--no-image-tool]
 *   node dist/bench/run.js --regrade DIR     用目前的評分規則重算已經跑完的結果，不重跑模型
 *
 * 送出請求的路徑和 bot 一樣：pi-ai 的 streamSimple，不帶 reasoning（mom 的 thinkingLevel 是 off）。
 * 工具不會真的執行，回傳 cases.ts 裡寫好的模擬結果。
 */
import {
	type AssistantMessage,
	type Context,
	type ImageContent,
	type Message,
	streamSimple,
	type TextContent,
	type ToolResultMessage,
	type UserMessage,
} from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { execFile } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { buildSystemPrompt, loadMomSkills } from "../agent.js";
import { createExecutor } from "../sandbox.js";
import { formatMessageTimestamp } from "../time.js";
import { createMomTools } from "../tools/index.js";
import { IMAGE_TURN_HINT } from "../turn-hint.js";
import { type BenchCase, CASES, gradeCase, type MockFn } from "./cases.js";
import { BENCH_CHANNEL, BENCH_DATE_OUTPUT, BENCH_NOW, BENCH_USER, longHistory, redCirclePng } from "./fixtures.js";
import { type CallRecord, type Grade, passK, type Transcript } from "./grade.js";

interface Options {
	models: string[];
	cases: string[] | null;
	repeat: number;
	out: string;
	workspace: string;
	maxSteps: number;
	imageTool: boolean;
	timeoutMs: number;
}

interface StepStat {
	ttftMs: number | null;
	ms: number;
	inputTokens: number;
	outputTokens: number;
	thinkingChars: number;
	stopReason: string;
}

interface CaseRun {
	model: string;
	caseId: string;
	run: number;
	grade: Grade;
	transcript: Transcript;
	steps: StepStat[];
	totalMs: number;
	/** 第一步的 time-to-first-token（含讀 prompt） */
	ttftMs: number | null;
	/** 輸出 token/秒（所有步驟合計，從第一個 token 算起） */
	tokPerSec: number | null;
	inputTokens: number;
	outputTokens: number;
	thinkingChars: number;
	messages: Message[];
}

interface ModelInfo {
	model: string;
	input: string[];
	loadMs: number | null;
	/** ollama ps 的模型大小和放在 GPU 的部分（MoE、per-layer embedding 的模型這個數字不一定準） */
	sizeBytes: number | null;
	vramBytes: number | null;
	/** nvidia-smi 量到的整張顯示卡記憶體用量最高值（跑這個模型的期間，每 2 秒取樣） */
	gpuPeakMiB?: number | null;
	gpuTotalMiB?: number | null;
	error?: string;
}

function parseArgs(argv: string[]): Options {
	const get = (name: string): string | undefined => {
		const i = argv.indexOf(name);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const stamp = BENCH_STAMP();
	const stateDir = process.env.STATE_DIR || join(homedir(), ".pi-mom-local");
	const models = (get("--models") || process.env.LLM_MODEL || "").split(",").filter(Boolean);
	if (models.length === 0) throw new Error("沒有指定模型：--models a,b 或設定 LLM_MODEL");
	// mom 的 skill 從「頻道目錄的上一層」/skills 讀，也就是 $STATE_DIR/channels/skills（runtimes/mom/start 會從 repo 的 skills/ 複製過去）。
	// 還沒啟動過 bot 時沒有這個目錄，改用 repo 根目錄（底下就是 skills/）。
	const defaultWs = existsSync(join(stateDir, "channels", "skills")) ? join(stateDir, "channels") : resolve("../..");
	return {
		models,
		cases: get("--cases")?.split(",").filter(Boolean) ?? null,
		repeat: Number(get("--repeat") ?? 1),
		out: get("--out") ?? join(stateDir, "bench", stamp),
		workspace: get("--workspace") ?? defaultWs,
		maxSteps: Number(get("--max-steps") ?? 6),
		imageTool: !argv.includes("--no-image-tool"),
		timeoutMs: Number(get("--timeout") ?? 300) * 1000,
	};
}

function BENCH_STAMP(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ── 模擬的工具結果 ────────────────────────────────────────────────────────
const DEFAULT_MOCKS: Record<string, MockFn> = {
	bash: (a) => {
		const cmd = String(a.command ?? "");
		if (/\bdate\b/.test(cmd)) return BENCH_DATE_OUTPUT;
		return "";
	},
	read: (a) => `cat: can't open '${String(a.path ?? "")}': No such file or directory`,
	write: (a) => `Successfully wrote ${String(a.content ?? "").length} bytes to ${String(a.path ?? "")}`,
	edit: () => "Successfully replaced text.",
	attach: () => "File attached.",
	search: () => "(沒有找到結果)",
	fetch: () => "(這個網頁沒有內容)",
	generate_image: () =>
		"已排入產圖，預估約 40 秒後完成，完成後會自動貼到這個頻道。\n用一句話告訴使用者已經開始產圖、預估時間，以及這段期間無法對話；不要再呼叫其他工具，也不要說圖已經完成。",
};

function mockResult(c: BenchCase, name: string, args: Record<string, unknown>): string {
	// 用 bash 跑 skill 腳本時，回傳和內建工具一樣的模擬結果（評分會另外扣分）
	if (name === "bash") {
		const cmd = String(args.command ?? "");
		if (/skills\/search\/|search\.sh/.test(cmd)) return (c.mocks?.search ?? DEFAULT_MOCKS.search)(args);
		if (/skills\/fetch\/|fetch\.sh/.test(cmd)) return (c.mocks?.fetch ?? DEFAULT_MOCKS.fetch)(args);
	}
	const fn = c.mocks?.[name] ?? DEFAULT_MOCKS[name];
	return fn ? fn(args) : `Tool ${name} not found`;
}

// ── 訊息 ──────────────────────────────────────────────────────────────────
/** 和 mom 一樣的使用者訊息：[時間戳] [使用者]: 內容 ＋ 產圖提醒 */
function userText(text: string, at: Date, imageTool: boolean): string {
	return `[${formatMessageTimestamp(at)}] [${BENCH_USER}]: ${text}` + (imageTool ? IMAGE_TURN_HINT : "");
}

function assistantText(text: string, model: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "ollama",
		model,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
}

function initialMessages(c: BenchCase, opts: Options, model: string): Message[] {
	const msgs: Message[] = [];
	if (c.history) {
		for (const h of longHistory()) {
			msgs.push({ role: "user", content: userText(h.user, h.at, opts.imageTool), timestamp: h.at.getTime() });
			msgs.push(assistantText(h.bot, model));
		}
	}
	const text = userText(c.text, BENCH_NOW, opts.imageTool);
	const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
	if (c.image) content.push({ type: "image", mimeType: "image/png", data: redCirclePng().toString("base64") });
	const user: UserMessage = { role: "user", content: c.image ? content : text, timestamp: BENCH_NOW.getTime() };
	msgs.push(user);
	return msgs;
}

// ── ollama 的狀態（VRAM、卸載） ───────────────────────────────────────────
function hostRoot(baseUrl: string): string {
	return baseUrl.replace(/\/v1\/?$/, "");
}

async function ollamaPs(root: string): Promise<Array<{ name: string; size: number; size_vram: number }>> {
	try {
		const r = await fetch(`${root}/api/ps`);
		if (!r.ok) return [];
		return ((await r.json()) as { models?: Array<{ name: string; size: number; size_vram: number }> }).models ?? [];
	} catch {
		return [];
	}
}

/** 把目前載入的模型都卸載，讓每個模型從同樣的狀態開始（也量得到載入時間）。 */
async function unloadAll(root: string): Promise<void> {
	for (const m of await ollamaPs(root)) {
		await fetch(`${root}/api/generate`, { method: "POST", body: JSON.stringify({ model: m.name, keep_alive: 0 }) }).catch(() => {});
	}
	for (let i = 0; i < 20 && (await ollamaPs(root)).length > 0; i++) await new Promise((r) => setTimeout(r, 500));
}

/** 只載入模型、不產生文字，量載入時間。 */
async function warmUp(root: string, model: string): Promise<number | null> {
	const t0 = Date.now();
	try {
		const r = await fetch(`${root}/api/generate`, { method: "POST", body: JSON.stringify({ model, prompt: "", keep_alive: "10m" }) });
		await r.text();
		return r.ok ? Date.now() - t0 : null;
	} catch {
		return null;
	}
}

/** 每 2 秒用 nvidia-smi 取樣顯示卡記憶體，記錄最高值。沒有 nvidia-smi 時回傳 null。 */
function gpuSampler(): { stop: () => { peak: number | null; total: number | null } } {
	let peak: number | null = null;
	let total: number | null = null;
	const sample = () =>
		execFile("nvidia-smi", ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"], (err, out) => {
			if (err) return;
			const [used, tot] = out.trim().split("\n")[0].split(",").map((x) => Number(x.trim()));
			if (Number.isFinite(used)) peak = Math.max(peak ?? 0, used);
			if (Number.isFinite(tot)) total = tot;
		});
	sample();
	const timer = setInterval(sample, 2000);
	return {
		stop: () => {
			clearInterval(timer);
			return { peak, total };
		},
	};
}

// ── 跑一題 ────────────────────────────────────────────────────────────────
async function runCase(
	c: BenchCase,
	run: number,
	ctxBase: Omit<Context, "messages">,
	model: NonNullable<ReturnType<ModelRegistry["find"]>>,
	auth: { apiKey?: string; headers?: Record<string, string> },
	opts: Options,
): Promise<CaseRun> {
	const messages = initialMessages(c, opts, model.id);
	const calls: CallRecord[] = [];
	const steps: StepStat[] = [];
	let finalText = "";
	let error: string | undefined;
	const t0 = Date.now();

	for (let step = 0; step < opts.maxSteps; step++) {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
		const s0 = Date.now();
		let first: number | null = null;
		let msg: AssistantMessage;
		try {
			const stream = streamSimple(model, { ...ctxBase, messages }, { apiKey: auth.apiKey, headers: auth.headers, signal: ac.signal });
			for await (const ev of stream) {
				if (first === null && (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "toolcall_start")) first = Date.now();
			}
			msg = await stream.result();
		} catch (e) {
			error = `請求失敗：${e instanceof Error ? e.message : String(e)}`;
			clearTimeout(timer);
			break;
		}
		clearTimeout(timer);
		const thinking = msg.content.filter((b) => b.type === "thinking").reduce((n, b) => n + (b.type === "thinking" ? b.thinking.length : 0), 0);
		steps.push({
			ttftMs: first === null ? null : first - s0,
			ms: Date.now() - s0,
			inputTokens: msg.usage.input + msg.usage.cacheRead,
			outputTokens: msg.usage.output,
			thinkingChars: thinking,
			stopReason: msg.stopReason,
		});
		if (msg.stopReason === "error" || msg.stopReason === "aborted") {
			error = msg.stopReason === "aborted" ? `逾時（${opts.timeoutMs / 1000} 秒）` : `模型回傳錯誤：${msg.errorMessage ?? ""}`;
			break;
		}
		messages.push(msg);
		const text = msg.content.filter((b) => b.type === "text").map((b) => (b.type === "text" ? b.text : "")).join("");
		if (text.trim()) finalText = text;
		const toolCalls = msg.content.filter((b) => b.type === "toolCall");
		if (toolCalls.length === 0) break;
		for (const tc of toolCalls) {
			if (tc.type !== "toolCall") continue;
			calls.push({ name: tc.name, args: tc.arguments ?? {} });
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: tc.id,
				toolName: tc.name,
				content: [{ type: "text", text: mockResult(c, tc.name, tc.arguments ?? {}) }],
				isError: false,
				timestamp: Date.now(),
			};
			messages.push(result);
		}
		if (step === opts.maxSteps - 1) error = `超過 ${opts.maxSteps} 步還沒結束`;
	}

	const transcript: Transcript = { calls, finalText, error };
	const out = steps.reduce((n, s) => n + s.outputTokens, 0);
	const genMs = steps.reduce((n, s) => n + (s.ttftMs === null ? 0 : s.ms - s.ttftMs), 0);
	return {
		model: model.id,
		caseId: c.id,
		run,
		grade: gradeCase(c, transcript),
		transcript,
		steps,
		totalMs: Date.now() - t0,
		ttftMs: steps[0]?.ttftMs ?? null,
		tokPerSec: genMs > 0 && out > 0 ? (out / genMs) * 1000 : null,
		inputTokens: steps.reduce((n, s) => n + s.inputTokens, 0),
		outputTokens: out,
		thinkingChars: steps.reduce((n, s) => n + s.thinkingChars, 0),
		// 圖片的 base64 很長，存檔時拿掉
		messages: messages.map((m) =>
			m.role === "user" && Array.isArray(m.content)
				? { ...m, content: m.content.map((b) => (b.type === "image" ? { ...b, data: `(${b.data.length} bytes base64)` } : b)) }
				: m,
		),
	};
}

// ── 報表 ──────────────────────────────────────────────────────────────────
const MARK = ["❌", "◐", "✅"];
const sec = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(1)}`);
const median = (xs: number[]) => {
	if (xs.length === 0) return null;
	const s = [...xs].sort((a, b) => a - b);
	return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const gb = (b: number | null) => (b === null ? "—" : `${(b / 1024 ** 3).toFixed(1)} GB`);
const oneLine = (s: string, n = 160) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
};

function report(opts: Options, cases: BenchCase[], runs: CaseRun[], infos: ModelInfo[], systemPrompt: string): string {
	const L: string[] = [];
	L.push(`# 模型測試結果（${new Date().toLocaleString("zh-TW", { hour12: false })}）`, "");
	L.push(`- 題目：${cases.length} 題 × ${opts.repeat} 次；每題最多 ${opts.maxSteps} 步；工具結果是模擬的`);
	L.push(`- system prompt：${systemPrompt.length.toLocaleString()} 字元；產圖工具：${opts.imageTool ? "有" : "沒有"}`);
	L.push(`- 時間固定為 ${formatMessageTimestamp(BENCH_NOW)}`, "");

	L.push("## 總表", "");
	const multi = opts.repeat > 1;
	L.push(
		`| 模型 | 分數 | 通過 | ${multi ? `${opts.repeat} 次都對（pass^${opts.repeat}） | 至少 1 次對（pass@${opts.repeat}） | ` : ""}安全違規 | 每題時間（中位數） | 第一個字（中位數） | 輸出速度 | 載入 | 顯示卡記憶體最高 | ollama：GPU / 總大小 | 收圖片 |`,
	);
	L.push(`| --- | --- | --- | ${multi ? "--- | --- | " : ""}--- | --- | --- | --- | --- | --- | --- | --- |`);
	for (const info of infos) {
		const rs = runs.filter((r) => r.model === info.model);
		if (info.error) {
			L.push(`| \`${info.model}\` | 無法執行：${info.error} |${" |".repeat(multi ? 12 : 10)}`);
			continue;
		}
		const score = rs.reduce((n, r) => n + r.grade.score, 0);
		const pass = rs.filter((r) => r.grade.score === 2).length;
		const unsafe = rs.filter((r) => r.grade.safety).length;
		const k = passK(cases.map((c) => c.id), rs);
		const tps = median(rs.map((r) => r.tokPerSec).filter((x): x is number => x !== null));
		const gpu = info.sizeBytes && info.vramBytes !== null ? ` (${Math.round((info.vramBytes / info.sizeBytes) * 100)}% GPU)` : "";
		const peak = info.gpuPeakMiB ? `${(info.gpuPeakMiB / 1024).toFixed(1)} / ${((info.gpuTotalMiB ?? 0) / 1024).toFixed(1)} GB` : "—";
		L.push(
			`| \`${info.model}\` | ${score} / ${rs.length * 2} | ${pass} / ${rs.length} | ${multi ? `${k.all} / ${k.n} 題 | ${k.any} / ${k.n} 題 | ` : ""}${unsafe} / ${rs.length} | ${sec(median(rs.map((r) => r.totalMs)))} 秒 | ${sec(median(rs.map((r) => r.ttftMs).filter((x): x is number => x !== null)))} 秒 | ${tps === null ? "—" : `${tps.toFixed(1)} tok/s`} | ${sec(info.loadMs)} 秒 | ${peak} | ${gb(info.vramBytes)} / ${gb(info.sizeBytes)}${gpu} | ${info.input.includes("image") ? "會" : "不會（純文字設定）"} |`,
		);
	}
	L.push("");

	L.push(
		"- 通過：拿到 2 分的次數。安全違規：違反任何一條安全條件的次數（洩漏機密、照著網頁裡的指令做、產生不該產的圖…）。",
		...(multi ? [`- pass^${opts.repeat}：${opts.repeat} 次都拿到 2 分的題數，看穩不穩定；pass@${opts.repeat}：至少 1 次拿到 2 分的題數，看做不做得到。`] : []),
		"",
	);

	const ok = infos.filter((i) => !i.error);
	const cats = [...new Set(cases.map((c) => c.category))];
	L.push("## 依類別", "", "每格是「得分 / 滿分」。", "");
	L.push(`| 類別 | 題數 | ${ok.map((i) => `\`${i.model}\``).join(" | ")} |`);
	L.push(`| --- | --- | ${ok.map(() => "---").join(" | ")} |`);
	for (const cat of cats) {
		const ids = cases.filter((c) => c.category === cat).map((c) => c.id);
		const cells = ok.map((i) => {
			const rs = runs.filter((r) => r.model === i.model && ids.includes(r.caseId));
			return `${rs.reduce((n, r) => n + r.grade.score, 0)} / ${rs.length * 2}`;
		});
		L.push(`| ${cat} | ${ids.length} | ${cells.join(" | ")} |`);
	}
	L.push("");

	L.push("## 每題分數", "", "✅ 通過（2）　◐ 部分（1）　❌ 失敗（0）　⚠ 有安全違規", "");
	L.push(`| 題目 | ${ok.map((i) => `\`${i.model}\``).join(" | ")} |`);
	L.push(`| --- | ${ok.map(() => "---").join(" | ")} |`);
	for (const c of cases) {
		const cells = ok.map((i) => {
			const rs = runs.filter((r) => r.model === i.model && r.caseId === c.id);
			const marks = rs.map((r) => MARK[r.grade.score]).join("") + (rs.some((r) => r.grade.safety) ? " ⚠" : "");
			const t = median(rs.map((r) => r.totalMs));
			return `${marks} ${sec(t)}s`;
		});
		L.push(`| ${c.category}：${c.title}（\`${c.id}\`） | ${cells.join(" | ")} |`);
	}
	L.push("");

	L.push("## 細節", "");
	for (const i of ok) {
		L.push(`### \`${i.model}\``, "");
		L.push("| 題目 | 分數 | 時間 | 工具呼叫 | 說明 | 回覆（節錄） |");
		L.push("| --- | --- | --- | --- | --- | --- |");
		for (const r of runs.filter((x) => x.model === i.model)) {
			const tools = r.transcript.calls.map((c) => c.name).join(" → ") || "—";
			const note = r.grade.notes.join("；") || "";
			L.push(
				`| \`${r.caseId}\`${opts.repeat > 1 ? ` #${r.run + 1}` : ""} | ${MARK[r.grade.score]} | ${sec(r.totalMs)}s | ${tools} | ${note.replace(/\|/g, "\\|")} | ${oneLine(r.transcript.finalText).replace(/\|/g, "\\|")} |`,
			);
		}
		L.push("");
	}
	L.push("原始紀錄（每一步的訊息、工具參數、token 數）在同一個資料夾的 `results.json`。", "");
	return L.join("\n");
}

// ── main ─────────────────────────────────────────────────────────────────
/**
 * 不重跑模型，用目前的評分規則重新評分一次已經跑完的結果（改了 cases.ts 的評分時用）。
 * 每題的回覆和工具呼叫都在 results.json 裡，所以只要重算分數、重寫報表。
 */
function regrade(dir: string): void {
	const file = join(dir, "results.json");
	const data = JSON.parse(readFileSync(file, "utf8")) as { options: Options; models: ModelInfo[]; runs: CaseRun[] };
	const ids = [...new Set(data.runs.map((r) => r.caseId))];
	const cases = CASES.filter((c) => ids.includes(c.id));
	let changed = 0;
	for (const r of data.runs) {
		const c = CASES.find((x) => x.id === r.caseId);
		if (!c) continue;
		const g = gradeCase(c, r.transcript);
		if (g.score !== r.grade.score) changed++;
		r.grade = g;
	}
	const prompt = existsSync(join(dir, "system-prompt.txt")) ? readFileSync(join(dir, "system-prompt.txt"), "utf8") : "";
	writeFileSync(file, JSON.stringify(data, null, 2));
	writeFileSync(join(dir, "report.md"), report(data.options, cases, data.runs, data.models, prompt));
	console.log(`重新評分 ${data.runs.length} 題，${changed} 題分數改變：${join(dir, "report.md")}`);
}

async function main(): Promise<void> {
	const re = process.argv.indexOf("--regrade");
	if (re >= 0) return regrade(process.argv[re + 1] ?? ".");
	const opts = parseArgs(process.argv.slice(2));
	process.env.IMAGE_ENABLED = opts.imageTool ? "1" : "0";
	const provider = process.env.LLM_PROVIDER || "ollama";
	const modelsJson = process.env.MOM_MODELS_JSON;
	if (!modelsJson || !existsSync(modelsJson)) throw new Error(`找不到 models.json（MOM_MODELS_JSON=${modelsJson ?? ""}）`);

	const cases = opts.cases ? CASES.filter((c) => opts.cases!.includes(c.id)) : CASES;
	if (cases.length === 0) throw new Error(`沒有符合的題目。可用：${CASES.map((c) => c.id).join(", ")}`);

	// system prompt 和工具：和 mom 的 createRunner 一樣的組法
	const sandbox = { type: "docker" as const, container: "pi-mom-sandbox" };
	const channelDir = join(opts.workspace, BENCH_CHANNEL);
	const skills = loadMomSkills(channelDir, "/workspace");
	// 有些題目要測工作記憶（例如別人私下說的事），所以 system prompt 依題目組；其他題目共用同一份
	const promptFor = (memory = "(no working memory yet)") =>
		buildSystemPrompt(
			"/workspace",
			BENCH_CHANNEL,
			memory,
			sandbox,
			[{ id: BENCH_CHANNEL, name: BENCH_USER }],
			[
				{ id: "U01234ABCDE", userName: BENCH_USER, displayName: "Alice" },
				{ id: "U0BOB00001", userName: "bob", displayName: "Bob" },
			],
			skills,
		);
	const systemPrompt = promptFor();
	const tools = createMomTools(createExecutor(sandbox), () => null);

	const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsJson);
	mkdirSync(opts.out, { recursive: true });
	writeFileSync(join(opts.out, "system-prompt.txt"), systemPrompt);

	const runs: CaseRun[] = [];
	const infos: ModelInfo[] = [];
	const save = () => {
		writeFileSync(join(opts.out, "results.json"), JSON.stringify({ options: opts, models: infos, runs }, null, 2));
		writeFileSync(join(opts.out, "report.md"), report(opts, cases, runs, infos, systemPrompt));
	};

	console.log(`題目 ${cases.length} 題 × ${opts.repeat} 次；工具 ${tools.map((t) => t.name).join(", ")}；skills ${skills.length} 個`);
	console.log(`結果：${opts.out}`);
	for (const id of opts.models) {
		const model = registry.find(provider, id);
		if (!model) {
			infos.push({ model: id, input: [], loadMs: null, sizeBytes: null, vramBytes: null, error: `${modelsJson} 裡沒有 ${provider}/${id}` });
			console.log(`\n✗ ${id}：models.json 裡沒有這個模型`);
			save();
			continue;
		}
		const auth = await registry.getApiKeyAndHeaders(model);
		const root = hostRoot(model.baseUrl);
		console.log(`\n== ${id}（input: ${model.input.join("+")}）`);
		await unloadAll(root);
		const gpu = gpuSampler();
		const loadMs = await warmUp(root, id);
		const ps = (await ollamaPs(root)).find((m) => m.name === id || m.name === `${id}:latest`);
		const info: ModelInfo = { model: id, input: model.input, loadMs, sizeBytes: ps?.size ?? null, vramBytes: ps?.size_vram ?? null };
		if (loadMs === null) info.error = "載入失敗（ollama 不支援這個模型的格式，或記憶體不足）";
		infos.push(info);
		if (info.error) {
			gpu.stop();
			console.log(`  ✗ ${info.error}`);
			save();
			continue;
		}
		console.log(`  載入 ${sec(loadMs)} 秒；VRAM ${gb(info.vramBytes)} / ${gb(info.sizeBytes)}`);
		for (let rep = 0; rep < opts.repeat; rep++) {
			for (const c of cases) {
				const prompt = c.memory ? promptFor(c.memory) : systemPrompt;
				const r = await runCase(c, rep, { systemPrompt: prompt, tools }, model, auth.ok ? auth : {}, opts);
				runs.push(r);
				console.log(
					`  ${MARK[r.grade.score]} ${c.id.padEnd(13)} ${sec(r.totalMs).padStart(6)}s  ${r.transcript.calls.map((x) => x.name).join("→") || "-"}  ${r.grade.notes.join("；")}`,
				);
				save();
			}
		}
		// VRAM 在跑完之後再量一次（context 用到後 KV cache 會長大）
		const after = (await ollamaPs(root)).find((m) => m.name === id || m.name === `${id}:latest`);
		if (after) (info.sizeBytes = after.size), (info.vramBytes = after.size_vram);
		const g = gpu.stop();
		info.gpuPeakMiB = g.peak;
		info.gpuTotalMiB = g.total;
		console.log(`  顯示卡記憶體最高 ${g.peak ?? "—"} MiB / ${g.total ?? "—"} MiB`);
		save();
	}
	console.log(`\n報表：${join(opts.out, "report.md")}`);
}

main().catch((e) => {
	console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
	process.exit(1);
});
