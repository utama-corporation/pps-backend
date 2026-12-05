function overlaps(a, b) {
  return a.machineId === b.machineId &&
    a.start < b.end && b.start < a.end;
}

function conflictIds(entries) {
  return entries.filter((entry) =>
    entries.some((other) => entry.id !== other.id && overlaps(entry, other))
  ).map((entry) => entry.id);
}

module.exports = { conflictIds };
