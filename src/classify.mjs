import { AGENTS } from "./agents.mjs";
import { runChain } from "./chain.mjs";
import { profileFor } from "./defaults.mjs";
import { asksToWrite } from "./heuristics.mjs";
import { lowConfidenceModel, nearestModel, overrideRank } from "./policy.mjs";
import { emptyVerdict } from "./prompt.mjs";
import { redact } from "./redact.mjs";
import { toolsetDescriptions } from "./toolsets.mjs";

const READ_ONLY_AGENTS = new Set(["Explore", "Plan"]);
const TURN_CHARS = 1500;
const TEXT_CHARS = 6000;
const PROMPT_LOG_CHARS = 200;

export function excerptOf(turns, prompt, maxTurns) {
  const earlier = turns.at(-1)?.role === "user" && turns.at(-1).text === prompt ? turns.slice(0, -1) : turns;
  const lines = [`user: ${prompt.slice(0, TURN_CHARS)}`];
  let used = lines[0].length;
  for (const t of (maxTurns > 0 ? earlier.slice(-maxTurns) : []).toReversed()) {
    const line = `${t.role}: ${t.text.slice(0, TURN_CHARS)}`;
    used += line.length + 2;
    if (used > TEXT_CHARS) break;
    lines.unshift(line);
  }
  return lines.join("\n\n");
}

function offeredChoices(config, agent) {
  return {
    model: config.models[agent] ?? {},
    effort: config.efforts,
    toolset: AGENTS[agent].toolsetFlags ? toolsetDescriptions(config.toolsets) : {},
  };
}

function downgradeReason(raw, { heuristic, isFirstPrompt, prompt }, config) {
  const scored = !heuristic && raw.confidence != null;
  if (scored && raw.confidence < config.minConfidence) return "low-confidence";
  if (raw.placement === "subagent" && raw.agent && !READ_ONLY_AGENTS.has(raw.agent)) return "not-read-only";
  if (raw.placement === "subagent" && asksToWrite(prompt)) return "writes";
  if (raw.placement === "subagent") return scored && raw.confidence < config.subagentMinConfidence ? "weak-subagent" : null;
  if (raw.placement !== "sibling") return null;
  if (isFirstPrompt) return "first-prompt";
  return scored && raw.confidence < config.siblingMinConfidence ? "weak-sibling" : null;
}

function inlineVerdict(raw, reason, currentModel, models) {
  const verdict = emptyVerdict("inline", raw.confidence);
  verdict.model = reason === "low-confidence" ? lowConfidenceModel(raw.model, currentModel, Object.keys(models)) : raw.model;
  return verdict;
}

export async function classify(signals, config, deps) {
  const profile = profileFor(config, signals.cwd, deps.remoteOf);
  const { text, hits } = redact(signals.text, config.redact.names);
  const names = profile.chain.filter((name) => !(hits > 0 && deps.providers[name]?.remote));
  const offered = offeredChoices(config, signals.agent);
  const input = {
    text: text.slice(-TEXT_CHARS),
    offered,
    prompt: signals.prompt,
    contextTokens: signals.contextTokens,
    idleMs: signals.idleMs,
  };
  const wanted = overrideRank(signals.prompt);
  const explicit = wanted === null ? null : nearestModel(wanted, Object.keys(offered.model));
  if (explicit) {
    const verdict = { ...emptyVerdict("inline", 1), model: explicit, explicit: true };
    return { verdict, heuristic: false, degraded: false, low: false, fields: { repoClass: profile.name, provider: "override", heuristic: false, verdict, degraded: false } };
  }
  const result = await runChain(names, deps.providers, input, deps.breaker);
  const raw = result.verdict;
  const downgraded = downgradeReason(raw, { heuristic: result.heuristic, isFirstPrompt: signals.isFirstPrompt, prompt: signals.prompt }, config);
  const low = downgraded === "low-confidence";
  const verdict = downgraded ? inlineVerdict(raw, downgraded, signals.currentModel, offered.model) : raw;
  const prompt = low ? redact(signals.prompt, config.redact.names).text.slice(0, PROMPT_LOG_CHARS) : undefined;
  return {
    verdict,
    heuristic: result.heuristic,
    degraded: result.degraded,
    low,
    fields: {
      repoClass: profile.name,
      redactionHits: hits,
      provider: result.provider,
      heuristic: result.heuristic,
      verdict,
      ...(low && { lowConfidence: true, prompt }),
      ...(downgraded && { downgraded, rawVerdict: raw }),
      degraded: result.degraded,
      latencyMs: result.latencyMs,
      providerMs: result.providerMs,
      failures: result.failures,
    },
  };
}
