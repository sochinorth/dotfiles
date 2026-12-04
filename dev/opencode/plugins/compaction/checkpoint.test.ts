import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkpoint } from "./checkpoint"
import { boundReadImages } from "./media"
import { transcript } from "./transcript"

const SESSION = "ses_media"
const MODEL = { providerID: "openai", id: "astra", limit: { output: 1000 }, settings: { compaction: { type: "native" } } }
const roots: string[] = []
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const image = (bytes: Buffer) => ({ type: "file", mime: "image/png", uri: `data:image/png;base64,${bytes.toString("base64")}` })
const tool = (id: string, value: unknown[], name = "read") => ({
	role: "tool",
	content: [{ type: "tool-result", id, name, result: { type: "content", value } }],
})
const values = (request: any, i: number) => request.messages[i].content[0].result.value

async function setup(messages: any[]) {
	const root = mkdtempSync(join(tmpdir(), "compaction-media-test-"))
	roots.push(root)
	;(globalThis as any)[Symbol.for("sochinorth.scratchpad")] = { dirs: new Map([[SESSION, root]]) }
	const hooks = new Map<string, (event: any) => Promise<void>>()
	const dispatch = async (kind: string, model = MODEL, history = messages) => {
		const request: any = { sessionID: SESSION, messages: [...history], options: {}, model }
		await hooks.get(kind)?.(request)
		return request
	}
	const indexRequests: any[] = []
	let indexReply = "## Must know\nWork is in progress.\n## Map\nOpen the captured images if necessary."
	const ctx = {
		storage: { get: async () => [] },
		model: { transform: async () => {}, list: async () => ({ data: [MODEL] }) },
		session: {
			hook: async (name: string, run: (event: any) => Promise<void>) => {
				hooks.set(name, run)
			},
			context: async () => [],
			get: async () => ({ location: { directory: root } }),
			generate: async () => {
				indexRequests.push(await dispatch("generate"))
				return { text: indexReply }
			},
		},
		command: { transform: async () => {} },
		event: { async *subscribe() {} },
	} as any
	const t = transcript(ctx)
	await checkpoint(ctx, t)
	const dir = (await t.dir(SESSION))!
	return {
		dispatch,
		dir,
		indexRequests,
		setIndexReply(text: string) {
			indexReply = text
		},
	}
}

test("bounds primary, index, and native compaction replay without changing the saved tool results", async () => {
	const captured = Buffer.alloc(3 * 1024 * 1024, 17)
	const oldImage = image(captured)
	const recent = image(Buffer.alloc(4 * 1024 * 1024, 29))
	const note = { type: "text", text: "Observations about the older image" }
	const pdf = { type: "file", mime: "application/pdf", uri: "data:application/pdf;base64,JVBERg==" }
	const attachment = { role: "user", content: [{ type: "media", media: { uri: oldImage.uri } }] }
	const otherTool = tool("other", [oldImage], "another_tool")
	const messages = [attachment, tool("older", [oldImage, note, oldImage, pdf]), otherTool, tool("newer", [recent])]
	const s = await setup(messages)
	const primary = await s.dispatch("context")
	const [reference] = values(primary, 1)
	expect(reference.type).toBe("text")
	const path = reference.text.match(/\/[^\n]+\.png/)?.[0]
	expect(path?.startsWith(join(s.dir, "media") + "/")).toBe(true)
	expect(readFileSync(path!).equals(captured)).toBe(true)
	expect(readdirSync(join(s.dir, "media"))).toHaveLength(1)
	expect(values(primary, 1)).toEqual([reference, note, reference, pdf])
	expect(primary.messages[0]).toEqual(attachment)
	expect(primary.messages[1].content[0].id).toBe("older")
	expect(primary.messages[2]).toEqual(otherTool)
	expect(values(primary, 3)).toEqual([recent])
	expect(values({ messages }, 1)).toEqual([oldImage, note, oldImage, pdf])

	s.setIndexReply(`## Must know\nKeep working.\n## Map\n- Captured output: \`${path}\`\n- Other output: \`not-saved.png\``)
	const compaction = await s.dispatch("compaction")
	expect(values(s.indexRequests[0], 1)).toEqual([reference, note, reference, pdf])
	expect(values(compaction, 1)).toEqual([reference, note, reference, pdf])
	expect(compaction.result).toBeUndefined()
	writeFileSync(path!, Buffer.alloc(captured.length, 19))
	const followup = await s.dispatch("context")
	expect(values(followup, 1)).toEqual(values(primary, 1))
	expect(readFileSync(path!).equals(captured)).toBe(true)
	expect(readdirSync(join(s.dir, "media"))).toHaveLength(1)
	const after = await s.dispatch("context", MODEL, [{ role: "assistant", content: [{ type: "compaction", id: "cmp_test" }] }])
	const index = after.messages[1].content[0].text
	expect(index).toContain(`Captured output: \`${path}\`\n`)
	expect(index).toContain("Other output: `not-saved.png` (not in transcript)")
})

test("makes room in one replay so the next image does not rewrite the prefix again", async () => {
	const history = Array.from({ length: 5 }, (_, i) => tool(`read${i}`, [image(Buffer.alloc(1600 * 1024, i))]))
	const s = await setup(history)
	const first = await s.dispatch("context", MODEL, history.slice(0, 4))
	expect(first.messages.map((_: unknown, i: number) => values(first, i)[0].type)).toEqual(["text", "text", "file", "file"])
	const next = await s.dispatch("context")
	expect(next.messages.slice(0, 4)).toEqual(first.messages)
	expect(values(next, 4)).toEqual(values({ messages: history }, 4))
})

test("keeps a fresh oversized read visible to the agent and reduces it for auxiliary requests", async () => {
	const large = [tool("large", [image(Buffer.alloc(7 * 1024 * 1024, 41))])]
	const s = await setup(large)
	expect((await s.dispatch("context")).messages).toEqual(large)
	const reduced = await s.dispatch("generate")
	const reference = values(reduced, 0)[0]
	expect(reference.type).toBe("text")
	expect((await s.dispatch("context")).messages).toEqual(large)
	const user = { role: "user", content: [{ type: "text", text: "Continue with the next task." }] }
	const later = await s.dispatch("context", MODEL, [...large, user])
	expect(values(later, 0)).toEqual([reference])
})

test("does not recreate a scratchpad that moved after path resolution", async () => {
	const history = [tool("large", [image(Buffer.alloc(7 * 1024 * 1024, 41))])]
	const s = await setup(history)
	const messages = [...history]
	await boundReadImages(messages as any, async () => {
		renameSync(s.dir, `${s.dir}-moved`)
		return s.dir
	}, () => {}, false)
	expect(messages).toEqual(history)
	expect(existsSync(s.dir)).toBe(false)
})

test("keeps images inline for small histories, other providers, or a failed save", async () => {
	const small = [tool("small", [image(Buffer.from("small"))])]
	const light = await setup(small)
	expect((await light.dispatch("generate")).messages).toEqual(small)
	expect(readdirSync(light.dir)).not.toContain("media")

	const large = [tool("large", [image(Buffer.alloc(7 * 1024 * 1024, 41))])]
	const heavy = await setup(large)
	expect((await heavy.dispatch("generate", { ...MODEL, providerID: "anthropic" })).messages).toEqual(large)
	expect(readdirSync(heavy.dir)).not.toContain("media")
	writeFileSync(join(heavy.dir, "media"), "not a directory")
	expect((await heavy.dispatch("generate")).messages).toEqual(large)
})
