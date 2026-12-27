// Vite's import.meta.glob, as test/helpers.ts uses it to read the sample policies.
interface ImportMeta {
  glob<T>(pattern: string, options: { query: string; import: string; eager: true }): Record<string, T>;
}
