export * from "./tmux-server-start.js";
// What `rig daemon startup on` leaves out of the environment it records for the daemon: the launching session's identity,
// which the daemon itself removes at start so its tmux server doesn't pass it to every seat.
export { parentSessionEnvKeys } from "./domain/parent-session-env.js";
