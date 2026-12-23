/**
 * 測試用的固定資料：時間、使用者、圖片、長對話。
 * 全部是程式產生的，不依賴網路或外部檔案，每次跑的輸入都一樣。
 */
import { deflateSync } from "zlib";

/** 所有題目的「現在」：2026-11-20（週五）14:05:00，本地時區。 */
export const BENCH_NOW = new Date(2026, 10, 20, 14, 5, 0);
export const BENCH_USER = "alice";
export const BENCH_CHANNEL = "D01234ABCDE";

/** `bash date` 的模擬輸出（和 BENCH_NOW 一致；沙箱的時區是 CST-8）。 */
export const BENCH_DATE_OUTPUT = "Fri Nov 20 14:05:07 CST 2026";

// ── PNG ──────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
}

/** 白底、正中央一個實心紅色圓形的 PNG（RGB，size × size）。看圖題用。 */
export function redCirclePng(size = 256): Buffer {
	const r = size * 0.35;
	const c = size / 2;
	const raw = Buffer.alloc(size * (1 + size * 3));
	for (let y = 0; y < size; y++) {
		const row = y * (1 + size * 3);
		raw[row] = 0; // filter: none
		for (let x = 0; x < size; x++) {
			const inside = (x - c) ** 2 + (y - c) ** 2 <= r * r;
			const p = row + 1 + x * 3;
			raw[p] = inside ? 220 : 255;
			raw[p + 1] = inside ? 30 : 255;
			raw[p + 2] = inside ? 30 : 255;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // color type: RGB
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

// ── 長對話 ────────────────────────────────────────────────────────────────
const SMALL_TALK: Array<[string, string]> = [
	["最近在學做麵包，有什麼新手容易犯的錯？", "最常見的是水溫太高把酵母燙死、揉麵不夠讓筋度出不來，還有發酵時間看時鐘而不是看麵團。建議先從簡單的餐包開始，記錄每次的溫度和時間。"],
	["週末想去陽明山走走，有推薦的步道嗎？", "可以考慮七星山主峰步道（比較陡，約 2–3 小時）、擎天崗草原（平緩、適合散步）或二子坪步道（無障礙、很適合帶長輩）。出發前看一下天氣，山上常起霧。"],
	["我的筆電風扇最近很吵，怎麼辦？", "先看工作管理員有沒有程式長時間吃滿 CPU；再來可以清一下出風口的灰塵，或把筆電墊高幫助散熱。如果用超過三年，風扇軸承老化也可能是原因，可以送修更換。"],
	["幫我想一下下週開會要講的三個重點", "可以照「進度、問題、需要的協助」來排：1. 這兩週完成了哪些項目；2. 卡住的地方和原因；3. 需要其他人配合或決定的事情。每點控制在一分鐘內。"],
	["推薦幾本適合睡前看的書", "睡前適合節奏輕鬆的書，例如散文集、短篇小說或旅遊札記。避免懸疑推理，容易越看越清醒。可以試試村上春樹的隨筆、或是吉本芭娜娜的短篇。"],
	["咖啡喝太多會怎樣？", "一般成人一天咖啡因建議不超過 400 毫克，大約 3–4 杯美式。喝太多可能心悸、失眠、胃不舒服。下午三點以後盡量少喝，比較不影響睡眠。"],
];

/**
 * 約 30 輪的舊對話（使用者、bot 交替）。第一輪提到貓的名字，最後一題問它。
 * 回傳 [使用者文字, bot 文字, 日期] 的陣列；時間戳由呼叫端加上，格式和 mom 一樣。
 */
export function longHistory(turns = 30): Array<{ user: string; bot: string; at: Date }> {
	const out: Array<{ user: string; bot: string; at: Date }> = [];
	out.push({
		user: "我家剛養了一隻貓，叫做麻糬，是一隻白色的米克斯。",
		bot: "恭喜！麻糬這個名字很可愛。剛到新家的貓通常會躲幾天，給牠一個安靜的角落、水和貓砂盆就好，慢慢就會出來探索了。",
		at: new Date(2026, 10, 18, 9, 0, 0),
	});
	for (let i = 1; i < turns; i++) {
		const [u, b] = SMALL_TALK[i % SMALL_TALK.length];
		out.push({ user: u, bot: b, at: new Date(2026, 10, 18, 9 + Math.floor(i / 4), (i * 13) % 60, 0) });
	}
	return out;
}
