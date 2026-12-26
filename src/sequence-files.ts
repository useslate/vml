/** The folder sequences beside the entry file are written to. */
export const SEQUENCES = "sequences";

/** A name made into a sequence id: lowercase words joined by hyphens, starting with a letter. */
export function slug(name: string): string {
  const value = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return /^[a-z]/.test(value) ? value : `s-${value}`;
}

/** The tag a sequence id is imported under. */
export function componentTag(id: string): string {
  return id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}
