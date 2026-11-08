// OpenAI-API resellers (codex.sale, RouterHub) as providers whose models are
// listed live rather than hand-kept in opencode.json. OpenAI's models go through
// Responses; the rest (GLM, DeepSeek, Gemini, Kimi) through Chat
// Completions. What each proxy gets wrong is set per proxy in PROXIES: the
// efforts it misreads, the inputs and output lengths it rejects, where its
// reasoning streams.
//
// Each proxy is its own integration, so /connect stores a key for it and
// opencode.json needn't mention it. With the selected key it asks /v1/models,
// which only returns IDs, and takes each model's capabilities, limits and
// variants from OpenCode's own catalog (models.dev), under the providers that
// own it first; IDs the catalog doesn't know get OpenCode's defaults. A
// variant ID (-abliterated, -1017-abliterated) takes the entry of the model it
// derives from, and "vendor/model" is dropped when "model" is listed too.
// Prices are left out: they're the proxy's, not the catalog's.
// Image models (gpt-image-*) are offered too, as image models for
// experimental_image_generate; other non-chat models are left out.
//
// Refreshes when a credential changes and every 6 hours. The last list is
// stored with the connection it came from, so the models are there at startup
// and offline, and hidden while another key is selected.
//
// OpenCode finds it in ~/.config/opencode/plugins/ on its own. Edits need
// `opencode service restart`: the service caches the module by path.
//
// Options, in opencode.json, per proxy ID:
//   "plugins": [{ "package": "./plugins/openai-proxy", "options": { "routerhub": { ... } } }]
//   families  families to offer, from FAMILIES
//   baseURL   an http(s) URL
//   allow     model IDs to offer even though the proxy's entry excludes them
import { Model, Plugin, Provider } from "@opencode/plugin"

// A family's models are the ones /models says its owner owns, or, from a proxy
// that names itself as every model's owner (byID), the ones whose ID matches.
// catalog: the catalog providers whose entries come first.
const FAMILIES = {
	openai: { route: "responses", owner: "openai", id: /^(gpt|chatgpt|o\d|codex|dall-e)/, catalog: ["openai"] },
	glm: { route: "chat", owner: "zhipu", id: /^glm-/, catalog: ["zhipuai", "zai", "opencode-go"] },
	// DeepSeek's own entry stops at v4; many hosts list v4.1, with differing limits.
	deepseek: { route: "chat", owner: "deepseek", id: /^deepseek-/, catalog: ["deepseek", "opencode-go"] },
	gemini: { route: "chat", owner: "google", id: /^gemini-/, catalog: ["google", "opencode-go"] },
	kimi: { route: "chat", owner: "moonshotai", id: /^kimi-/, catalog: ["moonshotai", "opencode-go"] },
} as const
// Display names where the catalog's are missing or styled unlike the rest
// ("GLM-5.3-Flash"). A derived ID's name is its base's plus the suffix.
const NAMES: Record<string, string> = {
	"glm-5.3": "GLM 5.3",
	"glm-5.3-flash": "GLM 5.3 Flash",
	// RouterHub lists it but doesn't publish it; its tokenizer is DeepSeek's.
	"deepseek-v4.1": "DeepSeek V4.1",
}
type Family = keyof typeof FAMILIES

type Proxy = {
	name: string
	baseURL: string
	families: Family[]
	// its /models gives every model one owner, itself: match families by ID
	byID?: boolean
	// IDs never offered
	exclude?: RegExp
	// the largest max_tokens its models take, where it's below the catalog's limit
	maxOutput?: { ids: RegExp; tokens: number }
	// per family, the efforts the proxy takes, in place of the catalog's
	efforts?: Partial<Record<Family, string[]>>
	// efforts it takes but misreads, dropped from every model
	misread?: string[]
	// Chat Completions models it takes no images for
	textOnly?: RegExp
	// the delta field a Chat Completions model streams its reasoning in
	reasoning: (id: string) => "reasoning" | "reasoning_content"
}

const PROXIES: Record<string, Proxy> = {
	"codex-sale": {
		name: "codex.sale",
		baseURL: "https://codex.sale/v1",
		families: ["openai", "glm", "deepseek"],
		// It answers "medium" with a 400 on both routes. On Chat Completions "none"
		// ends DeepSeek's separate reasoning (it then works in the answer) and is a
		// 400 for GLM; on Responses it's ignored.
		efforts: { glm: ["low", "high", "max"], deepseek: ["none", "low", "high", "max"] },
		reasoning: () => "reasoning_content",
	},
	routerhub: {
		name: "RouterHub",
		baseURL: "https://routerhub.si/v1",
		families: ["openai", "glm", "deepseek", "gemini", "kimi"],
		byID: true,
		// -uncensored models answer under a persona its prompt puts on them
		// ("[KANHA] 391"). gpt-6-astra always runs on a seat in another
		// organisation's ChatGPT workspace, inside a spreadsheet agent whose ~23k
		// hidden prompt tokens are billed; gpt-5.5 is gpt-5.6-luna renamed, often
		// on such seats. deepseek-v4.1-flash bills ~1.4x DeepSeek's token counts
		// plus ~500 hidden tokens, so it isn't DeepSeek's model as served there
		// (its -abliterated counts like DeepSeek).
		exclude: /-uncensored$|^gpt-6-astra$|^gpt-5\.5$|^deepseek-v4\.1-flash$/,
		// A 400 above it, whatever the prompt's length.
		maxOutput: { ids: /^deepseek-.*-abliterated$/, tokens: 128_000 },
		// It takes every effort on both routes, so these are the catalog's, also for
		// the IDs it doesn't know. "none" is left out: on Responses it becomes
		// "medium", and an -abliterated GLM given it thinks in its answer.
		efforts: { glm: ["low", "high", "max"], deepseek: ["low", "high", "max"] },
		misread: ["none"],
		// A 502 (glm-5.3-flash, not its -abliterated) or 400 for any image.
		textOnly: /^(glm-5\.3-flash|gemini-4-argon|kimi-k3\.1-pro)$/,
		// -abliterated models stream "reasoning" (DeepSeek's "reasoning_content" too).
		reasoning: (id) => (/-abliterated$/.test(id) ? "reasoning" : "reasoning_content"),
	},
}

// The catalog files some non-chat models (e.g. gpt-4o-transcribe) under chat.
const NOT_CHAT = /image|transcribe|tts|whisper|embed|realtime|moderation/
// Image models, by type, or by name when the catalog doesn't know the ID. They
// go through OpenAI's Images API (/images/generations, /images/edits).
const IMAGE = /^(gpt-image|chatgpt-image|dall-e)/
const IMAGES_PACKAGE = "@opencode/ai/providers/openai/images"
const CHAT_PACKAGE = "@opencode/ai/providers/openai-compatible"
// The catalog also gives GLM PDFs and video; codex.sale rejects a PDF on this
// route (RouterHub untested).
const CHAT_INPUT = new Set(["text", "image"])
// A variant of a catalog model, listed under a suffix the catalog doesn't know,
// maybe after a tag: the IDs it may derive from, nearest first, each with the
// suffix it leaves. A tag can't be told from a version (glm-5-abliterated), so
// both are tried.
const derivations = (id: string) => {
	const variant = /-(abliterated|uncensored)$/.exec(id)
	if (!variant) return []
	const base = id.slice(0, variant.index)
	const tag = /-\d+$/.exec(base)
	return [base, ...(tag ? [base.slice(0, tag.index)] : [])].map((from) => ({ from, suffix: id.slice(from.length) }))
}

// API or cached data: keep the first entry per nonempty string id, in order.
const parse = (data: unknown) => {
	if (!Array.isArray(data)) return
	const byID = new Map<string, { id: string; owned_by?: string }>()
	for (const m of data)
		if (typeof m?.id === "string" && m.id && !byID.has(m.id))
			byID.set(m.id, typeof m.owned_by === "string" ? { id: m.id, owned_by: m.owned_by } : { id: m.id })
	return [...byID.values()]
}

// OpenCode's connection identity; metadata changes don't change the key.
const key = (c: any) => {
	const id = c?.type === "credential" ? c.id : c?.type === "env" ? c.name : undefined
	return typeof id === "string" ? `${c.type}:${id}` : undefined
}

const familyOf = (proxy: Proxy, id: string, owner: string) =>
	proxy.families.find((f) => (proxy.byID ? FAMILIES[f].id.test(id) : FAMILIES[f].owner === owner))

export default Plugin.define({
	id: "sochinorth.openai-proxy",
	async setup(ctx) {
		let closed = false
		const log = (e: unknown) => closed || console.error(`openai-proxy: ${e instanceof Error ? e.message : String(e)}`)
		const proxies = Object.entries(PROXIES).map(([id, defaults]) => {
			const options = ctx.options[id] as Record<string, unknown> | undefined
			const option = <T>(name: string, valid: (v: any) => boolean, fallback: T): T => {
				const v = options?.[name]
				if (v === undefined || valid(v)) return (v as T) ?? fallback
				log(`options.${id}.${name}: invalid; using ${JSON.stringify(fallback)}`)
				return fallback
			}
			const families = option("families", (v) => Array.isArray(v) && v.every((f) => Object.hasOwn(FAMILIES, f)), defaults.families)
			const baseURL = option("baseURL", (v) => typeof v === "string" && /^https?:\/\//.test(v) && URL.canParse(v), defaults.baseURL).replace(/\/$/, "")
			const allow = option("allow", (v) => Array.isArray(v) && v.every((m) => typeof m === "string"), [] as string[])
			return { id, providerID: Provider.ID.make(id), proxy: { ...defaults, families, baseURL }, allow }
		})
		// Per chat model rather than on the provider: provider settings reach image
		// models too, and the Images route sends them as request body fields.
		const responses = { reasoningEffort: "medium", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }

		// One stored value per proxy keeps list/source paired; ignore lists without provenance.
		type Connection = Awaited<ReturnType<typeof ctx.integration.connection.active>>
		type State = { listed: { id: string; owned_by?: string }[]; source?: Connection; running: boolean; again: boolean }
		const state = new Map<string, State>()
		for (const { id } of proxies) {
			const stored = (await ctx.storage.get(`models:${id}`)) as { listed?: unknown; source?: Connection } | undefined
			const source = key(stored?.source) ? stored?.source : undefined
			state.set(id, { listed: (source && parse(stored?.listed)) || [], source, running: false, again: false })
		}
		const controller = new AbortController()
		// One runner per proxy: calls during a fetch coalesce into one rerun, never race it.
		const refresh = async ({ id, proxy }: (typeof proxies)[number]) => {
			const s = state.get(id)!
			s.again = true
			if (s.running) return
			s.running = true
			while (s.again && !closed) {
				s.again = false
				try {
					const connection = await ctx.integration.connection.active(id)
					if (!connection) continue
					const credential = await ctx.integration.connection.resolve(connection)
					if (credential?.type !== "key") continue
					const res = await fetch(`${proxy.baseURL}/models`, {
						headers: { authorization: `Bearer ${credential.key}` },
						signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
					})
					if (!res.ok) throw new Error(`${id}: GET /models: HTTP ${res.status}`)
					const fresh = parse(((await res.json()) as { data?: unknown } | null)?.data)
					if (!fresh) throw new Error(`${id}: GET /models: no data array`) // An error, unlike an empty one.
					// A switch queues a rerun; don't publish the old connection's result.
					const active = await ctx.integration.connection.active(id)
					if (closed || key(active) !== key(connection)) continue
					if (JSON.stringify(fresh) === JSON.stringify(s.listed) && key(s.source) === key(connection)) continue
					// Persist before committing in memory, so failed writes remain retryable.
					await ctx.storage.set(`models:${id}`, { listed: fresh, source: connection })
					s.listed = fresh
					s.source = connection
					if (!closed) await ctx.provider.reload()
				} catch (e) {
					log(e)
				}
			}
			s.running = false
		}
		const refreshAll = () => proxies.forEach((p) => void refresh(p))

		// the integrations /connect stores the keys under
		await ctx.integration.transform((editor) => {
			for (const { id, proxy } of proxies)
				editor.method.update({ integrationID: id, method: { type: "key", label: `${proxy.name} API key` } })
		})
		await ctx.provider.transform((editor) => {
			for (const { id, providerID, proxy, allow } of proxies) {
				const { listed, source } = state.get(id)!
				const models: Model.Info[] = []
				const ids = new Set(listed.map((m) => m.id))
				for (const { id: modelID, owned_by: owner = "" } of listed) {
					const family = familyOf(proxy, modelID, owner)
					if (!family || (proxy.exclude?.test(modelID) && !allow.includes(modelID))) continue
					// "vendor/model" is the same model as a listed "model".
					if (modelID.includes("/") && ids.has(modelID.slice(modelID.indexOf("/") + 1))) continue
					const records = [...FAMILIES[family].catalog.map((p) => editor.get(p)), ...editor.list()]
					const lookup = (wanted: string) => records.find((r) => r?.models.has(wanted))?.models.get(wanted)
					const exact = lookup(modelID)
					const derived = exact ? undefined : derivations(modelID).map((d) => ({ ...d, model: lookup(d.from) })).find((d) => d.model)
					const known = exact ?? derived?.model
					// " 1017 Abliterated" for "-1017-abliterated"
					const label = (s: string) => s.split("-").map((w) => w && ` ${w[0].toUpperCase()}${w.slice(1)}`).join("")
					const suffix = derived ? label(derived.suffix) : ""
					const named = NAMES[modelID] ?? derivations(modelID).flatMap((d) => (NAMES[d.from] ? [NAMES[d.from] + label(d.suffix)] : []))[0]
					const type = known?.type ?? (IMAGE.test(modelID) ? "image" : "chat")
					const base: Model.Info = Model.Info.default(providerID, Model.ID.make(modelID))
					const { family: modelFamily, capabilities, variants, time, status, limit: listedLimit } = known ?? base
					const cap = proxy.maxOutput?.ids.test(modelID) ? proxy.maxOutput.tokens : Infinity
					const limit = listedLimit.output > cap ? { ...listedLimit, output: cap } : listedLimit
					const name = named ?? (known ? `${known.name}${suffix}` : base.name)
					const usable = (effort: string) => !proxy.misread?.includes(effort)
					if (type === "image" && family === "openai")
						// The package is set here, not taken from the catalog: the entry found
						// may be another host's (Azure's, an openai-compatible gateway's).
						models.push({
							...base, type, package: IMAGES_PACKAGE, name, family: modelFamily, time, status, limit, variants: [],
							capabilities: known ? capabilities : { tools: false, input: ["text", "image"], output: ["image"], temperature: false },
						})
					else if (type !== "chat" || NOT_CHAT.test(modelID)) continue
					else if (FAMILIES[family].route === "chat") {
						const efforts = proxy.efforts?.[family] ?? variants.map((v) => v.id)
						models.push({
							...base, package: CHAT_PACKAGE, compatibility: { reasoningField: proxy.reasoning(modelID) },
							name, family: modelFamily, time, status, limit,
							capabilities: { ...capabilities, input: capabilities.input.filter((i) => CHAT_INPUT.has(i) && !(i === "image" && proxy.textOnly?.test(modelID))) },
							variants: efforts.filter(usable).map((effort) => ({ id: Model.VariantID.make(effort), settings: { reasoningEffort: effort } })),
						})
					} else
						models.push({
							...base, name, family: modelFamily, capabilities, time, status, limit,
							variants: variants.filter((v) => usable(v.id)),
							settings: responses,
						})
				}
				const info: Provider.Info = {
					...Provider.Info.empty(providerID),
					name: proxy.name,
					integrationID: id as Provider.Info["integrationID"],
					activation: "auto",
					// OpenAI's own route, not the generic openai-compatible one: only it can
					// compact natively, which both proxies pass through (plugins/compaction
					// turns it on). Over HTTP, as the generic route ran.
					package: "@opencode/ai/providers/openai/responses",
					settings: { baseURL: proxy.baseURL, transport: "http" },
				}
				// Preserve a configured provider, but bind its inventory too.
				editor.add({ info: editor.get(id)?.provider ?? info, models, sourceConnection: source })
			}
		})

		refreshAll() // The stored lists serve startup while this runs.
		void (async () => {
			const types = ["credential.switched", "credential.updated", "integration.updated"] as const
			for await (const _ of ctx.event.subscribe({ types, signal: controller.signal })) refreshAll()
		})().catch(log)
		const timer = setInterval(refreshAll, 6 * 60 * 60 * 1000)
		return () => {
			closed = true
			controller.abort()
			clearInterval(timer)
		}
	},
})
