import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"

const MEDIA = "media"
// Per-image resizing does not bound a history replay after a Codex reconnect.
// Leave room for the rest of the request. This is a local budget, not an API limit.
const INLINE_BYTES = 8 * 1024 * 1024
const RETAIN_BYTES = 5 * 1024 * 1024
const EXT = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"]])

async function archive(dir: string, uri: string, prefix: string, ext: string) {
	const encoded = uri.slice(prefix.length)
	const bytes = Buffer.from(encoded, "base64")
	if (bytes.length === 0 || bytes.toString("base64") !== encoded) return
	const root = join(dir, MEDIA)
	const path = join(root, `${createHash("sha256").update(bytes).digest("hex")}.${ext}`)
	try {
		if (bytes.equals(await readFile(path))) return path
	} catch (e: any) {
		if (e?.code !== "ENOENT") throw e
	}
	try {
		// The transcript already exists. Do not recreate it if the session moved or was deleted.
		await mkdir(root, { mode: 0o700 })
	} catch (e: any) {
		if (e?.code !== "EEXIST") throw e
	}
	const temp = `${path}.${randomUUID()}.tmp`
	try {
		await writeFile(temp, bytes, { flag: "wx", mode: 0o600 })
		await rename(temp, path)
		return path
	} finally {
		await rm(temp, { force: true }).catch(() => {})
	}
}

/** A map key can point straight to an archived image, not just into the text transcript. */
export function archiveKey(dir: string, key: string) {
	const file = basename(key)
	if (!/^[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/.test(file)) return
	const path = join(dir, MEDIA, file)
	if (key === file || key === path) return path
}

function readResult(part: SessionRequestMessage["content"][number]) {
	return part.type === "tool-result" && part.name === "read" && !part.providerExecuted && part.result.type === "content" ? part : undefined
}

function* readImages(messages: SessionRequestMessage[]) {
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]
		if (message.role !== "tool" && message.role !== "assistant") continue
		for (let j = 0; j < message.content.length; j++) {
			const part = readResult(message.content[j])
			if (!part || part.result.type !== "content") continue
			for (let k = 0; k < part.result.value.length; k++) {
				const item = part.result.value[k]
				if (item.type !== "file") continue
				const ext = EXT.get(item.mime)
				const prefix = `data:${item.mime};base64,`
				if (ext && item.uri.startsWith(prefix)) yield { i, j, k, ext, prefix, uri: item.uri }
			}
		}
	}
}

/** Bound the inline read images in a request without editing the stored tool outputs. */
export async function boundReadImages(
	messages: SessionRequestMessage[],
	directory: () => Promise<string | undefined>,
	onError: (error: unknown) => void,
	allowFreshOversized: boolean,
) {
	const images = [...readImages(messages)]
	let first = 0
	let size = 0
	for (let i = 0; i < images.length; i++) {
		size += images[i].uri.length
		if (size <= INLINE_BYTES) continue
		// Drop a batch so that adding the next image usually leaves the request
		// prefix unchanged. Recompute the same cutoff on retries and reconnects.
		while (size > RETAIN_BYTES && first < i) size -= images[first++].uri.length
		// Leave a just-read image to the provider's normal limits on a primary step.
		const fresh = allowFreshOversized && i === images.length - 1 && messages.slice(images[i].i + 1).every((m) => m.role === "tool")
		if (size > INLINE_BYTES && !fresh) size -= images[first++].uri.length
	}
	if (first === 0) return
	const dir = await directory().catch(onError)
	if (!dir) return
	let failed = false
	for (let n = 0; n < first; n++) {
		const { i, j, k, ext, prefix, uri } = images[n]
		let file: string | undefined
		try {
			file = await archive(dir, uri, prefix, ext)
		} catch (e) {
			// An unreadable archive is not a substitute for the image.
			if (!failed) onError(e)
			failed = true
		}
		if (!file) continue
		const message = messages[i]
		const content = [...message.content]
		const part = readResult(content[j])
		if (!part || part.result.type !== "content") continue
		const value = [...part.result.value]
		value[k] = { type: "text", text: `Archived image from read. Reopen with read: ${file}` }
		content[j] = { ...part, result: { type: "content", value } }
		messages[i] = Object.assign(Object.create(Object.getPrototypeOf(message)), message, { content })
	}
}
