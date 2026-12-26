// The host sets this before loading the vault. The standalone Chinese demo
// and host-free tests use the original language until a host selects one.
let chinese = true;

export function setLanguage(locale: string): void {
  chinese = /^zh(?:[-_]|$)/i.test(locale);
}

/** Select UI copy at render time. Never use translated values as storage keys. */
export function tr(zh: string, en: string): string {
  return chinese ? zh : en;
}
