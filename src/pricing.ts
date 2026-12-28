// What a call would cost at the API's list prices, in dollars per million
// tokens. On a claude.ai plan this is usage
// measured in money, not money spent. Checked against Claude Code's own
// `costUSD` on the daemon's sessions: the figures match to the cent.
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** OpenAI's: input, cached input, output. Writing to its cache costs what input does. */
const gpt = (input: number, cached: number, output: number): Price => ({ input, output, cacheRead: cached, cacheWrite5m: input, cacheWrite1h: input });

/**
 * The models Codex runs, at OpenAI's standard list prices as read on 2026-12-04 and again on
 * 2026-12-12, when 6.3 Astra went in (developers.openai.com/api/docs/pricing). A Codex session under a ChatGPT sign-in is told tokens
 * only, so its dollars are worked out here (codex.ts). Up to 272,000 tokens of prompt: a longer one
 * is dearer (twice the input, half again the output), which a turn's totals don't tell apart, and
 * Codex's window is shorter than that anyway. The pro models have no cached price: input's.
 */
const OPENAI: [string, Price][] = [
  ["gpt-6.3-astra", gpt(8, 0.4, 40)],
  ["gpt-6.2-astra", gpt(8, 0.4, 40)],
  ["gpt-6.2-sol", gpt(2, 0.1, 10)],
  ["gpt-6.1-sol", gpt(2, 0.1, 10)],
  ["gpt-6.1-terra", gpt(1, 0.05, 5)],
  ["gpt-6-astra", gpt(10, 1, 50)],
  ["gpt-6-sol", gpt(2, 0.2, 10)],
  ["gpt-6-luna", gpt(0.1, 0.01, 0.5)],
  ["gpt-5.6-sol", gpt(5, 0.5, 30)],
  ["gpt-5.6-terra", gpt(2, 0.2, 12)],
  ["gpt-5.6-luna", gpt(0.2, 0.02, 1.2)],
  ["gpt-5.5-pro", gpt(30, 30, 180)],
  ["gpt-5.5", gpt(5, 0.5, 30)],
  ["gpt-5.4-pro", gpt(30, 30, 180)],
  ["gpt-5.4-mini", gpt(0.75, 0.075, 4.5)],
  ["gpt-5.4-nano", gpt(0.2, 0.02, 1.25)],
  ["gpt-5.4", gpt(2.5, 0.25, 15)],
  ["gpt-5.3-codex", gpt(1.75, 0.175, 14)],
  ["gpt-5.2-pro", gpt(21, 21, 168)],
  ["gpt-5.2", gpt(1.75, 0.175, 14)],
  ["gpt-5.1", gpt(1.25, 0.125, 10)],
  ["gpt-5-pro", gpt(15, 15, 120)],
  ["gpt-5-mini", gpt(0.25, 0.025, 2)],
  ["gpt-5-nano", gpt(0.05, 0.005, 0.4)],
];

/**
 * The models Antigravity runs, at Google's standard paid-tier prices as read on 2026-12-07
 * (aistudio.google.com/docs/pricing): input, cached input, output (thinking included). Its caching
 * is implicit, with nothing charged for a write. Argon is retired on 2026-12-15 and answered by
 * Carbon at Carbon's price, which is the same.
 */
const GOOGLE: [string, Price][] = [
  ["gemini-4-hydrogen", gpt(1.5, 0.075, 7.5)],
  ["gemini-4-neon", gpt(3, 0.15, 15)],
  ["gemini-4-carbon", gpt(4, 0.2, 20)],
  ["gemini-4-argon", gpt(4, 0.2, 20)],
];

/** Longest matching prefix wins, so a dated id (`claude-opus-4-5-20251101`) finds its family. */
const PRICES: [string, Price][] = [
  ["claude-fable-5-2", { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 }],
  ["claude-fable-5-1", { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }],
  ["claude-mythos-5-1", { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }],
  ["claude-fable-5", { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 }],
  ["claude-mythos-5", { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 }],
  ["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }],
  ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }],
  ["claude-opus-5", { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }],
  ["claude-opus-4", { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }],
  ["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 }],
  ["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 }],
  ["claude-sonnet-5", { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 }],
  ["claude-sonnet-4", { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 }],
  ["claude-3-7-sonnet", { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 }],
  // Up to 100,000 tokens of prompt; a longer one is five times these, which the ledger doesn't tell apart.
  ["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 }],
  ["claude-haiku-4-5", { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 }],
  ["claude-3-5-haiku", { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite5m: 1, cacheWrite1h: 1.6 }],
  ...OPENAI,
  ...GOOGLE,
];

export function priceFor(model: string): Price | null {
  // By its whole name only: as a prefix it would put a price on every later gpt-5.x not listed here.
  if (model === "gpt-5" || /^gpt-5-\d{4}-/.test(model)) return gpt(1.25, 0.125, 10);
  let best: [string, Price] | null = null;
  for (const entry of PRICES) {
    if (model.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return pointRelease(model, best?.[0] ?? null) ?? best?.[1] ?? null;
}

/**
 * A point release newer than the table (`claude-opus-5-7` when the table stops at `-5-6`) is priced
 * as its family's newest listed release under it, not as the bare `claude-opus-5` row the prefix
 * match would find: Anthropic has kept or cut the price on every point release so far (Opus 5 to
 * 5.5 to 5.6), so the release before is the closer guess. A new model then costs right on the day
 * it lands, before anyone adds its row; add the row when its price is published.
 */
function pointRelease(model: string, matched: string | null): Price | null {
  const m = /^(claude-[a-z]+-\d+)-(\d{1,2})(?!\d)/.exec(model);
  if (!m) return null;
  const [, family, minor] = m;
  // Only when the prefix match stopped short of this release (a row for it, or for a dated id under it, wins).
  if (matched !== null && matched !== family) return null;
  let best: [number, Price] | null = null;
  for (const [id, price] of PRICES) {
    const row = new RegExp(`^${family}-(\\d+)$`).exec(id);
    const n = row ? Number(row[1]) : NaN;
    if (n < Number(minor) && (!best || n > best[0])) best = [n, price];
  }
  return best?.[1] ?? null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Dollars, or null for a model without a price. */
export function costOf(model: string, t: TokenCounts): number | null {
  const p = priceFor(model);
  if (!p) return null;
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite5m * p.cacheWrite5m + t.cacheWrite1h * p.cacheWrite1h) / 1_000_000;
}

/** The short name: opus-5-5, fable-5-1, sonnet-5, haiku-4-5. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}
