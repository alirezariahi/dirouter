/** Addresses and colours of the public model pages (card 36.1). */

/** Path of a model's page; the slash in `openai/gpt-4.1` stays a path separator. */
export const modelPath = (slug: string) =>
  `/models/${slug.split('/').map(encodeURIComponent).join('/')}`;

/** `/models/openai/gpt-4.1` → `openai/gpt-4.1`. */
export function slugFromPath(path: string): string {
  return path
    .replace(/^\/models\//, '')
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    })
    .join('/');
}

/** Green from 99.5%, amber from 95%, red below; grey without samples. */
export function uptimeTone(percent: number | null): string {
  if (percent === null) return 'bg-stone-200';
  if (percent >= 99.5) return 'bg-teal-600';
  if (percent >= 95) return 'bg-amber-500';
  return 'bg-red-600';
}
