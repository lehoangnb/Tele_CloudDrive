/** Colours code away from the page: long files take a while, and a slow one can simply be stopped. */
import hljs from 'highlight.js/lib/core';
import { INSIDE, LANGUAGES } from './languages';

self.onmessage = async (e: MessageEvent<{ text: string; language: string }>) => {
  const { text, language } = e.data;
  try {
    await Promise.all([language, ...(INSIDE[language] ?? [])].map(async (name) => hljs.registerLanguage(name, (await LANGUAGES[name]()).default)));
    self.postMessage({ html: hljs.highlight(text, { language, ignoreIllegals: true }).value });
  } catch (err) {
    self.postMessage({ error: String(err) });
  }
};
