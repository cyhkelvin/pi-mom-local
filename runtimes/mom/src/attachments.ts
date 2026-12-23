/**
 * pi-mom-local: 把 Slack 附件分成「直接附給模型的圖片」和「只給路徑文字的其他檔」。
 *
 * 附件存在主機上（頻道目錄的上一層 + a.local），但 docker 沙箱裡的 agent 看到的是容器路徑
 * （/workspace + a.local）。檢查和讀檔要用主機路徑，給模型看的路徑文字才用容器路徑。
 * 之前兩者混用：用容器路徑在主機上 existsSync，永遠找不到，圖片從沒送進模型（#47）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent } from "@mariozechner/pi-ai";

const IMAGE_MIME_TYPES: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
};

export function getImageMimeType(filename: string): string | undefined {
	return IMAGE_MIME_TYPES[filename.toLowerCase().split(".").pop() || ""];
}

/**
 * @param attachments  Slack 附件，local 是相對於工作目錄的路徑（例："C123/attachments/1_a.png"）
 * @param hostRoot     主機上的工作目錄（頻道目錄的上一層），用來檢查和讀檔
 * @param agentRoot    agent 看到的工作目錄（docker 是 /workspace，host 模式和 hostRoot 相同）
 */
export function splitAttachments(
	attachments: { local: string }[],
	hostRoot: string,
	agentRoot: string,
): { images: ImageContent[]; otherPaths: string[] } {
	const images: ImageContent[] = [];
	const otherPaths: string[] = [];

	for (const a of attachments) {
		const hostPath = join(hostRoot, a.local);
		const agentPath = `${agentRoot}/${a.local}`;
		const mimeType = getImageMimeType(a.local);

		if (mimeType && existsSync(hostPath)) {
			try {
				images.push({ type: "image", mimeType, data: readFileSync(hostPath).toString("base64") });
				continue;
			} catch {
				// 讀不到就退回路徑文字
			}
		}
		otherPaths.push(agentPath);
	}

	return { images, otherPaths };
}
