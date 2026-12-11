/** Make docx-preview's hover-only comment markers keyboard accessible. */
export function enhanceComments(root: HTMLElement): void {
  for (const ref of root.querySelectorAll<HTMLElement>(".docx-comment-ref")) {
    const popover = ref.nextElementSibling;
    const author = popover?.querySelector(".docx-comment-author")?.textContent?.trim() || "Unknown";
    const setOpen = (open: boolean) => ref.setAttribute("aria-expanded", String(open));
    ref.tabIndex = 0;
    ref.setAttribute("role", "button");
    ref.setAttribute("aria-label", `Comment by ${author}`);
    setOpen(false);
    ref.addEventListener("focus", () => setOpen(true));
    ref.addEventListener("blur", () => setOpen(false));
    ref.addEventListener("click", () => setOpen(true));
    ref.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setOpen(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        ref.blur();
      }
    });
  }
}
