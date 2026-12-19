// #2201 which user a search term means. POST /users/search is a substring search over username, email and names, so the term "diego"
// matched claude-haiku-ai (email claude-haiku@diegonmarcos.com) before the account named diego: mm_categories then listed the wrong sidebar
// (no AGENTS) and the default DM went to the wrong account. Pure, no import.
export interface FoundUser { id: string; username?: string; email?: string }

/** The user the term names: an id, else the exact username, else the exact email (case-insensitive); only then the first hit. null when none. */
export function pickUser<T extends FoundUser>(results: T[], term: string): T | null {
  if (!results?.length) return null;
  const t = String(term ?? "").trim().toLowerCase().replace(/^@/, "");
  return results.find((u) => u.id === term)
    ?? results.find((u) => (u.username ?? "").toLowerCase() === t)
    ?? results.find((u) => (u.email ?? "").toLowerCase() === t)
    ?? results[0];
}
