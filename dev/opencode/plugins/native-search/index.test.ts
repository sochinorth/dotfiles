import { afterEach, expect, test } from "bun:test"
import { Cause, Effect, Exit, Scope } from "effect"
import plugin from "./index"
import { searchOpenAI } from "./openai"

const fetch = globalThis.fetch
const scopes = new Set<Scope.Closeable>()
const unload = (scope: Scope.Closeable) => {
	scopes.delete(scope)
	return Effect.runPromise(Scope.close(scope, Exit.void))
}
afterEach(async () => {
	globalThis.fetch = fetch
	await Promise.all([...scopes].map(unload))
})

type Input = { query: string }
type ToolContext = { sessionID: string; messageID: string }
type Model = { providerID: string; id: string }
type Assistant = { id: string; type: "assistant"; model: Model }
type Hit = { url: string; title?: string; content?: string; time: object }
type Search = (input: Input) => Effect.Effect<readonly Hit[], unknown>
type TestTool = { execute: (input: Input, context: ToolContext) => ReturnType<Search> }
type Provider = { integrationID: string; settings: { baseURL?: string }; headers?: Record<string, string> }
type Credential = { type: "key"; key: string } | { type: "oauth"; methodID: string; access: string; metadata: { accountID: string } }

const hits = (id: string) => [{ url: `https://${id}.example/`, time: {} }]
const completed = [
	{ type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "A [source](https://example.com/)." }] } },
	{ type: "response.completed" },
]
const sse = (events: unknown[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n")

function searcher(options = {}, {
	beforeSearch = (_: ToolContext) => Effect.void,
	respond = (_: RequestInit): Response | Promise<Response> => sse(completed),
} = {}) {
	const history = new Map<string, Assistant[]>()
	let nextID = 0
	const providers = new Map<string, Search>([
		["claude-agent", () => Effect.succeed(hits("claude-agent"))],
		["other-search", () => Effect.succeed(hits("other-search"))],
	])
	const delegated: { providerID: string; query: string }[] = []
	const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
	const credentials: Record<string, Credential | undefined> = {
		openai: { type: "key", key: "openai-key" },
		"codex-sale": { type: "key", key: "codex-sale-key" },
		routerhub: { type: "key", key: "routerhub-key" },
	}
	const proxies: Record<string, Provider> = {
		"codex-sale": { integrationID: "codex-sale", settings: { baseURL: "https://codex.sale/v1" } },
		routerhub: { integrationID: "routerhub", settings: { baseURL: "https://routerhub.si/v1" } },
	}
	globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
		if (typeof init?.body !== "string") throw new Error("expected a JSON search request")
		requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) })
		return respond(init)
	}, { preconnect: fetch.preconnect })
	const tool: TestTool = {
		execute: (input, context) => beforeSearch(context).pipe(Effect.andThen(Effect.suspend(() => providers.get("native")!(input)))),
	}
	const scope = Scope.makeUnsafe()
	scopes.add(scope)
	Effect.runSync(plugin.effect({
		options,
		provider: { get: ({ providerID }: { providerID: string }) => Effect.succeed({ data: proxies[providerID] }) },
		integration: { connection: {
			active: (id: string) => Effect.succeed(credentials[id] && { id }),
			resolve: ({ id }: { id: string }) => Effect.succeed(credentials[id]),
		} },
		session: { context: ({ sessionID }: { sessionID: string }) => Effect.sync(() => history.get(sessionID) ?? []) },
		tool: { transform: (edit: (editor: { update: (id: string, f: (tool: TestTool) => void) => void }) => void) =>
			Effect.sync(() => edit({ update: (id, update) => { if (id === "websearch") update(tool) } })) },
		websearch: {
			transform: (edit: (editor: { add: (provider: { id: string; execute: Search }) => void }) => void) =>
				Effect.sync(() => edit({ add: (provider) => providers.set(provider.id, provider.execute) })),
			query: (input: Input & { providerID: string }) => Effect.gen(function* () {
				delegated.push(input)
				const execute = providers.get(input.providerID)
				if (!execute) return yield* Effect.fail(new Error(`No such provider: ${input.providerID}`))
				return { data: { results: yield* execute(input) } }
			}),
		},
	} as unknown as Parameters<typeof plugin.effect>[0]).pipe(Effect.provideService(Scope.Scope, scope)))
	const call = (sessionID: string, query = "a query", messageID = history.get(sessionID)?.at(-1)?.id ?? "missing") =>
		tool.execute({ query }, { sessionID, messageID })
	return {
		requests, credentials, proxies, providers, delegated,
		select(sessionID: string, providerID: string, id = "gpt-6.1-sol") {
			const message: Assistant = { id: String(++nextID), type: "assistant", model: { providerID, id } }
			const messages = history.get(sessionID) ?? []
			messages.push(message)
			history.set(sessionID, messages)
			return message.id
		},
		unload: () => unload(scope),
		tool: (...args: Parameters<typeof call>) => Effect.runPromise(call(...args)),
		toolExit: (...args: Parameters<typeof call>) => Effect.runPromiseExit(call(...args)),
		explicit: (providerID: string, query = "a query", signal?: AbortSignal) =>
			Effect.runPromise(providers.get(providerID)!({ query }), { signal }),
	}
}

for (const [providerID, endpoint] of [
	["codex-sale", "https://codex.sale/v1/responses"],
	["routerhub", "https://routerhub.si/v1/responses"],
	["openai", "https://api.openai.com/v1/responses"],
]) test(`${providerID} GPT searches use its own endpoint and key`, async () => {
	const s = searcher()
	s.select("session", providerID)
	expect((await s.tool("session"))[0].url).toBe("https://example.com/")
	expect(s.requests).toHaveLength(1)
	expect(s.requests[0].url).toBe(endpoint)
	expect(s.requests[0].headers.get("authorization")).toBe(`Bearer ${providerID}-key`)
	expect(s.requests[0].body.tools).toEqual([{ type: "web_search" }])
})

test("Claude Agent uses OpenCode's search backend and returns its hits unchanged", async () => {
	const s = searcher()
	s.select("session", "claude-agent", "sonnet")
	expect(await s.tool("session", "  the exact query  ")).toEqual(hits("claude-agent"))
	expect(s.delegated).toEqual([{ providerID: "claude-agent", query: "  the exact query  " }])
	expect(s.requests).toHaveLength(0)
	expect(s.providers.has("anthropic")).toBe(false)
})

test("a missing Claude Agent backend never sends its search to OpenAI", async () => {
	const s = searcher()
	s.providers.delete("claude-agent")
	s.select("session", "claude-agent", "sonnet")
	await expect(s.tool("session")).rejects.toThrow("No such provider: claude-agent")
	expect(s.requests).toHaveLength(0)
})

test("an identical query in another session cannot take a waiting session's route", async () => {
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const s = searcher({}, { beforeSearch: ({ sessionID }) => sessionID === "claude"
		? Effect.promise(() => { entered.resolve(); return release.promise }) : Effect.void })
	s.select("claude", "claude-agent", "sonnet")
	s.select("gpt", "openai")
	const waiting = s.tool("claude")
	await entered.promise
	try {
		expect(await s.tool("gpt")).toEqual([{ url: "https://example.com/", title: "source", content: "A [source](https://example.com/).", time: {} }])
	} finally {
		release.resolve()
	}
	expect(await waiting).toEqual(hits("claude-agent"))
})

test("a background search keeps the route of the model that called it", async () => {
	const s = searcher()
	const claude = s.select("session", "claude-agent", "sonnet")
	s.select("session", "openai")
	expect(await s.tool("session", "a delayed query", claude)).toEqual(hits("claude-agent"))
	expect((await s.tool("session"))[0].url).toBe("https://example.com/")
})

test("a missing originating message cannot send a session query to the fallback", async () => {
	const s = searcher()
	s.select("session", "openai")
	await expect(s.tool("session", "a delayed query", "compacted")).rejects.toThrow("originating model unavailable")
	expect(s.requests).toHaveLength(0)
	expect(s.delegated).toHaveLength(0)
})

test("an out-of-session search and unmatched models use the configured fallback", async () => {
	const s = searcher({ fallback: "other-search" })
	s.select("claude", "claude-agent", "sonnet")
	expect(await s.explicit("native")).toEqual(hits("other-search"))
	for (const provider of ["codex-sale", "routerhub", "openrouter"]) {
		s.select("session", provider, "deepseek-v4.1")
		expect(await s.tool("session")).toEqual(hits("other-search"))
	}
	expect(s.requests).toHaveLength(0)
})

test("Go models use the configured search backend regardless of their model family", async () => {
	const s = searcher({ fallback: "opencode" })
	s.providers.set("opencode", () => Effect.succeed(hits("opencode")))
	const models = ["kimi-k3", "gpt-6-luna", "grok-4.7", "gemini-4-argon", "claude-haiku-5-5"]
	for (const id of models) {
		s.select("session", "opencode-go", id)
		expect(await s.tool("session", `query from ${id}`)).toEqual(hits("opencode"))
	}
	expect(s.delegated).toEqual(models.map((id) => ({ providerID: "opencode", query: `query from ${id}` })))
	expect(s.requests).toHaveLength(0)
})

test("Go defaults to the separate OpenAI connection, not Go inference", async () => {
	const s = searcher()
	s.select("session", "opencode-go", "gpt-6-luna")
	await s.tool("session")
	expect(s.requests).toHaveLength(1)
	expect(s.requests[0].url).toBe("https://api.openai.com/v1/responses")
	expect(s.requests[0].headers.get("authorization")).toBe("Bearer openai-key")
})

test("proxy searches honor their configured endpoint, integration and headers", async () => {
	const s = searcher({ openai: { model: "gpt-6-luna-custom", effort: "high" } })
	s.proxies.routerhub = { integrationID: "custom", settings: { baseURL: "https://proxy.example/v2/" }, headers: { "X-Route": "test", Authorization: "stale" } }
	s.credentials.custom = { type: "key", key: "custom-key" }
	delete s.credentials.openai
	s.select("session", "routerhub", "openai/gpt-6.1-sol")
	await s.tool("session")
	expect(s.requests[0].url).toBe("https://proxy.example/v2/responses")
	expect(s.requests[0].headers.get("authorization")).toBe("Bearer custom-key")
	expect(s.requests[0].headers.get("X-Route")).toBe("test")
	expect(s.requests[0].body.model).toBe("gpt-6-luna-custom")
	expect(s.requests[0].body.reasoning).toEqual({ effort: "high" })
})

test("misconfigured proxies do not fall through to OpenAI", async () => {
	const s = searcher()
	s.select("session", "routerhub")
	delete s.credentials.routerhub
	await expect(s.tool("session")).rejects.toThrow("routerhub: no API key")
	delete s.proxies.routerhub.settings.baseURL
	await expect(s.tool("session")).rejects.toThrow("routerhub: no usable baseURL")
	expect(s.requests).toHaveLength(0)
})

test("invalid proxy headers produce a search error before any request", async () => {
	const s = searcher()
	s.select("session", "routerhub")
	s.proxies.routerhub.headers = { "invalid header": "value" }
	const result = await s.toolExit("session")
	expect(Exit.isFailure(result) && Cause.hasFails(result.cause)).toBe(true)
	expect(s.requests).toHaveLength(0)
})

test("explicit OpenAI search uses the Codex endpoint with a legacy Codex login", async () => {
	const s = searcher()
	s.credentials.openai = { type: "oauth", methodID: "chatgpt-browser", access: "chatgpt-token", metadata: { accountID: "account" } }
	await s.explicit("openai")
	expect(s.requests[0].url).toBe("https://chatgpt.com/backend-api/codex/responses")
	expect(s.requests[0].headers.get("authorization")).toBe("Bearer chatgpt-token")
	expect(s.requests[0].headers.get("chatgpt-account-id")).toBe("account")
})

test("Sign in with ChatGPT uses its token at the public Responses endpoint", async () => {
	const s = searcher()
	s.credentials.openai = { type: "oauth", methodID: "chatgpt-token-sharing", access: "shared-token", metadata: { accountID: "account" } }
	await s.explicit("openai")
	expect(s.requests[0].url).toBe("https://api.openai.com/v1/responses")
	expect(s.requests[0].headers.get("authorization")).toBe("Bearer shared-token")
	expect(s.requests[0].headers.get("chatgpt-account-id")).toBeNull()
})

test("OpenAI search turns citation annotations into useful results", async () => {
	const s = searcher({}, { respond: () => sse([
		{ type: "response.output_item.done", item: { type: "message", content: [{
			type: "output_text", text: "Café serves tea.", annotations: [
				{ type: "url_citation", url: "https://example.com/menu?utm_source=openai", title: "Menu", start_index: 0, end_index: 16 },
				{ type: "url_citation", url: "file:///menu", start_index: 0, end_index: 16 },
			],
		}] } },
		{ type: "response.completed" },
	]) })
	expect(await s.explicit("openai")).toEqual([{
		url: "https://example.com/menu?utm_source=openai", title: "Menu",
		content: "Café serves tea. [Menu](https://example.com/menu?utm_source=openai)", time: {},
	}])
})

test("bare URL annotations attach their paragraph and keep the original URL", async () => {
	const url = "https://example.com/doc?sig=x~y&name=a%20b"
	const linked = `Read [Doc](${url})`
	const bare = `See ${url}`
	const text = `${linked}\n\n${bare}`
	const s = searcher({}, { respond: () => sse([
		{ type: "response.output_item.done", item: { type: "message", content: [{
			type: "output_text", text, annotations: [text.indexOf(url), text.lastIndexOf(url)].map((start_index) => ({
				type: "url_citation", url, title: "Doc", start_index, end_index: start_index + url.length,
			})),
		}] } },
		{ type: "response.completed" },
	]) })
	expect(await s.explicit("openai")).toEqual([{ url, title: "Doc", content: `${text} [Doc](${url})`, time: {} }])
})

test("tracking variants collapse without merging distinct query encodings", async () => {
	const url = "https://example.com/doc?sig=x~y&name=a%20b"
	const other = url.replace("%20", "+")
	const text = `[Original](${url}) [Tracked](${url}&utm_source=openai) [Other](${other})`
	const s = searcher({}, { respond: () => sse([
		{ type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text }] } },
		{ type: "response.completed" },
	]) })
	expect((await s.explicit("openai")).map((hit) => hit.url)).toEqual([url, other])
})

test("Responses stream errors keep the provider's explanation", async () => {
	for (const event of [
		{ type: "error", code: "invalid_request_error", message: "web_search is disabled" },
		{ type: "response.failed", response: { error: { message: "web_search is disabled" } } },
	]) {
		const s = searcher({}, { respond: () => sse([event]) })
		await expect(s.explicit("openai")).rejects.toThrow("web_search is disabled")
	}
})

test("a search redirect never sends a request to the destination", async () => {
	let requests = 0, redirected = 0
	using destination = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { redirected++; return sse(completed) } })
	using selected = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { requests++; return Response.redirect(destination.url.href, 307) } })
	const outcome = await searchOpenAI({
		providerID: "routerhub", url: selected.url.href, headers: {}, proxyHeaders: { "X-Proxy-Key": "test-key" },
		model: "gpt-6-luna", effort: "low", query: "local test query", signal: AbortSignal.timeout(2000),
	}).then(() => "success", () => "failed")
	expect({ outcome, requests, redirected }).toEqual({ outcome: "failed", requests: 1, redirected: 0 })
})

test("an interrupted OpenAI stream does not return partial results", async () => {
	const s = searcher({}, { respond: () => sse(completed.slice(0, 1)) })
	await expect(s.explicit("openai")).rejects.toThrow("response stream ended before completing")
})

test("cancelling an OpenAI search aborts its network request", async () => {
	const started = Promise.withResolvers<AbortSignal>()
	const caller = new AbortController()
	const s = searcher({}, { respond: ({ signal }) => new Promise((_, reject) => {
		signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
		started.resolve(signal!)
	}) })
	const result = s.explicit("openai", "a query", caller.signal)
	const request = await started.promise
	caller.abort()
	await expect(result).rejects.toThrow()
	expect(request.aborted).toBe(true)
})

test("unloading the plugin cancels an in-flight delegated search", async () => {
	const started = Promise.withResolvers<void>()
	const stopped = Promise.withResolvers<void>()
	const s = searcher()
	s.select("session", "claude-agent", "sonnet")
	s.providers.set("claude-agent", () => Effect.sync(() => started.resolve()).pipe(
		Effect.andThen(Effect.never),
		Effect.onInterrupt(() => Effect.sync(() => stopped.resolve())),
	))
	const result = s.tool("session")
	await started.promise
	await s.unload()
	await expect(result).rejects.toThrow("native-search unloaded")
	await stopped.promise
})

test("a captured provider cannot start a request after unload", async () => {
	const s = searcher()
	await s.unload()
	await expect(s.explicit("openai")).rejects.toThrow("native-search unloaded")
	expect(s.requests).toHaveLength(0)
})
