const tokensText = (tokens) => `${Math.round(tokens / 1000)}k`;

export function handoffAdvice({ contextTokens, lastTokens, config }) {
  const { tokens, maxLines } = config.handoff;
  if (contextTokens < tokens) return null;
  if (lastTokens != null && contextTokens < lastTokens * (1 + config.cooldown.growth)) return null;
  const size = tokensText(contextTokens);
  return {
    tokens: contextTokens,
    context: `jev-relayer: this conversation is large (${size} tokens) and every message re-reads all of it. Update STATE.md in the repository root now: at most ${maxLines} lines covering what the user approved, what is left and the decisions made. Then tell the user it is time to switch chats and give them a short summary to paste into a new session that starts by reading STATE.md. Do not fork to continue.`,
    notice: `↪ jev-relayer: ${size} tokens, hand off to a fresh session via STATE.md`,
  };
}
