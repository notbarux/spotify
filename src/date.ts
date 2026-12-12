export function formatDate(
  value: string | null | undefined,
  fallback = "Data non disponibile"
): string {
  const normalized = value?.trim();
  if (!normalized) return fallback;

  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(normalized);
  if (!match) return normalized;

  const [, year, month, day] = match;
  // Spotify may expose only year or month precision. Keep unknown components
  // explicit instead of inventing a day or month that the catalog does not provide.
  return `${day || "??"}-${month || "??"}-${year}`;
}

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return "Data non disponibile";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "Data non disponibile";

  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
