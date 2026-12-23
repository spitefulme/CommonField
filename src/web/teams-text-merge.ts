type LineEdit = { start: number; end: number; lines: string[] };

// The text contract limits a note to 2,000 code points. Keep the
// line comparison bounded even while a private draft is invalid.
const maximumLines = 2_001;

function matches(left: string[], right: string[]) {
  const columns = right.length + 1;
  const lengths = new Uint16Array((left.length + 1) * columns);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      lengths[i * columns + j] = left[i] === right[j]
        ? 1 + lengths[(i + 1) * columns + j + 1]!
        : Math.max(lengths[(i + 1) * columns + j]!, lengths[i * columns + j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0, j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      pairs.push([i++, j++]);
    } else if (lengths[(i + 1) * columns + j]! >= lengths[i * columns + j + 1]!) {
      i++;
    } else j++;
  }
  return pairs;
}

function edits(base: string[], variant: string[]): LineEdit[] {
  const changes: LineEdit[] = [];
  let start = 0, offset = 0;
  const pairs = matches(base, variant);
  pairs.push([base.length, variant.length]);
  for (const [i, j] of pairs) {
    if (start !== i || offset !== j)
      changes.push({ start, end: i, lines: variant.slice(offset, j) });
    start = i + 1;
    offset = j + 1;
  }
  return changes;
}

function combineInsertions(theirs: string[], mine: string[]) {
  const combined: string[] = [];
  let remote = 0, local = 0;
  for (const [i, j] of matches(theirs, mine)) {
    combined.push(...theirs.slice(remote, i), ...mine.slice(local, j), theirs[i]!);
    remote = i + 1;
    local = j + 1;
  }
  return combined.concat(theirs.slice(remote), mine.slice(local));
}

function overlaps(left: LineEdit, right: LineEdit) {
  if (left.start === left.end && right.start === right.end)
    return left.start === right.start;
  return left.start < right.end && right.start < left.end;
}

function sameLines(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

/** Propose compatible changes; incompatible regions retain committed text
 * in the proposal until the user explicitly reviews and resolves them.
 */
export function proposeTextMerge(base: string | undefined, mine: string, theirs: string) {
  if (base === undefined || [base, mine, theirs].some(text => text.length > 8_000))
    return { text: theirs, unresolved: true };
  const original = base.split("\n"), local = mine.split("\n"), remote = theirs.split("\n");
  if ([original, local, remote].some(lines => lines.length > maximumLines))
    return { text: theirs, unresolved: true };
  const remoteEdits = edits(original, remote);
  const proposal = [...remoteEdits];
  let unresolved = false;
  for (const change of edits(original, local)) {
    const touching = remoteEdits.filter(edit => overlaps(edit, change));
    if (!touching.length) {
      proposal.push(change);
      continue;
    }
    const peer = touching[0]!;
    if (touching.length === 1 && peer.start === change.start && peer.end === change.end) {
      if (sameLines(peer.lines, change.lines)) continue;
      if (peer.start === peer.end) {
        proposal[proposal.indexOf(peer)] = {
          ...peer, lines: combineInsertions(peer.lines, change.lines),
        };
        continue;
      }
    }
    unresolved = true;
  }
  proposal.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: string[] = [];
  let cursor = 0;
  for (const change of proposal) {
    merged.push(...original.slice(cursor, change.start), ...change.lines);
    cursor = change.end;
  }
  merged.push(...original.slice(cursor));
  return { text: merged.join("\n"), unresolved };
}
