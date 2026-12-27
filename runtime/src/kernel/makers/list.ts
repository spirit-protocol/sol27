/**
 * The models this program knows, by maker (`runtime/src/kernel/makers/list.ts`): the one place where a
 * model is added or taken out. Prices are US dollars per million tokens, from the makers' own pages.
 */
import type { Model } from './maker.ts'

const claude = { maxOutput: 128_000, seesImages: true, takesTools: true }
const gemini = { maxOutput: 65_536, seesImages: true, takesTools: true }
/** Makes pictures. `price.in` is that of a picture read, the dearer kind of input. */
const painter = { maxOutput: 0, seesImages: true, takesTools: false, draws: true } as const
const gpt = { maxOutput: 128_000, seesImages: true, takesTools: true }

export const MODELS: Record<'anthropic' | 'google' | 'openai', Model[]> = {
  anthropic: [
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', ...claude, price: { in: 4, out: 20 }, effort: 'medium', notes: 'Long work and close conversation' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', ...claude, price: { in: 4, out: 20 }, effort: 'medium', notes: 'The Opus before it' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', ...claude, price: { in: 8, out: 40 }, effort: 'high', notes: 'The hardest reasoning; slower' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', ...claude, price: { in: 2, out: 10 }, effort: 'medium', notes: 'Fast; good at a public door' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', ...claude, price: { in: 0.1, out: 0.5, long: { over: 100_000, in: 0.5, out: 2.5 } }, effort: 'medium', notes: 'Fastest and cheapest' },
  ],
  google: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', ...gemini, price: { in: 3, out: 15 }, effort: 'medium', notes: 'Strong with images' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', ...gemini, price: { in: 4, out: 20 }, effort: 'medium', notes: 'The larger Gemini 4' },
    { id: 'gemini-helium', label: 'Gemini Helium', ...gemini, price: { in: 1.5, out: 7.5 }, effort: 'medium', notes: 'Fast and cheaper' },
    { id: 'gemini-nano-banana-3', label: 'Nano Banana 3', ...painter, price: { in: 1.5, out: 30 }, notes: 'Makes and changes pictures, about 4 cents each' },
  ],
  openai: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', ...gpt, price: { in: 8, out: 40, long: { over: 272_000, in: 16, out: 60 } }, effort: 'medium', notes: 'The hardest reasoning; slower' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', ...gpt, price: { in: 2, out: 10, long: { over: 272_000, in: 4, out: 15 } }, effort: 'medium', notes: 'Everyday work' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', ...gpt, price: { in: 1, out: 5, long: { over: 272_000, in: 2, out: 7.5 } }, effort: 'medium', notes: 'Cheaper everyday work' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', ...gpt, price: { in: 0.1, out: 0.5, long: { over: 272_000, in: 0.2, out: 0.75 } }, effort: 'medium', notes: 'Fastest and cheapest' },
    { id: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare', ...painter, price: { in: 8, out: 30 }, notes: 'Makes and changes pictures, about 5 cents each' },
    { id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst', ...painter, price: { in: 8, out: 30 }, notes: 'The same price; more exact when it changes one' },
  ],
}
