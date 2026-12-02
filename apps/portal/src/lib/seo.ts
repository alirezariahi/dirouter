/**
 * Page metadata for search engines (card 36.1): the public pages are client rendered, so each sets
 * its own title, description, canonical link and structured data once its content is known.
 */
import { useEffect } from 'react';

export interface PageMeta {
  title: string;
  description?: string | undefined;
  /** Path of the page (`/models/openai/gpt-4.1`); the canonical URL is built from the origin. */
  path?: string | undefined;
  /** schema.org structured data. */
  jsonLd?: Record<string, unknown> | undefined;
}

const JSON_LD_ID = 'page-json-ld';

function upsert<T extends HTMLElement>(selector: string, create: () => T): T {
  const found = document.head.querySelector<T>(selector);
  if (found) return found;
  const element = create();
  document.head.append(element);
  return element;
}

export function applyPageMeta(meta: PageMeta): void {
  document.title = meta.title;
  if (meta.description !== undefined)
    upsert('meta[name="description"]', () => {
      const element = document.createElement('meta');
      element.name = 'description';
      return element;
    }).content = meta.description;
  if (meta.path !== undefined)
    upsert('link[rel="canonical"]', () => {
      const element = document.createElement('link');
      element.rel = 'canonical';
      return element;
    }).href = `${window.location.origin}${meta.path}`;
  document.getElementById(JSON_LD_ID)?.remove();
  if (meta.jsonLd) {
    const script = document.createElement('script');
    script.id = JSON_LD_ID;
    script.type = 'application/ld+json';
    // JSON inside a script element: `<` must not be able to close the element.
    script.textContent = JSON.stringify(meta.jsonLd).replace(/</g, '\\u003c');
    document.head.append(script);
  }
}

export function usePageMeta(meta: PageMeta): void {
  const key = JSON.stringify(meta);
  useEffect(() => {
    applyPageMeta(JSON.parse(key) as PageMeta);
  }, [key]);
}
