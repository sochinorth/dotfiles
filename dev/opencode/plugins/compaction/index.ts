// Compaction as a three-level tree:
//   1. the checkpoint, what a compaction leaves in context: an index of what
//      can't be searched for and grep keys into the rest (checkpoint.ts);
//   2. the session's log, every message, large tool outputs as pointers;
//   3. full text outputs and archived read images. The scratchpad plugin
//      removes the transcript and files when the session is deleted.
// OpenAI requests replace older read images with archive paths to bound bytes
// on reconnect. Other history stays unchanged to preserve provider caches.
//
// Edits need `opencode service restart`.
import { Plugin } from "@opencode/plugin"
import { checkpoint } from "./checkpoint"
import { transcript } from "./transcript"

export default Plugin.define({
	id: "sochinorth.compaction",
	async setup(ctx) {
		const t = transcript(ctx)
		await ctx.session.hook("context", (event) => t.sync(event.sessionID))
		// a turn's last reply, logged without waiting for the next request
		await ctx.session.hook("experimental.idle", (event) => t.sync(event.sessionID))
		return checkpoint(ctx, t)
	},
})
