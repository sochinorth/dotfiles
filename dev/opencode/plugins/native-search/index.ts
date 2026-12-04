import { Plugin, Provider, type Tool, WebSearch } from "@opencode/plugin/effect"
import { Context, Deferred, Effect } from "effect"
import { searchOpenAI } from "./openai"

const NATIVE = "native"
const CLAUDE = "claude-agent"
const OPENAI = "openai"
const PROXIES = new Set(["codex-sale", "routerhub"])
const GPT = /^(?:[^/]+\/)?(?:gpt|chatgpt|o\d|codex)/i
const CODEX = new Set(["chatgpt-browser", "chatgpt-headless"])
const TIMEOUT = "2 minutes"

// The provider only receives the query. Carry the originating message through
// the built-in tool so we can route after its permission check.
const SearchOrigin = Context.Reference("sochinorth.native-search/origin", {
	defaultValue: (): Pick<Tool.Context, "sessionID" | "messageID"> | undefined => undefined,
})

function option(name: string, value: unknown, fallback: string, reserved: string[] = []) {
	if (value === undefined) return fallback
	if (typeof value === "string" && value.trim() && !reserved.includes(value)) return value
	console.error(`native-search: options.${name}: invalid; using ${JSON.stringify(fallback)}`)
	return fallback
}

function route({ providerID, id }: { providerID: string; id: string }, fallback: string) {
	if (providerID === CLAUDE || providerID === OPENAI) return providerID
	if (PROXIES.has(providerID) && GPT.test(id)) return providerID
	// Go's inference catalog does not declare support for hosted search tools.
	return fallback
}

export default Plugin.define({
	id: "sochinorth.native-search",
	effect: (ctx) => Effect.gen(function* () {
		const settings = ctx.options.openai as { model?: unknown; effort?: unknown } | undefined
		const model = option("openai.model", settings?.model, "gpt-6-luna")
		const effort = option("openai.effort", settings?.effort, "low")
		const fallback = option("fallback", ctx.options.fallback, OPENAI, [NATIVE, "random"])
		const unloaded = yield* Deferred.make<void>()
		yield* Effect.addFinalizer(() => Deferred.succeed(unloaded, undefined))
		const bounded = <A, E>(search: Effect.Effect<A, E>) => Effect.gen(function* () {
			const unavailable = Effect.fail(new Error("native-search unloaded"))
			if (yield* Deferred.isDone(unloaded)) return yield* unavailable
			return yield* Effect.raceFirst(
				search.pipe(Effect.timeout(TIMEOUT)),
				Deferred.await(unloaded).pipe(Effect.andThen(unavailable)),
			)
		})

		const openai = (providerID: string, query: string) => Effect.gen(function* () {
			const proxy = providerID === OPENAI ? undefined : (yield* ctx.provider.get({ providerID: Provider.ID.make(providerID) })).data
			const connection = yield* ctx.integration.connection.active(proxy?.integrationID ?? providerID)
			const credential = connection ? yield* ctx.integration.connection.resolve(connection) : undefined
			const headers: Record<string, string> = {}
			let url = "https://api.openai.com/v1/responses"
			if (providerID !== OPENAI) {
				const baseURL = proxy?.settings?.baseURL
				if (typeof baseURL !== "string" || !/^https?:\/\//.test(baseURL) || !URL.canParse(baseURL))
					return yield* Effect.fail(new Error(`${providerID}: no usable baseURL`))
				if (credential?.type !== "key")
					return yield* Effect.fail(new Error(`${providerID}: no API key; connect with /connect`))
				url = `${baseURL.replace(/\/$/, "")}/responses`
				headers.authorization = `Bearer ${credential.key}`
			} else if (credential?.type === "oauth" && CODEX.has(credential.methodID)) {
				url = "https://chatgpt.com/backend-api/codex/responses"
				headers.authorization = `Bearer ${credential.access}`
				headers.originator = "codex_cli_rs"
				headers["openai-beta"] = "responses=experimental"
				const account = credential.metadata?.accountID
				if (typeof account === "string") headers["chatgpt-account-id"] = account
			} else if (credential?.type === "oauth" && credential.methodID === "chatgpt-token-sharing") {
				// Sign in with ChatGPT authorizes api.openai.com, unlike the legacy Codex methods.
				headers.authorization = `Bearer ${credential.access}`
			} else if (credential?.type === "key") headers.authorization = `Bearer ${credential.key}`
			else return yield* Effect.fail(new Error("no usable OpenAI connection: connect a ChatGPT login or an API key with /connect"))
			return yield* Effect.tryPromise({
				try: (signal) => searchOpenAI({ providerID, url, headers, proxyHeaders: proxy?.headers, model, effort, query, signal }),
				catch: (cause) => cause,
			})
		})

		yield* ctx.tool.transform((editor) => {
			editor.update("websearch", (tool) => {
				const execute = tool.execute
				tool.execute = (input, context) => execute(input, context).pipe(
					Effect.provideService(SearchOrigin, { sessionID: context.sessionID, messageID: context.messageID }),
				)
			})
		})
		yield* ctx.websearch.transform((editor) => {
			editor.add({
				id: NATIVE,
				name: "Native search (by session model)",
				execute: ({ query }) => bounded(Effect.gen(function* () {
					const origin = yield* SearchOrigin
					let search = fallback
					if (origin) {
						// A background call can outlive a model switch or compaction.
						// Don't send its query to another service if its model is unknown.
						const messages = yield* ctx.session.context({ sessionID: origin.sessionID })
						const message = messages.findLast((message) => message.id === origin.messageID)
						if (message?.type !== "assistant") return yield* Effect.fail(new Error("native-search: originating model unavailable"))
						search = route(message.model, fallback)
					}
					if (search === OPENAI || PROXIES.has(search)) return yield* openai(search, query)
					return (yield* ctx.websearch.query({ query, providerID: WebSearch.ID.make(search) })).data.results
				})),
			})
			editor.add({
				id: OPENAI,
				name: "OpenAI (native)",
				execute: ({ query }) => bounded(openai(OPENAI, query)),
			})
		})
	}),
})
