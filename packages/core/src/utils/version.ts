/** Compares "0.2.10" with "0.2.9". A test build such as "0.2.10-test.4" comes before "0.2.10". */
export function isNewerVersion(candidate: string, current: string): boolean {
  const [candidateNumbers = "", candidateSuffix] = candidate.split("-", 2);
  const [currentNumbers = "", currentSuffix] = current.split("-", 2);
  const left = candidateNumbers.split(".").map(Number);
  const right = currentNumbers.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return !candidateSuffix && Boolean(currentSuffix);
}
