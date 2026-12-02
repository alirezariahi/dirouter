/**
 * Price expressions (card 35.6): the rule language of card 32.2 (rules-expr.ts), over the usage
 * and cost of one request, giving its sale price in dollars.
 *
 *   usage.input_tokens > 200000 ? cost.usd * 2 : max(cost.usd * 1.3, 0.0005)
 *
 * Variables:
 * - `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_tokens`,
 *   `usage.cache_write_tokens`, `usage.reasoning_tokens`, `usage.total_tokens`
 * - `cost.usd`: what the platform pays the provider for the request
 * - `price.usd`: the standard sale price (multiplier, fixed price per request, context tier)
 * - `media.images`, `media.characters`, `media.seconds`, `media.requests`, `media.searches`
 *
 * An expression is checked when it is saved: it must compile, give a number, and stay finite and
 * non-negative over a grid of sample requests (every variable it reads at zero, small and very
 * large values). A price that could go negative or divide by zero is therefore refused before it
 * can reach a ledger. Money is fixed-point everywhere else; an expression works in floating point
 * and its result is rounded to 8 decimals once.
 */
import {
  compileNumberExpression,
  ExpressionError,
  type CompiledNumberExpression,
  type VariableSet,
} from './rules-expr.js';

export const PRICE_VARIABLES = {
  usage: {
    input_tokens: 'number',
    output_tokens: 'number',
    cache_read_tokens: 'number',
    cache_write_tokens: 'number',
    reasoning_tokens: 'number',
    total_tokens: 'number',
  },
  cost: { usd: 'number' },
  price: { usd: 'number' },
  media: {
    images: 'number',
    characters: 'number',
    seconds: 'number',
    requests: 'number',
    searches: 'number',
  },
} as const satisfies VariableSet;

export interface PriceInput {
  usage: Record<keyof (typeof PRICE_VARIABLES)['usage'], number>;
  cost: { usd: number };
  price: { usd: number };
  media: Record<keyof (typeof PRICE_VARIABLES)['media'], number>;
}

export type CompiledPriceExpression = CompiledNumberExpression<PriceInput>;

const read = (root: string, name: string) => (input: PriceInput) =>
  (input[root as keyof PriceInput] as Record<string, number>)[name];

/** Throws ExpressionError when the expression does not compile or is not a number. */
export function compilePriceExpression(source: string): CompiledPriceExpression {
  return compileNumberExpression<PriceInput>(source, PRICE_VARIABLES, read);
}

const compiled = new Map<string, CompiledPriceExpression | null>();

/**
 * The compiled expression, cached by its text for the hot path; undefined when it does not
 * compile (it was validated when saved, so that means a snapshot written by other means).
 */
export function cachedPriceExpression(source: string): CompiledPriceExpression | undefined {
  let found = compiled.get(source);
  if (found === undefined) {
    try {
      found = compilePriceExpression(source);
    } catch {
      found = null;
    }
    if (compiled.size >= 2_000) compiled.clear();
    compiled.set(source, found);
  }
  return found ?? undefined;
}

/** Sample values per variable: zero, small and very large. */
const TOKEN_SAMPLES = [0, 1, 1_000, 10_000_000];
const USD_SAMPLES = [0, 0.000001, 1, 10_000];
const MAX_SAMPLES = 5_000;

export function emptyPriceInput(): PriceInput {
  return {
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
    },
    cost: { usd: 0 },
    price: { usd: 0 },
    media: { images: 0, characters: 0, seconds: 0, requests: 0, searches: 0 },
  };
}

function assign(input: PriceInput, path: string, value: number): void {
  const [root = '', name = ''] = path.split('.');
  (input[root as keyof PriceInput] as Record<string, number>)[name] = value;
}

const describe = (uses: string[], values: number[]) =>
  uses.map((u, i) => `${u}=${String(values[i] ?? 0)}`).join(', ') || 'any request';

/**
 * Validation for the control plane: undefined when the expression is a usable price, otherwise
 * the problem (with the sample request that shows it).
 */
export function priceExpressionProblem(source: string): string | undefined {
  let expression: CompiledPriceExpression;
  try {
    expression = compilePriceExpression(source);
  } catch (error) {
    return error instanceof ExpressionError ? error.message : String(error);
  }
  const uses = expression.uses;
  const samplesOf = (path: string) =>
    path.endsWith('.usd') || path === 'media.seconds' ? USD_SAMPLES : TOKEN_SAMPLES;
  const check = (values: number[]): string | undefined => {
    const input = emptyPriceInput();
    uses.forEach((path, i) => {
      assign(input, path, values[i] ?? 0);
    });
    const value = expression.evaluate(input);
    if (value === null)
      return `the expression has no value (a division by zero?) for ${describe(uses, values)}`;
    if (value < 0)
      return `the price would be negative (${String(value)}) for ${describe(uses, values)}`;
    return undefined;
  };
  const combinations = uses.reduce((n, path) => n * samplesOf(path).length, 1);
  if (combinations <= MAX_SAMPLES) {
    // Every combination, counted in mixed radix.
    for (let n = 0; n < combinations; n++) {
      let rest = n;
      const values = uses.map((path) => {
        const samples = samplesOf(path);
        const v = samples[rest % samples.length] ?? 0;
        rest = Math.floor(rest / samples.length);
        return v;
      });
      const problem = check(values);
      if (problem) return problem;
    }
    return undefined;
  }
  // Too many variables for every combination: the corners, then a fixed pseudo-random sample.
  let seed = 0x2f6e2b1;
  const next = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed;
  };
  for (let n = 0; n < MAX_SAMPLES; n++) {
    const values = uses.map((path) => {
      const samples = samplesOf(path);
      if (n === 0) return samples[0] ?? 0;
      if (n === 1) return samples[samples.length - 1] ?? 0;
      return samples[next() % samples.length] ?? 0;
    });
    const problem = check(values);
    if (problem) return problem;
  }
  return undefined;
}
