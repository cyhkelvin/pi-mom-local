#!/usr/bin/env bash
# bin/model.sh 的測試。
#
# 不碰真的 bot、ollama 和 config/agent.env：把 bin/ 和模型設定檔複製到暫存目錄，
# 用假的 ollama、systemctl、curl（放在 PATH 最前面）記錄被怎麼呼叫。
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
REPO="$PWD"

pass=0; fail=0
ok() { echo "  ✅ $1"; pass=$((pass+1)); }
no() { echo "  ❌ $1"; shift; [ $# -gt 0 ] && echo "$*" | sed 's/^/     /'; fail=$((fail+1)); }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else no "$name"; fi; }

# --- 造一個隔離的環境 --------------------------------------------------------
setup() {
	T="$(mktemp -d)"
	mkdir -p "$T/repo/config/hosts" "$T/fake" "$T/home"
	cp -R "$REPO/bin" "$T/repo/bin"
	cp "$REPO/config/hosts/ollama.json" "$T/repo/config/hosts/"
	# 真的 agent.env 放在別處、用 symlink 指過去（部署時有人這樣放；改設定不能把 symlink 弄壞）
	cat >"$T/agent.env.real" <<-EOF
		MOM_SLACK_APP_TOKEN=xapp-test
		# 註解要保留
		HOST=ollama
		LLM_MODEL=qwen3.5-32k
		RUNTIME=mom
	EOF
	ln -s "$T/agent.env.real" "$T/repo/config/agent.env"
	printf '%s\n' "qwen3.5-32k:latest 3.3 GB" "qwen3.5:4b 3.3 GB" "gemma4-32k:latest 6.6 GB" "gemma4:latest 6.6 GB" "lfm3-32k:latest 1.1 GB" >"$T/fake/models"

	cat >"$T/fake/ollama" <<-'EOF'
		#!/usr/bin/env bash
		F="$(dirname "$0")"
		echo "ollama $*" >>"$F/calls"
		case "$1" in
			list) echo "NAME ID SIZE MODIFIED"; while read -r n a b; do echo "$n abc123 $a $b 1 day ago"; done <"$F/models" ;;
			pull) grep -q "^$2 " "$F/models" || echo "$2 2.0 GB" >>"$F/models" ;;
			show) printf '  Model\n    architecture  x\n\n  Capabilities\n'; for c in ${FAKE_CAPS:-completion tools}; do echo "    $c"; done; printf '\n  Parameters\n    top_k 64\n' ;;
			create) cat >"$F/modelfile-$2"; echo "$2:latest 2.0 GB" >>"$F/models" ;;
			rm) grep -v "^$2\(:latest\)\? " "$F/models" >"$F/m.tmp"; mv "$F/m.tmp" "$F/models" ;;
		esac
	EOF
	# 假 systemctl：bot 在跑；restart 時照 bin/start.sh 的格式寫一行啟動紀錄
	cat >"$T/fake/systemctl" <<-EOF
		#!/usr/bin/env bash
		echo "systemctl \$*" >>"$T/fake/calls"
		case "\$*" in
			*is-active*) exit \${FAKE_BOT_DOWN:-0} ;;
			*restart*) m="\$(grep '^LLM_MODEL=' "$T/repo/config/agent.env" | cut -d= -f2)"
				echo "===== 2026-11-26 10:00:00 啟動 runtime=mom host=ollama model=\$m sandbox=docker:x =====" >>"$T/home/.pi-mom-local/logs/mom.log" ;;
		esac
	EOF
	cat >"$T/fake/curl" <<-EOF
		#!/usr/bin/env bash
		echo "curl \$*" >>"$T/fake/calls"
	EOF
	chmod +x "$T/fake/"*
	: >"$T/fake/calls"
}
run() { (cd "$T/repo" && HOME="$T/home" PATH="$T/fake:$PATH" MODEL_SH_WAIT=3 bin/model.sh "$@" 2>&1); }
llm() { grep '^LLM_MODEL=' "$T/agent.env.real" | cut -d= -f2; }
called() { grep -q -- "$1" "$T/fake/calls"; }
json_has() { node -e 'const c=require(process.argv[1]); process.exit(c.providers.ollama.models.filter(m=>m.id===process.argv[2]).length===Number(process.argv[3])?0:1)' "$T/repo/config/hosts/ollama.json" "$1" "${2:-1}"; }

# --- list ------------------------------------------------------------------
echo "list"
setup
out="$(run)"
check "沒有參數等於 list，標出目前的模型" grep -q '★ *qwen3.5-32k' <<<"$out"
check "列出 ollama 裡的原始模型，但標成 bot 不能用" grep -qE '^ +qwen3.5:4b +3.3 GB +-$' <<<"$out"
check "不列 ollama 裡沒有的模型（json 裡的 ling3-tiny-32k）" bash -c '! grep -q ling3 <<<"$1"' _ "$out"
check "會看圖的模型有標示" grep -qE 'gemma4-32k +6.6 GB +✓ +✓ +32768' <<<"$out"
rm -rf "$T"

# --- list ollama / list llamacpp ---------------------------------------------
echo "list ollama／llamacpp（產圖）"
setup
img="$T/home/.pi-mom-local/models/image"
mkdir -p "$img/flux2/loras/sub" "$img/flux2/nsfw" "$img/flux3"
for f in flux2/flux-2-klein-4b-Q4_0.gguf flux2/Qwen3-4B-abliterated.Q4_K_M.gguf flux2/flux2-klein-vae.safetensors \
	flux2/loras/a.safetensors flux2/loras/sub/b.safetensors flux2/nsfw/n.safetensors flux3/flux3.gguf flux3/notes.txt; do
	head -c 2048 /dev/zero >"$img/$f"
done
echo "IMAGE_NSFW_LORA=n.safetensors" >>"$T/agent.env.real"
out="$(run list)"
check "list 同時列對話模型和產圖模型" bash -c 'grep -q "== 對話模型" <<<"$1" && grep -q "== 產圖模型" <<<"$1"' _ "$out"
out="$(run list ollama)"
check "list ollama 只列對話模型" bash -c 'grep -q "qwen3.5-32k" <<<"$1" && ! grep -q "產圖" <<<"$1"' _ "$out"
out="$(run list llamacpp)"
check "list llamacpp 只列產圖模型" bash -c '! grep -q "對話模型" <<<"$1" && grep -q "flux3.gguf" <<<"$1"' _ "$out"
check "在用的那組標 ★，檔案標出用途" bash -c 'grep -qE "^★ +flux2 +flux-2-klein-4b-Q4_0.gguf .*擴散模型" <<<"$1" && grep -q "Qwen3-4B-abliterated.Q4_K_M.gguf .*文字編碼器" <<<"$1" && grep -q "VAE（IMAGE_VAE）" <<<"$1"' _ "$out"
check "LoRA 含子資料夾；沒設 IMAGE_LORA 時排序第一個是預設" bash -c 'grep -q "loras/a.safetensors .*--lora 的預設" <<<"$1" && grep -q "loras/sub/b.safetensors" <<<"$1"' _ "$out"
check "NSFW LoRA 標出有設定" grep -q "nsfw/n.safetensors .*IMAGE_NSFW_LORA" <<<"$out"
check "不在用的那組也列出來，非模型檔不列" bash -c 'grep -qE "^ +flux3 " <<<"$1" && ! grep -q notes.txt <<<"$1"' _ "$out"
check "list sd、list image 是同一個" bash -c 'test "$1" = "$2"' _ "$(run list sd)" "$out"
check "沒有警告缺檔" bash -c '! grep -q "不存在" <<<"$1"' _ "$out"
rm "$img/flux2/flux2-klein-vae.safetensors"
out="$(run list llamacpp)"
check "設定的檔案不存在時警告" grep -q "⚠ 設定的檔案不存在.*IMAGE_VAE=flux2-klein-vae.safetensors" <<<"$out"
sleep 300 & dummy=$!; disown "$dummy" 2>/dev/null
echo "$dummy" >"$T/home/.pi-mom-local/sd-server.pid"
check "顯示 sd-server 正在跑" grep -q "sd-server：執行中（PID $dummy）" <<<"$(run list llamacpp)"
kill "$dummy" 2>/dev/null
out="$(run list foo)"
check "不認得的種類會說明用法" grep -q "list \[ollama|llamacpp\]" <<<"$out"
rm -rf "$T"

# --- use -------------------------------------------------------------------
echo "use"
setup
out="$(run use gemma)"
check "只打開頭（gemma）就能切換" test "$(llm)" = gemma4-32k
check "agent.env 其他行原封不動" grep -q '^# 註解要保留$' "$T/agent.env.real"
check "agent.env 的 symlink 沒被換成一般檔案" test -L "$T/repo/config/agent.env"
check "把舊模型從顯示卡卸下" called '"model":"qwen3.5-32k","keep_alive":0'
check "重啟 bot" called 'systemctl --user restart pi-mom'
check "確認 bot 用新模型啟動" grep -q 'bot 已重啟，使用 gemma4-32k' <<<"$out"

out="$(run use gemma4-32k)"
check "已經在用就不重啟" grep -q '已經在用 gemma4-32k' <<<"$out"

out="$(run use l)"
check "撞名時不切換，列出候選" bash -c 'grep -q "不只一個" <<<"$1" && grep -q lfm3-32k <<<"$1"' _ "$out"
check "撞名時設定不變" test "$(llm)" = gemma4-32k

out="$(run use ling3-tiny-32k)"
check "ollama 裡沒有的模型不切換，提示 pull" bash -c 'grep -q "bin/model.sh pull" <<<"$1"' _ "$out"
check "沒切換時設定不變" test "$(llm)" = gemma4-32k

: >"$T/fake/calls"
out="$(run use qwen3.5-32k --no-restart)"
check "--no-restart 只改設定" bash -c 'test "$1" = qwen3.5-32k && ! grep -q restart "$2"' _ "$(llm)" "$T/fake/calls"

: >"$T/fake/calls"
out="$(FAKE_BOT_DOWN=1 run use lfm3)"
check "bot 沒在跑時只改設定、不重啟" bash -c 'test "$1" = lfm3-32k && grep -q "下次啟動" <<<"$2" && ! grep -q restart "$3"' _ "$(llm)" "$out" "$T/fake/calls"
rm -rf "$T"

# --- pull ------------------------------------------------------------------
echo "pull"
setup
before="$(cat "$T/repo/config/hosts/ollama.json")"
out="$(FAKE_CAPS="completion vision tools thinking" run pull hf.co/Org/Foo-Bar-GGUF:Q4_K_M)"
check "下載原始模型" called 'ollama pull hf.co/Org/Foo-Bar-GGUF:Q4_K_M'
check "預設 id：去掉路徑、tag、-gguf，加上 -32k" test -f "$T/fake/modelfile-foo-bar-32k"
check "建立的 Modelfile 設 num_ctx 32768" grep -qx 'PARAMETER num_ctx 32768' "$T/fake/modelfile-foo-bar-32k"
check "加進模型設定檔" json_has foo-bar-32k
check "有 vision 就設成會看圖、有 thinking 就設 reasoning" node -e 'const m=require(process.argv[1]).providers.ollama.models.find(m=>m.id==="foo-bar-32k"); process.exit(m.input?.includes("image") && m.reasoning===true && m.contextWindow===32768 ? 0 : 1)' "$T/repo/config/hosts/ollama.json"
check "模型設定檔原本的內容一行都沒變（只有新增）" bash -c 'diff <(echo "$1") "$2" | grep -q "^<" && exit 1 || exit 0' _ "$before" "$T/repo/config/hosts/ollama.json"
check "不會自動切換" test "$(llm)" = qwen3.5-32k

out="$(FAKE_CAPS="completion vision tools thinking" run pull hf.co/Org/Foo-Bar-GGUF:Q4_K_M)"
check "重複 pull 不會重複加設定" json_has foo-bar-32k 1
check "重複 pull 不會重建模型" grep -q '已經有 foo-bar-32k，不重建' <<<"$out"

out="$(FAKE_CAPS="completion" run pull tiny:1b --id tiny-16k --ctx 16384)"
check "--id、--ctx 有作用；沒有 vision 就不設看圖" node -e 'const m=require(process.argv[1]).providers.ollama.models.find(m=>m.id==="tiny-16k"); process.exit(m && !m.input && m.reasoning===false && m.contextWindow===16384 ? 0 : 1)' "$T/repo/config/hosts/ollama.json"
check "沒有 tools 時警告" grep -q '沒有標示支援工具呼叫' <<<"$out"
check "設定檔仍是合法 JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$T/repo/config/hosts/ollama.json"
rm -rf "$T"

# --- rm --------------------------------------------------------------------
echo "rm"
setup
out="$(run rm qwen3.5-32k)"
check "正在用的模型不能刪" bash -c 'grep -q "目前在用" <<<"$1" && ! grep -q "ollama rm" "$2"' _ "$out" "$T/fake/calls"
out="$(run rm gemma4-3)"
check "要打完整名稱，只打開頭不刪" bash -c '! grep -q "ollama rm" "$1"' _ "$T/fake/calls"
out="$(run rm gemma4-32k gemma4:latest)"
check "可以一次刪多個（含 :latest 寫法）" bash -c 'grep -q "ollama rm gemma4-32k" "$1" && grep -q "ollama rm gemma4$" "$1"' _ "$T/fake/calls"
check "設定檔不動" json_has gemma4-32k
rm -rf "$T"

echo
echo "通過 $pass，失敗 $fail"
[ "$fail" = 0 ]
