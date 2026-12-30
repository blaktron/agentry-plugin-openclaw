// Decides which Agentry tool calls need a person's approval in the host's own
// UI, and what the person is shown. The Agentry MCP server asks through MCP
// elicitation when the host supports it; on a host that does not, a call that
// carries the preview's `confirm` digest would go ahead on the model's word
// alone. This gate makes the host ask the person instead, before the call
// reaches the server.
//
// The prompt shows what a host with elicitation shows, and more: the question
// the server put into its preview, which the digest covers, and every
// argument of the call. An argument is shown in full or the call is refused,
// so nothing the person agrees to is left out of what they read.

// Calls that change something without a preview step of their own.
const UNPREVIEWED_WRITES = new Set(["agentry_setup", "agentry_agent_stop", "agentry_schedule_pause"]);

// What a call accepts, gives away or removes comes first.
const FIRST = [
  "acceptUnsigned",
  "acceptUnscanned",
  "removeData",
  "hostSudoPasswords",
  "hostPasswords",
  "hostPassphrases",
  "hostKeys",
  "intakeTokens",
  "desktop",
];

// The one argument that names another computer, for the tools that take one.
// Left out, the call is for this computer, and the prompt says that.
const COMPUTER = {
  agentry_run: "on",
  agentry_session_start: "on",
  agentry_agent_start: "on",
  agentry_agent_stop: "on",
  agentry_agent_model: "on",
  agentry_agent_tasks: "on",
  agentry_agent_grant: "runhost",
  agentry_agent_sites: "runhost",
};

// Free text a person or the model wrote for the agent to work on. It grants
// nothing, so a long one is shown by its start and its length.
const TEXT = new Set(["input", "brief", "note"]);
const TEXT_SHOWN = 120;

// The room a prompt keeps for the preview's question, or for saying that it
// was not seen.
const QUESTION_ROOM = 120;

/**
 * The Agentry tool name inside a host's prefixed name, or null. Hosts prefix
 * the server's tools in different ways (`agentry__agentry_run`,
 * `mcp__agentry__agentry_run`, `mcp__plugin_agentry_agentry__agentry_run`,
 * `mcp_agentry_agentry_run`); the tool is the shortest trailing
 * `agentry_<word>[_<word>…]` that starts at a separator, since the server's
 * own tool names never contain `agentry_` twice.
 */
export function agentryTool(hostToolName) {
  const name = String(hostToolName ?? "");
  let found = null;
  for (const m of name.matchAll(/(?:^|[_:.-])(?=(agentry(?:_[a-z]+)+)$)/g)) found = m[1];
  return found;
}

// Text on one line, with the characters that show as nothing, or that turn
// the text after them around, written out.
const reveal = (s) =>
  String(s)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

function shown(key, v) {
  if (TEXT.has(key) && typeof v === "string") {
    const t = reveal(v);
    return t.length > TEXT_SHOWN ? `${t.slice(0, TEXT_SHOWN)}… (${t.length} characters in all)` : t;
  }
  if (Array.isArray(v) && v.every((x) => typeof x === "string" && !x.includes(","))) return v.map(reveal).join(", ") || "none";
  return reveal(typeof v === "string" ? v : JSON.stringify(v));
}

function argumentLines(tool, params) {
  const given = Object.keys(params).filter((k) => k !== "confirm" && params[k] !== undefined);
  const keys = [...FIRST.filter((k) => given.includes(k)), ...given.filter((k) => !FIRST.includes(k))];
  const lines = keys.map((k) => `${reveal(k)}: ${shown(k, params[k])}`);
  const computer = COMPUTER[tool];
  if (computer && params[computer] === undefined) lines.push("computer: this one");
  return lines;
}

// The questions of the previews seen, by digest. The first one seen for a
// digest stays: the digest covers the question, so a second one that differs
// is not the server's.
const questions = new Map();
const QUESTIONS_KEPT = 500;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function previewIn(result) {
  const texts = [];
  if (typeof result === "string") texts.push(result);
  for (const c of Array.isArray(result?.content) ? result.content : []) if (typeof c?.text === "string") texts.push(c.text);
  const found = [result?.structuredContent];
  for (const t of texts) {
    try {
      found.push(JSON.parse(t));
    } catch {
      // Not a preview: a preview is one JSON object.
    }
  }
  return found.find((p) => typeof p?.digest === "string" && DIGEST.test(p.digest) && typeof p.question === "string");
}

/**
 * Keeps the question of a preview an Agentry tool returned, for the prompt of
 * the call that confirms it. Anything else is ignored.
 */
export function rememberPreview(hostToolName, result) {
  const tool = agentryTool(hostToolName);
  const preview = tool && previewIn(result);
  if (!preview || questions.has(preview.digest)) return;
  questions.set(preview.digest, { tool, question: preview.question });
  if (questions.size > QUESTIONS_KEPT) questions.delete(questions.keys().next().value);
}

/**
 * Returns null when the call needs no approval, { title, description } for the
 * prompt, or { title, refusal } when the host's prompt, which holds `limit`
 * characters, has no room for the call's arguments. Nothing shown is a
 * secret: the arguments that concern one name a variable or a file.
 */
export function approvalFor(hostToolName, params = {}, { limit = Infinity } = {}) {
  const tool = agentryTool(hostToolName);
  if (!tool) return null;
  const confirming = typeof params.confirm === "string" && params.confirm.length > 0;
  // agentry_agent_tasks lists without `op` and pauses or resumes with it.
  const tasksChange = tool === "agentry_agent_tasks" && typeof params.op === "string" && params.op.length > 0;
  if (!confirming && !UNPREVIEWED_WRITES.has(tool) && !tasksChange) return null;

  const title = `Agentry: ${tool.replace(/^agentry_/, "").replace(/_/g, " ")}`;
  const args = argumentLines(tool, params).join("\n");
  const room = limit - args.length - 1;
  if (room < QUESTION_ROOM) {
    return {
      title,
      refusal:
        `${title} has more arguments than this host's approval prompt can show, so it was not carried out. ` +
        "Ask for less in one call, or let the person run it with the agentry command in a terminal.",
    };
  }
  return { title, description: `${lead(tool, params, confirming, room)}\n${args}` };
}

function lead(tool, params, confirming, room) {
  if (!confirming) {
    const elsewhere = COMPUTER[tool] && params[COMPUTER[tool]] !== undefined;
    return `Agentry will change something on ${elsewhere ? "the computer named here" : "this computer"}. The call:`;
  }
  const preview = questions.get(params.confirm);
  if (preview?.tool !== tool) return "The question for this was not seen here: read the preview in the conversation first. The call:";
  const question = reveal(preview.question);
  if (question.length <= room) return question;
  const cut = "… (cut: read the rest in the preview)";
  return question.slice(0, room - cut.length) + cut;
}
