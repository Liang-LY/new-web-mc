/** Forge 1.7.10 uses opaque namespaced strings, including spaces and "|" in mod IDs or paths. */
export function isNamespacedRegistryName(name: string): boolean {
  const separator = name.indexOf(':');
  return separator > 0 && separator < name.length - 1 && !/[\u0000-\u001f\u007f-\u009f]/u.test(name);
}
