#!/usr/bin/env bash
# 用同一組題目比較本地對話模型：mom 真正的 system prompt 和工具定義，模擬的工具結果，自動評分。
# 說明見 docs/model-bench.md。
#
# 用法：bin/model-bench.sh [--models a,b,c] [--cases greet,search] [--repeat N] [--stop-bot] [其他參數]
#   --models    config/hosts/<HOST>.json 裡的模型 id，逗號分隔（預設 config/agent.env 的 LLM_MODEL）
#   --cases     只跑這幾題（預設全部；題目 id 見 docs/model-bench.md）
#   --repeat    每題跑幾次（預設 1）
#   --stop-bot  bot 在跑的話先停掉，測完再啟動（bot 和測試會搶同一張顯示卡）
#   其他參數直接交給 runtimes/mom/dist/bench/run.js：--out DIR、--max-steps N、--timeout 秒、--no-image-tool
#   --regrade DIR  改了評分規則後，重算已經跑完的結果（不重跑模型）
#
# 結果：$STATE_DIR/bench/<時間>/report.md（報表）、results.json（每一步的原始紀錄）、system-prompt.txt
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_config
# 不需要 Slack token，所以不用 require_config，只檢查模型設定檔
[ -f "$MOM_MODELS_JSON" ] || die "找不到 $MOM_MODELS_JSON（config/agent.env 的 HOST=$HOST）"

[ "$HOST" = ollama ] || echo "⚠ 載入時間和 VRAM 只量得到 ollama；$HOST 只會有分數和速度"

ARGS=()
STOP_BOT=0
REGRADE=0
for a in "$@"; do
	if [ "$a" = "--stop-bot" ]; then STOP_BOT=1; else ARGS+=("$a"); fi
	[ "$a" = "--regrade" ] && REGRADE=1
done

DIST="$REPO_ROOT/runtimes/$RUNTIME/dist/bench/run.js"
[ -f "$DIST" ] || die "找不到 $DIST。先跑 runtimes/$RUNTIME/build"

# bot 在跑時，它的模型會佔著顯示卡，測出來的速度和 VRAM 都不準
bot_running() {
	if command -v systemctl >/dev/null && systemctl --user is-active --quiet pi-mom 2>/dev/null; then return 0; fi
	[ -f "$STATE_DIR/$RUNTIME.pid" ] && kill -0 "$(cat "$STATE_DIR/$RUNTIME.pid")" 2>/dev/null
}
RESTART=""
# 重新評分不會用到模型，bot 可以照常跑
if [ "$REGRADE" = 0 ] && bot_running; then
	[ "$STOP_BOT" = 1 ] || die "bot 正在跑，會和測試搶顯示卡。加 --stop-bot 讓腳本先停掉、測完再啟動，或自己先停。"
	if command -v systemctl >/dev/null && systemctl --user is-active --quiet pi-mom 2>/dev/null; then
		info "暫停 bot（systemctl --user stop pi-mom）"
		systemctl --user stop pi-mom
		RESTART="systemctl --user start pi-mom"
	else
		"$REPO_ROOT/bin/stop.sh"
		RESTART="$REPO_ROOT/bin/start.sh"
	fi
	# 不管測試成功、失敗或被 Ctrl-C，都把 bot 啟動回來
	trap 'info "啟動 bot"; $RESTART' EXIT
fi

cd "$REPO_ROOT/runtimes/$RUNTIME"
node dist/bench/run.js "${ARGS[@]}"
