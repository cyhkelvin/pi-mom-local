#!/usr/bin/env bash
# 列出模型（對話、產圖），切換、下載、移除對話模型。說明見 README「換模型或模型主機」。
#
# 用法：
#   bin/model.sh [list]                  列出全部模型：對話模型（ollama）和產圖模型（sd-server）
#   bin/model.sh list ollama             只列 ollama 裡的對話模型
#   bin/model.sh list llamacpp           只列產圖模型（llama.cpp 系的 sd-server 載入的檔案；也可以打 sd、image）
#   bin/model.sh use <id> [--no-restart] 切換模型（改 config/agent.env 的 LLM_MODEL）並重啟 bot
#   bin/model.sh pull <ollama 模型> [--id ID] [--ctx N] [--name 名稱]
#                                        下載模型、建立加大 context 的版本、加進 config/hosts/ollama.json
#   bin/model.sh rm <模型> [<模型>...]   從 ollama 刪除（正在用的不能刪；config/hosts/ollama.json 不動）
#
# use 的 id 只打開頭也可以（例如 use gemma），撞到兩個以上會列出來請你打完整；rm 要打完整名稱。
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_config
[ -f "$MOM_MODELS_JSON" ] || die "找不到 $MOM_MODELS_JSON（config/agent.env 的 HOST=$HOST）"

CFG="$REPO_ROOT/config/agent.env"
CURRENT="${LLM_MODEL:-}"

usage() { sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

need_ollama() {
	[ "$HOST" = ollama ] || die "$1 只支援 HOST=ollama（目前 HOST=$HOST）。其他主機請用它自己的工具下載模型，再手動加進 $MOM_MODELS_JSON。"
	command -v ollama >/dev/null || die "找不到 ollama 指令"
}

# ollama 的位址，不含 /v1（卸載模型用 /api/generate）
ollama_url() { host_base_url | sed 's#/v1/*$##'; }

# ollama 裡的模型：「名稱<TAB>大小」，名稱去掉 :latest
ollama_models() {
	ollama list 2>/dev/null | awk 'NR > 1 && $1 != "" { n = $1; sub(/:latest$/, "", n); print n "\t" $3 " " $4 }'
}

has_ollama_model() { ollama_models | cut -f1 | grep -qxF "$1"; }

# 模型設定檔裡的模型：「id<TAB>看圖(yes/no)<TAB>contextWindow<TAB>name」
json_models() {
	node -e '
		const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
		for (const m of c.providers[process.argv[2]]?.models ?? [])
			console.log([m.id, (m.input ?? []).includes("image") ? "yes" : "no", m.contextWindow ?? "", m.name ?? ""].join("\t"));
	' "$MOM_MODELS_JSON" "$HOST"
}

# --- list ------------------------------------------------------------------
# 印表格：stdin 是 TSV，第一行是標題。中文字佔兩格，printf 的 %-Ns 對不齊，所以交給 node。
table() {
	node -e '
		const rows = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
		const width = (s) => [...s].reduce((w, ch) => w + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1), 0);
		const n = Math.max(...rows.map((r) => r.length));
		const w = [...Array(n).keys()].map((i) => Math.max(...rows.map((r) => width(r[i] ?? ""))));
		for (const r of rows) console.log(w.map((_, i) => (r[i] ?? "") + " ".repeat(w[i] - width(r[i] ?? ""))).join("  ").trimEnd());
	'
}

# 對話模型：ollama 裡有的
list_ollama() {
	echo "== 對話模型（ollama）"
	if [ "$HOST" != ollama ]; then
		echo "目前 HOST=$HOST，不是 ollama。對話模型：$CURRENT（設定在 $MOM_MODELS_JSON）"
		return
	fi
	if ! command -v ollama >/dev/null; then
		echo "找不到 ollama 指令"
		return
	fi
	local models; models="$(ollama_models)"
	echo "目前：${CURRENT:-（未設）}（設定在 config/agent.env 的 LLM_MODEL）"
	echo
	if [ -z "$models" ]; then
		echo "ollama 裡還沒有任何模型。用 bin/model.sh pull <模型> 下載。"
		return
	fi
	local configured; configured="$(json_models)"
	# bot 能用的排前面
	node -e '
		const [models, configured, current] = process.argv.slice(1);
		const cfg = new Map(configured.split("\n").filter(Boolean).map((l) => { const [id, img, ctx] = l.split("\t"); return [id, { img, ctx }]; }));
		const rows = models.split("\n").filter(Boolean).map((l) => {
			const [name, size] = l.split("\t");
			const c = cfg.get(name);
			return [name === current ? "★" : "", name, size, c ? "✓" : "-", c ? (c.img === "yes" ? "✓" : "-") : "", c ? c.ctx : ""];
		}).sort((a, b) => (a[3] === "✓" ? 0 : 1) - (b[3] === "✓" ? 0 : 1));
		for (const r of [["", "模型", "大小", "bot 能用", "看圖", "context"], ...rows]) console.log(r.join("\t"));
	' "$models" "$configured" "$CURRENT" | table
	echo
	echo "bot 能用：有寫在 config/hosts/$HOST.json 裡。沒寫的多半是下載的原始模型（例如 qwen3.5:4b），只用來建立 32k 版本。"
	if [ -n "$CURRENT" ] && ! has_ollama_model "$CURRENT"; then
		echo "⚠ 目前設定的 $CURRENT 不在 ollama 裡，bot 會無法回應。"
	fi
}

# 產圖模型：sd-server（stable-diffusion.cpp，和 llama.cpp 同樣是 ggml）載入的檔案。
# models/image/ 底下每個資料夾是一組模型（例如 flux2、flux3），IMAGE_MODEL_DIR 指到的那組是在用的。
# 檔名、預設值和 packages/image-router/src/config.ts 一致。
list_image() {
	echo "== 產圖模型（llama.cpp 系的 sd-server／stable-diffusion.cpp）"
	local root="$STATE_DIR/models/image"
	local dir="${IMAGE_MODEL_DIR:-$root/flux2}"
	echo "在用：$dir（IMAGE_ENABLED=${IMAGE_ENABLED:-0}）"
	local pidf="$STATE_DIR/sd-server.pid"
	if [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then
		echo "sd-server：執行中（PID $(cat "$pidf")）"
	else
		echo "sd-server：沒在跑（產圖時才啟動）"
	fi
	echo
	local err; err="$(mktemp)"
	node -e '
		const fs = require("fs"), path = require("path");
		const [root, inUse, diffusion, llm, vae, lora, nsfw] = process.argv.slice(1);
		const size = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
		const isModel = (f) => /\.(gguf|safetensors|ckpt|pt|bin)$/i.test(f);
		const walk = (d, rel = "") => {
			let out = [];
			for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
				const r = rel ? `${rel}/${e.name}` : e.name;
				if (e.isDirectory()) out = out.concat(walk(path.join(d, e.name), r));
				else if (isModel(e.name)) out.push([r, fs.statSync(path.join(d, e.name)).size]);
			}
			return out;
		};
		const sets = new Set();
		if (fs.existsSync(root)) for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) sets.add(path.join(root, e.name));
		if (fs.existsSync(inUse)) sets.add(inUse);
		if (sets.size === 0) { console.log("還沒有產圖模型。用 bin/image-setup.sh 下載。"); process.exit(0); }
		const ordered = [...sets].sort((a, b) => (a === inUse ? -1 : b === inUse ? 1 : a.localeCompare(b)));
		const rows = [["", "模型組", "檔案", "大小", "用途"]];
		const missing = [];
		for (const set of ordered) {
			const used = set === inUse;
			// 在用的那組依用途排：擴散模型、文字編碼器、VAE、LoRA、NSFW LoRA、其他
			const rank = (f) => (f === diffusion ? 0 : f === llm ? 1 : f === vae ? 2 : f.startsWith("loras/") ? 3 : f.startsWith("nsfw/") ? 4 : 5);
			const files = used ? walk(set).sort((a, b) => rank(a[0]) - rank(b[0])) : walk(set);
			const loras = files.filter(([f]) => f.startsWith("loras/")).map(([f]) => f.slice(6));
			const defaultLora = lora || loras[0] || "";
			const role = (f) => {
				if (!used) return "";
				if (f === diffusion) return "擴散模型（IMAGE_DIFFUSION_MODEL）";
				if (f === llm) return "文字編碼器（IMAGE_LLM）";
				if (f === vae) return "VAE（IMAGE_VAE）";
				if (f.startsWith("loras/")) return f.slice(6) === defaultLora ? "LoRA（--lora 的預設）" : "LoRA";
				if (f.startsWith("nsfw/")) return f.slice(5) === nsfw ? "NSFW LoRA（IMAGE_NSFW_LORA）" : "NSFW LoRA（沒設定）";
				return "沒用到";
			};
			files.forEach(([f, b], i) => rows.push([used && i === 0 ? "★" : "", i === 0 ? path.basename(set) : "", f, size(b), role(f)]));
			if (files.length === 0) rows.push([used ? "★" : "", path.basename(set), "（沒有模型檔）", "", ""]);
			if (used) {
				const names = new Set(files.map(([f]) => f));
				for (const [f, k] of [[diffusion, "IMAGE_DIFFUSION_MODEL"], [llm, "IMAGE_LLM"], [vae, "IMAGE_VAE"]]) if (!names.has(f)) missing.push(`${k}=${f}`);
				if (nsfw && !names.has(`nsfw/${nsfw}`)) missing.push(`IMAGE_NSFW_LORA=${nsfw}`);
				if (lora && !names.has(`loras/${lora}`)) missing.push(`IMAGE_LORA=${lora}`);
			}
		}
		for (const r of rows) console.log(r.join("\t"));
		if (missing.length) console.error("MISSING\t" + missing.join("、"));
	' "$root" "$dir" "${IMAGE_DIFFUSION_MODEL:-flux-2-klein-4b-Q4_0.gguf}" "${IMAGE_LLM:-Qwen3-4B-abliterated.Q4_K_M.gguf}" \
		"${IMAGE_VAE:-flux2-klein-vae.safetensors}" "${IMAGE_LORA:-}" "${IMAGE_NSFW_LORA:-}" 2>"$err" | table
	local miss; miss="$(sed -n 's/^MISSING\t//p' "$err")"
	rm -f "$err"
	echo
	echo "★ 是在用的那組（IMAGE_MODEL_DIR）。換組要改 config/agent.env 的 IMAGE_MODEL_DIR 和檔名設定，再重啟 bot。"
	[ -n "$miss" ] && echo "⚠ 設定的檔案不存在，產圖會失敗：$miss（用 bin/image-setup.sh 下載，或改 config/agent.env）"
	return 0
}

cmd_list() {
	case "${1:-all}" in
		all) list_ollama; echo; list_image ;;
		ollama) need_ollama "list ollama"; list_ollama ;;
		llamacpp|llama.cpp|sd|image) list_image ;;
		*) die "不認得「$1」。用法：bin/model.sh list [ollama|llamacpp]" ;;
	esac
}

# --- 名稱解析：完全相同優先，否則用開頭比對 ---------------------------------
# $1 = 使用者輸入，stdin = 候選清單（一行一個）
resolve_name() {
	local q="$1" list; list="$(cat)"
	if grep -qxF "$q" <<<"$list"; then echo "$q"; return; fi
	local hits; hits="$(awk -v q="$q" 'index($0, q) == 1' <<<"$list")"
	local n; n="$(grep -c . <<<"$hits" || true)"
	if [ "$n" = 1 ]; then echo "$hits"; return; fi
	if [ "$n" = 0 ]; then
		die "找不到「$q」。可用的有：
$(sed 's/^/  /' <<<"$list")"
	fi
	die "「$q」符合不只一個，請打完整：
$(sed 's/^/  /' <<<"$hits")"
}

# 改 config/agent.env 的 LLM_MODEL，其他行原封不動。
# 用「寫暫存檔再 cat 回去」而不是 sed -i：保留原檔的權限和 symlink。
set_llm_model() {
	local id="$1" tmp; tmp="$(mktemp)"
	awk -v id="$id" '
		/^LLM_MODEL=/ { print "LLM_MODEL=" id; done = 1; next }
		{ print }
		END { if (!done) print "LLM_MODEL=" id }
	' "$CFG" >"$tmp"
	cat "$tmp" >"$CFG"
	rm -f "$tmp"
}

# 重啟 bot：systemd → launchd → 手動執行的只提示
restart_bot() {
	local model="$1"
	if command -v systemctl >/dev/null && systemctl --user is-active --quiet pi-mom 2>/dev/null; then
		info "重啟 bot（systemctl --user restart pi-mom）"
		systemctl --user restart pi-mom
	elif command -v launchctl >/dev/null && launchctl print "gui/$(id -u)/local.pi-mom" >/dev/null 2>&1; then
		info "重啟 bot（launchctl kickstart -k gui/$(id -u)/local.pi-mom）"
		launchctl kickstart -k "gui/$(id -u)/local.pi-mom"
	elif [ -f "$STATE_DIR/$RUNTIME.pid" ] && kill -0 "$(cat "$STATE_DIR/$RUNTIME.pid")" 2>/dev/null; then
		echo "bot 是直接用 bin/start.sh 跑的，這裡沒辦法幫你重啟：在那個視窗按 Ctrl-C，再執行 bin/start.sh。"
		return
	else
		echo "bot 沒在跑，下次啟動就會用 $model。"
		return
	fi
	# 確認新的 bot 用的是新模型：bin/start.sh 啟動時會寫「啟動 … model=<id>」
	local log="$LOG_DIR/$RUNTIME.log" i
	for i in $(seq 1 "${MODEL_SH_WAIT:-20}"); do
		if [ -f "$log" ] && grep '啟動 runtime=' "$log" | tail -1 | grep -q "model=$model "; then
			ok "bot 已重啟，使用 $model（第一則訊息會先載入模型，可能要等 20–60 秒）"
			return
		fi
		sleep 1
	done
	echo "⚠ 等不到 bot 用 $model 啟動的紀錄。看 log：tail -n 30 $log"
}

# --- use -------------------------------------------------------------------
cmd_use() {
	local q="" restart=1
	while [ $# -gt 0 ]; do
		case "$1" in
			--no-restart) restart=0 ;;
			-*) die "不認得的參數：$1" ;;
			*) q="$1" ;;
		esac
		shift
	done
	[ -n "$q" ] || die "用法：bin/model.sh use <id> [--no-restart]"

	local id; id="$(json_models | cut -f1 | resolve_name "$q")"
	if [ "$id" = "$CURRENT" ]; then
		ok "已經在用 $id"
		return
	fi
	if [ "$HOST" = ollama ] && ! has_ollama_model "$id"; then
		die "ollama 裡沒有 $id。先下載並建立：bin/model.sh pull <ollama 模型> --id $id"
	fi

	set_llm_model "$id"
	ok "config/agent.env：LLM_MODEL=${CURRENT:-（未設）} → $id"

	# 舊模型留在顯示卡上，新模型可能放不下
	if [ "$HOST" = ollama ] && [ -n "$CURRENT" ]; then
		curl -s -m 10 "$(ollama_url)/api/generate" -d "{\"model\":\"$CURRENT\",\"keep_alive\":0}" >/dev/null 2>&1 \
			&& info "已把 $CURRENT 從顯示卡卸下" || true
	fi

	if [ "$restart" = 1 ]; then
		restart_bot "$id"
	else
		echo "沒有重啟 bot（--no-restart）。重啟後才會用 $id。"
	fi
}

# --- pull ------------------------------------------------------------------
cmd_pull() {
	need_ollama pull
	local base="" id="" ctx=32768 name=""
	while [ $# -gt 0 ]; do
		case "$1" in
			--id) id="${2:?--id 後面要接名稱}"; shift ;;
			--ctx) ctx="${2:?--ctx 後面要接數字}"; shift ;;
			--name) name="${2:?--name 後面要接名稱}"; shift ;;
			-*) die "不認得的參數：$1" ;;
			*) base="$1" ;;
		esac
		shift
	done
	[ -n "$base" ] || die "用法：bin/model.sh pull <ollama 模型> [--id ID] [--ctx N] [--name 名稱]
例如：bin/model.sh pull gemma4:latest"
	[[ "$ctx" =~ ^[0-9]+$ ]] || die "--ctx 要是數字：$ctx"

	# 預設 id：qwen3.5:4b → qwen3.5-32k；hf.co/org/Foo-GGUF:Q4_K_M → foo-32k
	if [ -z "$id" ]; then
		id="${base##*/}"; id="${id%%:*}"
		id="$(tr '[:upper:]' '[:lower:]' <<<"$id")"; id="${id%-gguf}"
		id="$id-$((ctx / 1024))k"
	fi
	[ -n "$name" ] || name="$base ($((ctx / 1024))k context)"

	info "下載 $base"
	ollama pull "$base"

	# 能力：Capabilities 區塊的每一行
	local caps; caps="$(ollama show "$base" | awk '/^ *Capabilities/{f=1; next} f && /^ *$/{exit} f {print $1}')"
	local image=no reasoning=false
	grep -qx vision <<<"$caps" && image=yes
	grep -qx thinking <<<"$caps" && reasoning=true
	grep -qx tools <<<"$caps" || echo "⚠ $base 沒有標示支援工具呼叫（tools），bot 的搜尋、寫檔、產圖可能都用不了。"

	if has_ollama_model "$id"; then
		ok "ollama 裡已經有 $id，不重建"
	else
		info "建立 $id（num_ctx $ctx）"
		printf 'FROM %s\nPARAMETER num_ctx %s\n' "$base" "$ctx" | ollama create "$id" -f /dev/stdin   # 新版 ollama 不認 "-f -"
	fi

	local added
	added="$(node -e '
		const fs = require("fs");
		const [file, host, id, name, image, reasoning, ctx] = process.argv.slice(1);
		const c = JSON.parse(fs.readFileSync(file, "utf8"));
		const models = c.providers[host].models;
		if (models.some((m) => m.id === id)) { console.log("exists"); process.exit(0); }
		const m = { id, name };
		if (image === "yes") m.input = ["text", "image"];
		m.reasoning = reasoning === "true";
		m.contextWindow = Number(ctx);
		m.maxTokens = 8192;
		models.push(m);
		// 和原檔一樣用 tab 縮排；字串陣列維持寫在同一行，避免整個檔案的 diff 都變
		const out = JSON.stringify(c, null, "\t").replace(/\[\s*("[^"\n]*"(?:,\s*"[^"\n]*")*)\s*\]/g,
			(_, items) => "[" + items.split(/,\s*/).join(", ") + "]");
		fs.writeFileSync(file, out + "\n");
		console.log("added");
	' "$MOM_MODELS_JSON" "$HOST" "$id" "$name" "$image" "$reasoning" "$ctx")"
	if [ "$added" = added ]; then
		ok "已加進 config/hosts/$HOST.json：$id（看圖：$image，reasoning：$reasoning，context：$ctx）"
	else
		ok "config/hosts/$HOST.json 已經有 $id，不改"
	fi

	echo
	echo "下一步："
	echo "  先比較：bin/model-bench.sh --stop-bot --models $id${CURRENT:+,$CURRENT}"
	echo "  換過去：bin/model.sh use $id"
}

# --- rm --------------------------------------------------------------------
cmd_rm() {
	need_ollama rm
	[ $# -gt 0 ] || die "用法：bin/model.sh rm <模型> [<模型>...]"
	local installed; installed="$(ollama_models | cut -f1)"
	local name
	for name in "$@"; do
		name="${name%:latest}"
		# 刪除不接受只打開頭，避免刪錯
		grep -qxF "$name" <<<"$installed" || die "ollama 裡沒有 $name。現有的：
$(sed 's/^/  /' <<<"$installed")"
		[ "$name" = "$CURRENT" ] && die "$name 是目前在用的模型，不能刪。先用 bin/model.sh use 換成別的。"
		ollama rm "$name" >/dev/null
		ok "已從 ollama 刪除 $name"
	done
	echo "config/hosts/$HOST.json 的設定沒動；之後要再用，bin/model.sh pull 重新下載就好。"
}

case "${1:-list}" in
	list) shift || true; cmd_list "$@" ;;
	use) shift; cmd_use "$@" ;;
	pull) shift; cmd_pull "$@" ;;
	rm) shift; cmd_rm "$@" ;;
	-h|--help|help) usage ;;
	*) usage; exit 1 ;;
esac
