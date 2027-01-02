// The host sets this before loading the vault. The standalone Chinese demo
// and host-free tests use the original language until a host selects one.
let locale = "zh";
let chinese = true;

export function setLanguage(next: string): void {
  locale = next;
  chinese = /^zh(?:[-_]|$)/i.test(next);
}

/** Language last given to setLanguage; Obsidian initializes this from getLanguage(). */
export function getLanguage(): string {
  return locale;
}

/** Select UI copy at render time. Never use translated values as storage keys. */
export function tr(zh: string, en: string): string {
  return chinese ? zh : en;
}
