import { emptyVerdict } from "./prompt.mjs";

const FAN_OUT =
  /\b(find all|audit|review (the )?(whole|entire|all)|across (the )?(repo|codebase)|every (file|place|usage)|search (the )?(whole|entire)|investigate|survey)\b/i;
const INDEPENDENT =
  /\b(unrelated|separate (task|thing)|different (task|thing)|new task|meanwhile|in the background)\b/i;

const BACK_REFERENCE =
  /\b(these|those|them|above|earlier|previous(ly)?|the (screenshot|image|picture|photo)|this (one|screenshot|image)|that one|same (pr|branch|file|one|thing|issue|ticket|plan))\b/i;
const REPLY = /^\s*(yes|yep|yeah|ok(ay)?|sure|go ahead|do it|proceed|continue|sounds good|lgtm)\b/i;

const WRITES =
  /\b(commit|push|merge|squash|rebase|open (a |the )?pr|create (a |the )?pr|fix|edit|change|update|rename|delete|remove|implement|refactor|install|deploy)\b/i;

export const asksToWrite = (prompt) => WRITES.test(prompt ?? "");
export const dependsOnConversation = (prompt, attachments = []) => attachments.length > 0 || BACK_REFERENCE.test(prompt ?? "") || REPLY.test(prompt ?? "");

function matches(patterns, prompt) {
  return patterns.some((source) => {
    try {
      return new RegExp(source, "i").test(prompt);
    } catch {
      return false;
    }
  });
}

const isHeavy = (prompt, gate) => matches(gate.heavyPatterns, prompt ?? "");

export const cacheExpired = (idleMs, gate) => idleMs >= gate.cacheTtlMs;

function contextOpensGate({ contextTokens, idleMs, prompt }, gate) {
  if (contextTokens >= gate.contextTokens) return true;
  if (cacheExpired(idleMs, gate) && contextTokens >= gate.coldMinTokens) return true;
  return contextTokens >= gate.heavyFloorTokens && isHeavy(prompt, gate);
}

export const shouldClassify = (signals, gate) => signals.priorPrompts < gate.earlyPrompts || contextOpensGate(signals, gate);

export function heuristicVerdict(signals, gate) {
  const open = contextOpensGate(signals, gate);
  if (open && INDEPENDENT.test(signals.prompt)) return emptyVerdict("sibling", 0.5);
  if (open && (FAN_OUT.test(signals.prompt) || isHeavy(signals.prompt, gate))) return emptyVerdict("subagent", 0.5);
  return emptyVerdict("inline", 0.5);
}
