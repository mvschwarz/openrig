// The seat-rig-links subpath surface: `rig daemon rig-links` reads and points a home's seat rig links with the daemon's
// own rules, with no daemon running (a rollback to a release that doesn't point them itself). Same pattern as the other
// subpath surfaces beside it.
export {
  listSeatRigLinks,
  openrigCliEntry,
  pointSeatRigLinks,
  seatRigLinkLines,
  type SeatRigLinkResult,
} from "./domain/seat-rig-links.js";
