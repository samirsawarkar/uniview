/** Moves a tab to a gap index in the original list: 0 = before the first tab, tabs.length = after the last. */
export function moveTab<T extends { id: string }>(tabs: T[], fromId: string, insertIndex: number): T[] {
  const from = tabs.findIndex((t) => t.id === fromId);
  if (from < 0) return tabs;
  const target = insertIndex > from ? insertIndex - 1 : insertIndex;
  const clamped = Math.max(0, Math.min(target, tabs.length - 1));
  if (clamped === from) return tabs;
  const next = tabs.slice();
  const [item] = next.splice(from, 1);
  next.splice(clamped, 0, item!);
  return next;
}
