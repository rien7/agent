/** Document keys: relative POSIX paths without empty, `.` or `..` segments. Pure. */
export function validKey(key: string): boolean {
  if (
    key === "" ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("\0")
  )
    return false;
  return key.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}
