// Coming back to a tab that has sat for a while shows what changed meanwhile,
// unless something has been typed, ticked or opened on it.
const loaded = Date.now();
let touched = false;
document.addEventListener("input", () => (touched = true));
document.addEventListener("toggle", () => (touched = true), true);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !touched && Date.now() - loaded > 60_000 && !document.querySelector(".callout pre")) {
    location.reload();
  }
});
