const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/**
 * 7 AM IST on the day after `moment`: until then people can correct what they submitted.
 * A work date (midnight UTC) counts as that day in IST.
 */
export function nextMorningCutoff(moment: Date): Date {
  const ist = new Date(moment.getTime() + IST_OFFSET_MS);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 7) - IST_OFFSET_MS,
  );
}
