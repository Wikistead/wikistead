/** The value at a dotted key in a locale catalog, or undefined. */
export const lookup = (catalog: unknown, key: string): unknown =>
  key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
