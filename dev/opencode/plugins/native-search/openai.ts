type Citation = { url: string; title?: string }
type Result = { url: string; title?: string; content?: string; time: {} }

const INSTRUCTIONS =
	"Search the web for the user's query. Reply with a concise, factual summary of what the sources say, " +
	"citing every claim with a markdown link to its source. Don't ask questions or offer follow-ups."
// URLs may hold balanced parentheses, e.g. Wikipedia's ".../Bun_(software)".
const LINK = /\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g
const MAX_BYTES = 16 << 20

function results(summary: string, citations: Citation[]): Result[] {
	const byURL = new Map<string, Result>()
	const add = (url: string, title?: string) => {
		if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return
		const normalized = new URL(url)
		const query = normalized.search.slice(1).split("&")
		const untracked = query.filter((param) => !/^utm_source(?:=|$)/.test(param))
		if (untracked.length !== query.length) normalized.search = untracked.join("&")
		const key = normalized.href
		const result = byURL.get(key) ?? { url, time: {} }
		if (title && !result.title) result.title = title.replace(/^#\s*/, "")
		byURL.set(key, result)
		return result
	}
	for (const block of summary.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/).map((text) => text.trim())) {
		// Keep each paragraph once, under its first source; its other links stay inline.
		let owner: Result | undefined
		for (const [, title, url] of block.matchAll(LINK)) {
			const result = add(url, title)
			if (!result || owner) continue
			owner = result
			result.content = result.content ? `${result.content}\n\n${block}` : block
		}
	}
	for (const { url, title } of citations) add(url, title)
	return [...byURL.values()]
}

async function read(body: ReadableStream<Uint8Array> | null) {
	const reader = body?.getReader()
	if (!reader) return ""
	const decoder = new TextDecoder()
	let text = ""
	let bytes = 0
	try {
		while (true) {
			const { value, done } = await reader.read()
			if (done) return text + decoder.decode()
			if ((bytes += value.byteLength) > MAX_BYTES) {
				void reader.cancel().catch(() => {})
				throw new Error(`response exceeds ${MAX_BYTES} bytes`)
			}
			text += decoder.decode(value, { stream: true })
		}
	} finally {
		reader.releaseLock()
	}
}

type ResponseEvent = {
	type?: string
	message?: string
	item?: { type?: string; content?: { type?: string; text?: string; annotations?: Annotation[] }[] }
	error?: { message?: string }
	response?: { error?: { message?: string }; incomplete_details?: { reason?: string } }
}
type Annotation = { type?: string; url?: string; title?: string; start_index: number; end_index: number }

export async function searchOpenAI(input: {
	providerID: string; url: string; headers: Record<string, string>; model: string; effort: string; query: string; signal: AbortSignal
	proxyHeaders?: Readonly<Record<string, string>>
}) {
	const { providerID, url, model, effort, query, signal } = input
	const headers = new Headers(input.proxyHeaders)
	for (const [name, value] of Object.entries(input.headers)) headers.set(name, value)
	headers.set("content-type", "application/json")
	headers.set("accept", "text/event-stream")
	const response = await fetch(url, {
		method: "POST",
		redirect: "error",
		headers,
		body: JSON.stringify({
			model,
			instructions: INSTRUCTIONS,
			input: [{ type: "message", role: "user", content: [{ type: "input_text", text: query }] }],
			tools: [{ type: "web_search" }],
			tool_choice: "required",
			reasoning: { effort },
			store: false,
			stream: true, // the Codex backend only streams
		}),
		signal,
	})
	const body = await read(response.body)
	if (!response.ok) throw new Error(`${providerID}: HTTP ${response.status} ${body.slice(0, 300)}`)
	const summary: string[] = []
	const citations: Citation[] = []
	let completed = false
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue
		const data = line.slice(5).trim()
		if (!data || data === "[DONE]") continue
		const event = JSON.parse(data) as ResponseEvent | null
		if (!event) continue
		const { type, item, message, error, response } = event
		if (type === "error" || type === "response.failed" || type === "response.incomplete") {
			const reason = message ?? error?.message ?? response?.error?.message ?? response?.incomplete_details?.reason
			throw new Error(`${providerID}: ${type}${reason ? `: ${reason}` : ""}`)
		}
		completed ||= type === "response.completed"
		if (type !== "response.output_item.done" || item?.type !== "message" || !Array.isArray(item.content)) continue
		for (const part of item.content) {
			if (part?.type !== "output_text" || typeof part.text !== "string") continue
			let text: string = part.text
			const links = [...text.matchAll(LINK)]
			const spans = Array.isArray(part.annotations) ? part.annotations.filter((a) =>
				a?.type === "url_citation" && typeof a.url === "string" && /^https?:\/\//i.test(a.url) &&
				URL.canParse(a.url) && Number.isInteger(a.start_index) && Number.isInteger(a.end_index) &&
				0 <= a.start_index && a.start_index <= a.end_index && a.end_index <= text.length,
			) : []
			for (const { url, title, start_index: start, end_index: end } of spans.sort((a, b) => b.end_index - a.end_index)) {
				if (!url) continue
				const name = typeof title === "string" ? title : undefined
				citations.push({ url, title: name })
				if (!links.some((link) => link[2] === url && link.index <= end && link.index + link[0].length >= start))
					text = `${text.slice(0, end)} [${name?.replace(/[\[\]\r\n]/g, " ") || "source"}](${url})${text.slice(end)}`
			}
			summary.push(text)
		}
	}
	if (!completed) throw new Error(`${providerID}: the response stream ended before completing`)
	return results(summary.join("\n\n"), citations)
}
