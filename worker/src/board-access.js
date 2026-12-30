// A Wi-Fi split, a user token, a trace grade and a KV flag are not device proof.
// Reopening requires a trusted verifier for admission AND stored proof on read.
// No client fields, global switches, KV data or environment bindings can enable it.
export const boardStatus = 'verification_unavailable';
export function admitToBoard(row) {
  return row.src === 'ext' && row.cls !== 'c' && ['A', 'B'].includes(row.gpsQ)
    && hasDeviceProof(row);
}
export function hasDeviceProof() { return false; }
