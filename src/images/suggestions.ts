/** Adds the known name that looks most like `value` to an error message, when there is one. */
export function withSuggestion(message: string, value: string, known: Iterable<string>): string {
  const best = closestName(value, known);
  return best === undefined ? message : message + ' (did you mean ' + best + '?)';
}

/** Returns nothing when no name is similar, or when `value` itself is known. */
export function closestName(value: string, known: Iterable<string>): string | undefined {
  let best: string | undefined;
  let distance = 3;
  for (const candidate of known) {
    if (candidate === value) {return undefined;}
    const current = editDistance(candidate, value);
    if (current < distance) {best = candidate; distance = current;}
  }
  return best;
}

function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_item, index) => index);
  for (let first = 1; first <= left.length; first += 1) {
    const next = [first];
    for (let second = 1; second <= right.length; second += 1) {
      next.push(Math.min(next[second - 1]! + 1, row[second]! + 1, row[second - 1]! + (left[first - 1] === right[second - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[right.length]!;
}
