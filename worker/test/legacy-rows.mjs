// Historical admission after all normal trace, grade and fraud checks.
// This module is imported only by the Node memory fixture.
export const boardStatus = 'legacy_fixture';
export function admitToBoard() { return true; }
export function hasDeviceProof() { return false; }
