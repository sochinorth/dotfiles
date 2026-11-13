import { afterEach, expect, mock, test } from "bun:test"

mock.module("@opencode/plugin", () => ({ Plugin: { define: (definition: unknown) => definition } }))
const { default: plugin } = await import("./index")
const fetch = globalThis.fetch
afterEach(() => { globalThis.fetch = fetch })

async function searcher(options = {}) {
	const hooks: Record<string, (event: any) => any> = {}
	const providers = new Map<string, any>()
	const requests: { url: string; headers: Headers; body: any }[] = []
	const credentials: Record<string, any> = {
		openai: { type: "key", key: "openai-key" },
		"codex-sale": { type: "key", key: "codex-sale-key" },
		routerhub: { type: "key", key: "routerhub-key" },
	}
	const proxies: Record<string, any> = {
		"codex-sale": { integrationID: "codex-sale", settings: { baseURL: "https://codex.sale/v1" } },
		routerhub: { integrationID: "routerhub", settings: { baseURL: "https://routerhub.si/v1" } },
	}
	globalThis.fetch = mock(async (url: any, init: any) => {
		requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) })
		return new Response([
			{ type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "A [source](https://example.com/)." }] } },
			{ type: "response.completed" },
		].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n")
	}) as any
	const cleanup = await plugin.setup({
		options,
		provider: { get: async ({ providerID }: any) => ({ data: proxies[providerID] }) },
		integration: { connection: {
			active: async (id: string) => credentials[id] && { id },
			resolve: async ({ id }: any) => credentials[id],
		} },
		session: { hook: async (name: string, hook: any) => { hooks[name] = hook } },
		tool: { hook: async (name: string, hook: any) => { hooks[name] = hook } },
		websearch: {
			transform: async (edit: any) => edit({ add: (provider: any) => providers.set(provider.id, provider) }),
			query: async () => ({ data: { results: [{ url: "https://fallback.example/", time: {} }] } }),
		},
	} as any)
	let sequence = 0
	return {
		requests, credentials, proxies, cleanup,
		async search(providerID: string, modelID = "gpt-6.1-sol", searchID = "native") {
			const id = String(++sequence)
			const query = `query ${id}`
			await hooks.context({ sessionID: "session", model: { providerID, id: modelID } })
			await hooks["execute.before"]({ tool: "websearch", id, sessionID: "session", input: { query } })
			try {
				return await providers.get(searchID).execute({ query }, { signal: new AbortController().signal })
			} finally {
				await hooks["execute.after"]({ id })
			}
		},
	}
}

for (const [providerID, endpoint] of [
	["codex-sale", "https://codex.sale/v1/responses"],
	["routerhub", "https://routerhub.si/v1/responses"],
	["openai", "https://api.openai.com/v1/responses"],
]) test(`${providerID} GPT searches use its own endpoint and key`, async () => {
	const s = await searcher()
	try {
		const results = await s.search(providerID)
		expect(s.requests).toHaveLength(1)
		expect(s.requests[0].url).toBe(endpoint)
		expect(s.requests[0].headers.get("authorization")).toBe(`Bearer ${providerID}-key`)
		expect(s.requests[0].body.tools).toEqual([{ type: "web_search" }])
		expect(results[0].url).toBe("https://example.com/")
	} finally { s.cleanup?.() }
})

test("proxy searches honor configured endpoint, integration and search model", async () => {
	const s = await searcher({ openai: { model: "gpt-6-luna-custom", effort: "high" } })
	try {
		s.proxies.routerhub = { integrationID: "custom", settings: { baseURL: "https://proxy.example/v2/" } }
		s.credentials.custom = { type: "key", key: "custom-key" }
		delete s.credentials.openai
		await s.search("routerhub", "openai/gpt-6.1-sol")
		expect(s.requests[0].url).toBe("https://proxy.example/v2/responses")
		expect(s.requests[0].headers.get("authorization")).toBe("Bearer custom-key")
		expect(s.requests[0].body.model).toBe("gpt-6-luna-custom")
		expect(s.requests[0].body.reasoning).toEqual({ effort: "high" })
	} finally { s.cleanup?.() }
})

test("non-GPT proxy models keep the configured fallback", async () => {
	const s = await searcher({ fallback: "other-search" })
	try {
		for (const provider of ["codex-sale", "routerhub"])
			for (const model of ["glm-5.3", "deepseek-v4.1", "gemini-4-argon", "kimi-k3.1-pro"])
				expect((await s.search(provider, model))[0].url).toBe("https://fallback.example/")
		expect(s.requests).toHaveLength(0)
	} finally { s.cleanup?.() }
})

test("a missing proxy key fails without sending the query to OpenAI", async () => {
	const s = await searcher()
	try {
		delete s.credentials.routerhub
		await expect(s.search("routerhub")).rejects.toThrow("routerhub: no API key")
		expect(s.requests).toHaveLength(0)
	} finally { s.cleanup?.() }
})

test("an invalid proxy endpoint fails without sending its key to OpenAI", async () => {
	const s = await searcher()
	try {
		delete s.proxies.routerhub.settings.baseURL
		await expect(s.search("routerhub")).rejects.toThrow("routerhub: no usable baseURL")
		expect(s.requests).toHaveLength(0)
	} finally { s.cleanup?.() }
})

test("explicit OpenAI search still uses the OpenAI connection", async () => {
	const s = await searcher()
	try {
		s.credentials.openai = { type: "oauth", methodID: "chatgpt-browser", access: "chatgpt-token", metadata: { accountID: "account" } }
		await s.search("routerhub", "gpt-6.1-sol", "openai")
		expect(s.requests[0].url).toBe("https://chatgpt.com/backend-api/codex/responses")
		expect(s.requests[0].headers.get("authorization")).toBe("Bearer chatgpt-token")
		expect(s.requests[0].headers.get("chatgpt-account-id")).toBe("account")
	} finally { s.cleanup?.() }
})
