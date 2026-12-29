import { Server } from "node:net";

// Loaded only in Core's forked Studio helpers. Each helper owns a detached process group.
// Losing Core's IPC channel stops that helper and its providers, including during startup.
if (process.channel) {
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (...args) {
    this.once("listening", () => {
      const address = this.address();
      if (process.connected && address && typeof address === "object") {
        process.send({ type: "openrig-studio-listening", port: address.port }, () => {});
      }
    });
    return listen.apply(this, args);
  };
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (process.platform === "win32") process.kill(process.pid, "SIGTERM");
    else process.kill(0, "SIGTERM");
  };
  process.on("disconnect", stop);
  process.on("message", (message) => {
    if (message?.type === "openrig-studio-stop") stop();
  });
  // An otherwise finished/failed helper must still exit; IPC is not its service liveness.
  process.channel.unref();
}
